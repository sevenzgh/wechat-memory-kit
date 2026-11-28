#!/usr/bin/env node
/*
 * extract_todo.js - pull actionable messages out of WeChat into a todo note.
 *
 * Deliberately conservative: a noisy todo list is worse than none. We only
 * keep two kinds of messages.
 *
 *   1. 我发的，且带时间点或承诺语气   -> 我答应别人的事
 *   2. 群里 @我 的                    -> 别人等我回应的事
 *
 * Everything else is ignored, even if it looks important — chat is not a
 * task system, and this is a memory aid, not a ticket tracker.
 *
 * Usage: node bin/extract_todo.js <message.plain.db> <vaultDir> [days]
 */
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const zlib = require('zlib');
const Database = require('better-sqlite3-multiple-ciphers');

const [dbPath, vaultDir, daysArg] = process.argv.slice(2);
if (!dbPath || !vaultDir) {
  console.error('usage: extract_todo.js <message.plain.db> <vaultDir> [days]');
  process.exit(2);
}
const DAYS = parseInt(daysArg || '14', 10);
const SINCE = Math.floor(Date.now() / 1000) - DAYS * 86400;

const CFG = require('./config');
const nameMap = JSON.parse(fs.readFileSync(CFG.NAME_MAP, 'utf8'));
let manifest = {};
try { manifest = JSON.parse(fs.readFileSync(CFG.MANIFEST, 'utf8')); } catch (e) {}
/* 档位表：待办只从工作主线抽。生活群、学习群、私域群里的「明天」多半不是待办。 */
let RESOLVED = {};
try { RESOLVED = JSON.parse(fs.readFileSync(CFG.RESOLVED, 'utf8')); } catch (e) {}
const TODO_TIERS = new Set(['full']);

/* 我的 wxid：由 config.js 从微信数据目录名（<wxid>_<hash>）推导。
 * 拿不到就留空——此时「我发的」判断失效，宁可多算几条待办，也不误删。 */
const ME = CFG.SELF || '';
const MY_NAME = (nameMap[ME] && nameMap[ME].n) || '我';

/* 只认同「往前看」的时间点。「之前/以前」几乎都是回忆，不是待办，
 * 早期版本把它们算进去，结果 400 条里大半是闲聊。 */
const TIME_RE = /(明天|明日|后天|明早|下周[一二三四五六日天]?|本周[一二三四五六日天]?|这周[一二三四五六日天]|周[一二三四五六日天]|月底|月初|下个?月|截止|deadline|尽快|稍后|晚点|\d{1,2}月\d{1,2}[日号]|\d{1,2}[日号]前|\d{1,2}\.\d{1,2})/i;
const PROMISE_RE = /(我(来|去|会|先|再|得|要)?(发|给|确认|安排|跟进|对接|处理|落实|推进|反馈|回复|提交|整理|同步|约|问|催|搞)|发你|发我|给你|帮你|稍后|晚点|尽快|需要|记得)/;
/* 回忆 / 转述，不产生行动 */
const REVIEW_RE = /(之前|以前|上次|那天|当时|后来|原来|曾经|早就|说过|刚刚说)/;
/* 别人 @ 我时，得有明确的请求动作才算 */
const ASK_RE = /(确认|回复|看下|看一下|发我|给我|处理|安排|对接|跟进|反馈|麻烦|帮忙|辛苦|需要你|等你)/;

const TYPE_SKIP = new Set([10000, 10002]);   // 系统提示不算

function fmtDate(ts) {
  const d = new Date(ts * 1000);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
function fmtTime(ts) {
  const d = new Date(ts * 1000);
  const p = n => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function maybeUnzstd(buf, ct) {
  if (!Buffer.isBuffer(buf) || !ct) return buf;
  if (buf.length < 4 || buf[0] !== 0x28 || buf[1] !== 0xb5 || buf[2] !== 0x2f || buf[3] !== 0xfd) return buf;
  try { return zlib.zstdDecompressSync(buf); } catch (e) { return buf; }
}
function toStr(v) {
  if (v == null) return '';
  if (Buffer.isBuffer(v)) return v.toString('utf8');
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}
function splitSender(content) {
  const s = toStr(content);
  const i = s.indexOf(':\n');
  if (i > 0 && i < 80) return { sender: s.slice(0, i), body: s.slice(i + 2) };
  return { sender: '', body: s };
}
function nameOf(u) {
  const m = nameMap[u];
  return (m && m.n) ? m.n : u;
}
/* 会话原文在 ~/WeChatData/sessions，不在 vault 里，写成 [[文件名]] 只会得到
 * 点开即新建的死链。和 build_topics.js 的 sessionLabel() 保持一致：一律纯文本。 */
function linkOf(u) {
  return '`' + nameOf(u) + '`';
}

const db = new Database(dbPath, { readonly: true });
/* real_sender_id -> username。靠消息正文里的 "<sender>:\n" 前缀判断是谁发的
 * 不可靠：广告/推送类消息经常没有前缀，会被误当成「我发的」。 */
const id2name = new Map();
for (const r of db.prepare('SELECT rowid AS id, user_name FROM Name2Id').all()) id2name.set(r.id, r.user_name);

const sessions = db.prepare('SELECT user_name FROM Name2Id WHERE is_session = 1').all().map(r => r.user_name);
const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'Msg_%'").all().map(r => r.name));

const hits = [];
let skippedSessions = 0;
for (const session of sessions) {
  const rv = RESOLVED[session];
  if (rv && !TODO_TIERS.has(rv.tier)) { skippedSessions++; continue; }
  const table = 'Msg_' + crypto.createHash('md5').update(session).digest('hex');
  if (!tables.has(table)) continue;
  const isRoom = session.endsWith('@chatroom');

  let rows;
  try {
    rows = db.prepare(`
      SELECT create_time, local_type, message_content, real_sender_id,
             WCDB_CT_message_content AS ct
      FROM "${table}" WHERE create_time >= ? ORDER BY sort_seq ASC
    `).all(SINCE);
  } catch (e) { continue; }

  for (const r of rows) {
    const lt = r.local_type & 0xFFFFFFFF;
    if (TYPE_SKIP.has(lt)) continue;
    if (lt !== 1) continue;                    // 只看纯文本，图片/文件不参与判断

    const { sender, body } = splitSender(maybeUnzstd(r.message_content, r.ct));
    const text = body.replace(/\r/g, '').split('\n').map(l => l.trim()).filter(Boolean).join(' ');
    if (!text || text.length < 6 || text.startsWith('<')) continue;
    /* 过长的大概率是广告/公告文案，不是一句待办 */
    if (text.length > 300) continue;

    const senderUser = id2name.get(r.real_sender_id) || '';
    const mine = senderUser === ME || (r.real_sender_id === 0 && !sender);
    /* 别人 @我：群里出现 @昵称 或 @wxid */
    const atMe = !mine && isRoom && (text.includes('@' + MY_NAME) || text.includes('@' + ME));

    let kind = null;
    if (REVIEW_RE.test(text)) continue;              // 回忆往事，不进待办
    if (mine && TIME_RE.test(text) && PROMISE_RE.test(text)) kind = '承诺';
    else if (atMe && ASK_RE.test(text)) kind = '@我';
    if (!kind) continue;

    hits.push({
      kind,
      ts: r.create_time,
      who: mine ? '我' : (senderUser ? nameOf(senderUser) : nameOf(sender)),
      room: nameOf(session),
      link: linkOf(session),
      text: text.slice(0, 200),
    });
  }
}
db.close();

/* 同一会话里连续相似的只留一条，避免刷屏 */
const seen = new Set();
const kept = hits
  .sort((a, b) => b.ts - a.ts)
  .filter(h => {
    const k = h.room + '|' + h.text.slice(0, 24);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  })
  .slice(0, 200);

const byDate = new Map();
for (const h of kept) {
  const d = fmtDate(h.ts);
  if (!byDate.has(d)) byDate.set(d, []);
  byDate.get(d).push(h);
}

const out = [
  '---',
  '类型: 待办',
  `生成时间: ${new Date().toLocaleString('zh-CN', { hour12: false })}`,
  'tags: [微信/待办]',
  '---',
  '',
  '# 微信待办（自动提取）',
  '',
  `> 近 ${DAYS} 天，只扫了工作档的会话（跳过 ${skippedSessions} 个生活/学习/私域会话），共挑出 ${kept.length} 条。`,
  '> 这是提示，不是任务清单——真正要做的还是记到日历里。',
  '',
];

for (const [d, list] of byDate) {
  out.push(`## ${d}`, '');
  for (const h of list) {
    const tag = h.kind === '@我' ? '**@我**' : '**我**';
    out.push(`- [ ] \`${fmtTime(h.ts)}\` ${tag} 在 ${h.link}：${h.text}`);
  }
  out.push('');
}

const outFile = path.join(vaultDir, '04_待办', '微信待办.md');
fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, out.join('\n'));

console.log(`待办抽取 ${kept.length} 条（候选 ${hits.length}）-> ${outFile}`);
const kinds = kept.reduce((a, h) => (a[h.kind] = (a[h.kind] || 0) + 1, a), {});
console.log('  分布:', JSON.stringify(kinds));

#!/usr/bin/env node
/*
 * build_topics.js - 把消息按业务主题聚合，生成 03_主题/ 下的主题页。
 *
 * 会话全文在本机，vault 里只放主题页；主题页显示会话名但不做双链（会断）。
 * 主题定义在 state/topics.json，加主题改关键词就行，不用动代码。
 *
 * Usage: node bin/build_topics.js <message.plain.db> <vaultDir> [days]
 */
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const zlib = require('zlib');
const Database = require('better-sqlite3-multiple-ciphers');

const [dbPath, vaultDir, daysArg] = process.argv.slice(2);
if (!dbPath || !vaultDir) {
  console.error('usage: build_topics.js <message.plain.db> <vaultDir> [days]');
  process.exit(2);
}
const DAYS = parseInt(daysArg || '90', 10);
const SINCE = Math.floor(Date.now() / 1000) - DAYS * 86400;

const CFG = require('./config');
const nameMap = JSON.parse(fs.readFileSync(CFG.NAME_MAP, 'utf8'));
let manifest = {};
try { manifest = JSON.parse(fs.readFileSync(CFG.MANIFEST, 'utf8')); } catch (e) {}
const TOPICS = JSON.parse(fs.readFileSync(CFG.TOPICS, 'utf8'));
/* 档位分流：生活群、公众号不参与业务主题统计，否则「私域群聊团购」会被算成
 * 业务量的主力，数字就失去意义。digest 档保留（私域趋势、行业动态要用）。 */
let RESOLVED = {};
try { RESOLVED = JSON.parse(fs.readFileSync(CFG.RESOLVED, 'utf8')); } catch (e) {}
const TOPIC_SKIP_TIERS = new Set(['life', 'skip']);

/* 短英文词要按词边界匹配，否则 "AI" 会命中 email / detail / said */
function matcher(kw) {
  const isAsciiShort = /^[a-zA-Z0-9]{1,4}$/.test(kw);
  if (!isAsciiShort) return t => t.includes(kw.toLowerCase());
  const re = new RegExp(`(?<![a-z0-9])${kw.toLowerCase()}(?![a-z0-9])`, 'i');
  return t => re.test(t);
}
for (const t of TOPICS) t._m = (t.keywords || []).map(matcher);

function maybeUnzstd(buf, ct) {
  if (!Buffer.isBuffer(buf) || !ct) return buf;
  if (buf.length < 4 || buf[0] !== 0x28 || buf[1] !== 0xb5 || buf[2] !== 0x2f || buf[3] !== 0xfd) return buf;
  try { return zlib.zstdDecompressSync(buf); } catch (e) { return buf; }
}
function toStr(v) {
  if (v == null) return '';
  if (Buffer.isBuffer(v)) return v.toString('utf8');
  return String(v);
}
function splitSender(content) {
  const s = toStr(content);
  const i = s.indexOf(':\n');
  if (i > 0 && i < 80) return { sender: s.slice(0, i), body: s.slice(i + 2) };
  return { sender: '', body: s };
}
function nameOf(u) { const m = nameMap[u]; return (m && m.n) ? m.n : u; }
/* 会话全文在本机 ~/WeChatData/sessions，不进 vault，所以只显示名字。
 * 2026-11-28 起学习档原文也不再同步（改由 MCP 远程检索承接），
 * vault 里没有可链的落点，因此一律纯文本，避免出现点不开的灰链。 */
function sessionLabel(u) {
  return '`' + nameOf(u) + '`';
}
function fmt(ts) {
  const d = new Date(ts * 1000);
  const p = n => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

const stats = {};
for (const t of TOPICS) stats[t.id] = { total: 0, sessions: new Map(), recent: [] };

const db = new Database(dbPath, { readonly: true });
const id2name = new Map();
for (const r of db.prepare('SELECT rowid AS id, user_name FROM Name2Id').all()) id2name.set(r.id, r.user_name);

const sessions = db.prepare('SELECT user_name FROM Name2Id WHERE is_session = 1').all().map(r => r.user_name);
const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'Msg_%'").all().map(r => r.name));
const ME = CFG.SELF || '';

let scanned = 0, skipped = 0;
for (const session of sessions) {
  const rv = RESOLVED[session];
  if (rv && TOPIC_SKIP_TIERS.has(rv.tier)) { skipped++; continue; }
  const table = 'Msg_' + crypto.createHash('md5').update(session).digest('hex');
  if (!tables.has(table)) continue;

  let rows;
  try {
    rows = db.prepare(`
      SELECT create_time, local_type, message_content, real_sender_id,
             WCDB_CT_message_content AS ct
      FROM "${table}" WHERE create_time >= ? AND local_type = 1 ORDER BY sort_seq ASC
    `).all(SINCE);
  } catch (e) { continue; }

  for (const r of rows) {
    const { body } = splitSender(maybeUnzstd(r.message_content, r.ct));
    if (!body || body.length < 4) continue;
    const text = body.replace(/\r/g, '').split('\n').map(l => l.trim()).filter(Boolean).join(' ');
    if (!text || text.startsWith('<')) continue;
    scanned++;

    const lower = text.toLowerCase();
    /* 两种统计口径：
     *   scope 型（如「学习与成长」）按会话来源整群纳入——群里聊的是具体工具和
     *     案例，很少出现主题名本身，靠关键词只能抓到零星几条。
     *     scope 可写 "tier:learn"（整个档位）或 "gid"（某一类来源）。
     *   其余按话题关键词，全库统计，跨群也能捞到。 */
    for (const t of TOPICS) {
      let hit;
      if (t.scope && t.scope.startsWith('tier:')) hit = rv && rv.tier === t.scope.slice(5);
      else if (t.scope) hit = rv && rv.gid === t.scope;
      else hit = t._m.some(fn => fn(lower));
      if (!hit) continue;
      const s = stats[t.id];
      s.total++;
      const cur = s.sessions.get(session) || { c: 0, last: 0 };
      cur.c++; cur.last = Math.max(cur.last, r.create_time);
      s.sessions.set(session, cur);
      s.recent.push({
        ts: r.create_time,
        who: (id2name.get(r.real_sender_id) === ME) ? '我' : nameOf(id2name.get(r.real_sender_id) || ''),
        room: session,
        text: text.slice(0, 160),
      });
    }
  }
}
db.close();

/* ---- 生成主题页 ---- */
const outDir = path.join(vaultDir, '03_主题');
fs.mkdirSync(outDir, { recursive: true });
const overview = [];

for (const t of TOPICS) {
  const s = stats[t.id];
  const topSessions = [...s.sessions.entries()].sort((a, b) => b[1].c - a[1].c).slice(0, 20);
  const recent = s.recent.sort((a, b) => b.ts - a.ts).slice(0, 25);

  const lines = [
    '---',
    `类型: 主题`,
    `主题: ${JSON.stringify(t.name)}`,
    ...(t.keywords ? [`关键词: [${t.keywords.map(k => JSON.stringify(k)).join(', ')}]`] : []),
    `命中: ${s.total}`,
    `tags: [微信/主题]`,
    '---',
    '',
    `# ${t.name}`,
    '',
    t.desc ? `> ${t.desc}` : '',
    `> 近 ${DAYS} 天命中 **${s.total}** 条，涉及 **${s.sessions.size}** 个会话`,
    `> 统计方式：${t.scope ? '按来源会话（整群纳入）' : '按话题关键词（全库）'}；已排除 ${skipped} 个生活/通知类会话`,
    '',
    '## 相关会话',
    '',
  ].filter(l => l !== undefined);

  if (!topSessions.length) lines.push('_（无命中）_', '');
  else {
    for (const [user, v] of topSessions) {
      lines.push(`- ${sessionLabel(user)} — ${v.c} 条，最近 ${fmt(v.last)}`);
    }
    lines.push('');
  }

  lines.push('## 最近提到', '');
  if (!recent.length) lines.push('_（无）_');
  else {
    for (const r of recent) {
      lines.push(`- \`${fmt(r.ts)}\` **${r.who}** 在 ${sessionLabel(r.room)}：${r.text}`);
    }
  }
  lines.push('');

  fs.writeFileSync(path.join(outDir, `${t.id}.md`), lines.join('\n'));
  overview.push([t.name, t.id, s.total, s.sessions.size]);
}

/* 总览页 */
overview.sort((a, b) => b[2] - a[2]);
const ov = [
  '---',
  '类型: 主题',
  'tags: [微信/主题]',
  '---',
  '',
  '# 主题总览',
  '',
  `> 自动生成，数据窗口 ${DAYS} 天。关键词在 \`~/WeChatData/state/topics.json\` 里改，这里只做展示。`,
  '',
  '| 主题 | 命中 | 会话数 |',
  '|---|---|---|',
  ...overview.map(([name, id, c, n]) => `| [[${id}\\|${name}]] | ${c} | ${n} |`),
  '',
];
fs.writeFileSync(path.join(outDir, '主题总览.md'), ov.join('\n'));

/* 主题改名或合并后，旧页面要清掉，否则会留下一个不再更新的僵尸页 */
const keep = new Set(TOPICS.map(t => `${t.id}.md`));
keep.add('主题总览.md');
for (const f of fs.readdirSync(outDir)) {
  if (f.endsWith('.md') && !keep.has(f)) fs.unlinkSync(path.join(outDir, f));
}

console.log(`主题聚合完成：扫描 ${scanned} 条文本消息`);
for (const [name, id, c, n] of overview) console.log(`  ${String(c).padStart(5)} 条 / ${String(n).padStart(3)} 会话  ${name}`);

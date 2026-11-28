#!/usr/bin/env node
/*
 * export_jsonl.js - 把解密后的微信库导成一行一条的 JSONL。
 *
 * 这是第一环的「机器可读」出口：Markdown 给人看，JSONL 给程序看。
 * 任何工具都能读它——喂给大模型、导进 Notion、写 SQL、做检索，都不需要
 * 再理解微信的表结构。
 *
 * 每条记录：
 *   {"ts":1764300000,"time":"2026-11-28 13:00","session":"某某群",
 *    "session_id":"123@chatroom","kind":"群聊","who":"张三","who_id":"wxid_xxx",
 *    "type":"文本","text":"..."}
 *
 * Usage:
 *   node bin/export_jsonl.js <outFile> <db> [db2 ...]
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const Database = require('better-sqlite3-multiple-ciphers');

const CFG = require('./config');
const { isCredential } = require('./redact');

const args = process.argv.slice(2);
const outFile = args[0];
const dbPaths = args.slice(1);
if (!outFile || !dbPaths.length) {
  console.error('usage: export_jsonl.js <outFile> <db> [db2 ...]');
  process.exit(2);
}

let nameMap = {};
try { nameMap = JSON.parse(fs.readFileSync(CFG.NAME_MAP, 'utf8')); } catch (e) {}

const TYPE = {
  1: '文本', 3: '图片', 34: '语音', 42: '名片', 43: '视频', 47: '表情',
  48: '位置', 49: '链接/文件', 50: '通话', 10000: '系统', 10002: '系统',
};

function fmtTime(ts) {
  if (!ts) return '';
  const d = new Date(ts * 1000);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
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
  if (!s) return { sender: '', body: '' };
  const i = s.indexOf(':\n');
  if (i > 0 && i < 80) return { sender: s.slice(0, i), body: s.slice(i + 2) };
  return { sender: '', body: s };
}

function displayName(u) {
  if (!u) return '';
  const base = u.replace(/@app$/, '');
  const m = nameMap[u] || nameMap[base];
  return (m && m.n) ? m.n : base;
}

/* 会话黑名单 + 通知噪声规则，与 build_index / export_messages 同源 */
const SKIP = (() => {
  try {
    const j = JSON.parse(require('fs').readFileSync(CFG.SKIP, 'utf8'));
    return {
      ids: (j.ids || []).filter(Boolean),
      names: (j.names || []).filter(Boolean),
      noise: (j.noise && typeof j.noise === 'object') ? j.noise : {},
    };
  } catch (e) { return { ids: [], names: [], noise: {} }; }
})();
const isSkipped = (u, name) =>
  SKIP.ids.some(p => u === p || u.startsWith(p)) || SKIP.names.includes(name);
function noiseTagsOf(u) {
  for (const k of Object.keys(SKIP.noise)) {
    if (u === k || u.startsWith(k)) return SKIP.noise[k];
  }
  return null;
}
const isNoiseText = (tags, text) => {
  if (!tags || !tags.length) return false;
  const m = /^\s*\[([^\]]{1,30})\]/.exec(text);
  return !!(m && tags.includes(m[1]));
};

fs.mkdirSync(path.dirname(outFile), { recursive: true });
const fd = fs.openSync(outFile, 'w');
let buf = [];
function flush() {
  if (!buf.length) return;
  fs.writeSync(fd, buf.join('\n') + '\n');
  buf = [];
}

/* 不做去重：微信按时间分库，一条消息只存在于一片里。
 * 之前用「会话+时间+发送者+文本前 40 字」当键去重，结果把同一秒内
 * 内容相同的真实消息（系统提示、群里齐刷的表情）当成重复丢掉了。
 * 宁可留重复，也不能悄悄少数据。 */
let total = 0, redacted = 0, skipSessions = 0, noiseDropped = 0;
const stats = [];

for (const dbPath of dbPaths) {
  if (!fs.existsSync(dbPath)) { console.warn(`⚠️  跳过不存在的库 ${dbPath}`); continue; }
  const db = new Database(dbPath, { readonly: true });
  const shard = path.basename(dbPath);

  /* rowid -> username，用来把 real_sender_id 还原成 wxid */
  const id2name = new Map();
  try {
    for (const r of db.prepare('SELECT rowid AS id, user_name FROM Name2Id').all()) {
      id2name.set(r.id, r.user_name);
    }
  } catch (e) {}

  const sessions = db.prepare('SELECT user_name FROM Name2Id WHERE is_session = 1').all();
  const have = new Set(
    db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'Msg_%'")
      .all().map(r => r.name)
  );

  let shardCount = 0;
  for (const s of sessions) {
    const table = 'Msg_' + crypto.createHash('md5').update(s.user_name).digest('hex');
    if (!have.has(table)) continue;
    if (isSkipped(s.user_name, displayName(s.user_name))) { skipSessions++; continue; }

    const isRoom = s.user_name.endsWith('@chatroom');
    const kind = isRoom ? '群聊'
      : s.user_name.endsWith('@openim') ? '企业微信'
      : (/@app$/.test(s.user_name) || /^gh_/.test(s.user_name)) ? '公众号'
      : s.user_name === (CFG.SELF || '\u0000') ? '自己'
      : '私聊';
    const sessionName = displayName(s.user_name);

    let rows;
    try {
      rows = db.prepare(`SELECT create_time, local_type, message_content, real_sender_id,
                                WCDB_CT_message_content AS ct
                         FROM "${table}" ORDER BY create_time ASC`).all();
    } catch (e) { continue; }

    for (const r of rows) {
      const raw = maybeUnzstd(r.message_content, r.ct);
      const { sender, body } = splitSender(raw);
      let text = body.replace(/\r/g, '').split('\n').map(l => l.trim()).filter(Boolean).join(' ');
      if (text.startsWith('<')) {
        /* 公众号用 <title><![CDATA[…]]></title>，分享链接用 <title>…</title>，
         * 老式用 title="…"。只认后两种会让公众号消息全部变成空串。 */
        const pick = (tag) => {
          const cd = text.match(new RegExp('<' + tag + '>\\s*<!\\[CDATA\\[([\\s\\S]{1,200}?)\\]\\]>', 'i'));
          if (cd) return cd[1].replace(/\s+/g, ' ').trim();
          const pl = text.match(new RegExp('<' + tag + '>([^<]{1,200}?)</' + tag + '>', 'i'));
          if (pl) return pl[1].replace(/\s+/g, ' ').trim();
          const at = text.match(new RegExp(tag + '\\s*=\\s*"([^"]{1,200})"', 'i'));
          return at ? at[1].replace(/\s+/g, ' ').trim() : '';
        };
        const strip = s2 => s2.replace(/<!\[CDATA\[/g, '').replace(/\]\]>/g, '')
          .replace(/<[^>]{0,200}>/g, ' ').replace(/\s+/g, ' ').trim();
        const tt = strip(pick('title'));
        const dd = strip(pick('des'));
        text = [tt, /[^\d\s]/.test(dd) ? dd : ''].filter(Boolean).join(' ');
      }
      if (isCredential(text)) { redacted++; continue; }
      if (isNoiseText(noiseTagsOf(s.user_name), text)) { noiseDropped++; continue; }

      const whoId = r.real_sender_id ? (id2name.get(r.real_sender_id) || '') : '';
      const who = sender ? (isRoom ? displayName(sender) : sender)
                : (whoId ? displayName(whoId) : '我');

      buf.push(JSON.stringify({
        ts: r.create_time,
        time: fmtTime(r.create_time),
        session: sessionName,
        session_id: s.user_name,
        kind,
        who,
        who_id: whoId || sender || '',
        type: TYPE[r.local_type & 0xFFFFFFFF] || `类型${r.local_type & 0xFFFFFFFF}`,
        text: text.slice(0, 4000),
      }));
      total++;
      if (buf.length >= 2000) flush();
    }
    shardCount++;
  }
  flush();
  stats.push({ shard, sessions: shardCount });
  db.close();
}

fs.closeSync(fd);
console.log(`JSONL 导出 ${total} 条 -> ${outFile}`);
if (redacted) console.log(`  拦截凭证类消息 ${redacted} 条`);
if (skipSessions) console.log(`  跳过黑名单会话 ${skipSessions} 个（见 state/skip_sessions.json）`);
if (noiseDropped) console.log(`  过滤通知类消息 ${noiseDropped} 条`);
for (const s of stats) console.log(`  ${s.shard}  ${s.sessions} 个会话`);

#!/usr/bin/env node
/*
 * build_index.js - 把解密库里的消息压成一张可秒级检索的本地索引。
 *
 * 为什么不直接搜明文库：
 *   1. 消息体有一部分是 zstd 压缩的，每查一次都要解一遍，慢到没法用；
 *   2. 发送者存的是 real_sender_id（数字），每次都要 Join 一次 Name2Id；
 *   3. 那个库每 5 分钟被微信重写，不能在上面建索引。
 * 所以单独做一份 ~/WeChatData/index/search.db，纯本地，不上云。
 *
 * 多分库：微信 4.x 把消息按「年」切成 message_0..message_8，
 *   0 = 当前年，8 = 最老（2018）。这里把所有 message_N.plain.db 全部扫进来，
 *   同一会话跨年的消息会合并成一条时间线。
 *
 * 用 LIKE 而不是 FTS5：中文两字词（氨糖、鱼油）在 trigram 分词器下查不到，
 * 而几十万行的 LIKE 全扫实测只要百毫秒级，够用，也不会有分词歧义。
 *
 * Usage:
 *   node bin/build_index.js            增量（只补新消息）
 *   node bin/build_index.js --rebuild  全量重建
 */
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const zlib = require('zlib');
const Database = require('better-sqlite3-multiple-ciphers');

const CFG = require('./config');
const { isCredential } = require('./redact');

const PLAIN_DIR = CFG.PLAIN;
const IDX_DIR = path.join(CFG.DATA, 'index');
const IDX_DB = path.join(IDX_DIR, 'search.db');
const REBUILD = process.argv.includes('--rebuild');

/* 所有解密后的分库：message_N（私聊+群聊正文）+ biz_message_N（公众号/服务号）。
 * 微信把这两类分开存，但结构和表名规则完全一致，所以同一个循环就能扫。
 * biz 排在最后，让"最近一年聊天"先进索引。 */
function listPlainDbs() {
  try {
    const all = fs.readdirSync(PLAIN_DIR);
    const msgs = all.filter(f => /^message_\d+\.plain\.db$/.test(f))
      .sort((a, b) => parseInt(a.match(/\d+/)[0], 10) - parseInt(b.match(/\d+/)[0], 10));
    const biz = all.filter(f => /^biz_message_\d+\.plain\.db$/.test(f))
      .sort((a, b) => parseInt(a.match(/\d+/)[0], 10) - parseInt(b.match(/\d+/)[0], 10));
    return [...msgs, ...biz].map(f => path.join(PLAIN_DIR, f));
  } catch (e) { return []; }
}

function readJson(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return fallback; }
}

const nameMap = readJson(CFG.NAME_MAP, {});
const resolved = readJson(CFG.RESOLVED, {});
const manifest = readJson(CFG.MANIFEST, {});

/* 会话黑名单 + 通知噪声规则。ids 按前缀匹配（改昵称也不失效），
 * names 按显示名精确匹配兜底；noise 按正文首标签丢弃，用于好坏混装的通道。 */
const SKIP = (() => {
  const j = readJson(CFG.SKIP, null) || {};
  return {
    ids: (j.ids || []).filter(Boolean),
    names: (j.names || []).filter(Boolean),
    noise: (j.noise && typeof j.noise === 'object') ? j.noise : {},
  };
})();
const isSkipped = (u, name) =>
  SKIP.ids.some(p => u === p || u.startsWith(p)) || SKIP.names.includes(name);

function noiseTagsOf(u) {
  for (const k of Object.keys(SKIP.noise)) {
    if (u === k || u.startsWith(k)) return SKIP.noise[k];
  }
  return null;
}
const TAG_RE = /^\s*\[([^\]]{1,30})\]/;
function isNoiseBody(tags, text) {
  if (!tags || !tags.length) return false;
  const m = TAG_RE.exec(text);
  return !!(m && tags.includes(m[1]));
}

function displayName(u) {
  if (!u) return '';
  /* 公众号在 biz 库里带 @app 后缀（gh_xxx@app），name_map 里是裸 gh_xxx，
   * 不去后缀就全部退化成原值，等于没名字。 */
  const base = u.replace(/@app$/, '');
  const m = nameMap[u] || nameMap[base];
  return (m && m.n) ? m.n : base;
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

/* XML 消息（链接、小程序、位置、公众号）正文是原始 XML，抽 title/des 当摘要 */
function cleanBody(body) {
  let text = body.replace(/\r/g, '').split('\n').map(l => l.trim()).filter(Boolean).join(' ');
  if (text.startsWith('<')) {
    /* 微信的 XML 消息分三种写法，都要认：
     *   公众号/服务号  <title><![CDATA[标题]]></title><des><![CDATA[摘要]]></des>
     *   分享链接       <title>纯文本</title>
     *   老式属性式     title="纯文本"
     * 只认后两种会漏掉全部公众号消息（实测 15 万条里 99.9% 被判空）。 */
    const cdata = tag => {
      const m = text.match(new RegExp('<' + tag + '>\\s*<!\\[CDATA\\[([\\s\\S]{1,300}?)\\]\\]>', 'i'));
      return m ? m[1].replace(/\s+/g, ' ').trim() : '';
    };
    const plainTag = tag => {
      const m = text.match(new RegExp('<' + tag + '>([^<]{1,300}?)</' + tag + '>', 'i'));
      return m ? m[1].replace(/\s+/g, ' ').trim() : '';
    };
    const attr = tag => {
      const m = text.match(new RegExp(tag + '\\s*=\\s*"([^"]{1,300})"', 'i'));
      return m ? m[1].replace(/\s+/g, ' ').trim() : '';
    };
    /* 取出来的内容还可能夹着 CDATA 收尾符和后续标签，
     * 例如 <des>xxx]]></des><action>…，必须剥干净，否则搜出来全是噪声。 */
    const cleanup = s => s
      .replace(/<!\[CDATA\[/g, '').replace(/\]\]>/g, '')
      .replace(/<[^>]{0,200}>/g, ' ')
      .replace(/\s+/g, ' ').trim();
    const title = cleanup(cdata('title') || plainTag('title') || attr('title'));
    /* des 常被解析成 <type>5</type><flag>1</flag> 这类残渣，剥标签后只剩 "5 1"，
     * 纯数字的一律丢掉，避免污染搜索片段。 */
    const desRaw = cleanup(cdata('des') || plainTag('des') || attr('des'));
    const des = /[^\d\s]/.test(desRaw) ? desRaw : '';
    if (title) text = '[' + title + ']' + (des ? ' ' + des : '');
    else text = des;
  }
  return text.slice(0, 1200);
}

function fmtTime(ts) {
  if (!ts) return '';
  const d = new Date(ts * 1000);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

const PLAIN_FILES = listPlainDbs();
if (!PLAIN_FILES.length) {
  console.error('找不到 ' + path.join(PLAIN_DIR, 'message_0.plain.db') + '，先跑 bin/sync.js 解密');
  process.exit(1);
}
fs.mkdirSync(IDX_DIR, { recursive: true });

/* schema 自动迁移：messages 缺 sender_id 列时（供人物视图按人聚合），
 * 新列永远是空的，等于没加。所以检测到就自动全量重建一次。 */
let NEED_REBUILD = REBUILD;
if (!NEED_REBUILD && fs.existsSync(IDX_DB)) {
  try {
    const probe = new Database(IDX_DB, { readonly: true });
    const cols = probe.prepare('PRAGMA table_info(messages)').all().map(c => c.name);
    /* 旧版进度键是纯表名；多分库后改成「库名|表名」。检测到旧格式必须重建，
     * 否则增量会把已有消息重复插一遍。 */
    let oldProgress = false;
    try {
      const pv = probe.prepare("SELECT v FROM meta WHERE k='progress'").get();
      if (pv) {
        const keys = Object.keys(JSON.parse(pv.v) || {});
        oldProgress = keys.length > 0 && keys.some(k => !k.includes('|'));
      }
    } catch (e) { oldProgress = true; }
    probe.close();
    if (!cols.includes('sender_id')) {
      console.log('索引缺 sender_id 列，自动全量重建（一次即可）');
      NEED_REBUILD = true;
    } else if (oldProgress) {
      console.log('检测到单库时代的进度记录，自动全量重建（多分库合并需要）');
      NEED_REBUILD = true;
    }
  } catch (e) { NEED_REBUILD = true; }
}

if (NEED_REBUILD && fs.existsSync(IDX_DB)) fs.unlinkSync(IDX_DB);
const idx = new Database(IDX_DB);
idx.pragma('journal_mode = WAL');
idx.pragma('synchronous = NORMAL');

idx.exec(`
CREATE TABLE IF NOT EXISTS messages (
  id          INTEGER PRIMARY KEY,
  session_id  TEXT NOT NULL,
  session     TEXT NOT NULL,
  kind        TEXT,
  tier        TEXT,
  is_group    INTEGER,
  ts          INTEGER,
  ts_text     TEXT,
  sender      TEXT,
  sender_id   TEXT,
  body        TEXT,
  src_table   TEXT,
  src_rowid   INTEGER
);
CREATE INDEX IF NOT EXISTS idx_msg_ts   ON messages(ts);
CREATE INDEX IF NOT EXISTS idx_msg_sess ON messages(session_id);
CREATE INDEX IF NOT EXISTS idx_msg_sender ON messages(sender_id);
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
`);

const getMeta = k => {
  const r = idx.prepare('SELECT v FROM meta WHERE k = ?').get(k);
  return r ? r.v : null;
};
const setMeta = (k, v) => idx.prepare('INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, v);

/* 本人 wxid 从数据目录名推导，不写死 —— 别人拿去用得是他自己的 */
const SELF = CFG.SELF || '';

/* 公众号在聊天库里也可能出现裸 gh_ 前缀（不带 @app），一并认 */
const KIND = (u) => u.endsWith('@chatroom') ? '群聊'
  : u.endsWith('@openim') ? '企业微信'
  : (/@app$/.test(u) || /^gh_/.test(u)) ? '公众号'
  : u === SELF ? '自己的文件传输'
  : '私聊';

const insert = idx.prepare(`INSERT INTO messages
  (session_id, session, kind, tier, is_group, ts, ts_text, sender, sender_id, body, src_table, src_rowid)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);

let progress = {};
try { progress = JSON.parse(getMeta('progress') || '{}'); } catch (e) { progress = {}; }

let added = 0, skipped = 0, scanned = 0, skippedSessions = 0;
const t0 = Date.now();
const perDb = [];

for (const dbFile of PLAIN_FILES) {
  const dbBase = path.basename(dbFile, '.plain.db');
  let src;
  try { src = new Database(dbFile, { readonly: true }); }
  catch (e) { console.log(`跳过 ${dbBase}：无法打开`); continue; }

  /* 每个分库有自己独立的 Name2Id（rowid 从 1 开始各自编号），
   * 所以人名映射必须逐库重建，不能跨库复用。 */
  const id2user = new Map();
  let sessions = [], haveTables = new Set();
  try {
    for (const r of src.prepare('SELECT rowid AS id, user_name FROM Name2Id').all()) {
      id2user.set(r.id, r.user_name);
    }
    sessions = src.prepare('SELECT rowid AS id, user_name FROM Name2Id WHERE is_session = 1').all();
    haveTables = new Set(
      src.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'Msg_%'").all().map(r => r.name)
    );
  } catch (e) {
    console.log(`跳过 ${dbBase}：结构异常`);
    src.close();
    continue;
  }

  const senderName = (senderPrefix, realId, isRoom) => {
    if (realId != null) {
      const u = id2user.get(realId);
      if (u) return u === SELF ? '我' : displayName(u);
    }
    if (senderPrefix) return isRoom ? displayName(senderPrefix) : senderPrefix;
    return '我';
  };

  let dbAdded = 0;
  const runAll = idx.transaction(() => {
    for (const s of sessions) {
      const u = s.user_name;
      const table = 'Msg_' + crypto.createHash('md5').update(u).digest('hex');
      if (!haveTables.has(table)) continue;
      /* 黑名单命中就直接跳过整张表：省掉扫描 + 解压 + 入库三份开销 */
      if (isSkipped(u, displayName(u))) { skippedSessions++; continue; }

      const pkey = dbBase + '|' + table;
      const lastRowid = NEED_REBUILD ? 0 : (progress[pkey] || 0);
      let rows;
      try {
        rows = src.prepare(
          `SELECT rowid AS rid, create_time, local_type, message_content, real_sender_id,
                  WCDB_CT_message_content AS ct
           FROM "${table}" WHERE rowid > ? ORDER BY rowid ASC`
        ).all(lastRowid);
      } catch (e) { continue; }
      if (!rows.length) continue;

      const rv = resolved[u];
      const tier = (rv && rv.tier) || '待定';
      const sessName = displayName(u);
      const kind = KIND(u);
      const isRoom = u.endsWith('@chatroom') ? 1 : 0;
      let maxRowid = lastRowid;

      for (const r of rows) {
        scanned++;
        if (r.rid > maxRowid) maxRowid = r.rid;
        const { sender: prefix, body } = splitSender(maybeUnzstd(r.message_content, r.ct));
        const text = cleanBody(body);
        if (!text) { skipped++; continue; }
        if (isCredential(text)) { skipped++; continue; }   // 凭证类不入索引，跟导出规则一致
        if (isNoiseBody(noiseTagsOf(u), text)) { skipped++; continue; }   // 通知类噪声
        const ts = r.create_time || 0;
        insert.run(u, sessName, kind, tier, isRoom, ts, fmtTime(ts),
          senderName(prefix, r.real_sender_id, isRoom),
          r.real_sender_id != null ? (id2user.get(r.real_sender_id) || '') : '',
          text, table, r.rid);
        added++;
        dbAdded++;
      }
      progress[pkey] = maxRowid;
    }
  });
  runAll();
  src.close();
  perDb.push([dbBase, dbAdded]);
}

setMeta('progress', JSON.stringify(progress));
setMeta('built_at', new Date().toISOString());
setMeta('count', String(idx.prepare('SELECT count(*) c FROM messages').get().c));
setMeta('shards', String(PLAIN_FILES.length));

const total = idx.prepare('SELECT count(*) c FROM messages').get().c;
const span = idx.prepare('SELECT min(ts) a, max(ts) b FROM messages').get();
idx.close();

console.log(`索引：新增 ${added} 条，跳过 ${skipped}（空/凭证/通知），扫描 ${scanned} 行，` +
  `耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
if (skippedSessions) console.log(`黑名单：跳过 ${skippedSessions} 个会话（见 state/skip_sessions.json）`);
console.log('分库明细：' + perDb.map(([n, c]) => `${n.replace('message_', 'm')}=${c}`).join('  '));
console.log(`索引总量 ${total} 条，覆盖 ${fmtTime(span.a)} ~ ${fmtTime(span.b)}`);
console.log('位置：' + IDX_DB);

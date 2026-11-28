#!/usr/bin/env node
/*
 * export_messages.js - turn decrypted WeChat databases into Markdown, one file
 * per conversation.
 *
 * WeChat 4.x keeps one table per conversation, named Msg_<md5(username)>, and
 * Name2Id maps rowid -> username. message_content is prefixed with
 * "<sender>:\n" for incoming messages, so the first line is the speaker.
 *
 * 为什么支持多个库：微信把消息按时间切进 message_0..N 分库，同一个会话的
 * 历史可能横跨好几片。只读 message_0 会让人以为「历史消息丢了」。这里把
 * 所有分片里属于同一会话的行合并后按时间排序，再写成一个文件。
 *
 * Names come from state/name_map.json (see build_name_map.js). Both the file
 * name and the in-body speaker labels use the human name; the raw wxid stays
 * in the frontmatter and in `aliases` so Obsidian search still finds it.
 *
 * Usage:
 *   node bin/export_messages.js <outDir> <limitPerChat> <db> [db2 ...]
 *   limit 传 -1 表示不限条数（全量）
 */
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const zlib = require('zlib');
const Database = require('better-sqlite3-multiple-ciphers');

const args = process.argv.slice(2);
const outDir = args[0];
const limitArg = args[1];
const dbPaths = args.slice(2);
if (!outDir || dbPaths.length === 0) {
  console.error('usage: export_messages.js <outDir> <limitPerChat> <db> [db2 ...]');
  process.exit(2);
}

const LIMIT = limitArg === undefined ? 200 : parseInt(limitArg, 10);
const NO_LIMIT = !(LIMIT > 0);

const CFG = require('./config');
const { isCredential } = require('./redact');

/* 会话黑名单 + 通知噪声规则，与 build_index.js 同源：
 * 索引里不出现的，vault 里也不该出现，否则两边对不上。 */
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
const MAP_PATH = CFG.NAME_MAP;
let nameMap = {};
try { nameMap = JSON.parse(fs.readFileSync(MAP_PATH, 'utf8')); }
catch (e) { console.warn('⚠️  未找到 name_map.json，文件名将回退为 wxid'); }

/* local_type -> readable label. WeChat encodes text=1, image=3, voice=34, etc.
 * 10000+ are system/recall notices. */
const TYPE = {
  1: '文本', 3: '图片', 34: '语音', 42: '名片', 43: '视频', 47: '表情',
  48: '位置', 49: '链接/文件', 50: '通话', 10000: '系统', 10002: '系统',
};

function fmtTime(ts) {
  if (!ts) return '';
  const d = new Date(ts * 1000);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/* WCDB stores some message bodies zstd-compressed (magic 28 b5 2f fd) and flags
 * it in WCDB_CT_message_content. Without this the text reads as binary garbage. */
function maybeUnzstd(buf, ct) {
  if (!Buffer.isBuffer(buf)) return buf;
  if (!ct) return buf;
  if (buf.length < 4 || buf[0] !== 0x28 || buf[1] !== 0xb5 || buf[2] !== 0x2f || buf[3] !== 0xfd) return buf;
  try {
    return zlib.zstdDecompressSync(buf);
  } catch (e) {
    return buf;
  }
}

/* columns come back as either TEXT or Buffer depending on how WCDB stored them */
function toStr(v) {
  if (v == null) return '';
  if (Buffer.isBuffer(v)) return v.toString('utf8');
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

/* message_content is "<sender>:\n<body>"; strip the prefix and return both parts */
function splitSender(content) {
  const s = toStr(content);
  if (!s) return { sender: '', body: '' };
  const i = s.indexOf(':\n');
  if (i > 0 && i < 80) return { sender: s.slice(0, i), body: s.slice(i + 2) };
  return { sender: '', body: s };
}

/* resolve a wxid / chatroom id to a human name, falling back to the raw id */
function displayName(username) {
  if (!username) return '';
  /* 公众号在 biz 库里可能带 @app 后缀，name_map 里是裸 id */
  const base = username.replace(/@app$/, '');
  const m = nameMap[username] || nameMap[base];
  return (m && m.n) ? m.n : base;
}

/* make a filesystem-safe filename; emoji and CJK are fine, path separators are not */
function safeName(s) {
  const cleaned = String(s)
    .replace(/[\/\\:*?"<>|\n\r\t]/g, '_')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\.+$/, '')
    .trim();
  return (cleaned || 'unknown').slice(0, 60);
}

fs.mkdirSync(outDir, { recursive: true });

/* ---------- 打开所有分库，汇总会话清单 ---------- */
const dbs = [];
for (const p of dbPaths) {
  if (!fs.existsSync(p)) { console.warn(`⚠️  跳过不存在的库 ${p}`); continue; }
  try {
    const d = new Database(p, { readonly: true });
    d.__path = p;
    d.__shard = path.basename(p);
    dbs.push(d);
  } catch (e) {
    console.warn(`⚠️  打不开 ${p}: ${e.message}`);
  }
}
if (!dbs.length) { console.error('✗ 没有可读的数据库'); process.exit(1); }

/* user_name -> { kind, tables: [{db, table}] } */
const sessions = new Map();
for (const db of dbs) {
  let rows = [];
  try {
    rows = db.prepare('SELECT rowid AS id, user_name FROM Name2Id WHERE is_session = 1').all();
  } catch (e) { continue; }
  const have = new Set(
    db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'Msg_%'")
      .all().map(r => r.name)
  );
  for (const s of rows) {
    const table = 'Msg_' + crypto.createHash('md5').update(s.user_name).digest('hex');
    if (!have.has(table)) continue;
    let entry = sessions.get(s.user_name);
    if (!entry) { entry = { tables: [] }; sessions.set(s.user_name, entry); }
    entry.tables.push({ db, table });
  }
}

let written = 0, totalMsgs = 0, unchanged = 0, redacted = 0, noiseDropped = 0;
const summary = [];
const usedNames = new Map();   // dedupe file names, case-insensitively (macOS APFS)
const manifest = {};           // username -> 实际文件名，供人物索引反查
const skippedUsers = [];       // 命中黑名单的会话：其旧 md 要清掉，否则留在磁盘上

for (const [userName, entry] of sessions) {
  if (isSkipped(userName, displayName(userName))) { skippedUsers.push(userName); continue; }
  /* 把每个分片里属于这个会话的行都取出来，合并后按时间排 */
  let rows = [];
  for (const { db, table } of entry.tables) {
    let part;
    try {
      part = db.prepare(`SELECT rowid AS rid, create_time, local_type, message_content,
                                real_sender_id, WCDB_CT_message_content AS ct
                         FROM "${table}"`).all();
    } catch (e) { continue; }
    for (const r of part) { r.__db = db.__shard; rows.push(r); }
  }
  if (!rows.length) continue;

  rows.sort((a, b) => (a.create_time - b.create_time) || String(a.__db).localeCompare(String(b.__db)) || (a.rid - b.rid));
  if (!NO_LIMIT) rows = rows.slice(-LIMIT);

  const title = displayName(userName);
  const isRoom = userName.endsWith('@chatroom');
  const kind = isRoom ? '群聊'
    : userName.endsWith('@openim') ? '企业微信'
    : (/@app$/.test(userName) || /^gh_/.test(userName)) ? '公众号'
    : userName === (CFG.SELF || '\u0000') ? '自己'
    : '私聊';
  const shards = [...new Set(entry.tables.map(t => t.db.__shard))].length;

  const lines = [
    '---',
    `会话: ${JSON.stringify(title)}`,
    `会话ID: ${userName}`,
    `类型: ${kind}`,
    `消息数: ${rows.length}`,
    `更新时间: ${fmtTime(rows[rows.length - 1].create_time)}`,
    `aliases: [${JSON.stringify(userName)}]`,
    `tags: [微信/会话, 微信/${kind}]`,
    '---',
    '',
    `# ${title}`,
    '',
    `> ${kind}｜\`${userName}\`｜共 ${rows.length} 条` + (shards > 1 ? `｜跨 ${shards} 个分库` : ''),
    '',
  ];

  for (const r of rows) {
    const raw = maybeUnzstd(r.message_content, r.ct);
    const { sender, body } = splitSender(raw);
    const t = fmtTime(r.create_time);
    const lt = r.local_type & 0xFFFFFFFF;          // high bits carry sub-type
    const label = TYPE[lt] || `类型${lt}`;
    /* group senders arrive as wxid; show the nickname instead */
    const who = sender ? (isRoom ? displayName(sender) : sender) : '我';
    // keep empty bodies visible but short
    let text = body.replace(/\r/g, '').split('\n').map(l => l.trim()).filter(Boolean).join(' ').slice(0, 500);
    // app/emoji/link messages carry raw XML; pull out a human title instead
    if (text.startsWith('<')) {
      /* 三种写法都要认：<title><![CDATA[…]]></title>（公众号）、<title>纯文本</title>、
       * title="属性式"。只认后两种会让公众号消息全部变成空行。 */
      const pick = (tag) => {
        const cd = text.match(new RegExp('<' + tag + '>\\s*<!\\[CDATA\\[([\\s\\S]{1,200}?)\\]\\]>', 'i'));
        if (cd) return cd[1].replace(/\s+/g, ' ').trim();
        const pl = text.match(new RegExp('<' + tag + '>([^<]{1,200}?)</' + tag + '>', 'i'));
        if (pl) return pl[1].replace(/\s+/g, ' ').trim();
        const at = text.match(new RegExp(tag + '\\s*=\\s*"([^"]{1,200})"', 'i'));
        return at ? at[1].replace(/\s+/g, ' ').trim() : '';
      };
      const strip = s => s.replace(/<!\[CDATA\[/g, '').replace(/\]\]>/g, '')
        .replace(/<[^>]{0,200}>/g, ' ').replace(/\s+/g, ' ').trim();
      const tt = strip(pick('title'));
      const dd = strip(pick('des'));
      text = [tt, /[^\d\s]/.test(dd) ? dd : ''].filter(Boolean).join(' ');
    }
    if (isNoiseText(noiseTagsOf(userName), text)) {
      noiseDropped++;
    } else if (!text) {
      lines.push(`- \`${t}\` **${who}** _[${label}]_`);
    } else if (isCredential(text)) {
      /* 凭证类整条丢弃：密码、验证码、证件号、卡号、API key。
       * 不写进本地 md，也就没有"事后误同步"的机会。日志只记条数，不记内容。 */
      redacted++;
    } else {
      lines.push(`- \`${t}\` **${who}** _[${label}]_ ${text}`);
    }
  }

  /* stable, collision-free file name: "昵称.md", then "昵称-2.md", ... */
  let base = safeName(title);
  const key = base.toLowerCase();
  const seen = usedNames.get(key) || 0;
  usedNames.set(key, seen + 1);
  if (seen > 0) base = `${base}-${seen + 1}`;

  const file = path.join(outDir, base + '.md');
  const content = lines.join('\n');
  /* 内容没变就不落盘：否则定时同步会不停重写几百个文件，
   * iCloud 反复上传、Obsidian 反复重载，纯属自找麻烦。 */
  let same = false;
  try {
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === content) same = true;
  } catch (e) { /* 读不了就重写 */ }
  if (!same) fs.writeFileSync(file, content);
  else unchanged++;

  written++;
  totalMsgs += rows.length;
  manifest[userName] = base + '.md';
  summary.push([title, rows.length]);
}

/* 黑名单里的会话如果之前导出过，把旧文件删掉。
 * 不删的话索引/清单对不上，用户会看到「已经屏蔽了但文件还在」。 */
let removed = 0;
if (skippedUsers.length) {
  /* 先按上一版 manifest 直接删（最省事） */
  let prev = {};
  try { prev = JSON.parse(fs.readFileSync(CFG.MANIFEST, 'utf8')); } catch (e) {}
  const done = new Set();
  for (const u of skippedUsers) {
    const fn = prev[u];
    if (!fn) continue;
    const fp = path.join(outDir, fn);
    if (path.dirname(path.resolve(fp)) !== path.resolve(outDir)) continue;
    try { fs.unlinkSync(fp); removed++; done.add(u); } catch (e) {}
  }
  /* manifest 里没有的（上一版就被漏掉的），扫 frontmatter 认。
   * 只读每个文件头 400 字节，几千个文件也很快，不会把大文件整个读进来。 */
  const rest = skippedUsers.filter(u => !done.has(u));
  if (rest.length) {
    const want = new Set(rest);
    let files = [];
    try { files = fs.readdirSync(outDir).filter(f => f.endsWith('.md')); } catch (e) {}
    for (const f of files) {
      const fp = path.join(outDir, f);
      let head = '';
      try {
        const fd = fs.openSync(fp, 'r');
        const b = Buffer.alloc(400);
        const n = fs.readSync(fd, b, 0, 400, 0);
        fs.closeSync(fd);
        head = b.slice(0, n).toString('utf8');
      } catch (e) { continue; }
      const m = /会话ID:\s*(\S+)/.exec(head);
      if (m && want.has(m[1])) {
        try { fs.unlinkSync(fp); removed++; } catch (e) {}
      }
    }
  }
}

/* 会话文件名映射，人物/主题索引靠它把 wxid 链到对应笔记 */
try {
  fs.mkdirSync(path.dirname(CFG.MANIFEST), { recursive: true });
  fs.writeFileSync(CFG.MANIFEST, JSON.stringify(manifest));
} catch (e) {
  console.warn('⚠️  manifest 写入失败: ' + e.message);
}

console.log(`导出会话 ${written} 个，消息 ${totalMsgs} 条 -> ${outDir}（${dbs.length} 个分库）`);
if (unchanged) console.log(`  其中 ${unchanged} 个无变化已跳过写入`);
if (redacted) console.log(`  拦截凭证类消息 ${redacted} 条（未写入任何文件）`);
if (noiseDropped) console.log(`  过滤通知类消息 ${noiseDropped} 条（skip_sessions.json 的 noise 规则）`);
if (removed) console.log(`  清理黑名单会话的旧文件 ${removed} 个`);
for (const [n, c] of summary.sort((a, b) => b[1] - a[1]).slice(0, 10)) {
  console.log(`  ${String(c).padStart(6)}  ${n}`);
}
for (const d of dbs) { try { d.close(); } catch (e) {} }

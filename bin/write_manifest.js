#!/usr/bin/env node
/*
 * write_manifest.js - 给「第一环」的产物写一份清单。
 *
 * 用户拿到一堆文件之后，第一个问题是「这些是什么、全不全」。清单就是答案：
 * 每个分库解出来多少条、时间范围到哪、缺了哪个分库。缺分库时不要静默——
 * 那正是「我的历史消息呢」的来源。
 *
 * 输出：~/WeChatData/export/manifest.json
 *
 * Usage: node bin/write_manifest.js
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3-multiple-ciphers');
const CFG = require('./config');

/* 黑名单：清单统计要跟实际导出对得上，否则「清单 50 万条、JSONL 37 万条」会让人怀疑丢数据 */
const SKIP = (() => {
  try {
    const j = JSON.parse(fs.readFileSync(CFG.SKIP, 'utf8'));
    return { ids: (j.ids || []).filter(Boolean), names: (j.names || []).filter(Boolean) };
  } catch (e) { return { ids: [], names: [] }; }
})();
let nameMap = {};
try { nameMap = JSON.parse(fs.readFileSync(CFG.NAME_MAP, 'utf8')); } catch (e) {}
const dispName = u => {
  const base = String(u || '').replace(/@app$/, '');
  return (nameMap[u] && nameMap[u].n) || (nameMap[base] && nameMap[base].n) || base;
};
const isSkipped = (u, name) =>
  SKIP.ids.some(x => u === x || u.startsWith(x)) || SKIP.names.includes(name);

const EXPORT = CFG.EXPORT;
fs.mkdirSync(EXPORT, { recursive: true });

/* 找出 state/plain 下所有已解密的消息分库 */
const plainDir = CFG.PLAIN;
const shardFiles = fs.existsSync(plainDir)
  ? fs.readdirSync(plainDir).filter(f => /^(?:biz_)?message_\d+\.plain\.db$/.test(f))
  : [];
shardFiles.sort((a, b) => {
  const n = f => parseInt(f.match(/\d+/)[0], 10);
  return n(a) - n(b);
});

const fmt = ts => ts ? new Date(ts * 1000).toISOString().slice(0, 16).replace('T', ' ') : '';

const shards = [];
let totalMsgs = 0, minTs = Infinity, maxTs = 0;
const allSessions = new Set();

for (const f of shardFiles) {
  const p = path.join(plainDir, f);
  let rows = [];
  try {
    const db = new Database(p, { readonly: true });
    rows = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'Msg_%'"
    ).all().map(r => r.name);
    /* 把黑名单会话对应的表从统计里剔掉 */
    let sess = [];
    try {
      sess = db.prepare('SELECT user_name FROM Name2Id').all().map(r => r.user_name);
    } catch (e) {}
    const dropT = new Set();
    for (const u of sess) {
      if (isSkipped(u, dispName(u))) {
        dropT.add('Msg_' + crypto.createHash('md5').update(u).digest('hex'));
      }
    }
    if (dropT.size) rows = rows.filter(t => !dropT.has(t));
    let count = 0, a = Infinity, b = 0;
    for (const t of rows) {
      const r = db.prepare(`SELECT count(*) c, min(create_time) a, max(create_time) b FROM "${t}"`).get();
      count += r.c || 0;
      if (r.a) a = Math.min(a, r.a);
      if (r.b) b = Math.max(b, r.b);
    }
    db.close();
    shards.push({ shard: f, sessions: rows.length, messages: count, from: fmt(a), to: fmt(b) });
    totalMsgs += count;
    allSessions.add(f);
    if (a < minTs) minTs = a;
    if (b > maxTs) maxTs = b;
  } catch (e) {
    shards.push({ shard: f, error: e.message });
  }
}

/* 覆盖缺口：微信里实际存在的消息分库，减去已经解出来的。
 * 这是清单最重要的一栏——用户就是靠它判断「历史全不全」。
 * 只统计「有密钥但没解开」会漏掉最常见的情况：老分库压根没抓到密钥。 */
const missing = [];
const canCheck = !!CFG.DB_STORAGE && fs.existsSync(path.join(CFG.DB_STORAGE, 'message'));
try {
  if (!canCheck) throw new Error('skip');
  let keys = {};
  try { keys = JSON.parse(fs.readFileSync(CFG.DBKEYS, 'utf8')); } catch (e) {}

  const onDisk = fs.existsSync(path.join(CFG.DB_STORAGE, 'message'))
    ? fs.readdirSync(path.join(CFG.DB_STORAGE, 'message'))
        .filter(f => /^(?:biz_)?message_\d+\.db$/.test(f))
        .sort((a, b) => parseInt(a.match(/\d+/)[0], 10) - parseInt(b.match(/\d+/)[0], 10))
    : [];
  const decoded = new Set(shardFiles.map(f => f.replace(/\.plain\.db$/, '.db')));

  for (const f of onDisk) {
    if (decoded.has(f)) continue;
    const keyed = !!keys['message/' + f];
    missing.push({ shard: f, reason: keyed ? 'key_but_undecrypted' : 'no_key' });
  }
} catch (e) {}

const mdCount = fs.existsSync(CFG.SESSIONS)
  ? fs.readdirSync(CFG.SESSIONS).filter(f => f.endsWith('.md')).length
  : 0;

const manifest = {
  generated_at: fmt(Date.now() / 1000),
  tool: 'wechat-memory-kit',
  stage: 'L1-extract',
  totals: {
    sessions: mdCount,
    messages: totalMsgs,
    from: fmt(minTs === Infinity ? 0 : minTs),
    to: fmt(maxTs),
    shards: shards.length,
  },
  shards,
  missing_shards: missing,
  /* false = 没找到微信数据目录，无法核对「历史全不全」，不代表真的全了 */
  coverage_checked: canCheck,
  outputs: {
    markdown: CFG.SESSIONS,
    jsonl: path.join(EXPORT, 'messages.jsonl'),
    sqlite: CFG.PLAIN,
  },
};

const out = path.join(EXPORT, 'manifest.json');
fs.writeFileSync(out, JSON.stringify(manifest, null, 2));

console.log(`清单 -> ${out}`);
console.log(`  分库 ${shards.length} 个，会话 ${mdCount} 个，消息 ${totalMsgs} 条`);
if (totalMsgs) console.log(`  时间范围 ${manifest.totals.from} ~ ${manifest.totals.to}`);
if (!canCheck) {
  console.log('  ⚠️  找不到微信数据目录，无法核对分库完整性');
  console.log('     核对请指定：WECHAT_DB_STORAGE=/路径/db_storage node bin/write_manifest.js');
} else if (missing.length) {
  const noKey = missing.filter(m => m.reason === 'no_key').length;
  console.log(`  ⚠️  ${missing.length} 个消息分库没解开（其中 ${noKey} 个缺密钥），历史不完整`);
  console.log(`     补法：在微信里翻到很早的消息触发加载，再跑 bash bin/setup-keys.sh`);
}

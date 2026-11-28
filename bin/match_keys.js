#!/usr/bin/env node
/*
 * match_keys.js — 从候选密钥池里找出每个库真正的那把。
 *
 *   node bin/match_keys.js                      匹配 + 把新命中的写回 dbkeys.json
 *   node bin/match_keys.js --dry                只报告，不写
 *   node bin/match_keys.js --pool a.log,b.log   额外从抓取日志里取候选
 *
 * 原理：SQLCipher 页头校验。第 1 页 [0:16] 是 salt（不参与加密），
 * [16:4016] 是密文，[4016:4032] 是 IV。用候选 key + 该 IV 解出明文后，
 * 前两字节应为 0x10 0x00（page size 4096 的大端写法），偏移 4 应为 0x50。
 * 拿这个判，比字符串比对可靠得多 —— 密文里没有可比的明文魔数。
 */
const fs = require('fs');
const path = require('path');
const CFG = require('./config');
const KP = require('./keypool');

const KEYS_FILE = CFG.DBKEYS;

const argv = process.argv.slice(2);
const DRY = argv.includes('--dry');
const poolIdx = argv.indexOf('--pool');
const POOL_LOGS = poolIdx > -1 ? argv[poolIdx + 1].split(',') : [];

/* 用某把 key 试解第 1 页，看是否得到合法 SQLite 页头 */
function tryKey(file, keyHex) {
  return KP.tryKey(file, keyHex);
}

/* ---- 候选池：dbkeys.json 里已有的 + 抓取日志里的 ---- */
const pool = new Map();
const known = fs.existsSync(KEYS_FILE) ? JSON.parse(fs.readFileSync(KEYS_FILE, 'utf8')) : {};
for (const rel of Object.keys(known)) pool.set(known[rel], 'dbkeys:' + rel);

for (const log of POOL_LOGS) {
  if (!fs.existsSync(log)) { console.error(`（忽略不存在的日志 ${log}）`); continue; }
  const txt = fs.readFileSync(log, 'utf8');
  for (const m of txt.matchAll(/key=([0-9a-f]{64})/gi)) pool.set(m[1].toLowerCase(), 'log:' + path.basename(log));
}

/* passphrase 派生出来的 key 也进池。4.1.10+ 的版本只给得到 passphrase，
   没有这一批的话池子是空的。 */
const PBKDF = KP.loadPbkdf(POOL_LOGS);
for (const k of KP.expandPbkdf(PBKDF)) {
  if (!pool.has(k)) pool.set(k, 'pbkdf');
}
console.error(`候选密钥 ${pool.size} 把${PBKDF.length ? `（含 ${PBKDF.length} 条 passphrase 记录）` : ''}\n`);

const DB = CFG.DB_STORAGE;
if (!DB) { console.error('找不到微信数据目录'); process.exit(1); }

function walk(dir, base, acc) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, base, acc);
    else if (e.name.endsWith('.db')) acc.push(path.relative(base, p));
  }
  return acc;
}

const all = walk(DB, DB, []).sort();
const updated = {};
let hit = 0, still = 0;

for (const rel of all) {
  if (known[rel] && tryKey(path.join(DB, rel), known[rel])) {
    console.log(`✓ ${rel}  已知密钥有效`);
    continue;
  }
  let matched = null;
  for (const k of pool.keys()) {
    if (tryKey(path.join(DB, rel), k)) { matched = k; break; }
  }
  /* 池子里没有，就拿这个库自己的 salt 现派生（慢，但只在兜底时走） */
  if (!matched && PBKDF.length) {
    const d = KP.deriveForDb(path.join(DB, rel), PBKDF);
    if (d) matched = d;
  }
  if (matched) {
    updated[rel] = matched;
    console.log(`✓ ${rel}  新命中（来源 ${pool.get(matched) || 'pbkdf 派生'}）`);
    hit++;
  } else {
    console.log(`· ${rel}  未命中（需要触发该模块）`);
    still++;
  }
}

if (hit && !DRY) {
  const merged = Object.assign({}, known, updated);
  fs.writeFileSync(KEYS_FILE, JSON.stringify(merged, null, 2));
  fs.chmodSync(KEYS_FILE, 0o600);
  console.log(`\n已写回 ${KEYS_FILE}（新增 ${hit} 把）`);
}
console.log(`\n新命中 ${hit} 个，仍缺 ${still} 个，库总数 ${all.length}`);

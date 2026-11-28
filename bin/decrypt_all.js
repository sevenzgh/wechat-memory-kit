#!/usr/bin/env node
/*
 * decrypt_all.js — 把「已经抓到密钥」的微信库全部解成明文。
 *
 *   node bin/decrypt_all.js            只补解缺失/过期的库
 *   node bin/decrypt_all.js --force    全部重解
 *   node bin/decrypt_all.js --list     只看清单，不动文件
 *
 * 密钥来自 state/dbkeys.json（setup-keys.sh 产出）。
 * 输出到 state/plain/<原名>.plain.db
 *
 * 为什么要有这个：微信 4.x 把数据拆成 29 个独立加密库，每个库一把自己的 key。
 * 只解 message_* 的话，公众号、朋友圈、收藏、附件索引全都在明文之外。
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const CFG = require('./config');

const PLAIN = CFG.PLAIN;
const KEYS = CFG.DBKEYS;
const DB_STORAGE = CFG.DB_STORAGE;
const DECRYPT = path.join(__dirname, 'decrypt_wxdb.js');

const argv = process.argv.slice(2);
const FORCE = argv.includes('--force');
const LIST = argv.includes('--list');

if (!DB_STORAGE || !fs.existsSync(DB_STORAGE)) {
  console.error('找不到微信数据目录。手工指定：WECHAT_DB_STORAGE=/路径/db_storage node bin/decrypt_all.js');
  process.exit(1);
}
if (!fs.existsSync(KEYS)) {
  console.error('缺 ' + KEYS + '，先跑 bin/setup-keys.sh');
  process.exit(1);
}

const keys = JSON.parse(fs.readFileSync(KEYS, 'utf8'));
fs.mkdirSync(PLAIN, { recursive: true });

/* 明文页校验：page1 应恢复成 SQLite 文件头 */
function verify(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const b = Buffer.alloc(16);
    fs.readSync(fd, b, 0, 16, 0);
    return b.toString('latin1').startsWith('SQLite format 3');
  } catch (e) { return false; } finally { if (fd !== undefined) fs.closeSync(fd); }
}

const rows = [];
for (const [rel, keyHex] of Object.entries(keys)) {
  const src = path.join(DB_STORAGE, rel);
  const outName = path.basename(rel).replace(/\.db$/, '.plain.db');
  const out = path.join(PLAIN, outName);
  const exists = fs.existsSync(src);
  const srcSize = exists ? fs.statSync(src).size : 0;
  const outSize = fs.existsSync(out) ? fs.statSync(out).size : 0;
  /* 微信一直在写，源经常比明文新一点；只要明文不是明显偏小就算"够新"，
   * 靠 --force 兜底，避免每次同步都重解几百 MB。 */
  const fresh = outSize > 0 && outSize >= srcSize * 0.98;
  rows.push({ rel, src, out, outName, exists, srcSize, outSize, fresh, keyHex });
}

if (LIST) {
  console.log('库'.padEnd(34), '源大小'.padStart(10), '明文'.padStart(10), '状态');
  for (const r of rows) {
    const st = !r.exists ? '源缺失' : r.outSize === 0 ? '未解密'
      : (r.fresh ? '已同步' : '源已变大，需重解');
    console.log(r.rel.padEnd(34), String(r.srcSize).padStart(10),
      String(r.outSize).padStart(10), st);
  }
  const miss = rows.filter(r => r.exists && r.outSize === 0).length;
  console.log(`\n共 ${rows.length} 个库，未解密 ${miss} 个`);
  process.exit(0);
}

let done = 0, skipped = 0, failed = 0;
for (const r of rows) {
  if (!r.exists) { console.log(`跳过 ${r.rel}（源不存在）`); continue; }
  if (!FORCE && r.fresh) { skipped++; continue; }
  try {
    execFileSync(process.execPath, [DECRYPT, r.src, r.keyHex, r.out], { stdio: 'pipe' });
    if (!verify(r.out)) throw new Error('页头校验失败');
    const mb = (fs.statSync(r.out).size / 1048576).toFixed(1);
    console.log(`解密 ${r.rel} -> ${r.outName}  ${mb}MB`);
    done++;
  } catch (e) {
    console.error(`失败 ${r.rel}: ${e.message}`);
    failed++;
  }
}
console.log(`\n完成：解密 ${done} 个，跳过 ${skipped} 个（已是最新），失败 ${failed} 个`);
console.log(`明文目录：${PLAIN}`);
if (failed) process.exit(1);

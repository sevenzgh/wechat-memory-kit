#!/usr/bin/env node
/*
 * find_key.js — 给一个库文件，从抓取日志里找出能解开它的那把 key。
 *
 *   node bin/find_key.js <db文件> <日志> [更多日志...]
 *
 * 输出 64 位 hex（命中）或空（未命中，退出 1）。
 *
 * 两条来源都试：
 *   1. 日志里的 key=<64hex> —— 在 CCCryptorCreate 上直接读到的现成密钥
 *   2. 日志里的 pbkdf ... —— 只抓到 passphrase 的版本，按各库自己的 salt 派生
 */
const fs = require('fs');
const KP = require('./keypool');

const [file, ...logs] = process.argv.slice(2);
if (!file || !fs.existsSync(file)) process.exit(2);

const page = KP.headPage(file);
if (!page) process.exit(2);

/* 直接写 fd 1：process.stdout 在管道下是异步的，紧接 exit 会截断输出 */
const emit = k => { try { fs.writeSync(1, k); } catch (e) {} process.exit(0); };

/* 1. 现成密钥 */
const seen = new Set();
for (const log of logs) {
  if (!log || !fs.existsSync(log)) continue;
  for (const m of fs.readFileSync(log, 'utf8').matchAll(/key=([0-9a-f]{64})/gi)) {
    const hex = m[1].toLowerCase();
    if (seen.has(hex)) continue;
    seen.add(hex);
    if (KP.tryKeyBuf(page, Buffer.from(hex, 'hex'))) emit(hex);
  }
}

/* 2. PBKDF2 派生（微信 4.1.10+ 那批版本） */
const recs = KP.loadPbkdf(logs);
if (recs.length) {
  for (const hex of KP.expandPbkdf(recs)) {
    if (KP.tryKeyBuf(page, Buffer.from(hex, 'hex'))) emit(hex);
  }
  const derived = KP.deriveForDb(file, recs);
  if (derived) emit(derived);
}

process.exit(1);

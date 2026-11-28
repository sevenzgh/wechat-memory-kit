#!/usr/bin/env node
/*
 * build_name_map.js - build a username -> readable name map from WeChat's
 * decrypted contact database.
 *
 * WeChat 4.x contact.local_type:
 *   1 = 个人好友   2 = 群聊   3 = 公众号/服务号   5,6 = 企业/开放平台等
 *
 * Display name priority:
 *   个人   remark(备注) > nick_name > alias(微信号) > username
 *   群聊   nick_name(群名) > remark > "群_" + id
 *   其它   nick_name > remark > username
 *
 * Output: state/name_map.json  { username: {n, r, k, a, t} }
 *   n = 展示名  r = 备注  k = 昵称  a = 微信号  t = local_type
 *
 * Usage: node bin/build_name_map.js <contact.plain.db> [out.json]
 */
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3-multiple-ciphers');

const [dbPath, outArg] = process.argv.slice(2);
if (!dbPath) {
  console.error('usage: build_name_map.js <contact.plain.db> [out.json]');
  process.exit(2);
}
const CFG = require('./config');
const outPath = outArg || CFG.NAME_MAP;

const db = new Database(dbPath, { readonly: true });

/* zero-width and control chars break filenames and Obsidian search */
function clean(s) {
  if (s == null) return '';
  return String(s)
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, '')
    .trim();
}

const rows = db.prepare(`
  SELECT username, remark, nick_name, alias, local_type
  FROM contact
  WHERE username IS NOT NULL AND username != ''
`).all();

const map = {};
let stat = { person: 0, room: 0, other: 0, noName: 0 };

for (const r of rows) {
  const username = clean(r.username);
  const remark = clean(r.remark);
  const nick = clean(r.nick_name);
  const alias = clean(r.alias);
  const t = r.local_type;

  let name;
  if (t === 2 || username.endsWith('@chatroom')) {
    name = nick || remark || '群_' + username.slice(0, 10);
    stat.room++;
  } else if (t === 1) {
    name = remark || nick || alias || username;
    stat.person++;
  } else {
    name = nick || remark || alias || username;
    stat.other++;
  }
  if (!name || name === username) stat.noName++;

  map[username] = { n: name, r: remark, k: nick, a: alias, t };
}

fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(map, null, 0));

const total = Object.keys(map).length;
console.log(`联系人映射 ${total} 条 -> ${outPath}`);
console.log(`  个人 ${stat.person} / 群聊 ${stat.room} / 其它 ${stat.other}`);
console.log(`  无可用名称（回退到 id）${stat.noName}`);
db.close();

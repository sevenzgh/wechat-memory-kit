#!/usr/bin/env node
/*
 * open_wxdb.js - try to open a WeChat 4.x SQLCipher database with a captured key.
 *
 * Usage:
 *   node bin/open_wxdb.js <db-path> <key-hex> [--schema|--dump <table>|--export <out.db>]
 *
 * The key we capture from CommonCrypto is the *raw* 32-byte enc_key that
 * SQLCipher feeds into AES. Depending on how WeChat configured the codec, the
 * same 32 bytes may need to be presented as:
 *   (a) a raw key          -> key = "x'<hex>'"
 *   (b) a passphrase       -> key = '<hex as ascii>'  (then PBKDF2 runs)
 * and the KDF iteration count differs between SQLCipher 3 (64007) and 4 (256000).
 *
 * Rather than guess, we iterate the small matrix and keep whatever actually
 * reads sqlite_master. Wrong combinations fail fast with NOTADB.
 */
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3-multiple-ciphers');

const dbPath = process.argv[2];
const keyHex = (process.argv[3] || '').toLowerCase().replace(/^x'|'$/g, '');
const arg = process.argv[4];
const argVal = process.argv[5];

if (!dbPath || !/^[0-9a-f]{64}$/.test(keyHex)) {
  console.error('usage: open_wxdb.js <db> <64-char-hex-key> [--schema|--dump <table>|--export <out>]');
  process.exit(2);
}

const rawKey = Buffer.from(keyHex, 'hex');
const page1 = fs.readFileSync(dbPath).subarray(0, 4096);
const saltHex = page1.subarray(0, 16).toString('hex');

/* candidate codec configurations, cheapest/most-likely first */
const attempts = [];
for (const compat of [4, 3]) {
  for (const iter of (compat === 4 ? [256000, 64007] : [64007, 256000])) {
    const hmac = compat === 4 ? 'HMAC_SHA512' : 'HMAC_SHA1';
    const kdf = compat === 4 ? 'PBKDF2_HMAC_SHA512' : 'PBKDF2_HMAC_SHA1';
    attempts.push({
      label: `compat${compat} iter${iter}`,
      sql: [
        `cipher_page_size = 4096`,
        `cipher_plaintext_header_size = 0`,
        `cipher_hmac_algorithm = ${hmac}`,
        `cipher_kdf_algorithm = ${kdf}`,
        `kdf_iter = ${iter}`,
      ],
      key: `x'${keyHex}'`,
    });
  }
}

function tryOpen(cfg) {
  let db;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    for (const p of cfg.sql) db.pragma(p);
    db.pragma(`key = "${cfg.key}"`);
    const n = db.prepare(
      "SELECT count(*) AS n FROM sqlite_master WHERE type='table'"
    ).get().n;
    if (n > 0) return { db, tables: n };
    db.close();
    return null;
  } catch (e) {
    if (db) { try { db.close(); } catch (_) {} }
    return null;
  }
}

let opened = null;
for (const cfg of attempts) {
  const r = tryOpen(cfg);
  if (r) {
    console.log(`[OK] ${cfg.label} -> ${r.tables} tables`);
    opened = { db: r.db, cfg };
    break;
  } else {
    console.log(`[--] ${cfg.label}`);
  }
}

if (!opened) {
  console.error('\n解密失败：所有参数组合都无法读出 sqlite_master。');
  console.error(`salt = ${saltHex}`);
  console.error('可能是 key 不是这个库的，或库有独立的 keyspec 结构。');
  process.exit(1);
}

const { db, cfg } = opened;

if (arg === '--schema') {
  const rows = db.prepare(
    "SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type, name"
  ).all();
  for (const r of rows) {
    console.log(`\n-- [${r.type}] ${r.name}`);
    console.log(r.sql);
  }
} else if (arg === '--dump') {
  const t = argVal;
  const rows = db.prepare(`SELECT * FROM "${t}" LIMIT 5`).all();
  console.log(JSON.stringify(rows, null, 2));
} else if (arg === '--export') {
  const out = argVal;
  if (fs.existsSync(out)) fs.unlinkSync(out);
  const plain = new Database(out);
  plain.pragma('journal_mode = DELETE');
  const tables = db.prepare(
    "SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
  ).all();
  for (const t of tables) if (t.sql) plain.exec(t.sql);
  for (const t of tables) {
    let rows;
    try { rows = db.prepare(`SELECT * FROM "${t.name}"`).all(); } catch (e) { continue; }
    if (!rows.length) continue;
    const cols = Object.keys(rows[0]);
    const ins = plain.prepare(
      `INSERT INTO "${t.name}" (${cols.map(c => `"${c}"`).join(',')}) VALUES (${cols.map(() => '?').join(',')})`
    );
    const tx = plain.transaction(rs => { for (const r of rs) ins.run(cols.map(c => r[c])); });
    tx(rows);
    console.log(`  ${t.name}: ${rows.length} rows`);
  }
  plain.close();
  console.log(`\n导出完成 -> ${out}`);
}

db.close();

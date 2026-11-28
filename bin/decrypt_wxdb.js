#!/usr/bin/env node
/*
 * decrypt_wxdb.js - decrypt a WeChat 4.x database without SQLCipher.
 *
 * We do not need SQLCipher at all: the page format is fully known, and the AES
 * key is already validated against the real plaintext pages.
 *
 *   page size      4096
 *   reserve        80 bytes  ->  data area is 0..4016
 *   IV             stored at page[4016:4032]   (identical in cipher & plain)
 *   HMAC-SHA512    at page[4032:4096]          (ignored on decrypt)
 *   page 1 only    page[0:16] is the salt on disk; the SQLite magic is not
 *                  encrypted, so plaintext page 1 starts with "SQLite format 3\0"
 *
 * So the whole job is one AES-256-CBC pass per page with the per-page IV.
 *
 * Usage:
 *   node bin/decrypt_wxdb.js <in.db> <key-hex> <out.db>
 */
const fs = require('fs');
const crypto = require('crypto');

const [inPath, keyHex, outPath] = process.argv.slice(2);
if (!inPath || !/^[0-9a-f]{64}$/i.test(keyHex || '') || !outPath) {
  console.error('usage: decrypt_wxdb.js <in.db> <64-hex-key> <out.db>');
  process.exit(2);
}

const PS = 4096;          // page size
const RS = 80;            // reserved bytes per page
const DA = PS - RS;       // data area = 4016
const MAGIC = Buffer.from('SQLite format 3\0', 'latin1');

const src = fs.readFileSync(inPath);
const key = Buffer.from(keyHex, 'hex');
const nPages = Math.floor(src.length / PS);
if (nPages === 0) { console.error('file too small'); process.exit(1); }

const out = Buffer.alloc(nPages * PS);

for (let p = 0; p < nPages; p++) {
  const base = p * PS;
  const page = src.subarray(base, base + PS);
  const iv = page.subarray(DA, DA + 16);

  // page 1 keeps its first 16 bytes as salt on disk; the magic is never encrypted
  const start = p === 0 ? 16 : 0;
  const ct = page.subarray(start, DA);

  const d = crypto.createDecipheriv('aes-256-cbc', key, iv);
  d.setAutoPadding(false);
  const pt = Buffer.concat([d.update(ct), d.final()]);

  if (p === 0) MAGIC.copy(out, 0);
  pt.copy(out, base + start);
  // carry the reserve area (IV + HMAC) through untouched
  page.copy(out, base + DA, DA, PS);
}

fs.writeFileSync(outPath, out);
console.log(`decrypted ${nPages} pages (${(src.length / 1048576).toFixed(1)} MB) -> ${outPath}`);

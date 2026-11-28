/*
 * keypool.js — 页头校验 + 候选密钥池（含 PBKDF2 派生兜底）。
 *
 * 为什么需要派生兜底：微信 4.1.10 之后有一批版本不再把 SQLCipher 的 enc_key
 * 长期留在内存里，而是只在建连瞬间用 passphrase 现场派生。这种版本上
 * 在 CCCryptorCreate 断点什么都抓不到，得改抓 CCKeyDerivationPBKDF 的入参：
 *
 *     enc_key = PBKDF2-HMAC-SHA512(passphrase, salt, 256000 轮, 32 字节)
 *
 * salt 就是每个库第一页开头的 16 字节（明文，不参与加密）。所以抓一次
 * passphrase，配合各库自己的 salt，就能给全部库各派生一把 —— 见 lldb_grab.py
 * 的 grab_pbkdf，日志行以 "pbkdf " 开头。
 *
 * 校验一律用页头：第 1 页 [16:4016] 是密文、[4016:4032] 是 IV，
 * 解开后前两字节应为 0x10 0x00（page_size=4096 的大端）、偏移 4 应为 0x50。
 * 不能拿 "SQLite format 3" 去比 —— 那 16 字节是明文写回的魔数，不是解密结果。
 */
const fs = require('fs');
const crypto = require('crypto');

const PS = 4096;
const DA = 4016;

/* CCPseudoRandomAlgorithm 的取值 */
const PRF = { 1: 'sha1', 2: 'sha224', 3: 'sha256', 4: 'sha384', 5: 'sha512' };

function headSalt(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const b = Buffer.alloc(16);
    if (fs.readSync(fd, b, 0, 16, 0) < 16) return null;
    return b;
  } catch (e) {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function headPage(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const page = Buffer.alloc(PS);
    if (fs.readSync(fd, page, 0, PS, 0) < PS) return null;
    return page;
  } catch (e) {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/* 用某把 key 试解第 1 页，看是否得到合法 SQLite 页头 */
function tryKeyBuf(page, key) {
  if (!page || !key || key.length !== 32) return false;
  try {
    const iv = page.subarray(DA, DA + 16);
    const ct = page.subarray(16, DA);
    const d = crypto.createDecipheriv('aes-256-cbc', key, iv);
    d.setAutoPadding(false);
    const pt = Buffer.concat([d.update(ct), d.final()]);
    return pt[0] === 0x10 && pt[1] === 0x00 && pt[4] === 0x50;
  } catch (e) {
    return false;
  }
}

function tryKey(file, keyHex) {
  const key = Buffer.from(keyHex, 'hex');
  return tryKeyBuf(headPage(file), key);
}

/* 从抓取日志里读出 pbkdf 记录：passphrase + 派生时用过的 salt */
function loadPbkdf(logs) {
  const out = [];
  const seen = new Set();
  for (const log of logs) {
    if (!log || !fs.existsSync(log)) continue;
    const txt = fs.readFileSync(log, 'utf8');
    for (const line of txt.split('\n')) {
      if (!line.startsWith('pbkdf ')) continue;
      const g = k => (line.match(new RegExp(k + '=([0-9a-f]*)')) || [])[1] || '';
      const pass = g('pass');
      const salt = g('salt');
      const rounds = parseInt(g('rounds') || '0', 10);
      const prf = parseInt(g('prf') || '5', 10);
      if (!pass || !rounds) continue;
      const id = pass + '|' + salt + '|' + rounds + '|' + prf;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({ pass, salt, rounds, prf });
    }
  }
  return out;
}

function derive(passHex, saltHex, rounds, prf) {
  try {
    return crypto.pbkdf2Sync(
      Buffer.from(passHex, 'hex'),
      Buffer.from(saltHex, 'hex'),
      rounds,
      32,
      PRF[prf] || 'sha512'
    );
  } catch (e) {
    return null;
  }
}

/*
 * 把 pbkdf 记录展开成具体候选 key。
 * 日志里带了 salt 的，直接按那条 salt 派生（一次算完，通常是各库各自的 salt）；
 * 没带 salt 的，留给 perDbKeys 用库自己的页头 salt 补算。
 */
function expandPbkdf(records) {
  const keys = [];
  for (const r of records) {
    if (!r.salt) continue;
    const k = derive(r.pass, r.salt, r.rounds, r.prf);
    if (k) keys.push(k.toString('hex'));
  }
  return [...new Set(keys)];
}

/* 兜底：拿库自己的页头 salt 现派生（代价是每库一次慢运算，只在需要时调） */
function deriveForDb(file, records) {
  const salt = headSalt(file);
  if (!salt) return null;
  const page = headPage(file);
  const saltHex = salt.toString('hex');
  for (const r of records) {
    const k = derive(r.pass, saltHex, r.rounds, r.prf);
    if (k && tryKeyBuf(page, k)) return k.toString('hex');
  }
  return null;
}

module.exports = {
  PS, DA, PRF,
  headSalt, headPage, tryKeyBuf, tryKey,
  loadPbkdf, expandPbkdf, deriveForDb,
};

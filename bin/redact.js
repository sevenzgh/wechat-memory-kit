#!/usr/bin/env node
/*
 * redact.js - 凭证识别。命中即整条丢弃，不做打码。
 *
 * 为什么是"整条丢"而不是"替换成 ***"：
 *   打码会留下"这里原本有个密码"的痕迹，而且打码规则本身可被反推。
 *   丢一条消息的代价是偶尔损失一句有用的话，可接受。
 *
 * 设计原则：规则必须短。规则越长越容易误伤，最后你会把它整个关掉。
 * 这里只覆盖"格式固定、机器可判定"的凭证；语义类敏感信息（报价、人事）
 * 不靠规则处理，靠"只同步结论层"的结构来隔离。
 *
 * Usage:
 *   node bin/redact.js scan <message.plain.db> [limit]   # 只统计并给出脱敏样本
 *   require('./redact').isCredential(text) -> 命中的规则 id 或 null
 */
/* 网盘分享链接里的 ?pwd=xxxx 是链接参数，不是账号凭证。
 * 实测 244 条密码命中里有 215 条属于这类，丢掉它们等于丢掉整条资源链接。 */
const IS_SHARE_LINK = t => /[?&]pwd=|\bpan\.baidu\.com|\bpan\.quark\.cn|提取码/.test(t);

const RULES = [
  /* 验证码：数字在前或在后都算，但必须紧邻"验证码"这类词 */
  { id: '验证码', re: /(?:验证码|校验码|动态码|确认码|安全码)[^\d\n]{0,8}\d{4,8}/ },
  { id: '验证码', re: /\d{4,8}[^\d\n]{0,6}(?:验证码|校验码)/ },
  /* 银行卡：光看长度会误伤链接参数、订单号、达人 UID，必须带上下文词。
   * 实测 16-19 位纯数字无上下文时命中 2052 条，几乎全是误伤。 */
  { id: '银行卡', re: /(?:银行卡|卡号|账号|帐号|收款账[户号]|开户行|开户银行|汇款|差额)[^\d\n]{0,15}(?:\d[ -]?){16,19}/ },
  { id: '卡号', re: /(?<!\d)(?:\d{4}[ ]){3}\d{4}(?!\d)/ },
  /* 身份证：18 位纯数字在链接里太常见，只认"带上下文"或"末位是 X"这两种 */
  { id: '身份证', re: /(?:身份证|证件号|身份号码)[^\d\n]{0,10}\d{17}[\dXx]/ },
  { id: '身份证', re: /(?<!\d)\d{17}[Xx](?!\d)/ },
  /* 密码：必须出现"是/为/:/="，否则"密码忘了怎么办"会被误伤 */
  { id: '密码', re: /(?:密码|口令|password|passwd|pwd)\s*(?:是|为|[:：=])\s*[^\s，。！？]{3,}/i, skipIf: IS_SHARE_LINK },
  { id: '密码', re: /(?:密码|口令)\s*[A-Za-z0-9!@#$%^&*._+\-]{6,}/, skipIf: IS_SHARE_LINK },
  /* 各类 key */
  { id: '密钥', re: /(?:sk-[A-Za-z0-9_\-]{16,}|AKID[A-Za-z0-9]{10,}|ghp_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9\-]{10,})/ },
  { id: '密钥', re: /BEGIN\s+[A-Z ]*PRIVATE KEY/ },
  { id: '密钥', re: /(?:AppSecret|app_secret|SecretKey|secret_key|access_token)\s*[:=：]\s*\S{8,}/i },
];

function isCredential(text) {
  if (!text) return null;
  for (const r of RULES) {
    if (!r.re.test(text)) continue;
    if (r.skipIf && r.skipIf(text)) continue;
    return r.id;
  }
  return null;
}

module.exports = { isCredential, RULES };

/* ---- CLI: 只读扫描，用来校准规则精度 ---- */
if (require.main === module) {
  const [mode, dbPath, limitArg] = process.argv.slice(2);
  if (mode !== 'scan' || !dbPath) {
    console.error('usage: node bin/redact.js scan <message.plain.db> [limit]');
    process.exit(2);
  }
  const crypto = require('crypto');
  const zlib = require('zlib');
  const Database = require('better-sqlite3-multiple-ciphers');
  const LIMIT = parseInt(limitArg || '200000', 10);

  function unz(buf, ct) {
    if (!Buffer.isBuffer(buf) || !ct) return buf;
    if (buf.length < 4 || buf[0] !== 0x28 || buf[1] !== 0xb5) return buf;
    try { return zlib.zstdDecompressSync(buf); } catch (e) { return buf; }
  }
  function str(v) {
    if (v == null) return '';
    return Buffer.isBuffer(v) ? v.toString('utf8') : String(v);
  }
  /* 把命中内容替换成"前 2 字 + 长度"，既能判断精度又不打印明文 */
  function mask(text) {
    let out = text;
    for (const r of RULES) {
      out = out.replace(new RegExp(r.re.source, r.re.flags.includes('g') ? r.re.flags : r.re.flags + 'g'), m =>
        m.slice(0, 2) + `…(${m.length})`);
    }
    return out;
  }

  const db = new Database(dbPath, { readonly: true });
  const sessions = db.prepare('SELECT user_name FROM Name2Id WHERE is_session = 1').all().map(r => r.user_name);
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'Msg_%'").all().map(r => r.name));

  const hits = [];
  let scanned = 0;
  for (const s of sessions) {
    const t = 'Msg_' + crypto.createHash('md5').update(s).digest('hex');
    if (!tables.has(t)) continue;
    let rows;
    try {
      rows = db.prepare(`SELECT message_content, WCDB_CT_message_content ct FROM "${t}" WHERE local_type = 1 LIMIT ${LIMIT}`).all();
    } catch (e) { continue; }
    for (const r of rows) {
      let body = str(unz(r.message_content, r.ct));
      const i = body.indexOf(':\n');
      if (i > 0 && i < 80) body = body.slice(i + 2);
      if (!body) continue;
      scanned++;
      const rule = isCredential(body);
      if (rule) hits.push({ rule, room: s, text: body.slice(0, 120).replace(/\n/g, ' ') });
    }
  }
  db.close();

  const byRule = {};
  for (const h of hits) byRule[h.rule] = (byRule[h.rule] || 0) + 1;
  console.log(`扫描 ${scanned} 条，命中 ${hits.length} 条`);
  for (const [k, v] of Object.entries(byRule)) console.log(`  ${k}: ${v}`);
  console.log('\n样本（已脱敏，用来判断是否误伤）:');
  for (const h of hits.slice(0, 25)) console.log(`  [${h.rule}] ${mask(h.text)}`);
}

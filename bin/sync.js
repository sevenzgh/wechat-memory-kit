#!/usr/bin/env node
/*
 * sync.js - one-shot sync: decrypt WeChat DBs -> export Markdown -> Obsidian.
 *
 * Designed to be run by launchd every few minutes. Every run is a full
 * re-decrypt (AES-NI makes this ~0.2s for 130MB) followed by an export that
 * only writes files whose content actually changed.
 *
 * Why full instead of incremental: WeChat keeps a 4MB WAL and checkpoints on
 * its own, so the main DB lags by at most a few minutes. Chasing server_id
 * watermarks across a WAL we do not parse would add failure modes for no
 * real gain in a 5-minute cadence.
 *
 * Exit codes: 0 ok, 1 config/key problem, 2 WeChat not running (no-op).
 *
 * Usage: node bin/sync.js [--force] [--quiet]
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const CFG = require('./config');

const STATE = CFG.STATE;
const PLAIN = CFG.PLAIN;
const LOG = path.join(__dirname, '..', 'logs', 'sync.log');

const DB_STORAGE = CFG.DB_STORAGE;
const VAULT = CFG.VAULT;

const FORCE = process.argv.includes('--force');
const QUIET = process.argv.includes('--quiet');
/* --core：只跑第一环（解密 → 导出明文 → 清单），不碰分类/vault/索引。
 * 发给别人的工具包默认走这条路，后面的都是可选增值。 */
const CORE_ONLY = process.argv.includes('--core');

/* ---- logging: append-only, trimmed to keep the file small ---- */
function log(msg) {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  const ts = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
             `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  const line = `[${ts}] ${msg}`;
  try {
    fs.mkdirSync(path.dirname(LOG), { recursive: true });
    fs.appendFileSync(LOG, line + '\n');
    /* keep last ~500 lines */
    const st = fs.statSync(LOG);
    if (st.size > 256 * 1024) {
      const keep = fs.readFileSync(LOG, 'utf8').split('\n').slice(-400).join('\n');
      fs.writeFileSync(LOG, keep);
    }
  } catch (e) { /* logging must never break the sync */ }
  if (!QUIET) console.log(line);
}

function die(code, msg) {
  log('✗ ' + msg);
  process.exit(code);
}

/* 装了 --core 之后再想用增值部分：分类模板可能还不存在，这里补上。
 * 不然 inventory / build_topics 会以一个裸 fs 报错挂掉，用户完全看不懂。 */
function ensureTemplate(name) {
  const dst = path.join(STATE, name);
  if (fs.existsSync(dst)) return;
  const src = path.join(__dirname, '..', 'templates', name);
  try {
    fs.mkdirSync(STATE, { recursive: true });
    if (fs.existsSync(src)) fs.copyFileSync(src, dst);
  } catch (e) { /* 模板缺失不应阻断第一环 */ }
}
ensureTemplate('tiers.json');
ensureTemplate('topics.json');
ensureTemplate('people.json');

/* ---- 1. is WeChat alive? nothing to sync if it is not ---- */
function wechatRunning() {
  try {
    const out = execFileSync('/usr/bin/pgrep', ['-f', 'WeChat.app/Contents/MacOS/WeChat'], { encoding: 'utf8' });
    return out.trim().length > 0;
  } catch (e) {
    return false;
  }
}
if (!wechatRunning() && !FORCE) {
  log('· 微信未运行，跳过本次同步');
  process.exit(2);
}

/* ---- 2. keys ---- */
const keyFile = path.join(STATE, 'dbkeys.json');
if (!fs.existsSync(keyFile)) die(1, '缺少 state/dbkeys.json，需先运行 bin/lldb_grab.py 抓密钥');
const keys = JSON.parse(fs.readFileSync(keyFile, 'utf8'));

/* ---- 3. decrypt + export ---- */
const Database = require('better-sqlite3-multiple-ciphers');
const crypto = require('crypto');

function decrypt(src, key, dst) {
  /* inline of decrypt_wxdb.js so a sync is one process, not a fork storm */
  const PS = 4096, RS = 80, DA = PS - RS;
  const MAGIC = Buffer.from('SQLite format 3\0', 'latin1');
  const buf = fs.readFileSync(src);
  const nPages = Math.floor(buf.length / PS);
  if (!nPages) throw new Error('file too small: ' + src);
  const out = Buffer.alloc(nPages * PS);
  const keyBuf = Buffer.from(key, 'hex');
  for (let p = 0; p < nPages; p++) {
    const base = p * PS;
    const page = buf.subarray(base, base + PS);
    const iv = page.subarray(DA, DA + 16);
    const start = p === 0 ? 16 : 0;
    const ct = page.subarray(start, DA);
    const d = crypto.createDecipheriv('aes-256-cbc', keyBuf, iv);
    d.setAutoPadding(false);
    const pt = Buffer.concat([d.update(ct), d.final()]);
    if (p === 0) MAGIC.copy(out, 0);
    pt.copy(out, base + start);
    page.copy(out, base + DA, DA, PS);
  }
  fs.writeFileSync(dst, out);
  return nPages;
}

/* a decrypted file must actually open as SQLite, otherwise the key is stale */
function openable(p) {
  try {
    const db = new Database(p, { readonly: true });
    db.prepare('SELECT count(*) c FROM sqlite_master').get();
    db.close();
    return true;
  } catch (e) {
    return false;
  }
}

fs.mkdirSync(PLAIN, { recursive: true });

/* 分库：微信把消息按时间切进 message_0..N，keys 里有哪些就解哪些。
 * 只解 message_0 会让人以为「历史丢了」——这正是第一环必须做全的部分。
 * biz_message_N 是公众号/服务号消息，结构和表名规则与聊天分库完全一致，一起解。 */
const shardKeys = Object.keys(keys)
  .filter(k => /^message\/(?:biz_)?message_\d+\.db$/.test(k))
  .sort((a, b) => {
    const ab = a.includes('biz_') ? 1 : 0, bb = b.includes('biz_') ? 1 : 0;
    if (ab !== bb) return ab - bb;
    return parseInt(a.match(/(\d+)\.db$/)[1], 10) - parseInt(b.match(/(\d+)\.db$/)[1], 10);
  });
if (!shardKeys.length) shardKeys.push('message/message_0.db');

const jobs = [
  { key: 'contact/contact.db', dst: 'contact.plain.db' },
  { key: 'session/session.db', dst: 'session.plain.db' },
  ...shardKeys.map(k => ({ key: k, dst: path.basename(k).replace(/\.db$/, '.plain.db') })),
];

let ok = 0;
for (const j of jobs) {
  const src = path.join(DB_STORAGE, j.key);
  const key = keys[j.key];
  if (!key) {
    log(`⚠️  没有 ${j.key} 的密钥，跳过` +
      (j.key.startsWith('message/') ? '（历史分库可跑 bash bin/setup-keys.sh 补抓）' : ''));
    continue;
  }
  if (!fs.existsSync(src)) { log(`⚠️  文件不存在 ${j.key}`); continue; }

  const dst = path.join(PLAIN, j.dst);
  try {
    const n = decrypt(src, key, dst);
    if (!openable(dst)) {
      die(1, `${j.key} 解密后无法打开 —— 密钥已失效（微信重新登录过？），请重跑 bash bin/setup-keys.sh`);
    }
    log(`✓ 解密 ${j.key} (${n} 页)`);
    ok++;
  } catch (e) {
    log(`✗ 解密失败 ${j.key}: ${e.message}`);
  }
}

if (!ok) die(1, '没有任何数据库解密成功');

/* rebuild the name map whenever contact.db was refreshed */
try {
  execFileSync(process.execPath, [path.join(__dirname, 'build_name_map.js'),
    path.join(PLAIN, 'contact.plain.db'), CFG.NAME_MAP], { encoding: 'utf8' });
  log('✓ 名称映射已更新');
} catch (e) {
  log('⚠️  名称映射更新失败，沿用旧表: ' + (e.message || '').slice(0, 200));
}

/* 会话全文 -> 本机 ~/WeChatData/sessions，不进 iCloud。
 * 多个分库一起传进去：同一个会话的历史可能横跨好几片，由导出器合并排序。 */
const plainShards = fs.readdirSync(PLAIN)
  .filter(f => /^(?:biz_)?message_\d+\.plain\.db$/.test(f))
  .sort((a, b) => parseInt(a.match(/(\d+)\.plain\.db$/)[1], 10) - parseInt(b.match(/(\d+)\.plain\.db$/)[1], 10))
  .map(f => path.join(PLAIN, f));
if (!plainShards.length) die(1, '没有任何消息分库解密成功，无法导出');
if (plainShards.length > 1) log(`· 合并 ${plainShards.length} 个消息分库`);

fs.mkdirSync(CFG.SESSIONS, { recursive: true });
try {
  const out = execFileSync(process.execPath, [
    path.join(__dirname, 'export_messages.js'),
    CFG.SESSIONS,
    '-1',
    ...plainShards,
  ], { encoding: 'utf8' });
  out.trim().split('\n').forEach(l => log('  ' + l));
} catch (e) {
  die(1, '导出失败: ' + (e.stderr || e.message || '').toString().slice(0, 400));
}

/* ---- 第一环的机器可读出口：JSONL + 清单 ---- */
try {
  const out = execFileSync(process.execPath, [
    path.join(__dirname, 'export_jsonl.js'),
    path.join(CFG.EXPORT, 'messages.jsonl'),
    ...plainShards,
  ], { encoding: 'utf8' });
  out.trim().split('\n').forEach(l => log('  ' + l));
} catch (e) {
  log('⚠️  JSONL 导出失败: ' + (e.stderr || e.message || '').toString().slice(0, 200));
}

try {
  const out = execFileSync(process.execPath, [path.join(__dirname, 'write_manifest.js')],
    { encoding: 'utf8' });
  out.trim().split('\n').forEach(l => log('  ' + l));
} catch (e) {
  log('⚠️  清单生成失败: ' + (e.stderr || e.message || '').toString().slice(0, 200));
}

/* 第一环到此结束。后面的分类、vault、索引都是可选增值。 */
if (CORE_ONLY) {
  log('第一环完成：明文在 ' + CFG.SESSIONS + ' 和 ' + CFG.EXPORT);
  process.exit(0);
}

/* 首次运行还没有档位表：先按 tiers.json 的规则生成一份。
 * inventory 读的是刚导出的 Markdown，所以必须放在导出之后。
 * 不做这一步的话，主题页会是空的、待办也分不出档，用户会以为坏了。 */
if (!fs.existsSync(CFG.RESOLVED)) {
  try {
    const out = execFileSync(process.execPath, [
      path.join(__dirname, 'inventory.js'),
    ], { encoding: 'utf8' });
    out.trim().split('\n').forEach(l => log('  ' + l));
    log('✓ 首次分类完成，草稿见 ' + path.join(CFG.DATA, 'groups_draft.md') + '（可手工改档位）');
  } catch (e) {
    log('⚠️  首次分类失败: ' + (e.stderr || e.message || '').toString().slice(0, 200));
  }
}

/* 待办抽取：失败不影响主流程，它只是锦上添花 */
try {
  const out = execFileSync(process.execPath, [
    path.join(__dirname, 'extract_todo.js'),
    path.join(PLAIN, 'message_0.plain.db'),
    VAULT,
    '14',
  ], { encoding: 'utf8' });
  out.trim().split('\n').forEach(l => log('  ' + l));
} catch (e) {
  log('⚠️  待办抽取失败: ' + (e.stderr || e.message || '').toString().slice(0, 200));
}

/* 学习原文同步：2026-11-28 起默认停用。
 * 理由：vault 里那 16 个群 1.8MB，只是索引 656 会话 / 11.8 万条的一个子集；
 * 需要深挖时问 MCP 覆盖面更大，而且"要深挖"的场景必然是 Air 在操作 mini，Air 必醒。
 * vault 只留提纯层（待办 + 主题页，约 92KB）。临时要整群原文：node bin/sync.js --with-raw */
if (process.argv.includes('--with-raw')) {
  try {
    const out = execFileSync(process.execPath, [
      path.join(__dirname, 'sync_raw.js'), '--prune',
    ], { encoding: 'utf8' });
    out.trim().split('\n').forEach(l => log('  ' + l));
  } catch (e) {
    log('⚠️  学习原文同步失败: ' + (e.stderr || e.message || '').toString().slice(0, 200));
  }
} else {
  log('学习原文：已停用，深挖走 MCP 检索（加 --with-raw 可临时恢复）');
}

/* 主题聚合：纯本地计算，0.5 秒，失败同样不影响主流程 */
try {
  const out = execFileSync(process.execPath, [
    path.join(__dirname, 'build_topics.js'),
    path.join(PLAIN, 'message_0.plain.db'),
    VAULT,
    '90',
  ], { encoding: 'utf8' });
  out.trim().split('\n').forEach(l => log('  ' + l));
} catch (e) {
  log('⚠️  主题聚合失败: ' + (e.stderr || e.message || '').toString().slice(0, 200));
}

/* 检索索引：增量补新消息，供 mini 上的 AI 通过 MCP 搜索。
 * 不做全量重建（那要 1 秒且会锁库），只按 rowid 往后接。 */
try {
  const out = execFileSync(process.execPath, [
    path.join(__dirname, 'build_index.js'),
  ], { encoding: 'utf8' });
  out.trim().split('\n').forEach(l => log('  ' + l));
} catch (e) {
  log('⚠️  索引更新失败: ' + (e.stderr || e.message || '').toString().slice(0, 200));
}

/* 人物页：依赖索引里的 sender_id，所以必须放在索引之后。
 * 只生成 state/people.json 名单里的人，「· 决策画像」那种人工/AI 文件不受影响。 */
try {
  const out = execFileSync(process.execPath, [
    path.join(__dirname, 'build_people.js'),
  ], { encoding: 'utf8' });
  out.trim().split('\n').forEach(l => log('  ' + l));
} catch (e) {
  log('⚠️  人物页生成失败: ' + (e.stderr || e.message || '').toString().slice(0, 200));
}

log('同步完成');
process.exit(0);

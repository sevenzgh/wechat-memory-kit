#!/usr/bin/env node
/*
 * verify.js - 第一环的验收：明文有没有、索引能不能搜。
 *
 * 存在的理由：装完之后人最想知道的是「成了没有」，而不是去看五个目录。
 * 输出固定格式，PASS/FAIL 一眼可见，也方便把整段贴给帮你看的人。
 *
 * 用法：node bin/verify.js
 */
const fs = require('fs');
const path = require('path');
const CFG = require('./config');

let Database;
try {
  Database = require('better-sqlite3-multiple-ciphers');
} catch (e) {
  console.error('✗ 缺少依赖 better-sqlite3-multiple-ciphers，先在包目录跑 npm install');
  process.exit(1);
}

const line = (s = '') => console.log(s);
const ok = (s) => console.log('  ✓ ' + s);
const bad = (s) => console.log('  ✗ ' + s);
const fmt = (n) => n.toLocaleString('en-US');
const mb = (b) => (b / 1048576).toFixed(1) + ' MB';

const fail = [];
const warn = [];

/* ---------- 1. 明文库 ---------- */
line('');
line('=== 1. 明文数据库 ===');
let dbs = [];
try {
  dbs = fs.readdirSync(CFG.PLAIN)
    .filter(f => f.endsWith('.plain.db'))
    .map(f => {
      const p = path.join(CFG.PLAIN, f);
      return { name: f.replace(/\.plain\.db$/, ''), p, size: fs.statSync(p).size };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
} catch (e) {
  bad('读不到 ' + CFG.PLAIN + '（还没解密过？）');
  console.log('\n结论：FAIL — 没有任何明文库');
  process.exit(1);
}

if (!dbs.length) {
  bad('目录里一个 .plain.db 都没有');
  console.log('\n结论：FAIL — 解密没有产出');
  process.exit(1);
}

const totalBytes = dbs.reduce((a, b) => a + b.size, 0);
ok(`${dbs.length} 个库，合计 ${mb(totalBytes)}`);
line('     ' + dbs.map(d => d.name).join(', '));

const msgShards = dbs.filter(d => /^(biz_)?message_\d+$/.test(d.name));
if (!msgShards.length) {
  bad('没有 message_*.plain.db —— 聊天正文库没解出来');
  fail.push('聊天正文库缺失');
} else {
  ok(`消息分库 ${msgShards.length} 个（${msgShards.map(m => m.name).join(', ')}）`);
}

/* 每个消息分库能读出多少行，顺手验证「解开了」而不是「文件在那里」 */
line('');
line('=== 2. 各分库可读性 ===');
let rawTotal = 0;
for (const d of msgShards) {
  let db;
  try {
    db = new Database(d.p, { readonly: true });
    const tables = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'Msg_%'"
    ).all();
    let rows = 0;
    for (const t of tables) {
      try {
        rows += db.prepare(`SELECT COUNT(*) c FROM "${t.name}"`).get().c;
      } catch (e) { /* 单表读不了不影响整体 */ }
    }
    rawTotal += rows;
    if (rows > 0) ok(`${d.name}: ${tables.length} 个会话表 / ${fmt(rows)} 行`);
    else { bad(`${d.name}: 表在但读不出数据`); fail.push(d.name + ' 无数据'); }
  } catch (e) {
    bad(`${d.name}: 打不开（${String(e.message).slice(0, 60)}）`);
    fail.push(d.name + ' 打不开');
  } finally {
    try { db && db.close(); } catch (e) {}
  }
}

/* ---------- 3. 索引 ---------- */
line('');
line('=== 3. 检索索引 ===');
const idxPath = path.join(CFG.INDEX, 'search.db');
if (!fs.existsSync(idxPath)) {
  bad('index/search.db 不存在，索引没建（跑 bash bin/extract.sh 或 node bin/build_index.js --rebuild）');
  fail.push('索引缺失');
} else {
  let db;
  try {
    db = new Database(idxPath, { readonly: true });
    const total = db.prepare('SELECT COUNT(*) c FROM messages').get().c;
    if (total > 0) ok(`索引 ${fmt(total)} 条消息（${mb(fs.statSync(idxPath).size)}）`);
    else { bad('索引是空的'); fail.push('索引为空'); }

    if (total > 0) {
      const range = db.prepare(
        'SELECT MIN(ts_text) a, MAX(ts_text) b FROM messages WHERE ts_text IS NOT NULL'
      ).get();
      const years = db.prepare(
        "SELECT substr(ts_text,1,4) y, COUNT(*) c FROM messages " +
        "WHERE ts_text IS NOT NULL GROUP BY y ORDER BY y"
      ).all();
      const kinds = db.prepare(
        'SELECT kind, COUNT(*) c FROM messages GROUP BY kind ORDER BY c DESC'
      ).all();
      const sessions = db.prepare('SELECT COUNT(DISTINCT session_id) c FROM messages').get().c;

      line(`     时间范围 ${range.a || '?'} → ${range.b || '?'}`);
      line(`     会话数 ${fmt(sessions)}`);
      line('     年份分布 ' + years.map(y => `${y.y}=${fmt(y.c)}`).join('  '));
      line('     类型分布 ' + kinds.map(k => `${k.kind}=${fmt(k.c)}`).join('  '));

      /* 抽最新一条，确认正文不是 XML 残渣、不是空串 */
      const s = db.prepare(
        "SELECT session, body FROM messages WHERE body IS NOT NULL AND length(body)>4 " +
        "ORDER BY ts DESC LIMIT 1"
      ).get();
      if (s) {
        const preview = String(s.body).replace(/\s+/g, ' ').slice(0, 70);
        ok(`抽样 [${s.session}] ${preview}`);
        if (preview.startsWith('<')) warn.push('抽样正文以 < 开头，可能是未清洗的 XML');
      }
    }
  } catch (e) {
    bad('索引打不开：' + String(e.message).slice(0, 80));
    fail.push('索引损坏');
  } finally {
    try { db && db.close(); } catch (e) {}
  }
}

/* ---------- 4. 导出产物 ---------- */
line('');
line('=== 4. 导出产物 ===');
const jsonl = path.join(CFG.EXPORT, 'messages.jsonl');
/* 注意：CFG.MANIFEST 是「username → 文件名」的映射（state 下），
 * 而这里要看的清单是 export/manifest.json（由 write_manifest 生成）。两个文件别混。 */
const manifest = path.join(CFG.EXPORT, 'manifest.json');
if (fs.existsSync(jsonl)) ok(`messages.jsonl ${mb(fs.statSync(jsonl).size)}`);
else warn.push('没有 messages.jsonl（只要索引的话可以不管）');

if (fs.existsSync(manifest)) {
  try {
    const m = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    const t = m.totals || {};
    ok(`清单：${fmt(t.sessions || 0)} 会话 / ${fmt(t.messages || 0)} 条 / ${t.shards || 0} 个分库`);
    if (t.from) line(`     导出时间范围 ${t.from} → ${t.to}`);
    if (Array.isArray(m.missing_shards) && m.missing_shards.length) {
      warn.push('缺分库：' + m.missing_shards.join(', '));
    }
  } catch (e) { warn.push('manifest.json 解析失败'); }
} else warn.push('没有 export/manifest.json（清单没生成）');

/* ---------- 结论 ---------- */
line('');
line('=== 结论 ===');
if (warn.length) { line('提醒：'); warn.forEach(w => line('  · ' + w)); }
if (fail.length) {
  line('');
  line('FAIL — 有问题需要处理：');
  fail.forEach(f => line('  · ' + f));
  process.exit(1);
}
line('');
line(`PASS — 明文 ${dbs.length} 个库 / ${mb(totalBytes)}，索引可用。第一环完成。`);

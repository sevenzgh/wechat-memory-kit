#!/usr/bin/env node
/*
 * build_people.js - 给「要盯的人」在 vault 里生成人物页。
 *
 * 为什么单独做一个脚本，而不是把所有人都生成一份：
 *   656 个会话里绝大多数是通知群、供应商、快递，做成人物页只是噪音。
 *   所以由 state/people.json 显式列出要盯的人（老板、核心下属、关键合作方），
 *   名单外的会话不生成任何东西。
 *
 * 只写事实，不写判断：
 *   这里生成的是「他说了什么、在哪说的、什么时候说的」，
 *   关于「他怎么想、怎么决策、怎么跟他沟通」属于判断，由 AI 写进
 *   同名的「· 决策画像」文件，本脚本永远不碰那个文件。
 *   否则每次同步都会把分析结果覆盖掉。
 *
 * 数据来源：index/search.db 的 sender_id（wxid），跨群唯一，不受群昵称影响。
 *
 * Usage: node bin/build_people.js
 */
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3-multiple-ciphers');
const CFG = require('./config');

const PEOPLE_FILE = path.join(CFG.STATE, 'people.json');
const IDX_DB = path.join(CFG.DATA, 'index', 'search.db');
const OUT_DIR = path.join(CFG.VAULT, '02_人物');

if (!fs.existsSync(PEOPLE_FILE)) {
  console.log('没有 state/people.json，跳过人物页');
  process.exit(0);
}
if (!fs.existsSync(IDX_DB)) {
  console.log('索引不存在，跳过人物页（先跑 bin/build_index.js）');
  process.exit(0);
}

let conf = {};
try { conf = JSON.parse(fs.readFileSync(PEOPLE_FILE, 'utf8')); } catch (e) {
  console.log('people.json 解析失败：' + e.message);
  process.exit(0);
}
const people = Array.isArray(conf.people) ? conf.people : [];
if (!people.length) { console.log('people.json 里没有名单'); process.exit(0); }

const db = new Database(IDX_DB, { readonly: true });
fs.mkdirSync(OUT_DIR, { recursive: true });

const now = Math.floor(Date.now() / 1000);
const DAY = 86400;
const stamp = (() => {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
})();

/* 时间戳 -> 「11-26 18:41」，和主题页保持一致的写法 */
function shortTs(ts) {
  const d = new Date(ts * 1000);
  const p = n => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
/* 本地时间的完整格式。不要用 toISOString()，那是 UTC，清早的发言会算成前一天。 */
function fmtDateTime(ts) {
  const d = new Date(ts * 1000);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
function fmtDate(ts) {
  const d = new Date(ts * 1000);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/* 疑问句：他在问什么，往往比他在说什么更能说明关注点 */
const isAsk = s => /[？?]|吗[。！!]?$|是不是|能不能|要不要|有没有/.test(s);
/* 指令/催促：判断"最新指示"的主要依据 */
const isOrder = s => /^(要|去|让|请|需要|尽快|抓紧|务必|下周|明天|今天|这个|你先)/.test(s)
  || /(尽快|抓紧|务必|下周|周五前|下班前|必须|赶紧|落实|推进|对齐|拉齐|跟进)/.test(s);

let made = 0;

for (const p of people) {
  if (!p.wxid) continue;
  const name = p.name || p.wxid;
  const safeName = name.replace(/[/\\:*?"<>|]/g, '_');

  const span = db.prepare(
    'SELECT count(*) c, min(ts) a, max(ts) b FROM messages WHERE sender_id = ?'
  ).get(p.wxid);
  if (!span.c) {
    console.log(`  ${name}：索引里没有发言，跳过`);
    continue;
  }

  const dist = db.prepare(
    `SELECT session, kind, count(*) n, max(ts_text) last FROM messages
     WHERE sender_id = ? GROUP BY session_id ORDER BY n DESC`
  ).all(p.wxid);

  /* 不按天数截断：老板可能一周不说一句，按 7 天筛往往只剩空页。
   * 改成固定看最近 40 条，并标出距上次发言多久，时效性由读者自己判断。 */
  const list = db.prepare(
    `SELECT ts, ts_text, session, is_group, body FROM messages
     WHERE sender_id = ? ORDER BY ts DESC LIMIT 40`
  ).all(p.wxid);
  const daysAgo = Math.floor((now - span.b) / DAY);
  const fresh = daysAgo <= 0 ? '今天说过话' : daysAgo === 1 ? '昨天说过话' : `距上次发言 ${daysAgo} 天`;

  const asks = list.filter(r => isAsk(r.body)).slice(0, 12);
  const orders = list.filter(r => isOrder(r.body) && !isAsk(r.body)).slice(0, 12);

  const line = r => `- \`${shortTs(r.ts)}\`${r.is_group ? '【群】' : ''} ${r.body.replace(/\s+/g, ' ').slice(0, 200)}`;

  const md = `---
类型: 人物
姓名: ${name}
wxid: ${p.wxid}
微信: ${p.alias || ''}
关系: ${p.relation || ''}
发言: ${span.c}
跨度: ${fmtDate(span.a)} ~ ${fmtDate(span.b)}
更新: ${stamp}
tags: [微信/人物]
---

# ${name}

> ${p.relation ? p.relation + '｜' : ''}共 **${span.c}** 条发言，跨 **${dist.length}** 个会话｜${fresh}
> 数据范围：${fmtDate(span.a)} 起（更早的历史在旧分库，尚未解密）
${p.note ? '> ' + p.note : ''}

## 最近的指示

> 从最近 40 条里挑出带指令、催促、要求的句子。

${orders.length ? orders.map(line).join('\n') : '（最近 40 条里没有指令性发言）'}

## 最近的提问

> 他问什么，说明他在意什么。

${asks.length ? asks.map(line).join('\n') : '（最近 40 条里没有提问）'}

## 最近 40 条发言

${list.length ? list.map(line).join('\n') : '（没有发言）'}

## 发言分布

| 会话 | 类型 | 条数 | 最近 |
|---|---|---|---|
${dist.map(d => `| ${d.session} | ${d.kind} | ${d.n} | ${d.last} |`).join('\n')}

## 决策画像

见 [[${safeName} · 决策画像]]

那一页不是脚本生成的，是 AI 读完他的发言后写的判断（关注点排序、决策依据、
沟通偏好、提案容易被通过的特征）。脚本不会覆盖它，可以放心手改。
`;

  fs.writeFileSync(path.join(OUT_DIR, safeName + '.md'), md);
  made++;
  console.log(`  ${name}：${span.c} 条 / ${dist.length} 个会话 -> ${safeName}.md`);
}

/* 名单里删掉的人，对应的事实页也清掉（画像文件保留，那是你的分析成果） */
const expected = new Set(people.map(p => (p.name || p.wxid || '').replace(/[/\\:*?"<>|]/g, '_') + '.md'));
let pruned = 0;
for (const f of fs.readdirSync(OUT_DIR)) {
  if (!f.endsWith('.md')) continue;
  if (f.includes('· 决策画像')) continue;
  if (!expected.has(f)) { fs.unlinkSync(path.join(OUT_DIR, f)); pruned++; }
}

console.log(`人物页：生成 ${made} 个${pruned ? '，清理 ' + pruned + ' 个已移出名单的' : ''}`);

#!/usr/bin/env node
/*
 * inventory.js - 把会话按档位归堆，产出两样东西：
 *   groups_draft.md       人看的草稿，直接在表格里改档位
 *   tiers_resolved.json   机器看的最终档位，sync 按它分流
 *
 * 规则的唯一来源是 state/tiers.json（rules 顺序匹配 + overrides 精确覆盖）。
 * 这里不写死任何业务判断，改规则不用动代码。
 *
 * Usage: node bin/inventory.js [out.md]
 */
const fs = require('fs');
const path = require('path');
const CFG = require('./config');

const OUT = process.argv[2] || path.join(CFG.DATA, 'groups_draft.md');

const T = JSON.parse(fs.readFileSync(CFG.TIERS, 'utf8'));
const RULES = T.rules.map(r => ({ ...r, _re: new RegExp(r.re, 'i') }));
const OVER = T.overrides || {};

/* ---- 读会话文件的 frontmatter ---- */
const dir = CFG.SESSIONS;
const files = fs.readdirSync(dir).filter(f => f.endsWith('.md'));
const rows = [];
for (const f of files) {
  let head = '';
  try {
    const fd = fs.openSync(path.join(dir, f), 'r');
    const buf = Buffer.alloc(1024);
    const n = fs.readSync(fd, buf, 0, 1024, 0);
    fs.closeSync(fd);
    head = buf.subarray(0, n).toString('utf8');
  } catch (e) { continue; }
  const nameM = head.match(/^会话: (.+)$/m);
  const idM = head.match(/^会话ID: (.+)$/m);
  const kindM = head.match(/^类型: (.+)$/m);
  const cntM = head.match(/^消息数: (\d+)$/m);
  const timeM = head.match(/^更新时间: (.+)$/m);
  if (!nameM) continue;
  let name;
  try { name = JSON.parse(nameM[1]); } catch (e) { name = nameM[1]; }
  rows.push({
    file: f,
    name,
    id: idM ? idM[1] : '',
    kind: kindM ? kindM[1] : '',
    msgs: cntM ? +cntM[1] : 0,
    last: timeM ? timeM[1] : '',
  });
}

/* ---- 名字看不出类型时退回看内容。私聊占一半以上，光靠名字必然大面积归不了类 ---- */
const CONTENT_SIGNALS = [
  { id: 'work_biz', label: '工作往来', tier: 'full', note: '按内容判定，建议抽查',
    words: /订单|发货|库存|报价|折扣|返点|GMV|核销|对账|开票|达人|直播|抖店|千川|拼多多|京东|天猫|商城|上新|排期|素材|投放/ },
  { id: 'partner_dm', label: '服务商与外部对接', tier: 'full', note: '按内容判定，建议抽查',
    words: /合作|方案|报价单|合同|需求|对接|确认一下|辛苦|排期|脚本|拍摄|寄样|结算/ },
  { id: 'learn_dm', label: '学习往来', tier: 'learn', note: '按内容判定，建议抽查',
    words: /课程|训练营|作业|打卡|提示词|大模型|生财|航海|复盘|分享会|直播课/ },
  { id: 'life_dm', label: '生活往来', tier: 'life', note: '按内容判定，建议抽查',
    words: /吃饭|周末|孩子|上学|接机|机票|医院|体检|搬家|装修|生日|聚会|打球|跑步|心率|旅游|老婆|老公/ },
];

function classifyByContent(fileName) {
  let text = '';
  try {
    const fd = fs.openSync(path.join(dir, fileName), 'r');
    const buf = Buffer.alloc(8192);
    const n = fs.readSync(fd, buf, 0, 8192, 0);
    fs.closeSync(fd);
    text = buf.subarray(0, n).toString('utf8');
  } catch (e) { return null; }
  const scores = CONTENT_SIGNALS.map(s => ({ s, n: (text.match(new RegExp(s.words.source, 'g')) || []).length }));
  scores.sort((a, b) => b.n - a.n);
  return (scores[0] && scores[0].n >= 2) ? scores[0].s : null;
}

/* ---- 定档：overrides > 名字规则 > 内容判定 ---- */
for (const r of rows) {
  const ov = OVER[r.id];
  if (ov) {
    r.tier = ov.tier;
    r.group = { id: 'override', label: '人工指定', note: ov.note || '' };
    r.from = 'override';
    continue;
  }
  if (r.kind === '公众号') {
    r.tier = 'skip'; r.group = { id: 'broadcast', label: '公众号与通知', note: '单向推送，无对话价值' }; r.from = 'rule';
    continue;
  }
  if (r.kind === '自己') {
    r.tier = 'skip'; r.group = { id: 'self', label: '自己的文件传输', note: '自留备忘' }; r.from = 'rule';
    continue;
  }
  const hit = RULES.find(x => x._re.test(r.name));
  if (hit) {
    r.tier = hit.tier;
    r.group = { id: hit.id, label: hit.label, note: hit.note || '' };
    r.sensitive = !!hit.sensitive;
    r.from = 'rule';
    continue;
  }
  const byContent = classifyByContent(r.file);
  if (byContent) {
    r.tier = byContent.tier;
    r.group = { id: byContent.id, label: byContent.label, note: byContent.note };
    r.from = 'content';
    continue;
  }
  r.tier = '待定';
  r.group = { id: r.kind === '群聊' ? 'unknown_room' : 'unknown_dm',
              label: r.kind === '群聊' ? '未归类 · 群' : '未归类 · 私聊',
              note: '名字和内容都看不出类型' };
  r.from = 'none';
}

/* ---- 机器用的最终档位 ---- */
const resolved = {};
for (const r of rows) {
  resolved[r.id || r.file] = {
    tier: r.tier,
    group: r.group.label,
    gid: r.group.id,
    name: r.name,
    msgs: r.msgs,
    last: r.last,
    from: r.from,
  };
}
fs.writeFileSync(CFG.RESOLVED, JSON.stringify(resolved, null, 1));

/* ---- 人看的草稿 ---- */
const TIER_ORDER = ['full', 'learn', 'life', 'digest', 'skip', '待定'];
const groups = new Map();
for (const r of rows) {
  const key = r.tier + '|' + r.group.id;
  if (!groups.has(key)) groups.set(key, { tier: r.tier, ...r.group, sensitive: r.sensitive, items: [] });
  if (r.sensitive) groups.get(key).sensitive = true;
  groups.get(key).items.push(r);
}
const ordered = [...groups.values()].sort((a, b) => {
  const d = TIER_ORDER.indexOf(a.tier) - TIER_ORDER.indexOf(b.tier);
  if (d) return d;
  return b.items.reduce((s, x) => s + x.msgs, 0) - a.items.reduce((s, x) => s + x.msgs, 0);
});
for (const g of ordered) g.items.sort((a, b) => b.msgs - a.msgs);

const totalS = rows.length;
const totalM = rows.reduce((s, r) => s + r.msgs, 0);
const tierStat = {};
for (const r of rows) {
  tierStat[r.tier] = tierStat[r.tier] || { s: 0, m: 0 };
  tierStat[r.tier].s++; tierStat[r.tier].m += r.msgs;
}

const L = [];
L.push('# 群与会话档位草稿', '');
L.push(`自动归类 ${totalS} 个会话 / ${totalM} 条消息。改 \`~/WeChatData/state/tiers.json\` 里的 overrides 就能调整，改完重跑本脚本。`, '');
L.push('## 一、五档的含义', '');
L.push('| 档位 | 说明 | 会话 | 消息 |', '|---|---|---|---|');
for (const [k, v] of Object.entries(T.tierDefs)) {
  const st = tierStat[k] || { s: 0, m: 0 };
  L.push(`| \`${k}\` | **${v.label}**｜${v.desc} | ${st.s} | ${st.m} |`);
}
if (tierStat['待定']) L.push(`| \`待定\` | 需要你判断 | ${tierStat['待定'].s} | ${tierStat['待定'].m} |`);
L.push('');
L.push('> 档位不决定「存不存」——所有会话的全文都已经在你本机 `~/WeChatData/sessions/`，不上云。档位只决定**哪些内容会被提纯并同步到 Obsidian**。', '');
L.push('');

for (const g of ordered) {
  const m = g.items.reduce((s, x) => s + x.msgs, 0);
  L.push(`## ${g.label}　\`${g.tier}\``, '');
  L.push(`> ${g.note}${g.sensitive ? '｜含敏感内容' : ''}｜${g.items.length} 个会话 / ${m} 条 / 占 ${(m / totalM * 100).toFixed(1)}%`, '');
  L.push('| 消息数 | 会话 | 最近 | 会话ID |');
  L.push('|---|---|---|---|');
  const show = g.items.slice(0, 45);
  for (const it of show) L.push(`| ${it.msgs} | ${it.name.replace(/\|/g, '｜')} | ${it.last} | \`${it.id}\` |`);
  if (g.items.length > show.length) L.push(`| … | 另有 ${g.items.length - show.length} 个（消息量更小） | | |`);
  L.push('');
}

fs.writeFileSync(OUT, L.join('\n'));
console.log(`已生成 ${OUT}`);
console.log(`已生成 ${CFG.RESOLVED}`);
for (const k of TIER_ORDER) {
  const st = tierStat[k];
  if (st) console.log(`  ${String(st.s).padStart(4)} 会话 / ${String(st.m).padStart(6)} 条  ${k}`);
}

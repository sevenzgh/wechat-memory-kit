#!/usr/bin/env node
/*
 * sync_raw.js - 把学习档的会话原文同步进 Obsidian。
 *
 * 为什么只同步学习档：工作群里有报价、库存、人事，原文进 iCloud 意义不大；
 * 学习群（课程社群、AI 工具、直播分享）几乎不涉及业务敏感信息，原文对另一台
 * 设备有直接用——可以全文搜、可以顺着对话读，比只给提纯结果有用得多。
 *
 * 只写内容有变化的文件，避免每 5 分钟让 iCloud 重传一遍。
 *
 * Usage: node bin/sync_raw.js [--prune]
 */
const fs = require('fs');
const path = require('path');
const CFG = require('./config');

const RAW_TIERS = new Set(['learn']);
const SUBDIR = {
  learn_sc: '知识付费',
  learn_ai: 'AI学习',
  learn_dm: '学习往来',
  override: '学习社群',
};

let RESOLVED = {};
try { RESOLVED = JSON.parse(fs.readFileSync(CFG.RESOLVED, 'utf8')); } catch (e) {
  console.error('缺少档位表，先跑 node bin/inventory.js');
  process.exit(1);
}
let manifest = {};
try { manifest = JSON.parse(fs.readFileSync(CFG.MANIFEST, 'utf8')); } catch (e) {}

const outRoot = path.join(CFG.VAULT, '05_学习原文');
fs.mkdirSync(outRoot, { recursive: true });

let written = 0, unchanged = 0, missing = 0, skippedDM = 0;
const expected = new Set();

for (const [id, v] of Object.entries(RESOLVED)) {
  if (!RAW_TIERS.has(v.tier)) continue;
  /* 只同步群聊和企业微信。个人私聊被内容判成学习档的概率不低（比如聊了几句
   * 课程），但把私人对话原文推进 iCloud 的代价太大，收益又几乎没有。 */
  if (!id.endsWith('@chatroom') && !id.endsWith('@openim')) { skippedDM++; continue; }
  const file = manifest[id];
  if (!file) { missing++; continue; }
  const src = path.join(CFG.SESSIONS, file);
  if (!fs.existsSync(src)) { missing++; continue; }

  const sub = SUBDIR[v.gid] || '学习社群';
  const dir = path.join(outRoot, sub);
  fs.mkdirSync(dir, { recursive: true });
  const dst = path.join(dir, file);
  expected.add(dst);

  const body = fs.readFileSync(src);
  if (fs.existsSync(dst)) {
    const old = fs.readFileSync(dst);
    if (old.length === body.length && old.equals(body)) { unchanged++; continue; }
  }
  fs.writeFileSync(dst, body);
  written++;
}

/* 档位调整后，旧副本要清掉，否则 Obsidian 里会留下已经不是学习类的群 */
let pruned = 0;
if (process.argv.includes('--prune')) {
  const walk = d => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.md') && !expected.has(p)) { fs.unlinkSync(p); pruned++; }
    }
  };
  walk(outRoot);
}

const total = fs.readdirSync(outRoot, { withFileTypes: true })
  .filter(e => e.isDirectory())
  .map(e => {
    const d = path.join(outRoot, e.name);
    const n = fs.readdirSync(d).filter(f => f.endsWith('.md')).length;
    return `${e.name} ${n}`;
  });

console.log(`学习原文同步：新写 ${written}，未变 ${unchanged}，缺文件 ${missing}` +
  (skippedDM ? `，跳过私聊 ${skippedDM}` : '') +
  (pruned ? `，清理 ${pruned}` : ''));
if (total.length) console.log('  ' + total.join('｜'));

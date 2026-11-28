#!/usr/bin/env node
/*
 * plain_report.js — 生成「微信明文存储覆盖率」报告（Markdown）。
 *
 *   node bin/plain_report.js
 *
 * 把微信 db_storage 下所有 .db 与 state/plain 下的明文逐一对照，
 * 标出源大小、表数、能否打开，缺哪些一眼看到。
 * 输出：<DATA>/PLAIN_REPORT.md
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const CFG = require('./config');

const PLAIN = CFG.PLAIN;
const OUT_MD = path.join(path.dirname(CFG.STATE), 'PLAIN_REPORT.md');
const DB = CFG.DB_STORAGE;
if (!DB) { console.error('找不到微信数据目录'); process.exit(1); }

/* 每个库干什么用——报告里写人话 */
const PURPOSE = {
  'message/message_': '私聊+群聊正文（按年切分）',
  'message/biz_message_': '公众号/服务号消息',
  'message/message_fts.db': '消息全文索引',
  'message/media_0.db': '聊天附件索引（图片/视频/语音）',
  'message/message_resource.db': '消息资源引用',
  'message/weclaw.db': '企微互通消息',
  'contact/contact.db': '联系人/群成员',
  'contact/contact_fts.db': '联系人搜索索引',
  'session/session.db': '会话列表',
  'sns/sns.db': '朋友圈',
  'favorite/favorite.db': '收藏（含聊天收藏）',
  'favorite/favorite_fts.db': '收藏搜索索引',
  'bizchat/bizchat.db': '企业微信会话',
  'chatbot/chatbot_message.db': '微信AI助手消息',
  'emoticon/emoticon.db': '表情包',
  'head_image/head_image.db': '头像',
  'general/general.db': '通用设置/红包/转账',
  'hardlink/hardlink.db': '文件硬链接',
  'migrate/unspportmsg.db': '迁移未支持的消息',
  'solitaire/solitaire.db': '群接龙',
  'third_app_icon/third_app_icon.db': '小程序图标',
};

function purpose(rel) {
  if (PURPOSE[rel]) return PURPOSE[rel];
  if (/^message\/message_\d+\.db$/.test(rel)) return PURPOSE['message/message_'];
  if (/^message\/biz_message_\d+\.db$/.test(rel)) return PURPOSE['message/biz_message_'];
  return '—';
}

function walk(dir, base, acc) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, base, acc);
    else if (e.name.endsWith('.db')) acc.push(path.relative(base, p));
  }
  return acc;
}

const all = walk(DB, DB, []).sort();
const rows = [];
let okCount = 0, okBytes = 0, missBytes = 0;

for (const rel of all) {
  const src = path.join(DB, rel);
  const srcSize = fs.statSync(src).size;
  const out = path.join(PLAIN, path.basename(rel).replace(/\.db$/, '.plain.db'));
  const has = fs.existsSync(out) && fs.statSync(out).size > 0;
  let tables = '-', readable = false;
  if (has) {
    try {
      tables = execFileSync('sqlite3', [out, "select count(*) from sqlite_master where type='table';"],
        { encoding: 'utf8' }).trim();
      readable = true;
      okCount++; okBytes += srcSize;
    } catch (e) { readable = false; }
  } else { missBytes += srcSize; }
  rows.push({ rel, srcSize, has, readable, tables, purpose: purpose(rel) });
}

const mb = n => (n / 1048576).toFixed(1) + 'MB';
const now = new Date();
const p = n => String(n).padStart(2, '0');
const stamp = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())} ${p(now.getHours())}:${p(now.getMinutes())}`;

const lines = [];
lines.push('# 微信明文存储报告');
lines.push('');
lines.push(`生成时间：${stamp}`);
lines.push(`源目录：\`${DB}\``);
lines.push(`明文目录：\`${PLAIN}\``);
lines.push('');
lines.push('## 总览');
lines.push('');
lines.push(`- 磁盘上共 **${all.length}** 个加密库`);
lines.push(`- 已解密 **${okCount}** 个（${mb(okBytes)} 明文），可正常读取 ${rows.filter(r => r.readable).length} 个`);
lines.push(`- 未解密 **${all.length - okCount}** 个（${mb(missBytes)}）`);
lines.push('');
lines.push('## 明细');
lines.push('');
lines.push('| 库 | 用途 | 源大小 | 表数 | 状态 |');
lines.push('|---|---|---|---|---|');
for (const r of rows) {
  const st = r.has ? (r.readable ? '已明文' : '已解密但打不开') : '待抓密钥';
  lines.push(`| \`${r.rel}\` | ${r.purpose} | ${mb(r.srcSize)} | ${r.tables} | ${st} |`);
}
lines.push('');
lines.push('## 怎么刷新');
lines.push('');
lines.push('微信一直在写库，明文是快照。重新同步：');
lines.push('');
lines.push('```');
lines.push('node bin/decrypt_all.js          # 只补解变过的库');
lines.push('node bin/build_index.js          # 重建检索索引');
lines.push('```');

const md = lines.join('\n') + '\n';
fs.mkdirSync(path.dirname(OUT_MD), { recursive: true });
fs.writeFileSync(OUT_MD, md);
console.log(md);
console.log(`已写入 ${OUT_MD}`);

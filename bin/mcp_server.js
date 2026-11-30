#!/usr/bin/env node
/*
 * mcp_server.js - 把本地微信索引暴露成 MCP 工具，给另一台机器的 AI 用。
 *
 * 为什么要单独做个服务，而不是让 mini 直接读文件：
 *   mini 上没有 node，也没有原文（原文在 Air 的 ~/WeChatData，不进 iCloud）。
 *   所以由 Air 提供检索能力，mini 上的 WorkBuddy 连过来，像调用其他工具一样用。
 *
 * 安全边界：
 *   - 本机永远只绑 127.0.0.1；对外只绑 Tailscale 地址，不绑 0.0.0.0，Wi-Fi/公网都进不来；
 *   - 要 Bearer token，token 存在本地 state/mcp_token（600），不进任何笔记；
 *   - 只读，没有任何写接口。
 *
 * 2026-11-30：Tailscale 没起来时不再「起不来就死」——
 *   先把 127.0.0.1 绑上（插件健康检查、本机自查都能过，不再连环 spawn），
 *   再每 30 秒看一眼 Tailscale 地址有没有出现，出现了当场补绑，
 *   地址消失（Tailscale 关了）就把对外那份关掉，等它回来。
 *   以前是启动时直接 bind Tailscale IP，IP 不在就 EADDRNOTAVAIL 退出，
 *   表现就是「Tailscale 一断，mini 再也连不上，除非手动重启服务」。
 *
 * 启动：node bin/mcp_server.js
 * 接口：POST http://<tailscale-ip>:8799/mcp
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const Database = require('better-sqlite3-multiple-ciphers');

const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { z } = require('zod');

const CFG = require('./config');

const IDX_DB = path.join(CFG.DATA, 'index', 'search.db');
const TOKEN_FILE = path.join(CFG.STATE, 'mcp_token');
const ACCESS_LOG = path.join(CFG.STATE, 'mcp_access.log');
const PORT = parseInt(process.env.WX_MCP_PORT || '8799', 10);

/* ---------- token ---------- */
if (!fs.existsSync(TOKEN_FILE)) {
  fs.writeFileSync(TOKEN_FILE, require('crypto').randomBytes(24).toString('hex'), { mode: 0o600 });
}
const TOKEN = fs.readFileSync(TOKEN_FILE, 'utf8').trim();

/* ---------- db ---------- */
if (!fs.existsSync(IDX_DB)) {
  console.error('索引不存在，先跑 node bin/build_index.js --rebuild');
  process.exit(1);
}
const db = new Database(IDX_DB, { readonly: true, fileMustExist: true });

const COLS = 'id, session_id, session, kind, tier, is_group, ts, ts_text, sender, body';

/* 命中词前后各取 40 字，方便 AI 判断相关性而不用整段读 */
function snippet(body, term) {
  const i = term ? body.toLowerCase().indexOf(term.toLowerCase()) : -1;
  if (i < 0) return body.slice(0, 110);
  const a = Math.max(0, i - 34), b = Math.min(body.length, i + term.length + 46);
  return (a > 0 ? '…' : '') + body.slice(a, b) + (b < body.length ? '…' : '');
}

function dayStart(s) {
  const m = String(s).match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (!m) return null;
  return Math.floor(new Date(+m[1], +m[2] - 1, +m[3], 0, 0, 0).getTime() / 1000);
}
function dayEnd(s) {
  const m = String(s).match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (!m) return null;
  return Math.floor(new Date(+m[1], +m[2] - 1, +m[3], 23, 59, 59).getTime() / 1000);
}

/* ---------- tools ---------- */
const server = new McpServer({ name: 'wechat-archive', version: '1.0.0' });

server.registerTool('wechat_search', {
  title: '搜索微信聊天记录',
  annotations: { readOnlyHint: true },
  description:
    '在全部微信聊天记录里按关键词检索（已解密到本地，覆盖 2018 年至今全部历史）。' +
    '支持多个关键词（空格分隔），返回时间、会话、发送者、命中片段。' +
    '拿到结果后可用 wechat_context 取某条消息前后的对话。',
  inputSchema: {
    query: z.string().describe('关键词，多个用空格分隔。中文两字词也可以，如「氨糖 库存」'),
    mode: z.enum(['all', 'any']).optional().describe('all=同时包含所有词（默认），any=包含任一'),
    session: z.string().optional().describe('只搜会话名或发送者包含该词的记录'),
    since: z.string().optional().describe('起始日期 YYYY-MM-DD'),
    until: z.string().optional().describe('截止日期 YYYY-MM-DD'),
    tier: z.array(z.string()).optional().describe('限定档位：full(工作) learn(学习) digest(趋势) life(生活) 待定'),
    limit: z.number().int().min(1).max(60).optional().describe('返回条数，默认 20'),
  },
}, async (a) => {
  const terms = String(a.query || '').trim().split(/\s+/).filter(Boolean);
  if (!terms.length) return { content: [{ type: 'text', text: '请给出关键词' }] };

  const where = [];
  const params = [];
  const join = a.mode === 'any' ? ' OR ' : ' AND ';
  where.push('(' + terms.map(() => 'body LIKE ?').join(join) + ')');
  terms.forEach(t => params.push('%' + t + '%'));

  if (a.session) { where.push('(session LIKE ? OR sender LIKE ?)'); params.push('%' + a.session + '%', '%' + a.session + '%'); }
  const s1 = a.since && dayStart(a.since), s2 = a.until && dayEnd(a.until);
  if (s1) { where.push('ts >= ?'); params.push(s1); }
  if (s2) { where.push('ts <= ?'); params.push(s2); }
  if (a.tier && a.tier.length) { where.push(`tier IN (${a.tier.map(() => '?').join(',')})`); params.push(...a.tier); }

  const limit = a.limit || 20;
  const sql = `SELECT ${COLS} FROM messages WHERE ${where.join(' AND ')} ORDER BY ts DESC LIMIT ?`;
  const rows = db.prepare(sql).all(...params, limit);
  const total = db.prepare(`SELECT count(*) c FROM messages WHERE ${where.join(' AND ')}`).get(...params).c;

  if (!rows.length) {
    return { content: [{ type: 'text', text: `没有找到包含「${terms.join(' ')}」的记录。` }] };
  }
  const out = rows.map(r => ({
    id: r.id,
    time: r.ts_text,
    session: r.session,
    tier: r.tier,
    sender: r.sender,
    snippet: snippet(r.body, terms[0]),
  }));
  return {
    content: [{
      type: 'text',
      text: `共 ${total} 条命中，显示最近 ${rows.length} 条：\n` + JSON.stringify(out, null, 1),
    }],
  };
});

server.registerTool('wechat_context', {
  title: '取某条消息的上下文',
  annotations: { readOnlyHint: true },
  description: '给一个消息 id（来自 wechat_search 的结果），返回同一会话中它前后各若干条消息，按时间顺序。',
  inputSchema: {
    id: z.number().int().describe('消息 id'),
    before: z.number().int().min(0).max(30).optional().describe('往前几条，默认 8'),
    after: z.number().int().min(0).max(30).optional().describe('往后几条，默认 8'),
  },
}, async (a) => {
  const m = db.prepare(`SELECT ${COLS} FROM messages WHERE id = ?`).get(a.id);
  if (!m) return { content: [{ type: 'text', text: '找不到该消息 id' }] };

  const nb = a.before == null ? 8 : a.before;
  const na = a.after == null ? 8 : a.after;
  const before = nb ? db.prepare(
    `SELECT ${COLS} FROM messages WHERE session_id = ? AND (ts < ? OR (ts = ? AND id < ?))
     ORDER BY ts DESC, id DESC LIMIT ?`).all(m.session_id, m.ts, m.ts, m.id, nb).reverse() : [];
  const after = na ? db.prepare(
    `SELECT ${COLS} FROM messages WHERE session_id = ? AND (ts > ? OR (ts = ? AND id > ?))
     ORDER BY ts ASC, id ASC LIMIT ?`).all(m.session_id, m.ts, m.ts, m.id, na) : [];

  const line = r => `[${r.ts_text}] ${r.sender}: ${r.body.slice(0, 300)}` + (r.id === m.id ? '   ←本条' : '');
  const text = `会话：${m.session}（${m.kind}｜${m.tier}）\n` +
    [...before, m, ...after].map(line).join('\n');
  return { content: [{ type: 'text', text }] };
});

server.registerTool('wechat_sessions', {
  title: '列出会话',
  annotations: { readOnlyHint: true },
  description: '按消息量排序列出会话，可按名称关键词或档位过滤。用于了解"和谁聊过"、"哪个群在聊这个"。',
  inputSchema: {
    match: z.string().optional().describe('会话名包含该词'),
    tier: z.string().optional().describe('档位：full learn digest life skip 待定'),
    limit: z.number().int().min(1).max(100).optional().describe('默认 30'),
  },
}, async (a) => {
  const where = [];
  const params = [];
  if (a.match) { where.push('session LIKE ?'); params.push('%' + a.match + '%'); }
  if (a.tier) { where.push('tier = ?'); params.push(a.tier); }
  const sql = `SELECT session, session_id, tier, kind, count(*) n, max(ts_text) last
               FROM messages ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
               GROUP BY session_id ORDER BY n DESC LIMIT ?`;
  const rows = db.prepare(sql).all(...params, a.limit || 30);
  return { content: [{ type: 'text', text: JSON.stringify(rows, null, 1) }] };
});

/* ---------- 人物视图 ----------
 * 为什么按 wxid 而不是名字聚合：同一个人在不同群显示不同群昵称，
 * 不同人也可能重名。sender_id 是微信内部的 wxid，跨群唯一。
 * 覆盖率 99.3%（剩下 0.7% 是系统消息/推送，本来就不该算到人头上）。 */
let NAME_MAP = {};
try { NAME_MAP = JSON.parse(fs.readFileSync(path.join(CFG.STATE, 'name_map.json'), 'utf8')); } catch (e) {}
const SELF_ID = 'fenfeizhiye';

function personCandidates(q) {
  const key = String(q).trim().toLowerCase();
  const out = [];
  for (const [wxid, v] of Object.entries(NAME_MAP)) {
    if (wxid === SELF_ID) continue;
    const names = [v.n, v.r, v.k, v.a].filter(Boolean).map(x => String(x).toLowerCase());
    if (!names.some(n => n.includes(key)) && !wxid.toLowerCase().includes(key)) continue;
    const c = db.prepare('SELECT count(*) c, max(ts_text) last FROM messages WHERE sender_id = ?').get(wxid);
    if (!c.c) continue;
    const rooms = db.prepare(
      'SELECT session FROM messages WHERE sender_id = ? GROUP BY session_id ORDER BY count(*) DESC LIMIT 4'
    ).all(wxid).map(r => r.session);
    out.push({ wxid, name: v.n || v.k || v.r || wxid, count: c.c, last: c.last, rooms });
  }
  out.sort((a, b) => b.count - a.count);
  return out.slice(0, 12);
}

server.registerTool('wechat_person', {
  title: '按人聚合发言',
  annotations: { readOnlyHint: true },
  description:
    '把一个人在全部会话里的发言聚合起来（私聊 + 他待的所有群），按 wxid 精确识别，不受群昵称影响。' +
    '两种用法：① 只给 name 模糊找人，返回候选和各自的活跃情况；' +
    '② 给 wxid 取发言明细。用于了解某人最近在交代什么、关注什么、说话与决策习惯。',
  inputSchema: {
    name: z.string().optional().describe('姓名、备注或微信号的任意片段，用于模糊找人'),
    wxid: z.string().optional().describe('精确 wxid，来自 name 查询返回的候选'),
    since: z.string().optional().describe('起始日期 YYYY-MM-DD'),
    until: z.string().optional().describe('截止日期 YYYY-MM-DD'),
    scope: z.enum(['all', 'private', 'group']).optional().describe('只看私聊/只看群聊，默认全部'),
    limit: z.number().int().min(1).max(200).optional().describe('返回最近多少条，默认 40'),
  },
}, async (a) => {
  let target = a.wxid;

  if (!target) {
    if (!a.name) return { content: [{ type: 'text', text: '请给出 name（模糊）或 wxid（精确）' }] };
    const list = personCandidates(a.name);
    if (!list.length) {
      return { content: [{ type: 'text', text: `没有找到名字含「${a.name}」且有发言记录的人。` }] };
    }
    if (list.length > 1) {
      const lines = list.map((c, i) =>
        `${i + 1}. ${c.name}　wxid: ${c.wxid}　${c.count} 条　最近 ${c.last}\n   常在：${c.rooms.join('、')}`
      ).join('\n');
      return {
        content: [{
          type: 'text',
          text: `找到 ${list.length} 个可能的人，选定后用 wxid 再查一次：\n${lines}`,
        }],
      };
    }
    target = list[0].wxid;
  }

  const v = NAME_MAP[target] || {};
  const dispName = v.n || v.k || v.r || target;

  const where = ['sender_id = ?'];
  const params = [target];
  if (a.scope === 'group') where.push('is_group = 1');
  if (a.scope === 'private') where.push('is_group = 0');
  const s1 = a.since && dayStart(a.since), s2 = a.until && dayEnd(a.until);
  if (s1) { where.push('ts >= ?'); params.push(s1); }
  if (s2) { where.push('ts <= ?'); params.push(s2); }
  const w = where.join(' AND ');

  const span = db.prepare(`SELECT count(*) c, min(ts_text) a, max(ts_text) b FROM messages WHERE ${w}`).get(...params);
  if (!span.c) {
    return { content: [{ type: 'text', text: `${dispName} 在该条件下没有发言记录。` }] };
  }

  const dist = db.prepare(
    `SELECT session, kind, count(*) n, max(ts_text) last FROM messages WHERE ${w}
     GROUP BY session_id ORDER BY n DESC`
  ).all(...params);

  const rows = db.prepare(
    `SELECT ts_text, session, is_group, body FROM messages WHERE ${w} ORDER BY ts DESC LIMIT ?`
  ).all(...params, a.limit || 40);

  const summary = [
    `人物：${dispName}（wxid: ${target}${v.a ? '，微信号 ' + v.a : ''}）`,
    `发言：${span.c} 条，时间跨度 ${span.a} ~ ${span.b}`,
    `分布：${dist.length} 个会话`,
    ...dist.slice(0, 10).map(d => `  - ${d.session}（${d.kind}）${d.n} 条，最近 ${d.last}`),
    dist.length > 10 ? `  …另有 ${dist.length - 10} 个会话` : '',
    '',
    `最近 ${rows.length} 条发言（倒序）：`,
    ...rows.map(r => `[${r.ts_text}]${r.is_group ? '【群】' : '【私聊】'} ${r.session}: ${r.body.slice(0, 240)}`),
  ].filter(Boolean).join('\n');

  return { content: [{ type: 'text', text: summary }] };
});

server.registerTool('wechat_stats', {
  title: '微信数据概览',
  annotations: { readOnlyHint: true },
  description: '返回索引覆盖的时间范围、总条数、各档位分布、消息量最大的会话。',
  inputSchema: {},
}, async () => {
  const span = db.prepare('SELECT min(ts_text) a, max(ts_text) b, count(*) c FROM messages').get();
  const tiers = db.prepare('SELECT tier, count(*) c FROM messages GROUP BY tier ORDER BY c DESC').all();
  const top = db.prepare('SELECT session, tier, count(*) n FROM messages GROUP BY session_id ORDER BY n DESC LIMIT 10').all();
  return {
    content: [{
      type: 'text',
      text: JSON.stringify({ 总量: span.c, 时间范围: [span.a, span.b], 档位: tiers, 最大会话: top }, null, 1),
    }],
  };
});

/* ---------- http ---------- */
/* 访问日志：只记来源 IP、方法、是否放行、工具名。
 * 目的是能确认"mini 到底连上没有"，不记任何聊天内容。 */
function logAccess(ip, method, pathname, ok, tool, note) {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
    `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  const line = [
    stamp,
    ip,
    method,
    pathname,
    ok ? 'OK' : 'DENY',
    tool || '-',
    note || '',
  ].join('\t');
  try { fs.appendFileSync(ACCESS_LOG, line + '\n'); } catch (e) {}
  console.log('[access] ' + line);
}

function authorized(req, url) {
  const h = req.headers.authorization || '';
  if (h.startsWith('Bearer ') && h.slice(7) === TOKEN) return true;
  return url.searchParams.get('token') === TOKEN;
}

const handler = async (req, res) => {
  const url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  const ip = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');

  if (url.pathname === '/health') {
    logAccess(ip, req.method, '/health', true, '-', '健康检查');
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, count: db.prepare('SELECT count(*) c FROM messages').get().c }));
  }

  if (url.pathname !== '/mcp') { res.writeHead(404); return res.end('not found'); }
  if (!authorized(req, url)) {
    logAccess(ip, req.method, '/mcp', false, '-', 'token 不对');
    res.writeHead(401, { 'content-type': 'application/json' });
    return res.end('{"error":"unauthorized"}');
  }

  if (req.method !== 'POST') { res.writeHead(405); return res.end('method not allowed'); }

  let raw = '';
  for await (const chunk of req) raw += chunk;
  let body;
  try { body = raw ? JSON.parse(raw) : undefined; } catch (e) {
    logAccess(ip, req.method, '/mcp', true, '-', 'JSON 解析失败');
    res.writeHead(400, { 'content-type': 'application/json' });
    return res.end('{"jsonrpc":"2.0","error":{"code":-32700,"message":"parse error"},"id":null}');
  }

  const tool = body && body.method === 'tools/call' && body.params ? body.params.name : (body && body.method) || '-';
  logAccess(ip, req.method, '/mcp', true, tool);

  /* 无状态模式：每个请求一个 transport，不保存会话。
   * 这样服务重启、mini 断线重连都不需要重新握手。 */
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on('close', () => transport.close());
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
};

/* ---------- 监听：本机那份先站稳，对外那份随时补 ---------- */
const listeners = new Map(); // addr -> server

function listenOn(addr) {
  return new Promise(resolve => {
    const s = http.createServer(handler);
    const fail = e => resolve({ ok: false, code: e.code, msg: e.message });
    s.once('error', fail);
    s.listen(PORT, addr, () => {
      s.removeListener('error', fail);
      s.on('error', e => console.error(`[mcp] ${addr} 监听出错：${e.message}`));
      listeners.set(addr, s);
      resolve({ ok: true });
    });
  });
}

/* 这个地址现在还挂在某张网卡上吗（Tailscale 关了就没） */
function ifaceHas(ip) {
  const nis = require('os').networkInterfaces();
  return Object.values(nis).some(list => list && list.some(i => i.address === ip));
}

/* Tailscale 的地址段是 100.64.0.0/10。不写死具体 IP：
 * 换机器、换 tailnet、IP 变了都能自己认出来。 */
function tailscaleIps() {
  const nis = require('os').networkInterfaces();
  const out = [];
  for (const list of Object.values(nis)) {
    for (const i of list || []) {
      if (i.family !== 'IPv4' && i.family !== 4) continue;
      const [a, b] = i.address.split('.').map(Number);
      if (a === 100 && b >= 64 && b <= 127) out.push(i.address);
    }
  }
  return out;
}

/* 要对外绑哪些地址：显式指定就只绑它，否则自动认所有 Tailscale 地址 */
function targets() {
  return process.env.WX_MCP_HOST ? [process.env.WX_MCP_HOST] : tailscaleIps();
}

async function ensurePublic() {
  const want = new Set(targets());

  // 已经绑了但地址没了 → 关掉
  for (const [addr, s] of [...listeners]) {
    if (addr === '127.0.0.1') continue;
    if (!want.has(addr) || !ifaceHas(addr)) {
      try { s.close(); } catch (e) { /* ignore */ }
      listeners.delete(addr);
      console.log(`[mcp] ${addr} 下线（网卡上没了），暂停对外监听，等它回来`);
    }
  }

  // 想要的地址出现了但还没绑 → 补绑
  for (const addr of want) {
    if (listeners.has(addr) || !ifaceHas(addr)) continue;
    const r = await listenOn(addr);
    if (r.ok) console.log(`[mcp] ✓ 对外已就绪：http://${addr}:${PORT}/mcp`);
    else console.error(`[mcp] 绑定 ${addr} 失败：${r.code || r.msg}`);
  }
}

(async () => {
  const lo = await listenOn('127.0.0.1');
  if (!lo.ok) {
    if (lo.code === 'EADDRINUSE') {
      console.log(`[mcp] 已有实例在跑（127.0.0.1:${PORT} 被占用），本进程退出，避免拉起一堆重复服务`);
      process.exit(0);
    }
    console.error(`[mcp] 本机监听失败：${lo.code || lo.msg}`);
  } else {
    console.log(`[mcp] 本机 127.0.0.1:${PORT} 就绪`);
  }
  await ensurePublic();
  const timer = setInterval(ensurePublic, 30000);
  timer.unref();
  console.log(`[mcp] 索引 ${db.prepare('SELECT count(*) c FROM messages').get().c} 条，只读，token 在 state/mcp_token`);
})();

function shutdown() {
  for (const s of listeners.values()) { try { s.close(); } catch (e) { /* ignore */ } }
  try { db.close(); } catch (e) {}
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

/*
 * config.js - 全项目唯一的路径来源，也是唯一做「环境探测」的地方。
 *
 * 分层原则（重要，别随意打破）：
 *   ~/WeChatData        本地数据根，永不上云。原始库、会话全文、映射表、索引都在这里。
 *   VAULT               Obsidian 库（通常放 iCloud），只放提纯产物（待办/主题/人物）。
 *   本仓库 bin/         只有代码，不含任何数据。
 *
 * 换一台电脑要改的东西全在这里：微信数据目录、自己的 wxid、vault 位置都靠自动探测，
 * 探测不到才回落到 state/config.local.json 里的手工值。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const DATA = process.env.WECHAT_DATA_ROOT || path.join(os.homedir(), 'WeChatData');
const STATE = path.join(DATA, 'state');

/* ---------- 本地覆盖（由 setup.js 写入，可选） ---------- */
function readLocal() {
  try {
    return JSON.parse(fs.readFileSync(path.join(STATE, 'config.local.json'), 'utf8'));
  } catch (e) {
    return {};
  }
}
const local = readLocal();

/* ---------- 找微信的 db_storage ----------
 * 微信 4.x 的数据目录形如：
 *   ~/Library/Containers/com.tencent.xinWeChat/Data/Documents/xwechat_files/<wxid>_<4位>/db_storage
 * 一个账号一个目录。多账号登录过就会有好几个，取 message_0.db 最新的那个。
 * 也支持把 db_storage 拷到别处（拷出来再解密，不必碰原库），用 WECHAT_DB_STORAGE 指定。
 */
/* 多账号时不许瞎猜。
 * 一台机器登过两个号，各有一个 <wxid>_<hash> 目录，光比文件新旧会选错——
 * 老号刚同步过也可能比新号新。所以：
 *   1. WECHAT_ACCOUNT=<wxid 或目录名> / config.local.json 的 account 优先，精确命中
 *   2. 没指定就按最新挑，但把全部候选打到 stderr 并落盘 state/accounts.json，
 *      让用户看得见「我到底解的是哪个号」，而不是悄悄解错。
 */
const ACCOUNT = process.env.WECHAT_ACCOUNT || local.account || '';
let EXPLICIT_HIT = false;   /* 显式指定的账号是否真的命中，用于 accounts.json 标注 */

function detectDbStorage() {
  if (process.env.WECHAT_DB_STORAGE) return process.env.WECHAT_DB_STORAGE;
  if (local.dbStorage) return local.dbStorage;

  /* 显式指定账号时，直接从容器目录里取，跳过「最新」判断 */
  if (ACCOUNT) {
    const base0 = path.join(
      os.homedir(),
      'Library/Containers/com.tencent.xinWeChat/Data/Documents/xwechat_files'
    );
    try {
      const hit = fs.readdirSync(base0).filter(n => n === ACCOUNT || n.startsWith(ACCOUNT + '_'));
      if (hit.length) {
        const dir = path.join(base0, hit[0], 'db_storage');
        if (fs.existsSync(dir)) {
          EXPLICIT_HIT = true;
          /* 早退路径也要留痕，否则 accounts.json 会一直是上一次自动探测的内容 */
          try {
            fs.mkdirSync(STATE, { recursive: true });
            fs.writeFileSync(
              path.join(STATE, 'accounts.json'),
              JSON.stringify({
                picked: hit[0],
                chosen_by: 'explicit',
                candidates: hit.map(n => ({
                  dirName: n,
                  wxid: (n.match(/^(.+)_[0-9a-zA-Z]{4}$/) || [])[1] || '',
                })),
              }, null, 2) + '\n'
            );
          } catch (e) { /* 写不了就算了 */ }
          return dir;
        }
      }
      console.error(`[config] 指定的账号 "${ACCOUNT}" 没找到容器目录，回落到自动探测`);
    } catch (e) { /* 容器不存在，走自动探测 */ }
  }

  const base = path.join(
    os.homedir(),
    'Library/Containers/com.tencent.xinWeChat/Data/Documents/xwechat_files'
  );
  if (!fs.existsSync(base)) return '';

  const cands = [];
  for (const name of fs.readdirSync(base)) {
    const dir = path.join(base, name, 'db_storage');
    if (!fs.existsSync(dir)) continue;
    if (!fs.existsSync(path.join(dir, 'message'))) continue;
    let t = 0;
    for (const f of ['message', 'contact', 'session']) {
      const p = path.join(dir, f);
      try {
        for (const x of fs.readdirSync(p)) {
          t = Math.max(t, fs.statSync(path.join(p, x)).mtimeMs);
        }
      } catch (e) { /* 目录缺失不影响 */ }
    }
    cands.push({ dir, name, t });
  }
  cands.sort((a, b) => b.t - a.t);

  /* 落盘候选清单：出问题时先看这个文件，就知道机器上到底有几个号 */
  if (cands.length) {
    try {
      fs.mkdirSync(STATE, { recursive: true });
      fs.writeFileSync(
        path.join(STATE, 'accounts.json'),
        JSON.stringify({
          picked: cands[0].name,
          chosen_by: EXPLICIT_HIT ? 'explicit' : 'newest',
          candidates: cands.map(c => ({
            dirName: c.name,
            wxid: (c.name.match(/^(.+)_[0-9a-zA-Z]{4}$/) || [])[1] || '',
            lastModified: new Date(c.t).toISOString(),
          })),
        }, null, 2) + '\n'
      );
    } catch (e) { /* 写不了就算了，不影响主流程 */ }
  }

  /* 多个号必须让人看见，否则「解出来怎么不是我说话的那个号」要排查很久 */
  if (cands.length > 1) {
    console.error(`[config] 发现 ${cands.length} 个微信账号目录，本次使用：${cands[0].name}`);
    for (const c of cands) {
      console.error(`         ${c === cands[0] ? '→' : ' '} ${c.name}  (${new Date(c.t).toLocaleString()})`);
    }
    console.error('         解错了号就设 WECHAT_ACCOUNT=<wxid 或目录名> 重跑。');
  }

  return cands.length ? cands[0].dir : '';
}

const DB_STORAGE = detectDbStorage();

/* ---------- 自己的 wxid ----------
 * 目录名是 <wxid>_<4位hash>，去掉尾巴就是本人 wxid。
 * 用途：把「我发的」和「别人发的」分开（待办只看别人交代的事、检索时排除自己）。
 * 拿不到就留空，脚本会退化成「按发送者名判断」，不影响主流程。
 */
const SELF = local.selfId || (() => {
  /* DB_STORAGE 是 .../<wxid>_<hash>/db_storage，所以要看它的父目录名 */
  const m = path.basename(path.dirname(DB_STORAGE)).match(/^(.+)_[0-9a-zA-Z]{4}$/);
  return m ? m[1] : '';
})();

/* ---------- Obsidian 库 ----------
 * 优先环境变量，其次 config.local.json，最后按常见位置猜一个。
 * 注意：vault 名字是用户的自由，不要写死成某个人的库名。
 */
const VAULT = process.env.WECHAT_VAULT || local.vault || (() => {
  const icloud = path.join(os.homedir(), 'Library/Mobile Documents/iCloud~md~obsidian/Documents');
  try {
    const dirs = fs.readdirSync(icloud).filter(n => !n.startsWith('.'));
    for (const n of dirs) {
      if (n.includes('微信')) return path.join(icloud, n);
    }
  } catch (e) { /* 没装 Obsidian 或没开 iCloud */ }
  return path.join(os.homedir(), 'WeChatVault');
})();

module.exports = {
  DATA,
  STATE,
  PLAIN: path.join(STATE, 'plain'),
  SESSIONS: path.join(DATA, 'sessions'),
  /* 第一环（提取）的机器可读出口：messages.jsonl + manifest.json */
  EXPORT: path.join(DATA, 'export'),
  ARCHIVE: path.join(DATA, 'archive'),
  INDEX: path.join(DATA, 'index'),

  DBKEYS: path.join(STATE, 'dbkeys.json'),
  NAME_MAP: path.join(STATE, 'name_map.json'),
  MANIFEST: path.join(STATE, 'export_manifest.json'),
  TOPICS: path.join(STATE, 'topics.json'),
  TIERS: path.join(STATE, 'tiers.json'),
  PEOPLE: path.join(STATE, 'people.json'),
  /* 解析后的每会话档位，sync 直接读它做分流 */
  RESOLVED: path.join(STATE, 'tiers_resolved.json'),

  /* 会话黑名单 / 通知噪声规则（不索引、不导出） */
  SKIP: path.join(STATE, 'skip_sessions.json'),

  /* 微信自己的数据目录（只读，绝不修改） */
  DB_STORAGE,

  /* 本人 wxid */
  SELF,

  /* Obsidian 库：只进提纯结果 */
  VAULT,
};

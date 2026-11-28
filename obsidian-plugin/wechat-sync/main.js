/*
 * 微信消息同步 - Obsidian 插件
 *
 * 定时调用本机 sync.sh，把微信数据库解密导出成 Markdown。
 * 之所以不用 launchd：有些机器的 launchd 拒绝加载第三方 agent（bootstrap 报 EIO），
 * 而 Obsidian 反正常驻，就让它当这个调度器。
 *
 * 路径不写死：install.sh 会把工具包位置写进 ~/WeChatData/state/kit_dir，
 * 插件读它。所以包放在哪都能用，搬目录后重跑一次 install.sh 即可。
 */
const { Plugin, PluginSettingTab, Setting, Notice } = require('obsidian');
const { execFile, spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

/* 加载探针：插件静默不工作时，至少能从文件里看出卡在哪一步 */
const PROBE = '/tmp/wechat_sync_plugin.log';
function probe(msg) {
  try {
    const d = new Date();
    const p = n => String(n).padStart(2, '0');
    fs.appendFileSync(PROBE, `[${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}] ${msg}\n`);
  } catch (e) { /* ignore */ }
}
probe('模块已加载');

const STATE_DIR = path.join(os.homedir(), 'WeChatData', 'state');

const DEFAULTS = {
  enabled: true,
  intervalMinutes: 5,
  /* 以下留空 = 自动解析。手工填了就用填的。 */
  kitDir: '',
  script: '',
  mcpHost: '',
  mcpPort: 8799,
};

/* 工具包位置：设置里填的 → install.sh 写的 → 环境变量 */
function resolveKitDir(settings) {
  if (settings.kitDir && fs.existsSync(settings.kitDir)) return settings.kitDir;
  try {
    const p = fs.readFileSync(path.join(STATE_DIR, 'kit_dir'), 'utf8').trim();
    if (p && fs.existsSync(p)) return p;
  } catch (e) { /* 没装过 */ }
  if (process.env.WECHAT_KIT_DIR) return process.env.WECHAT_KIT_DIR;
  return '';
}

/* 检索服务的实际监听地址：服务启动时写 state/mcp_addr。
 * 不猜 —— 它可能绑在 Tailscale IP 上，那时 127.0.0.1 是连不上的。 */
function resolveMcpAddr(settings) {
  try {
    const a = fs.readFileSync(path.join(STATE_DIR, 'mcp_addr'), 'utf8').trim();
    if (a) return a;
  } catch (e) { /* 服务还没起过 */ }
  return (settings.mcpHost || '127.0.0.1') + ':' + (Number(settings.mcpPort) || 8799);
}

/* node 可能装在版本化目录里，每次现找，且只认 >= 22 */
function findNode() {
  const cands = [];
  const base = path.join(os.homedir(), '.workbuddy', 'binaries', 'node', 'versions');
  try {
    const vs = fs.readdirSync(base).sort();
    for (let i = vs.length - 1; i >= 0; i--) cands.push(path.join(base, vs[i], 'bin', 'node'));
  } catch (e) { /* ignore */ }
  cands.push('/opt/homebrew/bin/node', '/usr/local/bin/node');
  for (const p of cands) {
    try {
      if (!fs.existsSync(p)) continue;
      const major = parseInt(
        require('child_process').execFileSync(p, ['-p', "process.versions.node.split('.')[0]"], { encoding: 'utf8' }).trim(),
        10
      );
      if (major >= 22) return p;
    } catch (e) { /* 下一个 */ }
  }
  return null;
}

module.exports = class WeChatSyncPlugin extends Plugin {
  async onload() {
    probe('onload 开始');
    await this.loadSettings();
    probe('设置已读: ' + JSON.stringify(this.settings));
    this.running = false;
    this.timer = null;
    this.statusEl = this.addStatusBarItem();
    this.statusEl.addClass('wechat-sync-status');
    this.setStatus('待同步');

    this.addCommand({
      id: 'wechat-sync-now',
      name: '立即同步微信消息',
      callback: () => this.runSync(true),
    });

    this.addSettingTab(new WeChatSyncSettingTab(this.app, this));

    if (this.settings.enabled) this.schedule();
    probe('onload 完成，enabled=' + this.settings.enabled);
  }

  onunload() {
    this.clearTimer();
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULTS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  clearTimer() {
    if (this.timer) {
      window.clearInterval(this.timer);
      this.timer = null;
    }
    if (this.bootTimer) {
      window.clearTimeout(this.bootTimer);
      this.bootTimer = null;
    }
  }

  schedule() {
    this.clearTimer();
    const ms = Math.max(1, Number(this.settings.intervalMinutes) || 5) * 60 * 1000;
    this.timer = window.setInterval(() => this.runSync(false), ms);
    // 启动后缓 10 秒再跑，别和 Obsidian 自己的加载抢磁盘
    this.bootTimer = window.setTimeout(() => {
      this.runSync(false);
      this.ensureMcp();
    }, 10000);
  }

  setStatus(text) {
    if (this.statusEl) this.statusEl.setText(text);
  }

  syncScript() {
    if (this.settings.script) return this.settings.script;
    const dir = resolveKitDir(this.settings);
    return dir ? path.join(dir, 'bin', 'sync.sh') : '';
  }

  mcpScript() {
    const dir = resolveKitDir(this.settings);
    return dir ? path.join(dir, 'bin', 'mcp_server.js') : '';
  }

  /* 检索服务保活：探一次 /health，没起来就 detached 拉起来。
   * detached + unref 让它脱离 Obsidian 的进程组，Obsidian 关了也不会带走它。 */
  ensureMcp() {
    const script = this.mcpScript();
    if (!script) { probe('ensureMcp: 解析不到工具包位置，跳过'); return; }

    const addr = resolveMcpAddr(this.settings);
    const host = addr.split(':')[0];
    const port = Number(addr.split(':')[1]) || 8799;

    const start = () => {
      const node = findNode();
      if (!node) { probe('ensureMcp: 找不到 node >= 22'); return; }
      probe('ensureMcp: 服务未响应，尝试拉起 ' + node);
      try {
        const env = Object.assign({}, process.env);
        /* 只有用户显式指定了 host 才传，否则让服务自己探测 Tailscale */
        if (this.settings.mcpHost) env.WX_MCP_HOST = this.settings.mcpHost;
        env.WX_MCP_PORT = String(port);

        const child = spawn(node, [script], {
          cwd: path.dirname(path.dirname(script)),
          detached: true,
          stdio: 'ignore',
          env,
        });
        child.unref();
      } catch (e) {
        probe('ensureMcp: 拉起失败 ' + e.message);
      }
    };

    const req = http.get(
      { host, port, path: '/health', timeout: 1200 },
      res => {
        res.resume();
        probe('ensureMcp: 存活 ' + res.statusCode);
      }
    );
    req.on('timeout', () => { req.destroy(); start(); });
    req.on('error', start);
  }

  runSync(manual) {
    probe('runSync 调用, manual=' + manual + ', running=' + this.running);
    if (this.running) {
      if (manual) new Notice('微信同步正在进行中…');
      return;
    }

    const script = this.syncScript();
    if (!script) {
      this.setStatus('微信 未配置');
      if (manual) new Notice('找不到同步脚本。先跑一次 install.sh，或在插件设置里填工具包目录。');
      return;
    }

    this.running = true;
    this.setStatus('微信 同步中…');

    execFile(
      '/bin/sh',
      [script, '--quiet'],
      { timeout: 180000, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        this.running = false;
        this.ensureMcp();
        probe('同步结束 err=' + (err ? err.code + ':' + err.message : 'none') +
              ' stderr=' + String(stderr || '').slice(0, 200));
        const hhmm = window.moment().format('HH:mm');

        if (err) {
          // exit 2 = 微信没开，属于正常情况，不该报警
          if (err.code === 2) {
            this.setStatus('微信 未运行');
            return;
          }
          this.setStatus('微信 同步失败');
          console.error('[wechat-sync]', err, stderr);
          if (manual) new Notice('微信同步失败：' + (String(stderr || err.message || '未知错误')).slice(0, 200));
          return;
        }

        this.setStatus('微信 ' + hhmm);
        if (manual) new Notice('微信消息已同步（' + hhmm + '）');
      }
    );
  }
};

class WeChatSyncSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();

    containerEl.createEl('h2', { text: '微信消息同步' });
    containerEl.createEl('p', {
      text: '定时调用本机脚本，把微信数据库解密后导出。同一条消息只会写一次，' +
            '内容没变化的文件不会被重写，所以不会让 iCloud 反复上传。',
      cls: 'setting-item-description',
    });

    const dir = resolveKitDir(this.plugin.settings);
    containerEl.createEl('p', {
      text: dir ? '工具包位置：' + dir : '⚠️ 没有找到工具包位置，请先跑一次 install.sh，或在下面手工填写。',
      cls: 'setting-item-description',
    });

    new Setting(containerEl)
      .setName('启用定时同步')
      .setDesc('关闭后不再自动运行，仍可用命令面板手动同步')
      .addToggle((t) =>
        t.setValue(this.plugin.settings.enabled).onChange(async (v) => {
          this.plugin.settings.enabled = v;
          await this.plugin.saveSettings();
          if (v) this.plugin.schedule();
          else this.plugin.clearTimer();
        })
      );

    new Setting(containerEl)
      .setName('同步间隔（分钟）')
      .setDesc('建议 3–10 分钟。微信大约每几分钟才把缓存刷进主库，再密也没意义。')
      .addText((t) =>
        t
          .setPlaceholder('5')
          .setValue(String(this.plugin.settings.intervalMinutes))
          .onChange(async (v) => {
            const n = parseInt(v, 10);
            if (!n || n < 1) return;
            this.plugin.settings.intervalMinutes = n;
            await this.plugin.saveSettings();
            if (this.plugin.settings.enabled) this.plugin.schedule();
          })
      );

    new Setting(containerEl)
      .setName('工具包目录')
      .setDesc('留空则自动读取 install.sh 写入的位置。搬动过目录时才需要填。')
      .addText((t) =>
        t
          .setPlaceholder('/Users/你/wechat-memory-kit')
          .setValue(this.plugin.settings.kitDir || '')
          .onChange(async (v) => {
            this.plugin.settings.kitDir = v.trim();
            await this.plugin.saveSettings();
            this.display();
          })
      );

    new Setting(containerEl)
      .setName('立即同步一次')
      .addButton((b) =>
        b.setButtonText('开始同步').setCta().onClick(() => this.plugin.runSync(true))
      );
  }
}

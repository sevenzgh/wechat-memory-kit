/*
 * 微信消息同步 - Obsidian 插件
 *
 * 定时调用本机 sync.sh，把微信数据库解密导出成 Markdown。
 * 之所以不用 launchd：这台机器的 launchd 拒绝加载第三方 agent（EIO），
 * 而 Obsidian 反正常驻，就让它当这个调度器。
 *
 * 2026-11-30 加固（v1.3.4）：
 *   1. 「上次成功同步时间」落盘到 data.json —— 关机重启后还知道欠了多久
 *   2. 心跳发现落后 > 1.2 个间隔就补跑；从未跑过也补跑
 *   3. 窗口重新获得焦点 / 系统唤醒后立刻查一次，不用等下一拍
 *   4. 状态栏显示上次同步时刻，超过 3 个间隔变黄提醒
 *   5. 有 sync_guard.sh 就走它（带互斥锁，和 launchd 抢跑也不会写坏索引）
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
probe('模块已加载 v1.3.4');

const DEFAULTS = {
  enabled: true,
  intervalMinutes: 15,
  script: '/Users/zheng/WorkBuddy/wechat-obsidian/bin/sync.sh',
  /* 检索服务：mini 上的 AI 通过 Tailscale 连过来读聊天记录。
   * 这台机器的 launchd 不可用，所以由插件顺带看住它。
   * mcpHost 是「对外地址」，健康检查永远打本机回环：服务现在一定绑 127.0.0.1，
   * 对外那份由服务自己等 Tailscale 起来补绑，插件不用管。 */
  mcpScript: '/Users/zheng/WorkBuddy/wechat-obsidian/bin/mcp_server.js',
  mcpHost: '100.101.85.60',
  mcpPort: 8799,
  /* 落盘的两条时间线，单位 ms */
  lastAttemptAt: 0,
  lastOkAt: 0,
};

/* node 装在版本化目录里，WorkBuddy 升级后路径会变，所以每次现找 */
function findNode() {
  const base = path.join(os.homedir(), '.workbuddy', 'binaries', 'node', 'versions');
  try {
    const vs = fs.readdirSync(base).sort();
    for (let i = vs.length - 1; i >= 0; i--) {
      const p = path.join(base, vs[i], 'bin', 'node');
      if (fs.existsSync(p)) return p;
    }
  } catch (e) { /* fall through */ }
  for (const p of ['/opt/homebrew/bin/node', '/usr/local/bin/node']) {
    if (fs.existsSync(p)) return p;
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
    this.tickTimer = null;
    this.bootTimer = null;
    this.statusEl = this.addStatusBarItem();
    this.statusEl.addClass('wechat-sync-status');
    this.refreshStatus();

    this.addCommand({
      id: 'wechat-sync-now',
      name: '立即同步微信消息',
      callback: () => this.runSync(true),
    });

    this.addSettingTab(new WeChatSyncSettingTab(this.app, this));

    /* 唤醒 / 切回窗口时补跑：合盖休眠会挂起所有定时器，
     * 醒来后不一定马上到心跳那一拍，这一下能让它几秒内就动。 */
    this.registerDomEvent(document, 'visibilitychange', () => {
      if (document.visibilityState === 'visible') this.catchUp(true);
    });
    this.registerDomEvent(window, 'focus', () => this.catchUp(true));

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

  intervalMs() {
    return Math.max(1, Number(this.settings.intervalMinutes) || 15) * 60 * 1000;
  }

  /* 上次真正跑成功的时间：内存里的比落盘的新就取内存 */
  lastOk() {
    return Math.max(Number(this.settings.lastOkAt) || 0, this._lastOkMem || 0);
  }

  clearTimer() {
    for (const k of ['timer', 'bootTimer', 'tickTimer']) {
      if (this[k]) {
        if (k === 'bootTimer') window.clearTimeout(this[k]);
        else window.clearInterval(this[k]);
        this[k] = null;
      }
    }
  }

  schedule() {
    this.clearTimer();
    const ms = this.intervalMs();
    this.timer = window.setInterval(() => this.runSync(false), ms);
    // 启动后缓 10 秒再跑，别和 Obsidian 自己的加载抢磁盘。
    // 这一拍就是「开机自动跑」的落点：RunAtLoad 靠它。
    this.bootTimer = window.setTimeout(() => {
      this.catchUp(true);
      this.ensureMcp();
    }, 10000);
    // 心跳：每 60 秒查一次是否落后。合盖/休眠会挂起上面的定时器，
    // 醒来后这一拍发现超时就直接补跑，不用等下一轮。
    this.tickTimer = window.setInterval(() => this.catchUp(false), 60000);
  }

  /* force=true：不看间隔，只保证不并发 + 不刷屏。
   * 窗口焦点事件来得很勤，所以强制模式也留 2 分钟冷却，
   * 否则切来切去会一直踢同步进程。 */
  catchUp(force) {
    if (!this.settings.enabled) return;
    if (this.running) return;
    const last = this.lastOk();
    const now = Date.now();
    if (force) {
      if (last && now - last < 2 * 60 * 1000) return;
      return this.runSync(false);
    }
    const ms = this.intervalMs();
    // 从没成功过（新装 / 关机跨天）就直接跑
    if (!last) return this.runSync(false);
    if (now - last < ms * 1.2) return;
    probe('catchUp: 距上次成功 ' + Math.round((now - last) / 60000) + ' 分钟，补跑一次');
    this.runSync(false);
  }

  refreshStatus() {
    if (!this.statusEl) return;
    if (this.running) return this.setStatus('微信 同步中…');
    const last = this.lastOk();
    if (!last) return this.setStatus('微信 待同步');
    const d = new Date(last);
    const p = n => String(n).padStart(2, '0');
    const hhmm = `${p(d.getHours())}:${p(d.getMinutes())}`;
    const late = Date.now() - last > this.intervalMs() * 3;
    this.setStatus(late ? `微信 ${hhmm} 前` : `微信 ${hhmm}`);
    try {
      this.statusEl.classList.toggle('wechat-sync-late', late);
    } catch (e) { /* ignore */ }
  }

  setStatus(text) {
    if (this.statusEl) this.statusEl.setText(text);
  }

  /* 检索服务保活：探一次 /health，没起来就 detached 拉起来。
   * detached + unref 让它脱离 Obsidian 的进程组，Obsidian 关了也不会带走它。 */
  ensureMcp() {
    // 交给 launchd 托管了就不要再插手：两边都拉会互相撞端口，
    // launchd 那边有 KeepAlive，挂了它自己会重启。
    const launchdPlist = path.join(os.homedir(), 'Library', 'LaunchAgents', 'com.wechat-memory.mcp.plist');
    if (fs.existsSync(launchdPlist)) return;

    // 冷却：健康检查失败时别每一拍都拉起一个新的，会堆一堆 node 进程
    const now = Date.now();
    if (now < (this._mcpNext || 0)) return;
    this._mcpNext = now + 2 * 60 * 1000;

    const host = this.settings.mcpHost;
    const port = Number(this.settings.mcpPort) || 8799;

    const start = () => {
      const node = findNode();
      if (!node) { probe('ensureMcp: 找不到 node'); return; }
      probe('ensureMcp: 服务未响应，尝试拉起 ' + node);
      try {
        const child = spawn(node, [this.settings.mcpScript], {
          cwd: path.dirname(path.dirname(this.settings.mcpScript)),
          detached: true,
          stdio: 'ignore',
          env: Object.assign({}, process.env, { WX_MCP_HOST: host, WX_MCP_PORT: String(port) }),
        });
        child.unref();
      } catch (e) {
        probe('ensureMcp: 拉起失败 ' + e.message);
      }
    };

    const req = http.get(
      { host: '127.0.0.1', port, path: '/health', timeout: 1500 },
      res => {
        res.resume();
        probe('ensureMcp: 存活 ' + res.statusCode);
      }
    );
    req.on('timeout', () => { req.destroy(); start(); });
    req.on('error', start);
  }

  /* 优先走带锁的 sync_guard.sh，避免和 launchd（如果哪天装上了）撞车 */
  scriptArgv() {
    const s = this.settings.script;
    const guard = path.join(path.dirname(s), 'sync_guard.sh');
    if (fs.existsSync(guard)) return [guard];
    return [s, '--quiet'];
  }

  runSync(manual) {
    probe('runSync 调用, manual=' + manual + ', running=' + this.running);
    if (this.running) {
      if (manual) new Notice('微信同步正在进行中…');
      return;
    }
    this.running = true;
    const startedAt = Date.now();
    this.settings.lastAttemptAt = startedAt;
    this.setStatus('微信 同步中…');

    execFile(
      '/bin/sh',
      this.scriptArgv(),
      { timeout: 300000, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        this.running = false;
        this.ensureMcp();
        probe('同步结束 err=' + (err ? err.code + ':' + err.message : 'none') +
              ' 耗时=' + Math.round((Date.now() - startedAt) / 1000) + 's' +
              ' stderr=' + String(stderr || '').slice(0, 200));

        if (err) {
          // exit 2 = 微信没开，属于正常情况，不该报警；下一拍心跳会重试
          if (err.code === 2) {
            this.setStatus('微信 未运行');
            this.saveSettings();
            return;
          }
          this.setStatus('微信 同步失败');
          this.saveSettings();
          console.error('[wechat-sync]', err, stderr);
          if (manual) new Notice('微信同步失败：' + (err.message || '未知错误'));
          return;
        }

        this._lastOkMem = Date.now();
        this.settings.lastOkAt = this._lastOkMem;
        this.saveSettings();
        this.refreshStatus();
        if (manual) {
          const d = new Date();
          const p = n => String(n).padStart(2, '0');
          new Notice(`微信消息已同步（${p(d.getHours())}:${p(d.getMinutes())}）`);
        }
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
      text: '定时调用本机脚本，把微信数据库解密后导出。' +
            '同一条消息只会写一次，内容没变化的文件不会被重写。',
      cls: 'setting-item-description',
    });

    const last = this.plugin.lastOk();
    const fmt = t => {
      const d = new Date(t);
      const p = n => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
    };
    containerEl.createEl('p', {
      text: last
        ? `上次成功同步：${fmt(last)}（${Math.round((Date.now() - last) / 60000)} 分钟前）`
        : '还没成功同步过',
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
      .setDesc('默认 15。微信大约每几分钟把缓存刷进主库，再密也没意义。')
      .addText((t) =>
        t
          .setPlaceholder('15')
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
      .setName('同步脚本路径')
      .setDesc('一般不用改，除非你搬动了项目目录')
      .addText((t) =>
        t
          .setValue(this.plugin.settings.script)
          .onChange(async (v) => {
            this.plugin.settings.script = v.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName('立即同步一次')
      .addButton((b) =>
        b.setButtonText('开始同步').setCta().onClick(() => this.plugin.runSync(true))
      );
  }
}

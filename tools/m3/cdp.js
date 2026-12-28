'use strict';
/**
 * 零依赖 CDP 驱动（Node ≥ 24 全局 WebSocket）。
 * 用途：M3 视觉验收——无头 Chrome/Edge 打开原型页与实现页，截图、量取几何、点击热区。
 * 不引入任何 npm 依赖；仅供开发/验收使用，不进入镜像（.dockerignore 已排除 tools/）。
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const CANDIDATES = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].filter(Boolean);

function findBrowser() {
  const hit = CANDIDATES.find((p) => fs.existsSync(p));
  if (!hit) throw new Error('未找到 Chrome/Edge，可用 CHROME_PATH 指定');
  return hit;
}

class Page {
  constructor(browser, sessionId, targetId) {
    this.browser = browser;
    this.sessionId = sessionId;
    this.targetId = targetId;
  }

  send(method, params = {}) {
    return this.browser.send(method, params, this.sessionId);
  }

  async eval(expression, { awaitPromise = true } = {}) {
    const r = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue: true,
      userGesture: true,
    });
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error('页面内执行出错: ' + (d.exception && d.exception.description ? d.exception.description : d.text));
    }
    return r.result.value;
  }

  async setViewport(width, height, { mobile = false } = {}) {
    await this.send('Emulation.setDeviceMetricsOverride', {
      width, height, deviceScaleFactor: 1, mobile,
    });
  }

  async goto(url, { timeout = 30000 } = {}) {
    await this.send('Page.enable');
    const loaded = this.browser.waitEvent('Page.loadEventFired', this.sessionId, timeout);
    loaded.catch(() => {});   // same-document 导航不会触发 load，避免超时后 unhandled rejection
    const r = await this.send('Page.navigate', { url });
    if (r.errorText) throw new Error('导航失败 ' + url + ': ' + r.errorText);
    // hash SPA 的 fragment 变化属 same-document 导航：Chrome 只发 Page.navigatedWithinDocument，
    // 返回体无 loaderId，也不发 Page.loadEventFired → 此时不能等 load 事件（否则必然 30s 超时）
    if (!r.loaderId) return;
    await loaded;
  }

  /** 轮询直到表达式为真值 */
  async waitFor(expression, { timeout = 15000, interval = 120 } = {}) {
    const t0 = Date.now();
    for (;;) {
      let v = false;
      try { v = await this.eval(expression); } catch { v = false; }
      if (v) return true;
      if (Date.now() - t0 > timeout) throw new Error('等待超时: ' + expression);
      await new Promise((r) => setTimeout(r, interval));
    }
  }

  async screenshot(file, clip) {
    const params = { format: 'png', captureBeyondViewport: false };
    if (clip) params.clip = { x: clip.x, y: clip.y, width: clip.width, height: clip.height, scale: 1 };
    const r = await this.send('Page.captureScreenshot', params);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
    return file;
  }

  async click(x, y) {
    const base = { x, y, button: 'left', clickCount: 1 };
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...base });
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base });
  }

  async type(text) {
    await this.send('Input.insertText', { text });
  }

  async key(key, code = key, keyCode = 0) {
    const p = { key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode };
    await this.send('Input.dispatchKeyEvent', { type: 'keyDown', ...p });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...p });
  }

  async setCookie(cookie) {
    await this.send('Network.enable');
    const r = await this.send('Network.setCookie', cookie);
    if (!r.success) throw new Error('设置 Cookie 失败');
  }

  async close() {
    try { await this.browser.send('Target.closeTarget', { targetId: this.targetId }); } catch { /* 忽略 */ }
  }
}

class Browser {
  constructor(proc, ws, userDataDir) {
    this.proc = proc;
    this.ws = ws;
    this.userDataDir = userDataDir;
    this.seq = 0;
    this.pending = new Map();
    this.waiters = [];
    this.listeners = [];
    ws.addEventListener('message', (ev) => this._onMessage(ev));
    ws.addEventListener('close', () => {
      for (const { reject } of this.pending.values()) reject(new Error('CDP 连接已关闭'));
      this.pending.clear();
    });
  }

  _onMessage(ev) {
    let msg;
    try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8')); } catch { return; }
    if (msg.id && this.pending.has(msg.id)) {
      const { resolve, reject } = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message + (msg.error.data ? ' ' + msg.error.data : '')));
      else resolve(msg.result);
      return;
    }
    if (msg.method) {
      for (const fn of this.listeners) {
        if (fn.method === msg.method && (!fn.sessionId || fn.sessionId === msg.sessionId)) {
          try { fn.cb(msg.params); } catch { /* 监听器异常不影响主流程 */ }
        }
      }
      for (let i = this.waiters.length - 1; i >= 0; i--) {
        const w = this.waiters[i];
        if (w.method === msg.method && (!w.sessionId || w.sessionId === msg.sessionId)) {
          this.waiters.splice(i, 1);
          w.resolve(msg.params);
        }
      }
    }
  }

  /** 订阅事件，返回取消函数 */
  on(method, sessionId, cb) {
    const entry = { method, sessionId, cb };
    this.listeners.push(entry);
    return () => {
      const i = this.listeners.indexOf(entry);
      if (i >= 0) this.listeners.splice(i, 1);
    };
  }

  send(method, params = {}, sessionId) {
    const id = ++this.seq;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(payload));
    });
  }

  waitEvent(method, sessionId, timeout = 30000) {
    return new Promise((resolve, reject) => {
      const w = { method, sessionId, resolve };
      this.waiters.push(w);
      setTimeout(() => {
        const i = this.waiters.indexOf(w);
        if (i >= 0) { this.waiters.splice(i, 1); reject(new Error('事件超时: ' + method)); }
      }, timeout);
    });
  }

  async newPage() {
    const { targetId } = await this.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
    return new Page(this, sessionId, targetId);
  }

  async close() {
    try { await this.send('Browser.close'); } catch { /* 忽略 */ }
    await new Promise((r) => setTimeout(r, 300));
    try { this.proc.kill(); } catch { /* 忽略 */ }
    try { fs.rmSync(this.userDataDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
}

/** 启动无头浏览器，返回 Browser */
async function launch({ width = 1440, height = 900 } = {}) {
  const exe = findBrowser();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm3-chrome-'));
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--hide-scrollbars',
    '--mute-audio',
    '--force-device-scale-factor=1',
    '--disable-background-networking',
    '--disable-extensions',
    '--allow-file-access-from-files',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    `--window-size=${width},${height}`,
    'about:blank',
  ];
  const proc = spawn(exe, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  const wsUrl = await new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error('浏览器启动超时\n' + buf)), 30000);
    proc.stderr.on('data', (d) => {
      buf += d.toString();
      const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
    proc.on('exit', (code) => { clearTimeout(timer); reject(new Error('浏览器退出 code=' + code + '\n' + buf)); });
  });
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', () => reject(new Error('CDP WebSocket 连接失败')), { once: true });
  });
  return new Browser(proc, ws, userDataDir);
}

module.exports = { launch, findBrowser };

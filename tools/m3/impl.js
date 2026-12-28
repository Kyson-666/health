'use strict';
/**
 * 采集实现页：按 tools/m3/routes.json 逐屏打开实现页，截图 + 几何/样式 + 溢出检查 + 热区点击校验。
 * 依赖：实现页在每次路由渲染完成（含数据加载）后设置 document.documentElement.dataset.ready = '1'。
 *
 * 用法：
 *   node tools/m3/impl.js --base http://127.0.0.1:3000 --login kyson:pass [--screens P01,P02] [--no-hotspots]
 * 输出：tools/m3/out/impl/<screen>.png|json，摘要打印到终端
 */
const fs = require('fs');
const path = require('path');
const { launch } = require('./cdp');
const { DUMP_SRC } = require('./dump');

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf('--' + name);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : def;
};
const flag = (name) => args.includes('--' + name);

const BASE = (opt('base', 'http://127.0.0.1:3000')).replace(/\/+$/, '');
const LOGIN = opt('login', '');
const ROUTES = JSON.parse(fs.readFileSync(opt('routes', path.join(__dirname, 'routes.json')), 'utf8'));
const DEMO_FILE = opt('demo', path.join(__dirname, 'out/demo.json'));
const OUT = opt('out', path.join(__dirname, 'out/impl'));
const BASE_DIR = path.join(__dirname, 'out/baseline');
const ONLY = (opt('screens', '') || '').split(',').map((s) => s.trim()).filter(Boolean);
const NO_HOT = flag('no-hotspots');

const demo = fs.existsSync(DEMO_FILE) ? JSON.parse(fs.readFileSync(DEMO_FILE, 'utf8')) : {};

function resolveRoute(route) {
  return route.replace(/\{(\w+):([^}]+)\}/g, (m, kind, key) => {
    if (kind === 'member') return String((demo.members || [])[Number(key) - 1]?.id ?? key);
    if (kind === 'record') return String((demo.records || [])[Number(key) - 1]?.id ?? key);
    if (kind === 'indicator') return String((demo.indicators || [])[Number(key) - 1]?.id ?? key);
    if (kind === 'job') return String((demo.jobs || [])[Number(key) - 1]?.id ?? key);
    if (kind === 'share') return String((demo.shares || [])[0]?.token ?? key);
    return key;
  });
}

async function apiLogin() {
  const [username, password] = LOGIN.split(':');
  const r = await fetch(BASE + '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  if (!r.ok) throw new Error('登录失败 ' + r.status + ' ' + (await r.text()));
  const setCookie = r.headers.get('set-cookie');
  if (!setCookie) throw new Error('登录响应无 Set-Cookie');
  const [pair] = setCookie.split(';');
  const eq = pair.indexOf('=');
  return { name: pair.slice(0, eq).trim(), value: pair.slice(eq + 1).trim() };
}

const READY = "document.documentElement.dataset.ready === '1'";

const COLLECT = `(() => {
  const root = document.querySelector('#app') || document.body;
  window.scrollTo(0, 0);
  const boxes = window.__dump(root, 0, 0);
  const de = document.documentElement;
  return {
    hash: location.hash,
    title: document.title,
    boxes,
    scroll: { sw: de.scrollWidth, sh: de.scrollHeight, iw: window.innerWidth, ih: window.innerHeight },
    bodySig: document.body.innerHTML.length,
  };
})()`;

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const cookie = LOGIN ? await apiLogin() : null;
  const browser = await launch({ width: 1440, height: 900 });
  const summary = [];
  let failed = 0;
  try {
    const screens = ROUTES.screens.filter((s) => !ONLY.length || ONLY.includes(s.screen));
    for (const s of screens) {
      const id = s.screen.replace('#', '-');
      const baseFile = path.join(BASE_DIR, id + '.json');
      const baseline = s.baseline === false || !fs.existsSync(baseFile) ? null : JSON.parse(fs.readFileSync(baseFile, 'utf8'));
      const width = baseline ? baseline.width : (s.mobile ? 390 : 1440);
      const height = baseline ? baseline.height : (s.mobile ? 844 : 900);
      const page = await browser.newPage();
      const errors = [];
      const offs = [
        browser.on('Runtime.exceptionThrown', page.sessionId, (p) => {
          errors.push('exception: ' + (p.exceptionDetails && p.exceptionDetails.exception && p.exceptionDetails.exception.description || p.exceptionDetails.text || '').slice(0, 300));
        }),
        browser.on('Runtime.consoleAPICalled', page.sessionId, (p) => {
          if (p.type === 'error') errors.push('console.error: ' + p.args.map((a) => a.value || a.description || '').join(' ').slice(0, 300));
        }),
      ];
      await page.send('Runtime.enable');
      await page.setViewport(width, height, { mobile: !!s.mobile });
      await page.send('Network.enable');
      if (s.auth === false) {
        await page.send('Network.clearBrowserCookies');
      } else if (cookie) {
        await page.setCookie({ name: cookie.name, value: cookie.value, url: BASE, path: '/', httpOnly: true, sameSite: 'Lax' });
      }

      const route = resolveRoute(s.route) + (s.query ? '?q=' + encodeURIComponent(s.query) : '');
      const url = BASE + '/' + route;
      const rec = { screen: s.screen, route, url, width, height, mobile: !!s.mobile, errors, hotspots: [] };
      try {
        await page.goto(url);
        await page.waitFor(READY, { timeout: 25000 });
        await page.eval('document.fonts.ready.then(() => true)');
        await page.eval('new Promise((r) => setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(() => r(true))), 250))');
        await page.eval(DUMP_SRC);
        const data = await page.eval(COLLECT);
        rec.hash = data.hash;
        rec.title = data.title;
        rec.boxes = data.boxes;
        rec.scroll = data.scroll;
        rec.overflowX = data.scroll.sw > width + 1;
        rec.overflowY = data.scroll.sh > height + 1;
        await page.screenshot(path.join(OUT, id + '.png'));

        // 登录页热区需要先填表单（截图之后再填，避免影响视觉比对）
        if (s.prefill === 'login' && LOGIN) {
          const [u, p] = LOGIN.split(':');
          const filled = await page.eval(`(() => {
            const set = (sel, val) => {
              const el = document.querySelector(sel);
              if (!el) return false;
              el.focus();
              el.value = val;
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
              return true;
            };
            return set('input[name="username"]', ${JSON.stringify(u)}) && set('input[name="password"]', ${JSON.stringify(p)});
          })()`);
          if (!filled) rec.errors.push('登录表单缺少 input[name=username] / input[name=password]');
        }

        if (!NO_HOT && baseline && baseline.hotspots.length) {
          for (const h of baseline.hotspots) {
            const cx = h.rect[0] + h.rect[2] / 2;
            const cy = h.rect[1] + h.rect[3] / 2;
            let expect = null;
            const m = /→\s*(M\d+[a-z]?)/.exec(h.label || '');
            if (m && ROUTES.mobileTabs[m[1]]) expect = ROUTES.mobileTabs[m[1]];
            else if (h.type === 'nav' && h.target && ROUTES.pages[h.target]) expect = ROUTES.pages[h.target];
            const before = await page.eval('document.body.innerHTML.length');
            const item = { node_id: h.node_id, label: h.label, type: h.type, target: h.target, expect: expect ? expect.pattern : null };
            try {
              await page.click(cx, cy);
            } catch (e) {
              item.pass = false;
              item.error = '点击失败: ' + e.message;
            }
            if (expect) {
              const re = new RegExp(expect.pattern);
              const t0 = Date.now();
              let ok = false;
              let hash = '';
              while (Date.now() - t0 < 4000) {
                hash = await page.eval('location.hash');
                if (re.test(hash)) { ok = true; break; }
                await new Promise((r) => setTimeout(r, 120));
              }
              item.actual = hash;
              item.pass = ok;
            } else {
              // 动作型热区：不得报错，且页面应保持就绪
              await new Promise((r) => setTimeout(r, 400));
              const after = await page.eval('document.body.innerHTML.length');
              const ready = await page.eval(READY);
              item.actual = 'action';
              item.domChanged = after !== before;
              item.pass = !!ready && errors.length === 0;
            }
            rec.hotspots.push(item);
            // 回到本屏继续下一条热区
            if (expect) {
              await page.goto(url);
              // same-document 导航后先让 hashchange 落地并重置 ready，再等就绪
              // （否则 ready 仍是上一屏的 '1'，waitFor 会立即返回而采到旧页面）
              await page.eval('new Promise((r) => setTimeout(() => r(true), 200))');
              await page.waitFor(READY, { timeout: 25000 });
              await page.eval('new Promise((r) => setTimeout(() => r(true), 200))');
            }
          }
        }
      } catch (e) {
        rec.fatal = e.message;
      }
      for (const off of offs) off();
      rec.pass = !rec.fatal && !rec.overflowX && errors.length === 0 && rec.hotspots.every((h) => h.pass);
      if (!rec.pass) failed++;
      fs.writeFileSync(path.join(OUT, id + '.json'), JSON.stringify(rec, null, 1));
      summary.push({
        screen: s.screen,
        boxes: rec.boxes ? rec.boxes.length : 0,
        overflowX: rec.overflowX ? 'YES' : '',
        errors: errors.length,
        hot: rec.hotspots.length ? `${rec.hotspots.filter((h) => h.pass).length}/${rec.hotspots.length}` : '',
        fatal: rec.fatal ? rec.fatal.slice(0, 60) : '',
        pass: rec.pass ? 'PASS' : 'FAIL',
      });
      await page.close();
    }
  } finally {
    await browser.close();
  }
  console.table(summary);
  console.log('实现页输出目录:', OUT, '| 失败屏数:', failed);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });

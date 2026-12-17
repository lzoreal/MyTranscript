#!/usr/bin/env node


import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { inflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const SHOT_DIR = join(ROOT, '.tmp-ui-audit', 'ui-check');
const LAYOUT = join(SHOT_DIR, 'layout.json');
const CURRENT = join(SHOT_DIR, 'current.png');
const EXE = process.env.MYT_EXE || 'C:\\Users\\游梦\\AppData\\Local\\MyTranscript\\app\\mytranscript-desktop.exe';

const argv = process.argv.slice(2);
const opt = {
  launch: argv.includes('--launch'),
  diff: argv.includes('--diff'),
  updateBaseline: argv.includes('--update-baseline'),
  port: Number((argv.find(a => a.startsWith('--port=')) || '').split('=')[1]) || 9333,
};

const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
// 门禁会临时把主题钉到 folia 海报墙，跑完必须还原（见 restoreTheme）：
// 失败路径也要还，所以 cdp 和备份放在模块级，由 main 的两个收尾分支统一调用。
let PAGE = null;
let THEME_BACKUP = null;
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? '[ok]  ' : '[FAIL]'} ${name}${detail ? '  — ' + detail : ''}`);
};
const info = msg => console.log('[info] ' + msg);

// 极简 PNG 读取（8bit、非隔行、RGB/RGBA）。只为做像素采样：
// 「描边规则写对了」和「描边真的画出来了」是两件事，后者只能看像素。
function readPng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('不是 PNG');
  let off = 8, w = 0, h = 0, depth = 0, color = 0, interlace = 0;
  const idat = [];
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4);
      depth = data[8]; color = data[9]; interlace = data[12];
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  if (depth !== 8 || interlace !== 0 || (color !== 2 && color !== 6)) {
    throw new Error(`不支持的 PNG：depth=${depth} color=${color} interlace=${interlace}`);
  }
  const bpp = color === 6 ? 4 : 3;
  const raw = inflateSync(Buffer.concat(idat));
  const stride = w * bpp;
  const out = Buffer.alloc(h * stride);
  let pos = 0;
  for (let y = 0; y < h; y++) {
    const filter = raw[pos++];
    const cur = out.subarray(y * stride, (y + 1) * stride);
    const prev = y ? out.subarray((y - 1) * stride, y * stride) : null;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0;
      const b = prev ? prev[x] : 0;
      const c = prev && x >= bpp ? prev[x - bpp] : 0;
      let v = raw[pos++];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      cur[x] = v & 0xff;
    }
  }
  return {
    width: w, height: h,
    px(x, y) { const i = y * stride + x * bpp; return [out[i], out[i + 1], out[i + 2]]; },
  };
}

function parseColor(text) {
  const s = String(text || '').trim();
  let m = /^#([0-9a-f]{3})$/i.exec(s);
  if (m) return m[1].split('').map(c => parseInt(c + c, 16));
  m = /^#([0-9a-f]{6})$/i.exec(s);
  if (m) return [0, 2, 4].map(i => parseInt(m[1].slice(i, i + 2), 16));
  m = /^rgba?\(([^)]+)\)$/i.exec(s);
  if (m) return m[1].split(',').slice(0, 3).map(v => Math.round(parseFloat(v)));
  return null;
}
const nearColor = (a, b, tol = 70) =>
  !!a && !!b && Math.abs(a[0] - b[0]) <= tol && Math.abs(a[1] - b[1]) <= tol && Math.abs(a[2] - b[2]) <= tol;


function killApp() {
  spawnSync('taskkill', ['/F', '/IM', 'mytranscript-desktop.exe'], { stdio: 'ignore' });
}
function startApp(withDebug) {
  const env = { ...process.env };
  if (withDebug) env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = `--remote-debugging-port=${opt.port}`;
  else delete env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS;
  const child = spawn(EXE, [], { env, detached: true, stdio: 'ignore' });
  child.unref();
}
async function waitForPort(timeoutMs = 25000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${opt.port}/json/list`)).json();
      
      
      const page = list.find(t => t.type === 'page' && /tauri\.localhost\/player\.html/.test(t.url));
      if (page) return page;
    } catch (e) {  }
    await sleep(400);
  }
  return null;
}

// 端口上已经有人在应答：可能是上次没关干净的实例，也可能是 `adb forward tcp:9333`
// 把安卓 WebView 转出来了。两种情况下新起的 exe 都绑不上端口，而下面的断言会
// 悄悄跑在别人的页面上——2026-12-06 就是这么把手机界面当桌面壳测了一轮。
async function debuggerBusy() {
  try {
    const r = await fetch(`http://127.0.0.1:${opt.port}/json/version`, { signal: AbortSignal.timeout(800) });
    return r.ok;
  } catch (e) { return false; }
}


async function connectPage() {  for (let i = 0; i < 4; i++) {
    const page = await waitForPort(i === 0 ? 25000 : 5000);
    if (!page) throw new Error('等不到 tauri 页面 target');
    const cdp = new Cdp(page.webSocketDebuggerUrl);
    await cdp.open();
    let origin = '';
    try { origin = await cdp.eval('location.origin'); } catch (e) { origin = ''; }
    if (origin && origin.startsWith('http://tauri.localhost')) return cdp;
    cdp.close();
    info(`target 不对（origin=${origin || '未知'}），1.2 秒后重选`);
    await sleep(1200);
  }
  throw new Error('找不到能读 localStorage 的 tauri 页面');
}


class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.id = 0;
    this.pending = new Map();
    this.exceptions = [];
    this.consoleErrors = [];
    this.longTasks = [];
  }
  async open() {
    await new Promise((res, rej) => {
      this.ws.addEventListener('open', res, { once: true });
      this.ws.addEventListener('error', () => rej(new Error('ws 连接失败')), { once: true });
    });
    this.ws.addEventListener('message', ev => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        this.pending.get(msg.id)(msg);
        this.pending.delete(msg.id);
        return;
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params?.exceptionDetails || {};
        this.exceptions.push(String(d.exception?.description || d.text || 'exception')
          .replace(/\s+/g, ' ').slice(0, 300));
      }
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        this.consoleErrors.push((msg.params.args || []).map(a => a.value ?? a.description ?? a.type).join(' ').slice(0, 240));
      }
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((res, rej) => {
      this.pending.set(id, m => (m.error ? rej(new Error(method + ' → ' + JSON.stringify(m.error))) : res(m.result)));
      setTimeout(() => rej(new Error('timeout: ' + method)), 20000);
    });
  }
  async eval(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error('页面内报错：' + (r.exceptionDetails.text || '') + ' ' + (r.exceptionDetails.exception?.description || ''));
    return r.result?.value;
  }
  close() { try { this.ws.close(); } catch (e) {} }
}


async function main() {
  mkdirSync(SHOT_DIR, { recursive: true });
  if (opt.launch) {
    if (await debuggerBusy()) {
      throw new Error(
        `调试端口 ${opt.port} 上已经有人在应答，新起的 exe 绑不上它。` +
        `先关掉残留实例，或执行 adb forward --remove tcp:${opt.port}（安卓模拟器的转发会占这个端口，` +
        `否则断言会跑在手机界面上）。`);
    }
    info('先关掉在跑的实例，带调试端口重启');
    killApp();
    await sleep(1200);
    startApp(true);
  }
  const cdp = await connectPage();
  PAGE = cdp;
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');

  // 连上先认人：这一整套断言只对桌面壳成立（1180×880、>=720 宽、非手机 UI）。
  // 认错人比断言失败更贵——会把「手机端正常」误读成「桌面端回归」。
  const target = await cdp.eval(`({
    ui: document.documentElement.dataset.ui || '',
    w: innerWidth, h: innerHeight, dpr: devicePixelRatio,
    ua: navigator.userAgent, origin: location.origin,
  })`);
  if (target.w < 720 || /Android/i.test(target.ua) || target.ui === 'mobile') {
    throw new Error(`连到的不像桌面壳：${target.w}×${target.h}@${target.dpr} data-ui=${target.ui || '(空)'} origin=${target.origin} UA=${String(target.ua).slice(0, 70)}`);
  }
  info(`测的是桌面壳：${target.w}×${target.h}@${target.dpr} ${target.origin}`);

  // 「Uncaught (in promise)」本身不带 reason，CDP 那条只剩一句空话。挂个页面级钩子，
  // 把 reason 的 message/stack 留下来——否则这类失败无法定位，只能一直红着。
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      if (window.__uiRejections) return;
      window.__uiRejections = [];
      window.addEventListener('unhandledrejection', e => {
        const r = e.reason;
        window.__uiRejections.push(String((r && (r.stack || r.message)) || r || 'undefined'));
      });
    })();`,
  });

  // 这个门禁断言的是「folia 海报墙 + 首页」这一种桌面形态：底栏几何、主题卡注入、
  // 结构骨架编辑器都只在它下面存在。跟着用户上次停留的主题和页面跑，红不红取决于
  // 用户点过什么——「把红当噪声」就是这么来的。所以显式钉住，跑完还原。
  const PIN_THEME = 'ct-pack-folia-poster';
  const themeBackup = (THEME_BACKUP = await cdp.eval(`(() => ({
    theme: localStorage.getItem('myt-theme'),
    dark: localStorage.getItem('myt-theme-dark'),
    light: localStorage.getItem('myt-theme-light'),
    base: localStorage.getItem('myt-theme-base'),
    nav: localStorage.getItem('myt-nav-collapsed'),
  }))()`));
  if (themeBackup && themeBackup.theme !== PIN_THEME) {
    await cdp.eval(`localStorage.setItem('myt-theme', ${JSON.stringify(PIN_THEME)})`);
    info(`门禁钉主题：${themeBackup.theme} → ${PIN_THEME}`);
  }

  info('reload 一次，把加载期异常也收进这次检查');
  await cdp.send('Page.reload', { ignoreCache: false });
  await sleep(2600);

  // 首页基准：路由也可能停在别处，先归位再断言
  await cdp.eval(`(() => {
    if (location.hash !== '#home') { location.hash = '#home'; window.dispatchEvent(new HashChangeEvent('hashchange')); }
    return location.hash;
  })()`);
  await sleep(600);

  await cdp.eval(`new Promise(res => {
    const t0 = performance.now();
    const tick = () => {
      const c = document.querySelector('#cover');
      if ((c && c.complete && c.naturalWidth > 0) || performance.now() - t0 > 6000) return res(true);
      requestAnimationFrame(tick);
    };
    tick();
  })`);

  
  await cdp.eval(`(() => {
    window.__uiLong = [];
    if (!window.__uiLongOn) {
      window.__uiLongOn = true;
      try {
        new PerformanceObserver(l => l.getEntries().forEach(e => window.__uiLong.push(Math.round(e.duration)))).observe({ entryTypes: ['longtask'] });
      } catch (e) {}
    }
    return true;
  })()`);

  
  const rejections = await cdp.eval('window.__uiRejections || []');
  check('加载期无未捕获异常', cdp.exceptions.length === 0 && rejections.length === 0,
    [...cdp.exceptions, ...rejections].slice(0, 3).map(s => String(s).replace(/\s+/g, ' ').slice(0, 200)).join(' | '));
  check('加载期无 console.error', cdp.consoleErrors.length === 0, cdp.consoleErrors.slice(0, 3).join(' | '));

  const base = await cdp.eval(`(() => {
    const cl = document.body.className;
    const cfg = JSON.parse(localStorage.getItem('myt-theme-custom') || 'null');
    const presets = (cfg && cfg.presets) || [];
    const packs = window.MYT_THEME_DEFAULTS || [];
    const theme = document.documentElement.dataset.theme || '';
    const card = presets.find(p => p.id === theme);
    const pack = packs.find(p => 'ct-pack-' + p.slug === theme);
    // 内置卡由 applyCustomTheme 直接注入，不再叠 custom-theme-on（只有自建卡才加）。
    const activeBuiltin = !!(card && card.builtin);
    const ct = document.getElementById('ctStyle');
    return {
      ready: document.readyState, bodyClass: cl, theme,
      presetCount: presets.length,
      allBuiltin: presets.every(p => p.builtin),
      cardLen: card ? card.css.length : -1,
      cardRev: card ? card.rev : '',
      packLen: pack ? pack.css.length : -1,
      packRev: pack ? pack.rev : '',
      ctLen: (ct && ct.textContent || '').length,
      hasFolia: presets.some(p => p.id === 'ct-pack-folia-poster'),
      activeBuiltin,
      viewport: [innerWidth, innerHeight],
    };
  })()`);

  check('document readyState=complete', base.ready === 'complete', base.ready);
  check('body 主题标记正确（内置卡不叠自定义层）',
    base.bodyClass.includes('on-home') &&
      (base.activeBuiltin ? !base.bodyClass.includes('custom-theme-on') : base.bodyClass.includes('custom-theme-on')),
    base.bodyClass || '(空)');
  check('随包卡 6 张且均为 builtin', base.hasFolia && base.presetCount >= 6 && base.allBuiltin,
    `count=${base.presetCount} allBuiltin=${base.allBuiltin}`);
  check('当前卡 CSS 与清单同版本', base.cardLen === base.packLen && base.cardRev === base.packRev && base.cardLen > 0,
    `card ${base.cardLen}/${base.cardRev} vs pack ${base.packLen}/${base.packRev}`);
  check('#ctStyle 注入的就是当前卡', base.ctLen === base.cardLen, `ctStyle=${base.ctLen} card=${base.cardLen}`);

  
  if (base.theme !== 'ct-pack-folia-poster') {
    info(`当前主题 ${base.theme}，跳过 folia 的底栏几何断言`);
  } else {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 6, y: 6, buttons: 0 });
    await sleep(520);
    const collapsed = await cdp.eval(`(() => {
      const d = document.querySelector('.dock'); const p = document.querySelector('.dockpill');
      if (!d || !p) return null;
      const dcs = getComputedStyle(d), pcs = getComputedStyle(p);
      const pr = p.getBoundingClientRect();
      const cv = p.querySelector('.pillcover'); const pb = p.querySelector('.playbtn');
      const box = el => el ? Math.round(el.getBoundingClientRect().width) : -1;
      return { dockOpacity: dcs.opacity, dockVis: dcs.visibility,
        pillW: Math.round(pr.width), pillH: Math.round(pr.height), pillOpacity: pcs.opacity, pillVis: pcs.visibility,
        cover: box(cv), play: box(pb), coverRatio: cv ? Math.round(cv.getBoundingClientRect().width / cv.getBoundingClientRect().height * 100) : -1,
        hasCoverData: cv ? (cv.naturalWidth || 0) : -1 };
    })()`);
    if (!collapsed) {
      check('找到悬浮底栏与药丸', false, '.dock/.dockpill 不存在');
    } else {
      check('收起态全尺寸 dock 隐去', collapsed.dockOpacity === '0', `opacity=${collapsed.dockOpacity}`);
      check('收起态药丸恒宽 300', collapsed.pillW === 300, `w=${collapsed.pillW}`);
      check('药丸高度 50–58', collapsed.pillH >= 50 && collapsed.pillH <= 58, `h=${collapsed.pillH}`);
      check('药丸可见', collapsed.pillOpacity === '1' && collapsed.pillVis === 'visible',
        `opacity=${collapsed.pillOpacity} visibility=${collapsed.pillVis}`);
      check('封面与播放键同直径', collapsed.cover === 36 && collapsed.play === 36, `cover=${collapsed.cover} play=${collapsed.play}`);
      check('封面是圆形', collapsed.coverRatio === 100, `w/h=${collapsed.coverRatio}%`);
      check('封面图已解码', collapsed.hasCoverData > 0, `naturalWidth=${collapsed.hasCoverData}`);

      
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: Math.round(base.viewport[0] / 2), y: Math.round(base.viewport[1] - 40), buttons: 0,
      });
      await sleep(430);
      const opened = await cdp.eval(`(() => {
        const d = document.querySelector('.dock'); const p = document.querySelector('.dockpill');
        if (!d || !p) return null;
        const dcs = getComputedStyle(d), pcs = getComputedStyle(p);
        return { opacity: dcs.opacity, vis: dcs.visibility, pillAway: p.classList.contains('is-away'), pillOpacity: pcs.opacity };
      })()`);
      check('展开态 dock 可见', opened && opened.opacity === '1', opened ? `opacity=${opened.opacity}` : 'null');
      check('展开态药丸让位', opened && opened.pillAway && opened.pillOpacity === '0',
        opened ? `away=${opened.pillAway} opacity=${opened.pillOpacity}` : 'null');

      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 6, y: 6, buttons: 0 });
      await sleep(520);

      // 双壳后收起态不再改 .dock 的尺寸/clip，只有 opacity/visibility 交叉；门槛按 50ms 卡。
      const longs = (await cdp.eval('(window.__uiLong || []).slice()') || []).filter(v => v > 50);
      check('展/收过程无 long task (>50ms)', longs.length === 0, floats(longs));
    }

    // 「定位到正在播放」必须真的把播放卡送到视口正中。以前按的是只滚不换列的 centerTile，
    // 卡在墙的左右两端时镜头被钳在 maxLeft，实测偏 295px，看着就是“按了没反应”。
    const locate = await cdp.eval(`(async () => {
      const btn = document.querySelector('.folia-locate');
      const card = document.querySelector('#homeRecommended .pod-card.is-playing-tile');
      const sc = document.querySelector('.main');
      if (!btn || !btn.classList.contains('on') || !card || !sc) return { skip: true };
      const prev = sc.style.scrollBehavior;
      sc.style.scrollBehavior = 'auto';
      sc.scrollLeft = sc.scrollWidth;
      sc.scrollTop = sc.scrollHeight;
      await new Promise(r => setTimeout(r, 600));
      btn.click();
      await new Promise(r => setTimeout(r, 2400));
      sc.style.scrollBehavior = prev;
      const r = card.getBoundingClientRect(), s = sc.getBoundingClientRect();
      return {
        dx: Math.round((r.left + r.width / 2) - (s.left + sc.clientWidth / 2)),
        dy: Math.round((r.top + r.height / 2) - (s.top + sc.clientHeight / 2)),
      };
    })()`);
    if (locate && locate.skip) {
      info('当前没有正在播放的卡，跳过「定位居中」断言');
    } else {
      check('定位「正在播放」落在视口正中', !!locate && Math.abs(locate.dx) <= 6 && Math.abs(locate.dy) <= 6,
        locate ? `dx=${locate.dx} dy=${locate.dy}` : 'null');
    }

    // 播放记号必须真的看得见：覆盖层描边（::before, 2px, z-index 4）写对了不算数，
    // 以前那条 inset box-shadow 就被卡片自己的暗场整块盖住，计算样式完全正常。
    // 所以再截卡片这一块做四边像素采样。
    if (locate && !locate.skip) {
      const mark = await cdp.eval(`(() => {
        const c = document.querySelector('#homeRecommended .pod-card.is-playing-tile');
        if (!c) return null;
        const r = c.getBoundingClientRect();
        const before = getComputedStyle(c, '::before');
        const title = c.querySelector('.pod-card-main > strong');
        const tr = title ? title.getBoundingClientRect() : null;
        return {
          rect: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)],
          borderW: before.borderTopWidth, borderC: before.borderTopColor, z: before.zIndex,
          titleGap: tr ? Math.round(r.bottom - tr.bottom) : -1,
          accent: getComputedStyle(document.documentElement).getPropertyValue('--accent').trim(),
        };
      })()`);
      check('播放卡记号线写在覆盖层上', !!mark && mark.borderW === '2px' && mark.z === '4',
        mark ? `border=${mark.borderW} z=${mark.z}` : 'null');
      check('播放卡标题贴底 38–50px', !!mark && mark.titleGap >= 38 && mark.titleGap <= 50,
        mark ? `gap=${mark.titleGap}` : 'null');
      if (mark) {
        const [x, y, w, h] = mark.rect;
        try {
          const shotMark = await cdp.send('Page.captureScreenshot', {
            format: 'png', clip: { x, y, width: w, height: h, scale: 1 },
          });
          const img = readPng(Buffer.from(shotMark.data, 'base64'));
          const accent = parseColor(mark.accent) || parseColor(mark.borderC);
          const mx = Math.floor(img.width / 2), my = Math.floor(img.height / 2);
          const picks = [img.px(2, my), img.px(img.width - 3, my), img.px(mx, 2), img.px(mx, img.height - 3)];
          const hits = picks.filter(p => nearColor(p, accent)).length;
          check('播放卡四边像素能看到 accent 描边', hits >= 3,
            `hits=${hits}/4 accent=${mark.accent} 采样=${picks.map(p => p.join('/')).join(' ')}`);
        } catch (e) {
          check('播放卡四边像素能看到 accent 描边', false, String((e && e.message) || e));
        }
      }
    }

    // 键盘换卡必须走 centerTileAnywhere：把墙推到最左再按方向键，光标卡还得落在视口正中。
    // 旧版是钳位的 centerTile，实测偏 148px——按了方向键，卡在边上根本没往中间来。
    await cdp.eval(`(() => {
      const sc = document.querySelector('.main');
      if (!sc) return false;
      const prev = sc.style.scrollBehavior;
      sc.style.scrollBehavior = 'auto';
      sc.scrollLeft = 0;
      sc.style.scrollBehavior = prev;
      return true;
    })()`);
    await sleep(500);
    const tap = async (code, vk) => {
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, code, key: code });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, code, key: code });
    };
    await tap('ArrowRight', 39);
    await sleep(1300);
    await tap('ArrowLeft', 37);
    await sleep(1300);
    const kb = await cdp.eval(`(() => {
      const sc = document.querySelector('.main');
      const el = document.querySelector('#homeRecommended .pod-card.is-cursor');
      if (!sc || !el) return null;
      const r = el.getBoundingClientRect(), s = sc.getBoundingClientRect();
      return { dx: Math.round((r.left + r.width / 2) - (s.left + sc.clientWidth / 2)),
               dy: Math.round((r.top + r.height / 2) - (s.top + sc.clientHeight / 2)) };
    })()`);
    check('键盘换卡在墙边缘也落在视口正中', !!kb && Math.abs(kb.dx) <= 6 && Math.abs(kb.dy) <= 6,
      kb ? `dx=${kb.dx} dy=${kb.dy}` : 'null');

    // 滚轮一格要看得见中间帧：以前是原生滚动一帧到位（40ms 采样里一个中间值都没有），
    // 手感是「跳」而不是「滑」。同时一格的位移还得是 120px 上下，别把输入吞了。
    // 注意：这里**不能**替页面临时改成 scroll-behavior:auto 再测——那正好掩盖了
    // 「CSS 的 smooth 和 JS 缓动打架」这一类回归（历史上一路全绿，用户却滚不动）。
    await cdp.eval(`(() => {
      const sc = document.querySelector('.main');
      sc.scrollTop = Math.round((sc.scrollHeight - sc.clientHeight) * 0.35);
      window.__wt = [];
      window.__wtIv = setInterval(() => window.__wt.push(Math.round(sc.scrollTop)), 16);
      return true;
    })()`);
    await sleep(420);
    const wheelFrom = await cdp.eval(`Math.round(document.querySelector('.main').scrollTop)`);
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel', x: Math.round(base.viewport[0] / 2), y: Math.round(base.viewport[1] / 2),
      deltaX: 0, deltaY: 120, modifiers: 0,
    });
    await sleep(780);
    const wheel = await cdp.eval(`(() => {
      clearInterval(window.__wtIv);
      const t = window.__wt || [];
      return { steps: new Set(t).size, to: Math.round(document.querySelector('.main').scrollTop) };
    })()`);
    check('滚轮一格有缓动中间帧', !!wheel && wheel.steps >= 3, wheel ? `steps=${wheel.steps}` : 'null');
    check('滚轮一格位移仍在 120px 量级', !!wheel && Math.abs((wheel.to - wheelFrom) - 120) <= 20,
      `delta=${wheel ? wheel.to - wheelFrom : '-'}`);

    // 纵向无限换行：滚到边界必须「换一行接着走」。这条以前完全没门禁，所以
    // 「上下滚动又不无限了」回回都是用户先发现。判据：既不钉在 max/0 上，卡片顺序也真的轮转过。
    const wallSig = `(() => {
      const sc = document.querySelector('.main');
      const cards = [...document.querySelectorAll('#homeRecommended .pod-card')].slice(0, 3);
      return { top: Math.round(sc.scrollTop), max: Math.round(sc.scrollHeight - sc.clientHeight),
               sig: cards.map(c => (c.dataset.key || c.textContent.trim().slice(0, 12))).join('|') };
    })()`;
    const rollWheel = async (dir, n) => {
      for (let i = 0; i < n; i++) {
        await cdp.send('Input.dispatchMouseEvent', {
          type: 'mouseWheel', x: Math.round(base.viewport[0] / 2), y: Math.round(base.viewport[1] / 2),
          deltaX: 0, deltaY: dir * 120, modifiers: 0,
        });
        await sleep(70);
      }
      await sleep(500);
      return cdp.eval(wallSig);
    };
    const rowsBefore = await cdp.eval(wallSig);
    const rowsDown = await rollWheel(1, 16);
    check('纵向滚到底会换行接着走', !!rowsDown && rowsDown.max > 100 && rowsDown.top < rowsDown.max - 40,
      rowsDown ? `top=${rowsDown.top} max=${rowsDown.max}` : 'null');
    check('纵向换行真的轮转了卡片', !!rowsDown && rowsDown.sig !== rowsBefore.sig,
      rowsBefore && rowsDown ? `${rowsBefore.sig.slice(0, 18)} → ${rowsDown.sig.slice(0, 18)}` : 'null');
    const rowsUp = await rollWheel(-1, 16);
    check('纵向滚到顶也会换行接着走', !!rowsUp && rowsUp.top > 40,
      rowsUp ? `top=${rowsUp.top}` : 'null');
    check('纵向向上换行也轮转了卡片', !!rowsUp && rowsUp.sig !== rowsDown.sig,
      rowsDown && rowsUp ? `${rowsDown.sig.slice(0, 18)} → ${rowsUp.sig.slice(0, 18)}` : 'null');

    // 窗口尺寸变了，取景不能漂：以前偏移会逐次累积（-120 → 缩窗 -390 → 复原 -254）。
    const anchorOf = `(() => {
      const sc = document.querySelector('.main');
      if (!sc) return null;
      const s = sc.getBoundingClientRect();
      const cx = s.left + sc.clientWidth / 2, cy = s.top + sc.clientHeight / 2;
      let idx = -1, bd = Infinity, off = null;
      [...document.querySelectorAll('#homeRecommended .pod-card')].forEach((c, i) => {
        const r = c.getBoundingClientRect();
        if (r.width < 2) return;
        const ox = r.left + r.width / 2 - cx, oy = r.top + r.height / 2 - cy, d = Math.hypot(ox, oy);
        if (d < bd) { bd = d; idx = i; off = { dx: Math.round(ox), dy: Math.round(oy) }; }
      });
      return { idx, off };
    })()`;
    const atIdx = idx => `(() => {
      const sc = document.querySelector('.main');
      const c = document.querySelectorAll('#homeRecommended .pod-card')[${idx}];
      if (!sc || !c) return null;
      const r = c.getBoundingClientRect(), s = sc.getBoundingClientRect();
      return { dx: Math.round((r.left + r.width / 2) - (s.left + sc.clientWidth / 2)),
               dy: Math.round((r.top + r.height / 2) - (s.top + sc.clientHeight / 2)) };
    })()`;
    const anchor = await cdp.eval(anchorOf);
    if (anchor && anchor.idx >= 0) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 980, height: 720, deviceScaleFactor: 1, mobile: false });
      await sleep(1600);
      const shrunk = await cdp.eval(atIdx(anchor.idx));
      await cdp.send('Emulation.clearDeviceMetricsOverride');
      await sleep(1600);
      const back = await cdp.eval(atIdx(anchor.idx));
      const near = (p, q) => !!p && !!q && Math.abs(p.dx - q.dx) <= 10 && Math.abs(p.dy - q.dy) <= 10;
      check('缩放窗口后取景锚点不漂', near(shrunk, anchor.off) && near(back, anchor.off),
        `before=${anchor.off.dx}/${anchor.off.dy} shrink=${shrunk ? shrunk.dx + '/' + shrunk.dy : '-'} back=${back ? back.dx + '/' + back.dy : '-'}`);
    }

    // 播放卡自带 accent 覆盖层描边，键盘光标再画一道 outline 就是两道同色框叠着。
    const cursorRing = await cdp.eval(`(() => {
      const play = document.querySelector('#homeRecommended .pod-card.is-playing-tile');
      const other = [...document.querySelectorAll('#homeRecommended .pod-card')]
        .find(c => !c.classList.contains('is-playing-tile'));
      const read = el => {
        if (!el) return null;
        el.classList.add('is-cursor');
        const cs = getComputedStyle(el);
        const out = { style: cs.outlineStyle, w: parseFloat(cs.outlineWidth) || 0 };
        el.classList.remove('is-cursor');
        return out;
      };
      return { play: read(play), other: read(other) };
    })()`);
    check('播放卡上的键盘光标不叠第二道描边', !!cursorRing && !!cursorRing.play && cursorRing.play.style === 'none',
      cursorRing && cursorRing.play ? `${cursorRing.play.style} ${cursorRing.play.w}px` : 'null');
    check('普通卡的键盘光标描边还在', !!cursorRing && !!cursorRing.other &&
      cursorRing.other.style === 'solid' && cursorRing.other.w >= 1.5,
      cursorRing && cursorRing.other ? `${cursorRing.other.style} ${cursorRing.other.w}px` : 'null');

    // 展开必须真的是「逐帧长尺寸」。以前点开是一帧从 195×294 跳到 589×589，随后只有
    // 320ms 平移，看着是「啪一下变大再滑一下」；现在宽高逐帧插值，至少能看到十几档中间宽度。
    const grow = await cdp.eval(`(async () => {
      const vw = innerWidth, vh = innerHeight;
      const pick = [...document.querySelectorAll('#homeRecommended .pod-card')].find(c => {
        const r = c.getBoundingClientRect();
        return r.width > 120 && r.left > 60 && r.right < vw - 20 && r.top > 60 && r.bottom < vh - 90 &&
          !c.classList.contains('is-playing-tile') && !c.classList.contains('is-peek');
      });
      if (!pick) return { skip: true };
      const col = pick.closest('#homeRecommended');
      const samples = [];
      const t0 = performance.now();
      const snap = () => {
        samples.push(Math.round(pick.getBoundingClientRect().width));
        if (performance.now() - t0 < 900) requestAnimationFrame(snap);
      };
      requestAnimationFrame(snap);
      const main = pick.querySelector('.pod-card-main');
      if (!main) return { skip: true };
      // 宽度在变不代表位置连续。入场动画若保留 transform 终帧，
      // 整张卡会先跳到目标左上角，然后才逐帧长大。
      const before = pick.getBoundingClientRect();
      main.click();
      const first = pick.getBoundingClientRect();
      const jump = Math.round(Math.hypot(first.x - before.x, first.y - before.y));
      await new Promise(r => setTimeout(r, 1000));
      const end = pick.getBoundingClientRect();
      // 放大后必须落在视口正中：老实现靠 rAF 里量 card.getBoundingClientRect() 来算滚动，
      // 但那一刻 FLIP 的 translate 还在身上，量到的是半空位置，收尾就偏几十上百像素。
      const sc = document.querySelector('.main');
      const sr = sc.getBoundingClientRect();
      const offX = Math.round(end.left + end.width / 2 - (sr.left + sc.clientWidth / 2));
      const offY = Math.round(end.top + end.height / 2 - (sr.top + sc.clientHeight / 2));
      const dirty = [...col.querySelectorAll('.pod-card')]
        .filter(c => c.style.width || c.style.transform || c.classList.contains('is-tile-flight')).length;
      const back = pick.querySelector('[data-tile-collapse]');
      if (back) back.click();
      await new Promise(r => setTimeout(r, 900));
      return { steps: new Set(samples).size, from: samples[0] || 0, to: Math.round(end.width), jump, dirty, offX, offY };
    })()`);
    if (!grow || grow.skip) {
      info('当前没有可展开的卡，跳过「逐帧长尺寸」断言');
    } else {
      check('展开首帧保持点击位置', grow.jump <= 2, `jump=${grow.jump}px`);
      check('展开是逐帧长尺寸而不是一帧跳完', grow.steps >= 8 && grow.to > grow.from,
        `steps=${grow.steps} ${grow.from}→${grow.to}`);
      check('展开收尾不留内联样式', grow.dirty === 0, `dirty=${grow.dirty}`);
      check('放大后的卡落在视口正中', Math.abs(grow.offX) <= 8 && Math.abs(grow.offY) <= 8,
        `off=${grow.offX}/${grow.offY}`);
    }

    // 墙边缘的卡：相机贴边时点开会先换一列（rotateWallWorld），换列后同样得逐帧长尺寸，
    // 不能因为坐标系挪了一格就「一帧跳到中心」。
    const edgeGrow = await cdp.eval(`(async () => {
      const sleep = ms => new Promise(r => setTimeout(r, ms));
      const sc = document.querySelector('.main');
      await sleep(1000);
      // 把镜头放到墙的最左列，紧接着同步点卡（同一拍里 scroll 换列还没跑，centerTileAnywhere 会接管换列）
      const col = [...document.querySelectorAll('.folia-wall-plane > #homeRecommended')]
        .find(c => Number(c.dataset.foliaX) === 0);
      if (!col) return { skip: true };
      sc.scrollLeft = 0;
      const pick = [...col.querySelectorAll('.pod-card')].find(c => {
        if (c.classList.contains('is-playing-tile') || c.classList.contains('is-peek')) return false;
        const r = c.getBoundingClientRect();
        return c.querySelector('.pod-card-main') && r.width > 120 && r.left >= 0 && r.left < 240 &&
          r.right <= innerWidth && r.top > 60 && r.bottom < innerHeight - 90;
      });
      if (!pick) return { skip: true };
      const x0 = Number(col.dataset.foliaX), beforeLeft = Math.round(sc.scrollLeft);
      const before = pick.getBoundingClientRect();
      const samples = []; const t0 = performance.now();
      const snap = () => { samples.push(Math.round(pick.getBoundingClientRect().width)); if (performance.now() - t0 < 900) requestAnimationFrame(snap); };
      requestAnimationFrame(snap);
      pick.querySelector('.pod-card-main').click();
      const first = pick.getBoundingClientRect();
      const jump = Math.round(Math.hypot(first.x - before.x, first.y - before.y));
      await sleep(1000);
      const end = pick.getBoundingClientRect();
      const x1 = Number(col.dataset.foliaX);
      const rotated = Math.abs(x1 - x0) > 10 || Math.round(sc.scrollLeft) !== beforeLeft;
      const back = pick.querySelector('[data-tile-collapse]');
      if (back) back.click(); else document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await sleep(900);
      return { rotated, jump, steps: new Set(samples).size, from: samples[0] || 0, to: Math.round(end.width) };
    })()`);
    if (!edgeGrow || edgeGrow.skip) {
      info('没遇到墙边缘换列的点击，跳过「换列后展开仍有动画」断言');
    } else {
      check('墙边缘换列的卡展开首帧不跳', edgeGrow.jump <= 2, `jump=${edgeGrow.jump}px rotated=${edgeGrow.rotated}`);
      check('墙边缘换列的卡展开也是逐帧长尺寸', edgeGrow.steps >= 8 && edgeGrow.to > edgeGrow.from,
        `steps=${edgeGrow.steps} ${edgeGrow.from}→${edgeGrow.to} rotated=${edgeGrow.rotated}`);
    }

    // 点开一张卡还没收起时滚到底：以前 rotateWallRows 见到 .is-peek 直接 return false，
    // 上下无限会静默失效、永远钉在底部。现在必须先收回放大块再换行。
    const peekRows = await cdp.eval(`(async () => {
      const sleep = ms => new Promise(r => setTimeout(r, ms));
      const vw = innerWidth, vh = innerHeight;
      const pick = [...document.querySelectorAll('#homeRecommended .pod-card')].find(c => {
        const r = c.getBoundingClientRect();
        return r.width > 120 && r.left > 4 && r.right < vw - 4 && r.top > 60 && r.bottom < vh - 90 &&
          !c.classList.contains('is-playing-tile') && !c.classList.contains('is-peek') && c.querySelector('.pod-card-main');
      });
      if (!pick) return { skip: true };
      pick.querySelector('.pod-card-main').click();
      await sleep(950);
      const opened = pick.classList.contains('is-peek');
      const sc = document.querySelector('.main');
      const sig = () => [...document.querySelectorAll('#homeRecommended .pod-card')].slice(0, 3)
        .map(c => c.dataset.key || c.textContent.trim().slice(0, 12)).join('|');
      const before = sig();
      sc.scrollTop = Math.max(0, sc.scrollHeight - sc.clientHeight - 10);
      await sleep(700);
      return { opened, before, after: sig(), peek: document.querySelectorAll('.pod-card.is-peek').length,
               top: Math.round(sc.scrollTop), max: Math.round(sc.scrollHeight - sc.clientHeight) };
    })()`);
    if (!peekRows || peekRows.skip) info('没有可展开的卡，跳过「放大态下纵向换行」断言');
    else {
      check('放大态下滚到底仍会换行接着走', peekRows.opened && peekRows.top < peekRows.max - 40 &&
        peekRows.after !== peekRows.before && peekRows.peek === 0,
        `opened=${peekRows.opened} top=${peekRows.top}/${peekRows.max} peek=${peekRows.peek} ` +
        `${String(peekRows.before).slice(0, 14)}→${String(peekRows.after).slice(0, 14)}`);
    }

    // 右上角的 ✓（订阅/管理中）挂在 :hover / :focus-within 上，点开那一下卡片正被指针悬着，
    // 不压住就会在窗口还只有 300px 宽时先钉在角上。这里用 CDP 强制 :hover 来复现，
    // 再把飞行类挂上去，看它是不是真的被压成 0 —— 权重不够的话这条会红。
    try {
      const doc = await cdp.send('DOM.getDocument', { depth: 1 });
      const node = await cdp.send('DOM.querySelector', {
        nodeId: doc.root.nodeId, selector: '#homeRecommended .pod-card:not(.is-peek)',
      });
      if (node && node.nodeId) {
        await cdp.send('CSS.enable');
        await cdp.send('CSS.forcePseudoState', { nodeId: node.nodeId, forcedPseudoClasses: ['hover'] });
        await sleep(260);
        const readOp = `(() => {
          const c = document.querySelector('#homeRecommended .pod-card:not(.is-peek)');
          const a = c && c.querySelector('.pod-actions');
          return a ? Number(getComputedStyle(a).opacity) : -1;
        })()`;
        const hovered = await cdp.eval(readOp);
        await cdp.eval(`document.querySelector('#homeRecommended .pod-card:not(.is-peek)').classList.add('is-tile-flight')`);
        await sleep(220);
        const flying = await cdp.eval(readOp);
        await cdp.eval(`document.querySelector('#homeRecommended .pod-card:not(.is-peek)').classList.remove('is-tile-flight')`);
        await sleep(260);
        const back = await cdp.eval(readOp);
        await cdp.send('CSS.forcePseudoState', { nodeId: node.nodeId, forcedPseudoClasses: [] });
        check('飞行期右上角 ✓ 不提前露出来', hovered > 0.9 && flying === 0 && back > 0.9,
          `hover=${hovered} flight=${flying} back=${back}`);
      }
    } catch (err) {
      info('跳过「飞行期 ✓」断言：' + err.message);
    }

    // 侧栏「静置自动收起」是状态样式：选择器一旦掉权重，计算样式仍然 opacity 1，
    // 只有把指针挪开、等过 IDLE（10s）再量才看得出来。97a99f67 就是这么坏的。
    // 轮询而不是死等 11.6s：前面的键盘/展开步骤会重新 arm 这个 10s 计时器，
    // 固定等待容易量到「刚被重新 arm 但还没到点」的那一刻，误报成没收起。
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved', x: Math.round(base.viewport[0] * 0.7), y: Math.round(base.viewport[1] * 0.45), buttons: 0,
    });
    const readIdle = `(() => {
      const s = document.querySelector('.sidebar'); if (!s) return null;
      const h = document.querySelector('.rail-hint');
      const cs = getComputedStyle(s);
      const a = document.activeElement;
      return { cls: s.className, opacity: cs.opacity, vis: cs.visibility, pe: cs.pointerEvents,
        hint: h ? getComputedStyle(h).opacity : '-',
        body: document.body.className,
        active: a ? (a.className || a.tagName) : '-' };
    })()`;
    let idle = null;
    for (let i = 0; i < 18; i++) {
      await sleep(1000);
      idle = await cdp.eval(readIdle);
      if (idle && /is-idle/.test(idle.cls)) break;
    }
    // 类名一到就说明「10s 静置」判对了，但 240ms 的淡出还在路上，
    // 紧接着量会读到中间态（opacity 0.04 / visibility 仍 visible）。等落定再量。
    await sleep(500);
    idle = (await cdp.eval(readIdle)) || idle;
    check('静置 10s 后侧栏自己收起',
      !!idle && /is-idle/.test(idle.cls) && parseFloat(idle.opacity) <= 0.02 && idle.vis === 'hidden' && idle.pe === 'none',
      idle ? `cls=${idle.cls} opacity=${idle.opacity} vis=${idle.vis} pe=${idle.pe} body=${idle.body} active=${idle.active}` : 'null');
    check('收起后右缘提示条亮着', !!idle && Math.abs(parseFloat(idle.hint) - 0.78) < 0.08,
      idle ? `hint=${idle.hint}` : 'null');
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved', x: 4, y: Math.round(base.viewport[1] / 2), buttons: 0,
    });
    await sleep(700);
    const wake = await cdp.eval(`(() => {
      const s = document.querySelector('.sidebar'); if (!s) return null;
      const cs = getComputedStyle(s);
      return { opacity: cs.opacity, vis: cs.visibility };
    })()`);
    check('指针到左缘侧栏立刻回来', !!wake && wake.opacity === '1' && wake.vis === 'visible',
      wake ? `opacity=${wake.opacity} vis=${wake.vis}` : 'null');
  }

  
  await cdp.eval(`location.hash = '#settings'`);
  await sleep(500);
  await cdp.eval(`document.querySelector('button[data-pane="theme"]').click()`);
  await sleep(500);
  const fold = await cdp.eval(`(() => {
    const box = document.querySelector('.ct-box'), f = document.querySelector('#ctSkelFold');
    if (!box || !f) return null;
    return { boxH: Math.round(box.getBoundingClientRect().height), foldH: Math.round(f.getBoundingClientRect().height),
      open: f.open, state: document.querySelector('#ctSkelState').textContent };
  })()`);
  if (!fold) {
    check('结构区已折叠成 details', false, '缺少 .ct-box / #ctSkelFold');
  } else {
    check('结构区默认收起', !fold.open && fold.foldH > 0 && fold.foldH <= 52, `open=${fold.open} h=${fold.foldH}`);
    check('结构区收起后编辑器变矮', fold.boxH <= 850, `box=${fold.boxH}`);
    check('结构状态写进 summary', fold.state.includes('默认结构'), fold.state);
    const opened = await cdp.eval(`(() => {
      const f = document.querySelector('#ctSkelFold'); f.open = true;
      const box = document.querySelector('.ct-box');
      return Math.round(box.getBoundingClientRect().height);
    })()`);
    check('展开后结构字段回位', opened >= fold.boxH + 100, `closed=${fold.boxH} open=${opened}`);
    await cdp.eval(`document.querySelector('#ctSkelFold').open = false; location.hash = '#home'`);
    await sleep(500);
  }

  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(CURRENT, Buffer.from(shot.data, 'base64'));
  info('截图已存 ' + CURRENT);

  
  const layout = await collectLayout(cdp);
  if (opt.updateBaseline) {
    writeFileSync(LAYOUT, JSON.stringify(layout, null, 2));
    info('已写入布局基线 ' + LAYOUT);
  } else if (opt.diff) {
    if (!existsSync(LAYOUT)) {
      info('没有布局基线，先跑一次 --update-baseline');
    } else {
      const baseLayout = JSON.parse(readFileSync(LAYOUT, 'utf8'));
      const deltas = [];
      diffValues(baseLayout, layout, '', deltas);
      check('布局指纹与基线一致', deltas.length === 0,
        deltas.slice(0, 8).map(d => `${d.path}: ${d.from} → ${d.to}`).join(' | '));
    }
  }

  const failed = results.filter(r => !r.ok);
  info(`汇总：${results.length - failed.length} 通过 / ${failed.length} 失败`);
  return failed.length ? 1 : 0;
}

// 把门禁改过的主题键原样写回去。失败中断时也要走到，所以两个收尾分支都调。
async function restoreTheme() {
  if (!PAGE || !THEME_BACKUP) return;
  const b = THEME_BACKUP;
  try {
    await PAGE.eval(`(() => {
      const b = ${JSON.stringify(b)};
      const put = (k, v) => { try { if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch (e) {} };
      put('myt-theme', b.theme); put('myt-theme-dark', b.dark);
      put('myt-theme-light', b.light); put('myt-theme-base', b.base);
      put('myt-nav-collapsed', b.nav);
      return true;
    })()`);
    info(`已还原主题：${b.theme}`);
  } catch (e) {
    info('还原主题失败：' + (e && e.message));
  }
}


async function collectLayout(cdp) {  return cdp.eval(`(() => {
    const px = v => Math.round(v * 100) / 100;
    const box = el => { if (!el) return null; const r = el.getBoundingClientRect();
      return { w: px(r.width), h: px(r.height) }; };
    const d = document.querySelector('.dock');
    if (!d) return { theme: document.documentElement.dataset.theme || '', dock: null };
    const cs = getComputedStyle(d);
    const cv = d.querySelector('.cover'), pb = d.querySelector('.playbtn'), row = d.querySelector('.dockrow');
    const root = getComputedStyle(document.documentElement);
    return {
      theme: document.documentElement.dataset.theme || '',
      dock: { ...box(d), clip: cs.clipPath, radius: cs.borderRadius,
        pad: [cs.paddingTop, cs.paddingRight, cs.paddingBottom, cs.paddingLeft].join(' '),
        dur: cs.transitionDuration },
      cover: cv ? { ...box(cv), radius: getComputedStyle(cv).borderRadius } : null,
      play: pb ? { ...box(pb), radius: getComputedStyle(pb).borderRadius } : null,
      row: row ? box(row) : null,
      accent: root.getPropertyValue('--accent').trim(),
      bg: root.getPropertyValue('--bg').trim(),
    };
  })()`);
}

function diffValues(a, b, path, out) {
  if (a === b) return;
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const k of keys) diffValues(a[k], b[k], path ? path + '.' + k : k, out);
    return;
  }
  if (typeof a === 'number' && typeof b === 'number' && Math.abs(a - b) <= 0.5) return;
  out.push({ path, from: JSON.stringify(a), to: JSON.stringify(b) });
}

function floats(v) { return Array.isArray(v) ? '[' + v.join(', ') + ']' : String(v); }

main()
  .then(async code => {
    await restoreTheme();
    try { PAGE && PAGE.close(); } catch (e) {}
    if (opt.launch) {
      info('还原：关掉调试实例，按平常方式重启');
      killApp();
      setTimeout(() => { startApp(false); process.exit(code); }, 900);
      return;
    }
    process.exit(code);
  })
  .catch(async err => {
    console.error('[FAIL] 检查流程中断：' + (err && err.message ? err.message : err));
    await restoreTheme();
    try { PAGE && PAGE.close(); } catch (e) {}
    if (opt.launch) { killApp(); setTimeout(() => startApp(false), 900); }
    process.exit(1);
  });

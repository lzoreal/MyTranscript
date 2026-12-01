#!/usr/bin/env node
/**
 * 壁纸模式进出过渡的验收门：真 exe + 真桌面录屏。
 *
 * 为什么不能只在页面里断言：掉帧发生在「窗口改尺寸」这一下，只有真的把窗口切到全屏、
 * 再从桌面抓帧，才看得见白边和硬切。CDP 只能看 DOM。所以这里两条腿都走：
 *   1. DOM 时序：帘子 → 改尺寸 → 排版 → 揭帘；退出时反过来，且中途不掉状态。
 *   2. 像素：录 60fps 桌面，断言过渡里没有闪白尖峰、没有单帧硬切。
 *
 *   node scripts/check_wallpaper.mjs            # 关掉在跑的实例，带调试端口重启后测
 *   node scripts/check_wallpaper.mjs --attach   # 直接测已经在跑的实例（要预先开 9334 端口）
 *   node scripts/check_wallpaper.mjs --keep     # 失败时留着现场截图
 */

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const OUT_DIR = join(ROOT, '.tmp-ui-audit', 'wallpaper');
const EXE = process.env.MYT_EXE || 'C:\\Users\\游梦\\AppData\\Local\\MyTranscript\\app\\mytranscript-desktop.exe';

const PORT = 9334;
const CAP_W = 320;
const CAP_H = 200;
const FRAME_BYTES = CAP_W * CAP_H;

// 一帧里超过 20% 的像素整体换掉 = 硬切（淡入淡出每帧只有个位数百分比）。
const HARD_CUT_RATIO = 0.20;
// 某一帧的亮像素占比比左右各 3 帧都高出 4 个百分点 = 闪白/闪黑尖峰。
const FLASH_DELTA = 4.0;

const argv = process.argv.slice(2);
const opt = {
  attach: argv.includes('--attach'),
  keep: argv.includes('--keep'),
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? '[ok]  ' : '[FAIL]'} ${name}${detail ? '  — ' + detail : ''}`);
};
const info = (msg) => console.log('[info] ' + msg);

function killApp() {
  spawnSync('taskkill', ['/F', '/IM', 'mytranscript-desktop.exe'], { stdio: 'ignore' });
}
function startApp(withDebug) {
  const env = { ...process.env };
  if (withDebug) env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = `--remote-debugging-port=${PORT}`;
  else delete env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS;
  spawn(EXE, [], { env, detached: true, stdio: 'ignore' }).unref();
}

class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.id = 0;
    this.pending = new Map();
  }
  open() {
    return new Promise((res, rej) => {
      this.ws.addEventListener('open', res, { once: true });
      this.ws.addEventListener('error', () => rej(new Error('ws 连接失败')), { once: true });
      this.ws.addEventListener('message', (ev) => {
        const msg = JSON.parse(ev.data);
        if (msg.id && this.pending.has(msg.id)) {
          this.pending.get(msg.id)(msg);
          this.pending.delete(msg.id);
        }
      });
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((res, rej) => {
      this.pending.set(id, (m) => (m.error ? rej(new Error(method + ' → ' + JSON.stringify(m.error))) : res(m.result)));
      setTimeout(() => rej(new Error('timeout: ' + method)), 20000);
    });
  }
  async eval(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error('页面内报错：' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result?.value;
  }
  close() {
    try { this.ws.close(); } catch (e) {}
  }
}

async function connect() {
  for (let i = 0; i < 40; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      const page = list.find((t) => t.type === 'page' && /tauri\.localhost\/player\.html/.test(t.url));
      if (page) {
        const cdp = new Cdp(page.webSocketDebuggerUrl);
        await cdp.open();
        return cdp;
      }
    } catch (e) {}
    await sleep(400);
  }
  throw new Error('等不到 tauri 页面 target');
}

/** 进到 reader 页：首页点「继续收听」，等字幕树和插件都就位。 */
async function openReader(cdp) {
  let clicked = false;
  for (let i = 0; i < 40; i++) {
    const state = await cdp.eval(`(() => ({
      hash: location.hash, body: document.body.className,
      cues: (document.querySelector('#transcript') || { children: [] }).children.length,
    }))()`);
    if (/player-open/.test(state.body) && state.cues > 0 && /subs-plugin-on/.test(state.body)) return state;
    if (!clicked && state.hash === '#/home' && (await cdp.eval(`!!document.querySelector('.continue')`))) {
      await cdp.eval(`document.querySelector('.continue').click()`);
      clicked = true;
    }
    await sleep(500);
  }
  throw new Error('打不开 reader 页（没有字幕）');
}

async function main() {
  mkdirSync(OUT_DIR, { recursive: true });
  if (!opt.attach) {
    info('先关掉在跑的实例，带调试端口重启');
    killApp();
    await sleep(1200);
    startApp(true);
  }
  const cdp = await connect();
  await cdp.send('Runtime.enable');

  const reader = await openReader(cdp);
  info(`reader 就位：${reader.cues} 条字幕`);

  // DOM 时序：帘子 / wallpaper-mode / 全屏状态都记成时间线
  const hasCurtain = await cdp.eval(`(() => {
    window.__wt = [];
    const curtain = document.getElementById('wpCurtain');
    if (!curtain) return false;
    const log = (what) => window.__wt.push([Math.round(performance.now()), what]);
    const body = document.body;
    new MutationObserver((ms) => ms.forEach((m) => {
      if (m.attributeName !== 'class') return;
      log('curtain:' + (curtain.classList.contains('on') ? 'on' : 'off'));
    })).observe(curtain, { attributes: true, attributeFilter: ['class'] });
    new MutationObserver((ms) => ms.forEach((m) => {
      if (m.attributeName !== 'class') return;
      log('mode:' + (body.classList.contains('wallpaper-mode') ? 'on' : 'off'));
    })).observe(body, { attributes: true, attributeFilter: ['class'] });
    return true;
  })()`);
  await cdp.eval(`(() => {
    window.__ltWp = [];
    try {
      new PerformanceObserver((l) => l.getEntries().forEach((e) => window.__ltWp.push(Math.round(e.duration)))).observe({ entryTypes: ['longtask'] });
    } catch (e) {}
    if (!window.__wt) window.__wt = [];
    return 1;
  })()`);
  check('页面里有壁纸帘子层（#wpCurtain）', hasCurtain, hasCurtain ? '' : '没有帘子，过渡只能硬切');

  // 60fps 桌面抓帧（灰度 raw，直接在 node 里算统计）
  const ff = spawn('ffmpeg', ['-y', '-v', 'error', '-f', 'gdigrab', '-framerate', '60', '-i', 'desktop',
    '-vf', `scale=${CAP_W}:${CAP_H}:flags=area`, '-pix_fmt', 'gray', '-f', 'rawvideo', 'pipe:1'], { stdio: ['ignore', 'pipe', 'ignore'] });
  const frames = [];
  let acc = Buffer.alloc(0);
  ff.stdout.on('data', (d) => {
    acc = Buffer.concat([acc, d]);
    while (acc.length >= FRAME_BYTES) {
      frames.push(Buffer.from(acc.subarray(0, FRAME_BYTES)));
      acc = acc.subarray(FRAME_BYTES);
    }
  });

  await sleep(700);
  const enterAt = frames.length;
  await cdp.eval(`document.getElementById('wallpaperBtn').click()`);
  await sleep(1300);
  const exitAt = frames.length;
  await cdp.eval(`document.getElementById('wpExit').click()`);
  await sleep(1600);
  ff.kill('SIGKILL');
  await sleep(400);

  const timeline = await cdp.eval(`window.__wt.slice()`);
  const longTasks = await cdp.eval(`window.__ltWp.slice()`);
  const finalState = await cdp.eval(`(() => {
    const curtain = document.getElementById('wpCurtain');
    return {
      body: document.body.className,
      mode: document.body.classList.contains('wallpaper-mode'),
      curtainOn: !!(curtain && curtain.classList.contains('on')),
    };
  })()`);

  info('DOM 时间线：' + timeline.map(([t, w]) => `${w}@${t}`).join(' '));
  info('过渡期 long task：' + (longTasks.length ? JSON.stringify(longTasks) : '无'));

  // ---- DOM 断言 -----------------------------------------------------------
  const names = timeline.map(([, w]) => w);
  const firstCurtainOn = names.indexOf('curtain:on');
  const firstModeOn = names.indexOf('mode:on');
  const firstModeOff = names.indexOf('mode:off');
  const lastCurtainOff = names.lastIndexOf('curtain:off');
  check('进入先落帘子再切版式', firstCurtainOn !== -1 && firstModeOn !== -1 && firstCurtainOn < firstModeOn,
    `curtain:on@${firstCurtainOn} mode:on@${firstModeOn}`);
  check('退出时帘子还在、mode 已撤', firstModeOff !== -1 && lastCurtainOff > firstModeOff,
    `mode:off@${firstModeOff} curtain:off@${lastCurtainOff}`);
  check('帘子进出各收尾一次', names.filter((n) => n === 'curtain:on').length === 2 &&
    names.filter((n) => n === 'curtain:off').length === 2, names.join('|'));
  check('结束时回到 reader（不留壁纸模式）', !finalState.mode && !finalState.curtainOn, `${finalState.body}`);

  // ---- 像素断言 -----------------------------------------------------------
  if (frames.length < 60) {
    check('抓到足够的帧', false, `只有 ${frames.length} 帧`);
    cdp.close();
    return finish();
  }
  const rows = [];
  let prev = null;
  for (const buf of frames) {
    let sum = 0;
    let bright = 0;
    for (let p = 0; p < buf.length; p++) {
      sum += buf[p];
      if (buf[p] > 200) bright++;
    }
    let changed = 0;
    if (prev) {
      for (let p = 0; p < buf.length; p++) if (Math.abs(buf[p] - prev[p]) > 12) changed++;
    }
    rows.push({ mean: sum / buf.length, bright: bright / buf.length, changed: prev ? changed / buf.length : 0 });
    prev = buf;
  }

  const windowOf = (from, to) => rows.slice(Math.max(0, from), Math.min(rows.length, to));

  const flash = [];
  for (let i = 3; i < rows.length - 3; i++) {
    const near = Math.max(rows[i - 3].bright, rows[i - 2].bright, rows[i + 2].bright, rows[i + 3].bright);
    if (rows[i].bright > near + FLASH_DELTA / 100 && rows[i].bright > 0.02) flash.push(`${i}(${(rows[i].bright * 100).toFixed(1)}%)`);
  }
  check('过渡里没有闪白尖峰', flash.length === 0, flash.slice(0, 6).join(' '));

  const enterWin = windowOf(enterAt, exitAt);
  const exitWin = windowOf(exitAt, exitAt + 60);
  const worstEnter = enterWin.reduce((a, r, i) => (r.changed > a.changed ? { i, changed: r.changed } : a), { i: -1, changed: 0 });
  const worstExit = exitWin.reduce((a, r, i) => (r.changed > a.changed ? { i, changed: r.changed } : a), { i: -1, changed: 0 });
  check('进入是渐变的，没有单帧硬切', worstEnter.changed < HARD_CUT_RATIO,
    `最大单帧 ${(worstEnter.changed * 100).toFixed(1)}%（阈值 ${HARD_CUT_RATIO * 100}%，帧 ${enterAt + worstEnter.i}）`);
  check('退出是渐变的，没有单帧硬切', worstExit.changed < HARD_CUT_RATIO,
    `最大单帧 ${(worstExit.changed * 100).toFixed(1)}%（阈值 ${HARD_CUT_RATIO * 100}%，帧 ${exitAt + worstExit.i}）`);

  // 现场：把两段过渡的打分和首尾帧存下来，失败时能直接看
  writeFileSync(join(OUT_DIR, 'frames.json'), JSON.stringify({ enterAt, exitAt, timeline, longTasks,
    enter: enterWin.map((r) => [Number(r.changed.toFixed(4)), Number(r.bright.toFixed(4))]),
    exit: exitWin.map((r) => [Number(r.changed.toFixed(4)), Number(r.bright.toFixed(4))]) }, null, 1));
  cdp.close();
  return finish();
}

function finish() {
  const failed = results.filter((r) => !r.ok);
  info(`汇总：${results.length - failed.length} 通过 / ${failed.length} 失败`);
  if (!opt.attach) {
    info('还原：关掉调试实例，按平常方式重启');
    killApp();
    setTimeout(() => { startApp(false); process.exit(failed.length ? 1 : 0); }, 900);
    return undefined;
  }
  process.exit(failed.length ? 1 : 0);
  return undefined;
}

main().catch((err) => {
  console.error('[FAIL] 检查流程中断：' + (err && err.message ? err.message : err));
  if (!opt.attach) { killApp(); setTimeout(() => startApp(false), 900); }
  process.exit(1);
});

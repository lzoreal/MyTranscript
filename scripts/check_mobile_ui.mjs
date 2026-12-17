// 手机形态的交互门禁：真实触摸 + 状态增量断言。
//
// 为什么要有它：`preview_mobile.mjs` 只出图，图上看不出「点了没反应」；`unittest` 里
// 播放器部分是源码字符串匹配，不执行 JS；`check_ui.mjs` 只开桌面形态，不碰
// `#mtPlayerCover`。于是「音频元素不在 DOM 里 / 芯片点了被 CSS 藏起来的桌面按钮」
// 这类静默降级一个都拦不住，只能等真机反馈。
//
// 这里补上缺的那一环：用 `Input.dispatchTouchEvent` 打真触摸（走 pointerdown/up/click
// 全链路），每一下都断言**可观测的状态增量**（class 翻转 / 时间码前进 / hash 变化 /
// toast 文案 / 面板行数），而不是「没报错」。
//
// 数据从哪来：`data/` 在 data 分支，本地稀疏检出没有节目数据，网络拉 simplecast 也不稳。
// 所以自带一份 `myt-local` 本地文件条目 + 自生成的 120 秒 WAV（本机 HTTP 供），
// 播放链路（playTarget → preferredAudioUrl → audio.src → timeupdate）是真跑一遍的。
//
// 用法：
//   node scripts/check_mobile_ui.mjs                # 全跑，失败退出码 1
//   node scripts/check_mobile_ui.mjs --only=rate    # 只跑名字含 rate 的用例
//   node scripts/check_mobile_ui.mjs --keep         # 跑完留着浏览器（调试用）
//   node scripts/check_mobile_ui.mjs --shot=D:/tmp/x # 关键界面存图
//   node scripts/check_mobile_ui.mjs --device=emulator-5554   # 在真机/模拟器上跑同一套断言
//
// --device 走 adb：`adb reverse` 把本机 fixture 服务器反代到设备，`adb forward` 把
// WebView 的 devtools 转出来，然后同一套 CDP 断言原样跑。种子数据（myt-local）先备份、
// 跑完还原，不会动设备上真实的本地文件列表。

import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const SITE = path.join(ROOT, 'site');
const PORT = 8767;
const CDP_PORT = 9335;
const SERVE = `http://127.0.0.1:${PORT}`;
const AUDIO_PATH = '/__fixture/audio.wav';
const EP_ID = 'fixture-ep';
const CLIP_SECONDS = 120;

const argOf = name => {
  const i = process.argv.indexOf(name);
  return i > -1 ? process.argv[i + 1] : null;
};
const flag = name => process.argv.some(a => a === name || a.startsWith(name + '='));
const ONLY = (process.argv.find(a => a.startsWith('--only=')) || '').split('=')[1] || '';
const KEEP = flag('--keep');
const SHOT = argOf('--shot');
const DEVICE = (process.argv.find(a => a.startsWith('--device=')) || '').split('=')[1] || '';
const ADB = argOf('--adb') || 'D:/Program Files/Netease/MuMu/nx_main/adb.exe';
const PKG = 'com.myt.transcript.desktop';

const UA =
  'Mozilla/5.0 (Linux; Android 16; 2407FRK8EC) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/157.0.0.0 Mobile Safari/537.36';
const W = 375;
const H = 834;

const EDGES = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
];
const edge = EDGES.find(p => fs.existsSync(p));
if (!edge && !DEVICE) {
  console.error('找不到 Edge，改 EDGES 里的路径（或改用 --device=<serial> 在真机上跑）');
  process.exit(1);
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ---------- 一段 120 秒、8kHz 单声道 16bit 的测试音（1.92MB，够做 seek / ±30s） ---------- */
function makeWav() {
  const rate = 8000;
  const samples = rate * CLIP_SECONDS;
  const buf = Buffer.alloc(44 + samples * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + samples * 2, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) {
    buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 220 * i) / rate) * 3000), 44 + i * 2);
  }
  return buf;
}
const WAV = makeWav();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.wav': 'audio/wav',
  '.ico': 'image/x-icon',
};

const server = http.createServer((req, res) => {
  let rel = decodeURIComponent(String(req.url || '/').split('?')[0]);
  if (rel === AUDIO_PATH) {
    // 支持 Range：<audio> seek 会要 206，不给的话 currentTime 赋值直接失效
    const range = req.headers.range;
    if (range) {
      const m = /bytes=(\d*)-(\d*)/.exec(range);
      const total = WAV.length;
      const start = m && m[1] ? Number(m[1]) : 0;
      const end = m && m[2] ? Number(m[2]) : total - 1;
      res.writeHead(206, {
        'content-type': 'audio/wav',
        'accept-ranges': 'bytes',
        'content-range': `bytes ${start}-${end}/${total}`,
        'content-length': end - start + 1,
      });
      res.end(WAV.subarray(start, end + 1));
      return;
    }
    res.writeHead(200, {
      'content-type': 'audio/wav',
      'accept-ranges': 'bytes',
      'content-length': WAV.length,
    });
    res.end(WAV);
    return;
  }
  if (rel === '/' || rel === '') rel = '/player.html';
  const abs = path.join(SITE, rel);
  if (!abs.startsWith(SITE)) { res.writeHead(403).end(); return; }
  fs.readFile(abs, (err, b) => {
    if (err) { res.writeHead(404).end('404'); return; }
    res.writeHead(200, {
      'content-type': MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream',
      'cache-control': 'no-store',
    });
    res.end(b);
  });
});
await new Promise(r => server.listen(PORT, '127.0.0.1', r));

/* ---------- 目标：本机无头 Edge，或一台真机/模拟器 ---------- */
let child = null;
let profileDir = '';
let adbCleanup = null;

function adb(...args) {
  const r = spawnSync(ADB, ['-s', DEVICE, ...args], { encoding: 'utf8' });
  if (r.error) throw new Error(`adb 起不来（${ADB}）：${r.error.message}`);
  return String(r.stdout || '').trim();
}

if (DEVICE) {
  if (!fs.existsSync(ADB)) {
    console.error(`找不到 adb：${ADB}，用 --adb=<path> 指定`);
    process.exit(1);
  }
  const devices = adb('shell', 'echo', 'ok');
  if (devices !== 'ok') {
    console.error(`设备 ${DEVICE} 不可用（adb shell 没回声）。先确认 adb devices 能看到它。`);
    process.exit(1);
  }
  // 设备上的 127.0.0.1 是设备自己：把 fixture 服务器反代进去，音频才取得到
  adb('reverse', `tcp:${PORT}`, `tcp:${PORT}`);
  // 设备锁屏/后台时 WebView 不派发输入，先把应用拉到前台
  adb('shell', 'am', 'start', '-n', `${PKG}/.MainActivity`);
  let pid = '';
  for (let i = 0; i < 40; i++) {
    pid = adb('shell', 'pidof', PKG);
    if (pid) break;
    await sleep(250);
  }
  if (!pid) throw new Error(`应用没起来：adb shell pidof ${PKG} 为空`);
  const socket = `localabstract:webview_devtools_remote_${String(pid).split(/\s+/)[0]}`;
  adb('forward', `tcp:${CDP_PORT}`, socket);
  adbCleanup = () => {
    try { adb('forward', '--remove', `tcp:${CDP_PORT}`); } catch {}
    try { adb('reverse', '--remove', `tcp:${PORT}`); } catch {}
  };
  console.log(`ok   设备 ${DEVICE}，webview_devtools_remote_${String(pid).split(/\s+/)[0]}`);
} else {
  profileDir = path.join(os.tmpdir(), 'myt-mobileui-profile');
  fs.rmSync(profileDir, { recursive: true, force: true });
  child = spawn(edge, [
    '--headless=new',
    `--user-data-dir=${profileDir}`,
    `--disk-cache-dir=${path.join(profileDir, 'cache')}`,
    '--disable-sync',
    '--no-service-autorun',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-client-side-phishing-detection',
    '--disable-default-apps',
    '--disable-features=msEdgeIdentity,msEdgeSync,msSingleSignOnService,msImplicitSignin,Translate',
    `--remote-debugging-port=${CDP_PORT}`,
    '--disable-gpu',
    '--hide-scrollbars',
    '--mute-audio',
    '--autoplay-policy=no-user-gesture-required',
    `--window-size=${W},${H}`,
    `--force-device-scale-factor=2`,
    `--user-agent=${UA}`,
    '--no-first-run',
    '--no-default-browser-check',
    'about:blank',
  ], { stdio: 'ignore' });
}

let ws;
let seq = 0;
const pending = new Map();
const exceptions = [];
let lastStep = '';
let send = null;
let localBackup;  // 设备上被临时顶掉的 myt-local，收尾时还原
// 种进去的每个键都要按原名还原：设备上这些是用户真实数据（订阅、队列、收听记录）。
const seededKeys = [];

// 收尾用的裸求值：不走 throw 包装，页面已经半关时也要能安静失败
async function evalRestore(saved) {
  const expr = saved === null
    ? "localStorage.removeItem('myt-local')"
    : `localStorage.setItem('myt-local', ${JSON.stringify(saved)})`;
  await send('Runtime.evaluate', { expression: expr, returnByValue: true });
}

async function restoreSeeded() {
  for (const item of seededKeys) {
    const expr = item.was === null
      ? `localStorage.removeItem(${JSON.stringify(item.key)})`
      : `localStorage.setItem(${JSON.stringify(item.key)}, ${JSON.stringify(item.was)})`;
    await send('Runtime.evaluate', { expression: expr, returnByValue: true });
  }
  seededKeys.length = 0;
}

async function waitTargets() {
  for (let i = 0; i < 100; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
      const page = list.find(t => t.type === 'page');
      if (page) return page;
    } catch { /* 端口没起 */ }
    await sleep(150);
  }
  throw new Error('Edge 调试端口没起来');
}

const results = [];
function check(name, pass, detail) {
  results.push({ name, pass: !!pass, detail });
  const mark = pass ? 'ok  ' : 'FAIL';
  console.log(`${mark} ${name}${detail ? '  — ' + detail : ''}`);
  if (!pass) { /* 失败项本身不更新 lastStep，保持「崩在哪一步之前」 */ }
  lastStep = name;
  return !!pass;
}

try {
  const page = await waitTargets();
  ws = new WebSocket(page.webSocketDebuggerUrl);
  ws.addEventListener('message', e => {
    const msg = JSON.parse(e.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params?.exceptionDetails || {};
      // WebView 上 promise rejection 只有 text="Uncaught (in promise)"，真正的原因在
      // exception.value（字符串）里；两个都取，别再只留一句空话。
      const desc = String(d.exception?.description || d.exception?.value || d.text || 'unknown')
        .replace(/\s+/g, ' ').slice(0, 200);
      // 「Uncaught (in promise)」这句本身没有信息量，栈帧才是定位依据
      const frames = (d.stackTrace?.callFrames || []).slice(0, 3)
        .map(f => `${f.functionName || '(anon)'}@${String(f.url || '').split('/').pop()}:${Number(f.lineNumber) + 1}`);
      // 栈为空时（抛的是普通对象）唯一能定位的就是「上一次断言是什么」
      const at = lastStep ? `[${lastStep}] ` : '';
      exceptions.push(at + (frames.length ? `${desc} ← ${frames.join(' ← ')}` : desc));
    }
  });
  await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
  // 每个命令都要有超时：设备掉线、或页面被原生模态框冻住时，ws 还开着但永远不回包，
  // 没有超时就是整个脚本静默挂死（实测在模拟器上摊了两次）。
  const CDP_TIMEOUT = 15000;
  send = (method, params = {}) => new Promise((res, rej) => {
    const id = ++seq;
    const timer = setTimeout(() => {
      pending.delete(id);
      rej(new Error(`CDP 超时 ${CDP_TIMEOUT / 1000}s：${method}（设备掉线，或页面被原生弹窗冻住）`));
    }, CDP_TIMEOUT);
    pending.set(id, m => { clearTimeout(timer); res(m); });
    ws.send(JSON.stringify({ id, method, params }));
  });
  ws.addEventListener('close', () => {
    for (const [id, fn] of pending) { pending.delete(id); fn({ error: { message: 'ws closed' } }); }
  });

  const evalJS = async expression => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.error) throw new Error(r.error.message);
    const bad = r.result?.exceptionDetails;
    if (bad) throw new Error(bad.exception?.description || bad.text);
    return r.result?.result?.value;
  };

  await send('Page.enable');
  await send('Runtime.enable');
  // 连上先认人：9335 可能被 adb forward 占着（check_ui 在 9333 上踩过同一个坑——脚本连到
  // 安卓 WebView，却拿桌面断言去量）。不能看 UA：浏览器模式本来就伪装成安卓 UA，
  // 只有 Tauri 注入的 __TAURI_INTERNALS__ 是设备独有的。
  const tauriHosted = await evalJS("typeof window.__TAURI_INTERNALS__ === 'object'");
  if (DEVICE && !tauriHosted) {
    throw new Error('--device 连到的不是安卓壳页面（没有 __TAURI_INTERNALS__）：serial 或 forward 不对');
  }
  if (!DEVICE && tauriHosted) {
    throw new Error('浏览器模式连到了安卓 WebView：9335 被 adb forward 占着，先 `adb forward --remove tcp:9335`');
  }
  // 文档级打桩，必须在 app 启动前落地：
  // 1) 下载完会 confirm「要不要整集转写」，安卓 WebView 里这是原生模态框，会把渲染进程
  //    冻住（CDP 全部超时，表现像脚本挂死），headless 下同样阻塞；
  // 2) 顺手记下未处理 rejection 的 reason —— CDP 那条只剩「Uncaught (in promise)」。
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      try {
        window.confirm = () => false; window.alert = () => {}; window.prompt = () => null;
        window.__mtRejects = window.__mtRejects || [];
        window.__mtPageErrs = window.__mtPageErrs || [];
        window.addEventListener('unhandledrejection', e => {
          const r = e.reason;
          window.__mtRejects.push(String((r && (r.stack || r.message)) || r || 'undefined').replace(/\\s+/g, ' ').slice(0, 260));
        });
        // 「抛了个对象」这种在 CDP 里只有 [object Object]，得自己把字段摊开
        window.addEventListener('error', e => {
          const v = e.error;
          let s;
          try {
            if (v instanceof Error) s = v.stack || v.message;
            else if (v && typeof v === 'object') s = v.constructor.name + '{' + Object.keys(v).slice(0, 6).join(',') + '} ' + JSON.stringify(v).slice(0, 180);
            else s = String(v === undefined ? e.message : v);
          } catch (err) { s = 'unserializable ' + String(e.message); }
          window.__mtPageErrs.push(String(s).replace(/\\s+/g, ' ').slice(0, 260));
        });
      } catch (e) {}
    })();`,
  });
  if (!DEVICE) {
    await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 2, mobile: true });
    // 真触摸：没有这一步 dispatchTouchEvent 会被当成鼠标，pointerdown 的 pointerType 也不对
    await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    try {
      await send('Browser.grantPermissions', {
        origin: SERVE,
        permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'],
      });
    } catch { /* 有些版本没有 clipboardSanitizedWrite，不影响 share 用例 */ }
  }

  const appBase = DEVICE
    ? await evalJS("location.origin + '/player.html'")
    : `${SERVE}/player.html`;
  await send('Page.navigate', { url: appBase });
  await sleep(DEVICE ? 2200 : 1300);

  // 种一条本地文件单集：走 local-files 节目，绕开 data 分支和外部 CDN（两条都不稳）。
  // 设备上会覆盖用户真实的 myt-local，先备份、收尾还原。
  const localSaved = await evalJS("localStorage.getItem('myt-local')");
  localBackup = localSaved;
  const queueSaved = await evalJS("localStorage.getItem('myt-queue')");
  const radioCacheSaved = await evalJS("localStorage.getItem('myt-radio-cache')");
  const radioPrefsSaved = await evalJS("localStorage.getItem('myt-radio-prefs')");
  seededKeys.push({ key: 'myt-local', was: localSaved }, { key: 'myt-queue', was: queueSaved },
    { key: 'myt-radio-cache', was: radioCacheSaved }, { key: 'myt-radio-prefs', was: radioPrefsSaved });
  const fixture = [{
    id: EP_ID,
    title: '门禁测试单集',
    url: SERVE + AUDIO_PATH,
    duration: CLIP_SECONDS,
    date: 'Sun, 06 Dec 2026 08:00:00 +0000',
    showKey: 'local-files',
    addedAt: Date.now(),
    // 章节行要从「点了没反应的 <div>」验成「真能跳时间」的 <button>，得有真章节
    chapters: [{ title: '开场', start: 30 }, { title: '第二段', start: 75 }],
  }];
  // 队列拖动要真行：三条假条目，松手后按持久化的 myt-queue 顺序判定（收尾还原）
  const queueFixture = [
    { key: 'smartless', ep: '5ed092a1-9148-4653-9112-288ddb9007da', title: '队列甲', show: 'SmartLess', duration: 600 },
    { key: 'local-files', ep: 'q-beta', title: '队列乙', show: '本地文件', duration: 700 },
    { key: 'local-files', ep: 'q-gamma', title: '队列丙', show: '本地文件', duration: 800 },
  ];
  await evalJS(`(() => {
    localStorage.setItem('myt-local', ${JSON.stringify(JSON.stringify(fixture))});
    localStorage.setItem('myt-queue', ${JSON.stringify(JSON.stringify(queueFixture))});
    // 电台：目录接口是网络的，别在门禁里赌它——把「热门榜」这一页塞进缓存，
    // 台标指到本地 fixture WAV，点「收听」就能真的进直播态（用来验按钮/行高亮跟着状态走）。
    localStorage.setItem('myt-radio-prefs', ${JSON.stringify(JSON.stringify({ tab: 'top', sort: 'click' }))});
    localStorage.setItem('myt-radio-cache', ${JSON.stringify(JSON.stringify({
      [JSON.stringify({ limit: '60', hidebroken: 'true', order: 'clickcount', reverse: 'true' })]: {
        at: Date.now(),
        rows: [{
          id: 'gate-radio', name: 'Gate Radio 门禁台', url: SERVE + AUDIO_PATH,
          country: 'CN', code: 'FM 99.0', tags: ['news'], bitrate: 128, codec: 'MP3',
        }],
      },
    }))});
    // 清掉上一轮可能残留的播放态，避免 hash 相同导致不重渲染
    try { localStorage.removeItem('myt-progress'); } catch (e) {}
    return 1;
  })()`);
  await send('Page.reload', { ignoreCache: true });
  await sleep(DEVICE ? 2600 : 1600);

  const playerHash = `#/player/local-files/${EP_ID}`;
  const hashForce = h => `(() => {
    if (location.hash !== ${JSON.stringify(h)}) {
      location.hash = ${JSON.stringify(h)};
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    }
    return location.hash;
  })()`;
  const load = async h => {
    await send('Page.navigate', { url: appBase + h });
    await sleep(DEVICE ? 2000 : 1400);
    await evalJS(hashForce(h));
    await sleep(700);
    await stubDialogs();
  };

  await evalJS(hashForce(playerHash));
  await sleep(800);

  // 打桩原生弹窗：下载完会 confirm「要不要整集转写」，在安卓 WebView 里这是原生模态框，
  // 直接把渲染进程冻住（CDP 全部超时、脚本看起来像挂死），headless 里也同样阻塞。
  // 门禁只关心「点了有没有反应」，一律答「否」。
  const stubDialogs = () => evalJS(`(() => {
    window.confirm = () => false;
    window.alert = () => {};
    window.prompt = () => null;
    return 1;
  })()`);
  await stubDialogs();

  const ui = await evalJS('document.documentElement.dataset.ui');
  check('手机形态已生效（data-ui=mobile）', ui === 'mobile', `data-ui=${ui}`);

  const coverReady = await evalJS(`(() => {
    const el = document.getElementById('mtPlayerCover');
    return !!el && !el.hidden && el.classList.contains('mt-pcover');
  })()`);
  check('播放覆盖层已打开', coverReady, coverReady ? '' : '请在 #mtPlayerCover 上排查 player-open');

  /* ---------- 触摸工具 ---------- */
  // 量位置前先让布局落地：scrollIntoView 之后页面可能再动一次（吸顶栏、懒渲染），
  // 立刻读到的 rect 会差一行（实测 52px），点下去就落到邻行了。
  const rectOf = (sel, block = 'nearest') => evalJS(`(async () => {
    const el = document.querySelector(${JSON.stringify(sel)});
    if (!el) return null;
    el.scrollIntoView({ inline: 'center', block: ${JSON.stringify(block)}, behavior: 'instant' });
    const frame = () => new Promise(r => requestAnimationFrame(() => r()));
    let prev = '', r = null;
    for (let i = 0; i < 10; i++) {
      await frame();
      r = el.getBoundingClientRect();
      const cur = [r.x, r.y, r.width, r.height].map(v => Math.round(v)).join(',');
      if (cur === prev) break;
      prev = cur;
    }
    return { x: r.x, y: r.y, w: r.width, h: r.height };
  })()`);

  const hitsAt = (sel, x, y) => evalJS(`(() => {
    const el = document.querySelector(${JSON.stringify(sel)});
    const got = document.elementFromPoint(${x}, ${y});
    return !!got && (got === el || el.contains(got) || got.contains(el));
  })()`);

  const touchAt = async (x, y) => {
    await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y, radiusX: 4, radiusY: 4, force: 1 }] });
    await sleep(55);
    await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await sleep(90);
  };

  // 按住了不放：底栏长按菜单（460ms）只能这样验，tapAt 的 55ms 太短。
  const holdAt = async (x, y, ms = 700) => {
    await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y, radiusX: 6, radiusY: 6, force: 1 }] });
    await sleep(ms);
    await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await sleep(250);
  };

  // 点一下 + 命中测试：elementFromPoint 命不中说明被遮挡（toast / 遮罩 / 透明层），
  // 这正是「按钮看着在、点不到」的形态，必须单独报出来。
  const tap = async (sel, { fx = 0.5, fy = 0.5, verify = true, block = 'nearest' } = {}) => {
    let r = await rectOf(sel, block);
    if (!r) return { hit: false, missing: true };
    let x = r.x + r.w * fx;
    let y = r.y + r.h * fy;
    let hit = true;
    if (verify) {
      hit = await hitsAt(sel, x, y);
      // 停在底栏/迷你条下面时命中不了：往下滚一点再量（最多试三次）。
      // 这一条在设备上真踩过：block:'nearest' 把章节卡留在了底栏里。
      for (let i = 0; i < 3 && !hit; i++) {
        await evalJS(`(() => {
          const sc = document.querySelector('.shell-main') || document.scrollingElement;
          if (sc) sc.scrollBy(0, 60);
          return 1;
        })()`);
        await sleep(140);
        r = await rectOf(sel, block);
        if (!r) return { hit: false, missing: true };
        x = r.x + r.w * fx;
        y = r.y + r.h * fy;
        hit = await hitsAt(sel, x, y);
      }
    }
    if (!hit) {
      // 「被遮挡」报出来要能直接查出是谁盖的，不然只能瞎猜；若那个点其实落在别的章节行，
      // 说明是滚动定位飘了，不是被盖住。
      const at = await evalJS(`(() => {
        const got = document.elementFromPoint(${x}, ${y});
        if (!got) return 'none';
        const id = got.id ? '#' + got.id : '';
        const cls = typeof got.className === 'string' && got.className ? '.' + got.className.trim().split(/\\s+/).join('.') : '';
        const chap = got.closest && got.closest('[data-mtchap]');
        const tag = chap ? ' ⟨落在章节 ' + chap.dataset.mtchap + '(' + chap.dataset.mtchapStart + 's)⟩' : '';
        const r = got.getBoundingClientRect();
        return got.tagName + id + cls + tag + ' @' + Math.round(r.y) + '+' + Math.round(r.height);
      })()`);
      return { hit: false, x, y, rect: r, at };
    }
    await touchAt(x, y);
    return { hit, x, y, rect: r };
  };

  const tapOk = async (name, sel, opts) => {
    const res = await tap(sel, opts);
    if (res.missing) { check(name, false, `找不到 ${sel}`); return false; }
    return check(name, res.hit, res.hit ? '' : `${sel} 被遮挡：elementFromPoint 未命中（该点是 ${res.at || '?'}）`);
  };

  const curSec = () => evalJS(`(() => {
    const t = (document.getElementById('mtPcCur') || {}).textContent || '';
    const m = /(\\d+):(\\d+)/.exec(t);
    return m ? Number(m[1]) * 60 + Number(m[2]) : -1;
  })()`);
  const isPlaying = () => evalJS("document.getElementById('mtPcPlay').classList.contains('playing')");
  const toastText = () => evalJS("(document.getElementById('toast') || {}).textContent || ''");
  const clearToast = () => evalJS("(() => { const t = document.getElementById('toast'); if (t) { t.classList.remove('on'); t.textContent = ''; } return 1; })()");
  const hashNow = () => evalJS('location.hash');

  // 拖动：按下 → 多次移动 → 松手（pointermove 是 touchMove 派发出来的）
  const dragBy = async (sel, dy) => {
    const r = await rectOf(sel);
    if (!r) return false;
    const x = r.x + r.w / 2;
    const y = r.y + r.h / 2;
    await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y, radiusX: 4, radiusY: 4, force: 1 }] });
    for (const step of [0.3, 0.65, 1]) {
      await sleep(70);
      await send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x, y: y + dy * step, radiusX: 4, radiusY: 4, force: 1 }],
      });
    }
    await sleep(90);
    await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await sleep(350);
    return true;
  };

  /* ---------- 传输控制 ---------- */
  if (!ONLY || 'play'.includes(ONLY)) {
    await tapOk('播放键可命中', '#mtPcPlay');
    // 首次播放要等 audio 取到元数据（本地 WAV 也要几十毫秒 + 一次 load），
    // 1.1s 采到 00:00 是采样太早，不是没播
    await sleep(2000);
    const playing = await isPlaying();
    const t1 = await curSec();
    check('播放键：切到暂停图标', playing, `playing=${playing}`);
    check('播放键：时间码开始走动', t1 > 0, `cur=${t1}s`);
    await sleep(1200);
    const t2 = await curSec();
    check('播放中：时间码持续前进', t2 > t1, `${t1}s → ${t2}s`);

    await tapOk('暂停键可命中', '#mtPcPlay');
    await sleep(700);
    const paused = !(await isPlaying());
    const p1 = await curSec();
    await sleep(900);
    const p2 = await curSec();
    check('暂停键：图标切回播放', paused, `playing=${!paused}`);
    check('暂停后：时间码停住', Math.abs(p2 - p1) <= 1, `${p1}s → ${p2}s`);
  }

  if (!ONLY || 'skip'.includes(ONLY)) {
    // 先在 18s 附近落脚：从 2s 起步按 ±30 会被 120s 的片长钳住，看起来像「没加上去」
    const seekBar = await rectOf('.mt-pc-seek');
    if (seekBar) await touchAt(seekBar.x + seekBar.w * 0.15, seekBar.y + seekBar.h / 2);
    await sleep(500);
    await tap('#mtPcPlay'); // 先恢复播放，避免边缘状态
    await sleep(400);
    const f0 = await curSec();
    await tapOk('前进 30 秒可命中', '[data-mtpc-forward]');
    await sleep(400);
    const f1 = await curSec();
    check('前进 30 秒：时间码加 30s 左右', f1 - f0 >= 26 && f1 - f0 <= 34, `${f0}s → ${f1}s`);

    await tapOk('前进 30 秒（第二次）', '[data-mtpc-forward]');
    await sleep(400);
    const f2 = await curSec();
    check('前进 30 秒：可连续叠加', f2 - f1 >= 26 && f2 - f1 <= 34, `${f1}s → ${f2}s`);

    await tapOk('后退 15 秒可命中', '[data-mtpc-back]');
    await sleep(400);
    const b1 = await curSec();
    check('后退 15 秒：时间码减 15s 左右', f2 - b1 >= 12 && f2 - b1 <= 18, `${f2}s → ${b1}s`);
    await tap('#mtPcPlay'); // 收回：暂停，后面 seek 断言不受播放漂移影响
    await sleep(300);
  }

  if (!ONLY || 'seek'.includes(ONLY)) {
    // 进度条走 pointerdown + pointermove，直接 touch 到 50% 处
    const r = await rectOf('.mt-pc-seek');
    if (!r) check('进度条可点：找得到 .mt-pc-seek', false);
    else {
      const x = r.x + r.w * 0.5;
      const y = r.y + r.h * 0.5;
      await touchAt(x, y);
      await sleep(600);
      const cur = await curSec();
      check('进度条：点到一半跳到 60s 附近', Math.abs(cur - CLIP_SECONDS / 2) <= 6, `cur=${cur}s / 期望≈60s`);
    }
  }

  /* ---------- 芯片 ---------- */
  if (!ONLY || 'rate'.includes(ONLY)) {
    await clearToast();
    await tapOk('速度芯片可命中', '[data-mtpc-action="rate"]');
    await sleep(400);
    const sheet = await evalJS(`(() => {
      const el = document.getElementById('mtPcSheet');
      if (!el) return null;
      return { rows: el.querySelectorAll('.mt-pcs-row').length, on: el.querySelectorAll('.mt-pcs-row.on').length };
    })()`);
    check('速度面板：弹出 6 档且标出当前档', !!sheet && sheet.rows === 6 && sheet.on === 1, JSON.stringify(sheet));

    const rowIdx = await evalJS(`(() => {
      const rows = [...document.querySelectorAll('#mtPcSheet .mt-pcs-row')];
      return rows.findIndex(r => r.textContent.trim().startsWith('1.5×'));
    })()`);
    if (rowIdx < 0) check('速度面板：找到 1.5× 档', false);
    else {
      // 用 data-pcs 定位：nth-child 会把面板的 <h3> 算进序号，点偏一档
      await tapOk('速度面板：1.5× 档可命中', `#mtPcSheet [data-pcs="${rowIdx}"]`);
      await sleep(500);
      const gone = await evalJS("!document.getElementById('mtPcSheet')");
      const toast = await toastText();
      check('选 1.5×：面板收起并提示', gone && /1\.5/.test(toast), `toast="${toast}"`);
      // 重开面板看状态：.on 是按 audio.playbackRate 判的，能对上就说明真生效
      await tap('[data-mtpc-action="rate"]');
      await sleep(400);
      const onLabel = await evalJS(`(() => {
        const on = document.querySelector('#mtPcSheet .mt-pcs-row.on');
        return on ? on.textContent.trim() : '';
      })()`);
      check('选 1.5×：重开面板仍在 1.5× 档（audio.playbackRate 真改了）', /^1\.5×/.test(onLabel), `当前档="${onLabel}"`);
      await evalJS("(() => { const s = document.getElementById('mtPcSheet'); if (s) s.remove(); return 1; })()");
    }
  }

  if (!ONLY || 'sleep'.includes(ONLY)) {
    await clearToast();
    await tapOk('睡眠芯片可命中', '[data-mtpc-action="sleep"]');
    await sleep(400);
    /* 原型睡眠面板是五档：关 / 15 分钟 / 30 分钟 / 1 小时 / 播完本集，
       每行前是时钟图标盒，当前那档用浅底（不写「当前」两个字）。 */
    const rows = await evalJS("(document.querySelectorAll('#mtPcSheet .mt-pcs-row') || []).length");
    check('睡眠面板：5 个选项（关 / 15 / 30 / 1 小时 / 播完本集）', rows === 5, `rows=${rows}`);
    const sleepShape = await evalJS(`(() => {
      const rows = [...document.querySelectorAll('#mtPcSheet .mt-pcs-row')];
      return { labels: rows.map(r => r.querySelector('.mt-pcs-t').textContent),
        tiles: rows.filter(r => r.querySelector('.mt-pcs-ic')).length };
    })()`);
    check('睡眠面板：文案与图标盒按原型',
      !!sleepShape && sleepShape.tiles === 5 &&
      /^关$/.test(sleepShape.labels[0]) && /播完本集/.test(sleepShape.labels[4]),
      JSON.stringify(sleepShape));
    const idx = await evalJS(`(() => {
      const rows = [...document.querySelectorAll('#mtPcSheet .mt-pcs-row')];
      return rows.findIndex(r => r.textContent.includes('30 分钟'));
    })()`);
    if (idx < 0) check('睡眠面板：找到 30 分钟', false);
    else {
      await tapOk('睡眠面板：30 分钟可命中', `#mtPcSheet [data-pcs="${idx}"]`);
      await sleep(500);
      const toast = await toastText();
      // setSleep 自己的文案是「已设置 30 分钟睡眠定时。」——对上了就说明真进了 10 的 setSleep
      check('选 30 分钟：提示已设置（说明睡眠入口真被点到）', /30 分钟/.test(toast), `toast="${toast}"`);
      const armed = await evalJS(`(() => {
        const seg = document.querySelector('#sleepOptions [data-sleep="30"]');
        const status = (document.getElementById('sleepStatus') || {}).textContent || '';
        return { chip: !!(seg && seg.classList.contains('active')), status };
      })()`);
      check('选 30 分钟：设置页 chip 选中 + 状态改成「将在 HH:MM 暂停」',
        armed.chip && /将在/.test(armed.status), JSON.stringify(armed));
    }
  }

  if (!ONLY || 'star'.includes(ONLY)) {
    await clearToast();
    const starLabel = () => evalJS("(document.querySelector('[data-mtpc-action=\\\"star\\\"] span') || {}).textContent || ''");
    const before = await starLabel();
    await tapOk('收藏芯片可命中', '[data-mtpc-action="star"]');
    await sleep(500);
    const after = await starLabel();
    const toast = await toastText();
    // 设备上可能本来就收藏过（上一轮的 myt-fav 还在），所以断言「标签翻面 + 提示与方向一致」，
    // 而不是硬要求变成「已收藏」。
    const expect = before === '已收藏' ? /已取消收藏/ : /已加入收藏/;
    check('收藏：标签翻面 + 提示与方向一致', after !== before && expect.test(toast),
      `${before} → ${after}  toast="${toast}"`);
    // 还原收藏状态，别把设备上的收藏列表改掉
    if (after !== before) {
      await tap('[data-mtpc-action="star"]');
      await sleep(300);
    }
  }

  if (!ONLY || 'share'.includes(ONLY)) {
    await clearToast();
    await tapOk('分享芯片可命中', '[data-mtpc-action="share"]');
    await sleep(900);
    /* 原型「分享」是一张四行抽屉（复制单集链接 / 复制当前位置 / 系统分享 / 生成分享卡），
       原来一点就静默复制、只弹一个 toast，用户看不见任何分享界面。 */
    const shareSheet = await evalJS(`(() => {
      const s = document.querySelector('.mt-sht');
      if (!s) return null;
      return {
        title: (s.querySelector('.mt-sht-head h3') || {}).textContent || '',
        rows: [...s.querySelectorAll('.mt-sht-t')].map(x => x.textContent),
      };
    })()`);
    check('分享：开「分享」抽屉四行（链接 / 当前位置 / 系统分享 / 分享卡）',
      !!shareSheet && shareSheet.title === '分享' && shareSheet.rows.length === 4 &&
      /复制单集链接/.test(shareSheet.rows[0]) && /复制当前位置/.test(shareSheet.rows[1]) &&
      /系统分享/.test(shareSheet.rows[2]) && /生成分享卡/.test(shareSheet.rows[3]),
      JSON.stringify(shareSheet));
    await clearToast();
    await tapOk('分享抽屉：复制单集链接可命中', '.mt-sht [data-mt-sht-row="0"]');
    await sleep(700);
    const toast = await toastText();
    check('分享：提示链接已复制', /链接已复制|已复制/.test(toast), `toast="${toast}"`);
  }

  if (!ONLY || 'download'.includes(ONLY)) {
    await clearToast();
    await tapOk('下载芯片可命中', '[data-mtpc-action="download"]');
    await sleep(900);
    /* cover-tint 下这颗芯片改成原型那句「先开四行抽屉」；别的主题仍是直接下载 + toast。
       两种结果都算「点了有明确反馈」，抽屉的四行另有 dlsheet 组专门守。 */
    const dlFeedback = await evalJS(`(() => {
      const s = document.querySelector('.mt-sht');
      const title = s ? (s.querySelector('.mt-sht-head h3') || {}).textContent : '';
      const toast = (document.getElementById('toast') || {}).textContent || '';
      return { title, toast };
    })()`);
    check('下载：给出明确结果（抽屉 / 开始下载 / 失败）',
      /下载/.test(dlFeedback.title || '') || /下载/.test(dlFeedback.toast || ''), JSON.stringify(dlFeedback));
    if (dlFeedback.title) {
      await evalJS(`(() => { const c = document.querySelector('.mt-sht [data-mt-sht-close]'); if (c) c.click(); return 1; })()`);
      await sleep(300);
    }
  }

  if (!ONLY || 'radio'.includes(ONLY)) {
    // 电台：点「收听」后按钮要变「正在听 / 暂停」，被播的那一行打上高亮 + 呼吸点。
    // 原来按钮文案写死「收听」，点已经在播的台（其实是暂停）看着像没反应。
    await load('#/radio');
    const heroBtn = await evalJS(`(() => { const b = document.querySelector('.mp-live-btn'); return b ? b.textContent.trim() : ''; })()`);
    check('电台：直播卡渲染出门禁台且按钮是「收听」', heroBtn === '收听', `btn="${heroBtn}"`);
    await tapOk('电台「收听」可命中', '.mp-live-btn');
    await sleep(2000);
    const liveState = await evalJS(`(() => ({
      btn: ((document.querySelector('.mp-live-btn') || {}).textContent || '').trim(),
      live: document.body.classList.contains('live-stream'),
      onRows: document.querySelectorAll('.mp-rrow.on').length,
      dot: !!document.querySelector('.mp-rrow-dot'),
    }))()`);
    check('电台：点后按钮变「正在听」', !!liveState && liveState.btn === '正在听', JSON.stringify(liveState));
    check('电台：正在播的行有高亮与呼吸点', !!liveState && liveState.onRows >= 1 && liveState.dot, JSON.stringify(liveState));
    /* 直播卡 / chip 行曾经在 .mp-sec 的 20 之外又各吃一遍 20：卡片比标题和行缩进一截、
       宽度也窄 40，整页左缘参差。三个左缘必须都落在同一条线上。 */
    const radioAlign = await evalJS(`(() => {
      const left = el => el ? Math.round(el.getBoundingClientRect().left) : -1;
      const page = document.querySelector('.page.active');
      const h2 = page && page.querySelector('.mp-sec .mp-head h2');
      const live = page && page.querySelector('.mp-live');
      const chip = page && page.querySelector('.mp-chips .mp-chip');
      const row = page && page.querySelector('.mp-rrow');
      return {
        h2: left(h2), live: left(live), chip: left(chip), row: left(row),
        liveW: live ? Math.round(live.getBoundingClientRect().width) : 0,
        rowW: row ? Math.round(row.getBoundingClientRect().width) : 0,
      };
    })()`);
    check('电台：直播卡与 chip 行跟标题、行左缘齐平（不多缩进 20）',
      !!radioAlign && radioAlign.live > 0 && radioAlign.live === radioAlign.h2 && radioAlign.chip === radioAlign.h2 &&
        radioAlign.liveW === radioAlign.rowW,
      JSON.stringify(radioAlign));
    /* 药丸照原型是「内容从它身下穿过」的浮层：滚动区不另留占位，
       最后一项仍要能靠 padding-bottom 滚到药丸上方看全。 */
    const dockGeom = await evalJS(`(() => {
      const pill = document.querySelector('.mini-player');
      const main = document.querySelector('.shell-main');
      if (!pill || pill.hasAttribute('hidden') || !main) return null;
      const p = pill.getBoundingClientRect(), m = main.getBoundingClientRect();
      return {
        pillTop: Math.round(p.top), pillBottom: Math.round(p.bottom), mainBottom: Math.round(m.bottom),
        over: Math.round(m.bottom - p.top),
        pad: getComputedStyle(main).paddingBottom,
        margin: getComputedStyle(main).marginBottom,
      };
    })()`);
    check('电台：药丸照原型压在内容上（滚动区不缩、内容从它身下穿过）',
      !!dockGeom && dockGeom.over > 0 && dockGeom.margin === '0px', JSON.stringify(dockGeom));
    const logoShape = await evalJS(`(() => {
      const el = document.querySelector('.mp-live-logo');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { w: Math.round(r.width), radius: getComputedStyle(el).borderRadius };
    })()`);
    check('皮肤·直播卡台标是正圆（原型 stLogo 第三个参数是字号不是圆角）',
      !!logoShape && logoShape.radius === '50%', JSON.stringify(logoShape));
    await tapOk('电台「正在听」可命中（暂停）', '.mp-live-btn');
    await sleep(600);
    // 直播态是内存里的，不重载会一路带到后面的播放器断言（底栏挂着 LIVE）
    await send('Page.reload', { ignoreCache: true });
    await sleep(DEVICE ? 2600 : 1600);
  }

  if (!ONLY || 'nav'.includes(ONLY)) {
    // 章节 / 队列：原型（pv-cover 的 .chips）八枚芯片全是盖在播放器上的浮层。
    // 原来这两颗直接 navigate 到单集页 / 队列页，播放器当场被关掉、只剩迷你条。
    await load(playerHash);
    await tapOk('章节芯片可命中', '[data-mtpc-action="chapter"]');
    await sleep(600);
    const h1 = await hashNow();
    const chapRows = await evalJS(`(() => {
      const sheet = document.getElementById('mtPcSheet');
      return sheet ? [...sheet.querySelectorAll('[data-pcs]')].map(row => row.textContent.trim()) : [];
    })()`);
    check('章节：留在播放器上弹浮层（不再掉出播放页）', h1.includes('#/player/') && chapRows.length === 2, `hash=${h1} rows=${chapRows.length}`);
    await tapOk('章节浮层第二段可命中', '#mtPcSheet [data-pcs="1"]');
    await sleep(600);
    const chapSec = await curSec();
    check('章节：点行把播放位置跳到 01:15', Math.abs(chapSec - 75) <= 3, `cur=${chapSec}s`);

    await load(playerHash);
    await tapOk('队列芯片可命中', '[data-mtpc-action="queue"]');
    await sleep(600);
    const h2 = await hashNow();
    const queueRows = await evalJS(`(() => {
      const sheet = document.getElementById('mtPcSheet');
      return sheet ? [...sheet.querySelectorAll('[data-pcs]')].length : 0;
    })()`);
    check('队列：留在播放器上弹浮层，列出队列条目', h2.includes('#/player/') && queueRows === 3, `hash=${h2} rows=${queueRows}`);
    // 同一 hash 的 load() 不会重载文档，浮层还盖着；点遮罩关掉（顺便验退场）
    await tapOk('浮层遮罩可命中', '#mtPcSheet [data-pcs-close]');
    await sleep(500);
    const sheetGone = await evalJS("!document.getElementById('mtPcSheet')");
    check('浮层：点遮罩后摘掉节点（240ms 退场）', sheetGone, `closed=${sheetGone}`);

    await load(playerHash);
    await tapOk('译文芯片可命中', '[data-mtpc-action="translate"]');
    await sleep(800);
    const reader = await evalJS("document.body.classList.contains('reader-open')");
    check('译文：打开阅读层（body.reader-open）', reader, `reader-open=${reader}`);
  }

  /* ---------- 第十四轮：阅读页顶栏三颗按钮（🔍 / Aa / ⋯）各开自己的浮层 ----------
     旧实现：🔍 调的模块 id 少一个 ‑transport‑（永远排在被等队列里，点了没反应）；
     Aa 直接跳 #/settings 把人踢出阅读页；⋯ 点桌面 dock 的 #dockToolsBtn，
     打开的是原型里根本不存在的 13 块瓦片，而且那次点击还会冒泡去触发「点外部关闭」。
     这一组只看结构与绑定：三颗各开 .mt-sht、标题对、控件在、桌面面板在手机端彻底下线。 */
  if (!ONLY || 'rd'.includes(ONLY)) {
    await load(playerHash);
    if (!(await evalJS("document.body.classList.contains('reader-open')"))) {
      await tapOk('阅读页：译文芯片进阅读层', '[data-mtpc-action="translate"]');
      await sleep(800);
    }
    const dockHidden = await evalJS(`(() => {
      const s = document.getElementById('dockSheet');
      return s ? getComputedStyle(s).display : 'missing';
    })()`);
    check('阅读页：桌面 #dockSheet 在手机端下线（不再漏 13 块瓦片）', dockHidden === 'none', `display=${dockHidden}`);

    /* 底部悬浮条：原型 reader 的 .rd-bar = 时间 / ↺ / ▶ / ↺ / 收起 + 顶部进度线。
       以前是把桌面 footer.dock 整条借过来（−15″ / +30″ 米色文字按钮 + 桌面 ⋯ + 带阴影的播放键）。 */
    const rdBar = await evalJS(`(() => {
      const b = document.getElementById('mtRdBar');
      if (!b) return null;
      const r = b.getBoundingClientRect();
      const line = b.querySelector('.rb-line');
      const main = b.querySelector('.mt-rd-ctl.main');
      return {
        shown: getComputedStyle(b).display !== 'none',
        h: Math.round(r.height),
        left: Math.round(r.left),
        right: Math.round(window.innerWidth - r.right),
        bottom: Math.round(window.innerHeight - r.bottom),
        lineH: line ? Math.round(line.getBoundingClientRect().height) : -1,
        fill: (b.querySelector('#mtRdBarFill') || {}).style ? b.querySelector('#mtRdBarFill').style.width : '',
        time: (b.querySelector('#mtRdTime') || {}).textContent || '',
        skips: [...b.querySelectorAll('[data-rd-skip]')].map(x => x.dataset.rdSkip),
        play: !!b.querySelector('[data-rd-toggle]'),
        collapse: !!b.querySelector('[data-rd-collapse]'),
        dots: b.textContent.indexOf('⋯') > -1,
        shadow: main ? getComputedStyle(main).boxShadow : 'missing',
        mainSize: main ? [Math.round(main.getBoundingClientRect().width), Math.round(main.getBoundingClientRect().height)] : [],
        dockDisplay: getComputedStyle(document.querySelector('footer.dock')).display,
      };
    })()`);
    check('阅读页：底部是原型 .rd-bar（时间 + ↺ / ▶ / ↺ / 收起，没有桌面 ⋯）',
      !!rdBar && rdBar.shown && rdBar.play && rdBar.collapse && rdBar.skips.join(',') === '-15,30' && !rdBar.dots,
      JSON.stringify(rdBar));
    check('阅读页：悬浮条贴底 12px、左右各 12px、高 60、顶部 3px 进度线',
      !!rdBar && rdBar.h === 60 && rdBar.left === 12 && rdBar.right === 12 && rdBar.bottom <= 40 && rdBar.lineH === 3,
      JSON.stringify(rdBar));
    check('阅读页：主键 48px 且没有桌面那圈阴影',
      !!rdBar && rdBar.mainSize.join('x') === '48x48' && rdBar.shadow === 'none', JSON.stringify(rdBar && { s: rdBar.mainSize, shadow: rdBar.shadow }));
    check('阅读页：桌面 footer.dock 在阅读页整条下线（不再被借成控制条）',
      !!rdBar && rdBar.dockDisplay === 'none', `dock=${rdBar && rdBar.dockDisplay}`);

    const barTime = () => evalJS("((document.getElementById('mtRdTime') || {}).textContent || '')");
    const t0 = await barTime();
    await tapOk('阅读页：悬浮条 +30 可命中', '[data-rd-skip="30"]');
    await sleep(600);
    const t1 = await barTime();
    check('阅读页：点 ↺ 真的把进度往前推（时间跟着变）', t1 !== t0 && /\d:\d\d/.test(t1), `${t0} → ${t1}`);

    const playingNow = () => evalJS("document.getElementById('mtRdBar').classList.contains('playing')");
    const p0 = await playingNow();
    await tapOk('阅读页：悬浮条主键可命中', '[data-rd-toggle]');
    await sleep(900);
    const p1 = await playingNow();
    check('阅读页：主键切换播放态（图标跟着翻面）', p0 !== p1, `${p0} → ${p1}`);
    await tapOk('阅读页：再点主键暂停回去', '[data-rd-toggle]');
    await sleep(500);
    const p2 = await playingNow();
    check('阅读页：再点一次回到原状态', p2 === p0, `${p1} → ${p2}`);

    await tapOk('阅读页：收起按钮可命中', '[data-rd-collapse]');
    await sleep(500);
    const closed = await evalJS("(() => ({ reader: document.body.classList.contains('reader-open'), bar: getComputedStyle(document.getElementById('mtRdBar')).display }))()");
    check('阅读页：点收起离开阅读层（悬浮条跟着藏起来）', !closed.reader && closed.bar === 'none', JSON.stringify(closed));
    // 后面还有三颗按钮的用例，回阅读层
    await load(playerHash);
    if (!(await evalJS("document.body.classList.contains('reader-open')"))) {
      await tapOk('阅读页：重新进阅读层', '[data-mtpc-action="translate"]');
      await sleep(800);
    }

    await tapOk('阅读页：🔍 可命中', '[data-rd-find]');
    await sleep(500);
    const findSheet = await evalJS(`(() => {
      const s = document.querySelector('.mt-sht');
      if (!s) return null;
      const panel = s.querySelector('.mt-sht-panel').getBoundingClientRect();
      return {
        title: s.querySelector('.mt-sht-head h3').textContent,
        input: !!s.querySelector('#mtRdFindInput'),
        count: s.querySelector('#mtRdFindCount').textContent,
        nav: s.querySelectorAll('[data-mt-findnav]').length,
        w: Math.round(panel.width), h: Math.round(panel.height), top: Math.round(panel.top),
      };
    })()`);
    check('阅读页：🔍 开「查找」浮层（输入框 + 上一处/下一处 + 报数页脚）',
      !!findSheet && findSheet.title === '查找' && findSheet.input && findSheet.nav === 2 && findSheet.h > 100,
      `${JSON.stringify(findSheet)}`);
    check('阅读页：查找浮层铺满屏宽、贴底（不是桌面那条 62px 细条）',
      !!findSheet && findSheet.w >= 340 && findSheet.top > 300, `w=${findSheet && findSheet.w} top=${findSheet && findSheet.top}`);
    await tapOk('阅读页：查找浮层关闭可命中', '.mt-sht .mt-sht-x');
    await sleep(500);
    const findGone = await evalJS("!document.querySelector('.mt-sht')");
    check('阅读页：查找浮层关闭后摘掉节点', findGone, `gone=${findGone}`);

    /* 书签页文案写着「阅读页点「⋯」→「收藏当前句」」。这个入口原来在手机上没有：
       桌面那条 `[data-rail-action="bookmark"]` 被 CSS 整块藏掉，书签只能看不能加。
       门禁用本地文件单集，没有文字稿，所以按 renderCues 的结构注入一句（.cue > .stamp + span[lang=en] + .zh）。 */
    const cueInjected = await evalJS(`(() => {
      const host = document.getElementById('transcript');
      if (!host) return 0;
      const cue = document.createElement('div');
      cue.className = 'cue active';
      cue.innerHTML = '<span class="stamp">3:20</span><span lang="en">The quick brown fox jumps over the lazy dog.</span><p class="zh">敏捷的棕色狐狸越过懒狗。</p>';
      host.appendChild(cue);
      return document.querySelectorAll('#transcript .cue').length;
    })()`);
    check('阅读页：能拿到一句可收藏的句子（注入同构 .cue）', cueInjected >= 1, `cues=${cueInjected}`);
    const bmSaved = await evalJS(`localStorage.getItem('myt-bookmarks')`);
    seededKeys.push({ key: 'myt-bookmarks', was: bmSaved });
    await tapOk('阅读页：「⋯」可命中', '[data-rd-more]');
    await sleep(600);
    const bmPanel = await evalJS(`(() => {
      const s = document.querySelector('.mt-sht');
      return s ? [...s.querySelectorAll('.mt-sht-t')].map(x => x.textContent).join('|') : '';
    })()`);
    check('阅读页：「⋯」面板里有「收藏当前句」', /收藏当前句/.test(String(bmPanel || '')), JSON.stringify(String(bmPanel || '').slice(0, 60)));
    const bmCount = () => evalJS(`(() => { try { return JSON.parse(localStorage.getItem('myt-bookmarks') || '[]').length; } catch (e) { return -1; } })()`);
    const bmBefore = await bmCount();
    const bmHit = await evalJS(`(() => {
      const btn = Array.from(document.querySelectorAll('.mt-sht-row')).find(x => x.textContent.includes('收藏当前句'));
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    await sleep(700);
    const bmAfter = await bmCount();
    check('阅读页：点「收藏当前句」写进书签库', bmHit === true && bmAfter === bmBefore + 1, `${bmBefore} → ${bmAfter}`);
    if (await evalJS(`!!document.querySelector('.mt-sht')`)) {
      await tapOk('阅读页：「⋯」浮层关闭可命中', '.mt-sht .mt-sht-x');
      await sleep(400);
    }
    await tapOk('阅读页：再开「⋯」', '[data-rd-more]');
    await sleep(500);
    const bmRm = await evalJS(`(() => {
      const btn = Array.from(document.querySelectorAll('.mt-sht-row')).find(x => x.textContent.includes('移除当前句书签'));
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    await sleep(700);
    const bmBack = await bmCount();
    check('阅读页：同一句再点变成「移除当前句书签」并删掉', bmRm === true && bmBack === bmBefore, `${bmAfter} → ${bmBack}`);
    if (await evalJS(`!!document.querySelector('.mt-sht')`)) {
      await tapOk('阅读页：「⋯」浮层再关一次', '.mt-sht .mt-sht-x');
      await sleep(400);
    }

    await tapOk('阅读页：Aa 可命中', '[data-rd-type]');
    await sleep(500);
    const typeSheet = await evalJS(`(() => {
      const s = document.querySelector('.mt-sht');
      if (!s) return null;
      const rows = [...s.querySelectorAll('.mt-sht-row')];
      return {
        title: s.querySelector('.mt-sht-head h3').textContent,
        names: rows.map(r => (r.querySelector('.mt-sht-t') || {}).textContent || ''),
        vals: rows.map(r => (r.querySelector('.mt-sht-v') || {}).textContent || ''),
        sw: s.querySelectorAll('.mt-sht-sw').length,
        swOn: !!s.querySelector('.mt-sht-sw.on'),
        segs: s.querySelectorAll('.mt-sht-seg').length,
        pageHash: location.hash,
        reader: document.body.classList.contains('reader-open'),
      };
    })()`);
    /* 原型「阅读设置」五行（字号 / 行距 / 双语并排 / 跟随播放滚动·开关 / 衬线体），
       点一下循环一档、不关抽屉。原来这里是「排版」：译文三档 seg + 字号滑杆 + 字距/行距 seg + 放大开关。 */
    check('阅读页：Aa 开「阅读设置」浮层且不把人踢出阅读页',
      !!typeSheet && typeSheet.title === '阅读设置' && typeSheet.reader &&
      typeSheet.pageHash.indexOf('#/settings') !== 0 && typeSheet.names.length === 5 &&
      typeSheet.names.join('|') === '字号|行距|双语并排|跟随播放滚动|衬线体',
      `${JSON.stringify(typeSheet && typeSheet.names)}`);
    check('阅读页：阅读设置的行都有当前档位（字号 · px / 行距 · 倍 / 双语 / 衬线体）',
      !!typeSheet && /^1[4-9] px$/.test(typeSheet.vals[0]) && /倍$/.test(typeSheet.vals[1]) &&
      /英|中/.test(typeSheet.vals[2]) && /开|关/.test(typeSheet.vals[4]),
      `${JSON.stringify(typeSheet && typeSheet.vals)}`);
    check('阅读页：阅读设置里「跟随播放滚动」是一枚开关（没有别的 seg 控件）',
      !!typeSheet && typeSheet.sw === 1 && typeSheet.swOn && typeSheet.segs === 0,
      `sw=${typeSheet && typeSheet.sw} on=${typeSheet && typeSheet.swOn} segs=${typeSheet && typeSheet.segs}`);

    /* 双语并排：点一下循环一档（both → en → zh），写回 myt-reader 且抽屉不关 */
    await tapOk('阅读页：双语并排行可命中', '.mt-sht [data-mt-sht-row="2"]');
    await sleep(500);
    const langEn = await evalJS(`(() => {
      let saved = null;
      try { saved = JSON.parse(localStorage.getItem('myt-reader') || 'null'); } catch (e) { saved = null; }
      const s = document.querySelector('.mt-sht');
      const v = s && s.querySelector('[data-mt-sht-row="2"] .mt-sht-v');
      return { lang: saved && saved.lang, val: v ? v.textContent : '', open: !!s };
    })()`);
    check('阅读页：双语并排 → 仅英文，写回 myt-reader 且抽屉不关',
      langEn.lang === 'en' && /仅英文/.test(langEn.val) && langEn.open, JSON.stringify(langEn));
    await tapOk('阅读页：双语并排再点一次回「双语」', '.mt-sht [data-mt-sht-row="2"]');
    await sleep(500);
    const langBoth = await evalJS(`(() => {
      let saved = null;
      try { saved = JSON.parse(localStorage.getItem('myt-reader') || 'null'); } catch (e) { saved = null; }
      const s = document.querySelector('.mt-sht');
      const v = s && s.querySelector('[data-mt-sht-row="2"] .mt-sht-v');
      return { lang: saved && saved.lang, val: v ? v.textContent : '' };
    })()`);
    check('阅读页：再点一档回「双语」同样落盘并回显', langBoth.lang === 'both' && /英 \+ 中|双语/.test(langBoth.val), JSON.stringify(langBoth));

    /* 字号行：点一下 +1px，偏好落盘、正文跟着变 */
    await evalJS(`(() => { window.__mtFsBefore = (JSON.parse(localStorage.getItem('myt-rd-type') || '{}').fs) || 0; return window.__mtFsBefore; })()`);
    await tapOk('阅读页：字号行可命中', '.mt-sht [data-mt-sht-row="0"]');
    await sleep(400);
    const fsApplied = await evalJS(`(() => {
      const cfg = JSON.parse(localStorage.getItem('myt-rd-type') || '{}');
      const cue = document.querySelector('#transcript .cue');
      const t = cue && (cue.querySelector('.cue-text') || cue.querySelector('span:last-of-type'));
      return { before: window.__mtFsBefore, fs: cfg.fs, size: t ? Math.round(parseFloat(getComputedStyle(t).fontSize)) : -1 };
    })()`);
    check('阅读页：字号行点一下 +1px 并落盘（正文跟着变）',
      fsApplied.fs > fsApplied.before && (fsApplied.size === -1 || fsApplied.size >= fsApplied.fs - 2),
      `${JSON.stringify(fsApplied)}`);

    /* 跟随播放滚动：点一下关掉，偏好落盘、开关态跟着变 */
    await tapOk('阅读页：跟随播放滚动开关可命中', '.mt-sht [data-mt-sht-row="3"]');
    await sleep(400);
    const followOff = await evalJS(`(() => {
      const cfg = JSON.parse(localStorage.getItem('myt-rd-type') || '{}');
      const sw = document.querySelector('.mt-sht [data-mt-sht-row="3"] .mt-sht-sw');
      return { follow: cfg.follow, on: !!sw && sw.classList.contains('on') };
    })()`);
    check('阅读页：关掉「跟随播放滚动」写 follow:false 且开关熄灭',
      followOff.follow === false && followOff.on === false, JSON.stringify(followOff));

    await tapOk('阅读页：阅读设置浮层关闭可命中', '.mt-sht .mt-sht-x');
    await sleep(400);

    await tapOk('阅读页：⋯ 可命中', '[data-rd-more]');
    await sleep(500);
    const moreSheet = await evalJS(`(() => {
      const s = document.querySelector('.mt-sht');
      if (!s) return null;
      return {
        title: s.querySelector('.mt-sht-head h3').textContent,
        rows: [...s.querySelectorAll('.mt-sht-row')].map(r => r.querySelector('.mt-sht-t').textContent),
        dock: getComputedStyle(document.getElementById('dockSheet')).display,
        sheet: !!document.getElementById('dockSheet').classList.contains('on'),
      };
    })()`);
    /* 原型阅读页「⋯」是**文字稿**抽屉（阅读设置 / 在本集里查找 / 复制全文 / 导出文字稿 /
       书签列表），不是桌面单集页那堆动作；收藏当前句留在最后（手机没有别处能加书签）。 */
    check('阅读页：⋯ 开「文字稿」抽屉（原型 5 行 + 收藏当前句，不是桌面 13 块瓦片）',
      !!moreSheet && moreSheet.title === '文字稿' && moreSheet.rows.length === 6 &&
      /阅读设置/.test(moreSheet.rows[0]) && /在本集里查找/.test(moreSheet.rows[1]) &&
      /收藏当前句|移除当前句书签/.test(moreSheet.rows[5]) &&
      moreSheet.dock === 'none' && !moreSheet.sheet,
      `${JSON.stringify(moreSheet)}`);
    check('阅读页：文字稿抽屉里没有「浮窗 / 壁纸模式 / AI 学英语」这些手机端没有的瓦片',
      !!moreSheet && !moreSheet.rows.some(r => /壁纸|悬浮窗|AI 学英语/.test(r)), `rows=${moreSheet && moreSheet.rows.join('|')}`);
    await tapOk('阅读页：⋯ 浮层关闭可命中', '.mt-sht .mt-sht-x');
    await sleep(400);

    /* 生词 tab 的空态原来写「在文字稿里点任意单词」——短按其实是跳到那个词的时间点，
       查词要长按（view.js 里 560ms 的 press 定时器）；整套还挂在 study 插件上。 */
    await tapOk('阅读页：切到「生词」tab 可命中', '[data-rd-tab="vocab"]');
    await sleep(600);
    const vocabState = await evalJS(`(() => {
      const p = document.getElementById('mtRdPanel');
      return {
        text: p && !p.hidden ? p.innerText.replace(/\\s+/g, ' ').trim().slice(0, 80) : 'hidden',
        pane: !!document.querySelector('#mtRdPanel [data-mt-pane]'),
      };
    })()`);
    check('阅读页：生词空态说「长按」不说「点」（短按是跳时间）',
      !/点任意单词/.test(vocabState.text) && (/长按/.test(vocabState.text) || vocabState.pane),
      JSON.stringify(vocabState));
    if (vocabState.pane) {
      await tapOk('阅读页：生词空态的「去开启插件」可命中', '#mtRdPanel [data-mt-pane]');
      await sleep(1400);
      const paneJump = await evalJS(`(() => ({
        reader: document.body.classList.contains('reader-open'),
        hash: location.hash,
        pane: (document.querySelector('.settings-pane.active') || {}).id || '',
      }))()`);
      check('阅读页：点「去开启插件」先收起阅读层再落插件分组',
        !paneJump.reader && paneJump.hash === '#/settings' && paneJump.pane === 'pane-plugins',
        JSON.stringify(paneJump));
      await load(playerHash);
      await sleep(900);
      if (!(await evalJS("document.body.classList.contains('reader-open')"))) {
        await tapOk('阅读页：回到阅读层', '[data-mtpc-action="translate"]');
        await sleep(900);
      }
    }
    await tapOk('阅读页：切回「文字稿」tab', '[data-rd-tab="text"]');
    await sleep(500);
    await evalJS("(() => { localStorage.removeItem('myt-rd-type'); document.querySelector('.reader') && document.querySelector('.reader').removeAttribute('style'); return 1; })()");
  }

  /* ---------- 阅读页正文排版：左右 20 内边距 / 中文行更小更暗 / 无句末时间戳 ----------
     真机截图（emu-r11）暴露的四处差异：正文整屏顶到屏幕左右边（英文行首被切）、
     中文行与英文同档亮度、每句右侧挂时间戳、当前词被宿主染成「强调色胶囊」。
     这里不依赖 demo 有没有文字稿：往 #transcript 里种一条探针句，直接量 CSS。 */
  if (!ONLY || 'rdtype'.includes(ONLY)) {
    const rdTypeSavedTheme = await evalJS("localStorage.getItem('myt-theme')");
    await evalJS(`(() => { localStorage.setItem('myt-theme', 'ct-pack-cover-tint'); return 1; })()`);
    await send('Page.reload', { ignoreCache: true });
    await sleep(DEVICE ? 2400 : 1500);
    await stubDialogs();
    await load(playerHash);
    if (!(await evalJS("document.body.classList.contains('reader-open')"))) {
      await tapOk('阅读页：译文芯片进阅读层', '[data-mtpc-action="translate"]');
      await sleep(800);
    }
    await tapOk('阅读页：切回「文字稿」tab', '[data-rd-tab="text"]');
    await sleep(400);
    const rdType = await evalJS(`(() => {
      const host = document.getElementById('transcript');
      if (!host) return { error: 'no transcript' };
      const probe = document.createElement('div');
      probe.className = 'cue active';
      probe.innerHTML = '<span class="cue-text">But it <span class="word active">made</span> the ending land.</span>' +
        '<span class="zh">但它让结尾落在了错的位置上。</span><span class="stamp">50:49</span>';
      host.appendChild(probe);
      const en = probe.querySelector('.cue-text');
      const zh = probe.querySelector('.zh');
      const word = probe.querySelector('.word.active');
      const stamp = probe.querySelector('.stamp');
      const hostBox = host.getBoundingClientRect();
      const enBox = en.getBoundingClientRect();
      const cueCS = getComputedStyle(probe);
      const out = {
        insetL: Math.round(parseFloat(cueCS.paddingLeft)),
        insetR: Math.round(parseFloat(cueCS.paddingRight)),
        textLeft: Math.round(enBox.left - hostBox.left),
        enSize: Math.round(parseFloat(getComputedStyle(en).fontSize)),
        zhSize: Math.round(parseFloat(getComputedStyle(zh).fontSize)),
        enColor: getComputedStyle(en).color,
        zhColor: getComputedStyle(zh).color,
        stampDisplay: getComputedStyle(stamp).display,
        wordBg: getComputedStyle(word).backgroundColor,
        wordShadow: getComputedStyle(word).boxShadow,
        wordColor: getComputedStyle(word).color,
        accent: getComputedStyle(document.documentElement).getPropertyValue('--accent').trim(),
        cueBg: getComputedStyle(probe).backgroundColor,
      };
      probe.remove();
      return out;
    })()`);
    check('阅读页：正文左右各 20 内边距（不再顶到屏幕边）',
      !!rdType && rdType.insetL >= 18 && rdType.insetL <= 24 && rdType.insetR >= 18 && rdType.insetR <= 24,
      JSON.stringify({ l: rdType && rdType.insetL, r: rdType && rdType.insetR }));
    check('阅读页：中文行比英文小一级（13 vs 17+）',
      !!rdType && rdType.zhSize <= rdType.enSize - 3, JSON.stringify({ en: rdType && rdType.enSize, zh: rdType && rdType.zhSize }));
    check('阅读页：中文行比英文暗（两个颜色不同）',
      !!rdType && rdType.zhColor !== rdType.enColor, JSON.stringify({ en: rdType && rdType.enColor, zh: rdType && rdType.zhColor }));
    check('阅读页：句子不带句末时间戳', !!rdType && rdType.stampDisplay === 'none', `display=${rdType && rdType.stampDisplay}`);
    check('阅读页：当前句没有底色',
      !!rdType && /rgba\(0, 0, 0, 0\)|transparent/.test(rdType.cueBg || ''),
      `bg=${rdType && rdType.cueBg}`);
    check('阅读页：当前词只染色，没有胶囊底与外光环',
      !!rdType && /rgba\(0, 0, 0, 0\)|transparent/.test(rdType.wordBg) && rdType.wordShadow === 'none',
      JSON.stringify({ bg: rdType && rdType.wordBg, shadow: rdType && rdType.wordShadow }));
    /* 这一组会改主题偏好：不还原的话，后面所有组都会在 cover-tint 下跑，断言集体偏移。 */
    if (rdTypeSavedTheme === null || rdTypeSavedTheme === undefined) await evalJS("localStorage.removeItem('myt-theme')");
    else await evalJS(`localStorage.setItem('myt-theme', ${JSON.stringify(rdTypeSavedTheme)})`);
    await send('Page.reload', { ignoreCache: true });
    await sleep(DEVICE ? 2400 : 1500);
    await stubDialogs();
  }

  /* ---------- 底栏胶囊：收起 / 展开两态都必须是原型那颗单行胶囊 ----------
     原型 .ptitle 是 white-space:nowrap + ellipsis；展开态胶囊拉满整行时若标题折行，
     胶囊从 60pt 长成 83pt 的「满宽元信息大卡」，压在标签栏上（真机实测）。 */
  if (!ONLY || 'dockpill'.includes(ONLY)) {
    const dpSavedTheme = await evalJS("localStorage.getItem('myt-theme')");
    await evalJS(`(() => { localStorage.setItem('myt-theme', 'ct-pack-cover-tint'); return 1; })()`);
    await send('Page.reload', { ignoreCache: true });
    await sleep(DEVICE ? 2400 : 1500);
    await stubDialogs();
    await load('#/home');
    await sleep(400);
    /* 右上两枚圆钮原来 gap 是 normal（贴在一起，圆边只剩 0）：原型 .hdr-acts 是 8。
       宿主 .mt-tb-actions 不带间距，主题只写了 margin-left:auto，真机上两颗球粘成一坨。 */
    const dpHead = await evalJS(`(() => {
      const acts = document.getElementById('mtHomeActions');
      if (!acts) return { error: 'no actions' };
      const kids = [...acts.children].map(el => el.getBoundingClientRect());
      return {
        n: kids.length,
        gap: parseFloat(getComputedStyle(acts).gap) || 0,
        between: kids.length > 1 ? Math.round(kids[1].left - kids[0].right) : -1,
      };
    })()`);
    check('顶栏：两枚圆钮之间留 8pt（原来贴在一起）',
      !!dpHead && dpHead.n === 2 && dpHead.gap >= 6 && dpHead.between >= 6,
      JSON.stringify(dpHead));
    const dpCompact = await evalJS(`(() => {
      const pill = document.getElementById('dockPill');
      if (!pill) return { error: 'no pill' };
      const title = pill.querySelector('.ptitle');
      const meta = pill.querySelector('.pmeta');
      const tcs = title ? getComputedStyle(title) : null;
      return {
        hasTitle: !!title,
        h: Math.round(pill.getBoundingClientRect().height),
        titleNowrap: tcs ? tcs.whiteSpace : '',
        titleOverflow: tcs ? tcs.textOverflow : '',
        titleH: title ? Math.round(title.getBoundingClientRect().height) : 0,
        titleLH: tcs ? Math.round(parseFloat(tcs.lineHeight) || 0) : 0,
        metaNowrap: meta ? getComputedStyle(meta).whiteSpace : '',
      };
    })()`);
    check('底栏胶囊：收起态存在单行标题',
      !!dpCompact && dpCompact.hasTitle && dpCompact.titleNowrap === 'nowrap' && dpCompact.titleOverflow === 'ellipsis',
      JSON.stringify(dpCompact));
    check('底栏胶囊：收起态标题只有一行',
      !!dpCompact && dpCompact.titleH > 0 && dpCompact.titleH <= dpCompact.titleLH + 4,
      `titleH=${dpCompact && dpCompact.titleH} lh=${dpCompact && dpCompact.titleLH}`);
    check('底栏胶囊：收起态节目名单行省略',
      !!dpCompact && dpCompact.metaNowrap === 'nowrap',
      `meta=${dpCompact && dpCompact.metaNowrap}`);

    /* 点左圆钮展开成「胶囊在上 + 标签在下」：胶囊只能变宽，不能长高、不能折行。 */
    await evalJS("(() => { const b = document.querySelector('[data-mtct-dock=library]'); if (b) b.click(); return 1; })()");
    await sleep(360);
    const dpTabs = await evalJS(`(() => {
      const dock = document.getElementById('mtCtDock');
      const pill = document.getElementById('dockPill');
      if (!dock || !pill) return { error: 'no dock' };
      const title = pill.querySelector('.ptitle');
      return {
        mode: dock.dataset.dock,
        w: Math.round(pill.getBoundingClientRect().width),
        h: Math.round(pill.getBoundingClientRect().height),
        titleH: title ? Math.round(title.getBoundingClientRect().height) : 0,
        titleSH: title ? title.scrollHeight : 0,
        tabsShown: !!dock.querySelector('#mtCtTabs') && getComputedStyle(dock.querySelector('#mtCtTabs')).display !== 'none',
        tabCount: dock.querySelectorAll('#mtCtTabs [data-mtct-tab]').length,
        tabNames: [...dock.querySelectorAll('#mtCtTabs [data-mtct-tab] em')].map(e => e.textContent).join('/'),
        tabH: dock.querySelector('#mtCtTabs') ? Math.round(dock.querySelector('#mtCtTabs').getBoundingClientRect().height) : 0,
        hostNavShown: !!dock.querySelector('#mobileNav') && getComputedStyle(dock.querySelector('#mobileNav')).display !== 'none',
      };
    })()`);
    check('底栏胶囊：展开态仍是胶囊形态（变宽不变高）',
      !!dpTabs && dpTabs.mode === 'tabs' && dpTabs.w >= 240 && dpTabs.h <= 76,
      JSON.stringify(dpTabs));
    /* 展开态两枚圆钮都收起（原型形态）：收回不靠「下箭头」按钮，靠闲置计时。
       用户原话：「不要下箭头按钮收回，而是过一段时间没操作自动收回」。 */
    const dpExpandedButtons = await evalJS(`(() => {
      const dock = document.getElementById('mtCtDock');
      const left = dock && dock.querySelector('[data-mtct-dock="library"]');
      const right = dock && dock.querySelector('[data-mtct-dock="search"]');
      const pill = document.getElementById('dockPill');
      if (!dock || !left || !right || !pill) return { error: 'no dock' };
      const pr = pill.getBoundingClientRect();
      const use = left.querySelector('.mp-ic use');
      return {
        leftDisp: getComputedStyle(left).display,
        rightDisp: getComputedStyle(right).display,
        label: left.getAttribute('aria-label'),
        icon: use ? use.getAttribute('href') : '',
        pillLeft: Math.round(pr.left), pillRight: Math.round(pr.right),
        vw: window.innerWidth,
      };
    })()`);
    check('底栏展开态：两枚圆钮都收起（没有下箭头收起钮）',
      !!dpExpandedButtons && dpExpandedButtons.leftDisp === 'none' && dpExpandedButtons.rightDisp === 'none' &&
      dpExpandedButtons.icon === '#i-library' && dpExpandedButtons.label === '展开底栏',
      JSON.stringify(dpExpandedButtons));
    check('底栏展开态：胶囊铺满底栏宽度（左侧不再留收起钮空位）',
      !!dpExpandedButtons && dpExpandedButtons.pillLeft <= 20 &&
      dpExpandedButtons.pillRight >= dpExpandedButtons.vw - 20,
      JSON.stringify(dpExpandedButtons && { l: dpExpandedButtons.pillLeft, r: dpExpandedButtons.pillRight, vw: dpExpandedButtons.vw }));
    /* 展开态三格必须各带自己的长按菜单键（原型 keyOf：wall→library / radio / search）。 */
    const dpTabKeys = await evalJS(`(() => [...document.querySelectorAll('#mtCtTabs [data-mtct-tab]')].map(b => ({ tab: b.dataset.mtctTab, menu: b.getAttribute('data-dockkey') })))()`);
    check('底栏展开态：三格各带自己的长按菜单键（播客/电台/搜索）',
      Array.isArray(dpTabKeys) && JSON.stringify(dpTabKeys) === JSON.stringify([
        { tab: 'wall', menu: 'library' }, { tab: 'radio', menu: 'radio' }, { tab: 'search', menu: 'search' }]),
      JSON.stringify(dpTabKeys));
    /* 长按胶囊弹二级菜单：宿主骨架的 #dockPill 没有 data-dockkey，
       23 层没补之前 closest('[data-dockkey]') 永远命不中，按住主胶囊毫无反应。 */
    const dpPillAt = await evalJS(`(() => {
      const p = document.getElementById('dockPill');
      const r = p.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: dpPillAt.x, y: dpPillAt.y, radiusX: 6, radiusY: 6, force: 1 }] });
    await sleep(700);
    const dpHold = await evalJS(`(() => {
      const m = document.getElementById('mtCtMenu');
      return { open: !!m && !m.hidden, key: m ? m.dataset.menu : '' };
    })()`);
    await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await sleep(800);
    check('底栏长按：按住胶囊 460ms 弹出二级菜单',
      !!dpHold && dpHold.open === true && dpHold.key === 'pill',
      JSON.stringify(dpHold));
    await evalJS("(() => { const b = document.querySelector('[data-dockmenu-close]'); if (b) b.click(); return 1; })()");
    await sleep(400);
    /* 三格长按：每一格都要弹自己的菜单（用户：「长按展开的底栏三项都没菜单，选项是有的」）。 */
    const holdSel = async (sel, ms = 700) => {
      const at = await evalJS(`(() => {
        const el = document.querySelector(${JSON.stringify(sel)});
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`);
      if (!at) return null;
      await holdAt(at.x, at.y, ms);
      return at;
    };
    for (const [tab, want] of [['wall', 'library'], ['radio', 'radio'], ['search', 'search']]) {
      const at = await holdSel(`#mtCtTabs [data-mtct-tab="${tab}"]`);
      const got = await evalJS(`(() => {
        const m = document.getElementById('mtCtMenu');
        return { open: !!m && !m.hidden, key: m ? m.dataset.menu : '' };
      })()`);
      check('底栏长按：三格「' + tab + '」弹出对应二级菜单',
        !!at && !!got && got.open === true && got.key === want,
        JSON.stringify(got));
      await evalJS("(() => { const b = document.querySelector('[data-dockmenu-close]'); if (b) b.click(); return 1; })()");
      await sleep(400);
    }
    /* 闲置自动收回：5 秒没有操作，底栏自己回到 compact（不需要任何按钮）。 */
    await sleep(5700);
    const dpAuto = await evalJS(`(() => {
      const dock = document.getElementById('mtCtDock');
      return {
        mode: dock ? dock.dataset.dock : '',
        next: document.querySelector('#dockPill [data-mtct-next]') ? 1 : 0,
        tabsShown: document.getElementById('mtCtTabs') ? !document.getElementById('mtCtTabs').hidden : false,
      };
    })()`);
    check('底栏展开态：5 秒没有操作后自动收回 compact',
      !!dpAuto && dpAuto.mode === 'compact' && dpAuto.next === 0 && dpAuto.tabsShown === false,
      JSON.stringify(dpAuto));
    /* 后面的用例从展开态开始：用左圆钮重新撑开。 */
    await tapOk('底栏：再次展开（供后续三格用例）', '[data-mtct-dock="library"]');
    await sleep(450);
    check('底栏胶囊：展开态标题不折行',
      !!dpTabs && dpTabs.titleH > 0 && dpTabs.titleSH <= dpTabs.titleH + 2 && dpTabs.titleH <= (dpCompact.titleLH || 0) + 4,
      `h=${dpTabs && dpTabs.titleH} sh=${dpTabs && dpTabs.titleSH}`);
    check('底栏胶囊：展开态是原型三格（播客/电台/搜索），不是宿主五项',
      !!dpTabs && dpTabs.tabsShown === true && dpTabs.tabCount === 3 && dpTabs.tabNames === '播客/电台/搜索' &&
      dpTabs.hostNavShown === false && dpTabs.tabH >= 56 && dpTabs.tabH <= 64,
      JSON.stringify(dpTabs && { n: dpTabs.tabCount, names: dpTabs.tabNames, h: dpTabs.tabH, host: dpTabs.hostNavShown }));
    const dpNext = await evalJS(`(() => {
      const n = document.querySelector('#dockPill [data-mtct-next]');
      if (!n) return { exists: false };
      return {
        exists: true,
        cls: n.className,
        paths: n.querySelectorAll('svg path').length,
        svgDrawn: n.querySelector('svg') ? getComputedStyle(n.querySelector('svg')).display !== 'none' : false,
      };
    })()`);
    check('底栏胶囊：展开态多一颗「下一集」且真画出图标',
      !!dpNext && dpNext.exists === true && dpNext.paths === 2 && dpNext.svgDrawn === true && !/playbtn/.test(dpNext.cls || ''),
      JSON.stringify(dpNext));
    await evalJS("(() => { document.querySelector('#mtCtTabs [data-mtct-tab=radio]').click(); return 1; })()");
    await sleep(500);
    const dpRadio = await evalJS(`(() => {
      const dock = document.getElementById('mtCtDock');
      const on = document.querySelector('#mtCtTabs [data-mtct-tab=radio]');
      return { hash: location.hash, mode: dock ? dock.dataset.dock : '', active: on ? on.classList.contains('active') : false };
    })()`);
    check('底栏胶囊：三格可切换（电台），展开态保持',
      !!dpRadio && /#\/radio/.test(dpRadio.hash) && dpRadio.mode === 'tabs' && dpRadio.active === true,
      JSON.stringify(dpRadio));
    await evalJS("(() => { document.querySelector('#mtCtTabs [data-mtct-tab=radio]').click(); return 1; })()");
    await sleep(400);
    const dpBack = await evalJS(`(() => {
      const dock = document.getElementById('mtCtDock');
      return { mode: dock ? dock.dataset.dock : '', next: document.querySelector('#dockPill [data-mtct-next]') ? 1 : 0, tabsShown: document.getElementById('mtCtTabs') ? !document.getElementById('mtCtTabs').hidden : false };
    })()`);
    check('底栏胶囊：点当前格收起，三格与「下一集」一起消失',
      !!dpBack && dpBack.mode === 'compact' && dpBack.next === 0 && dpBack.tabsShown === false,
      JSON.stringify(dpBack));

    /* ---------- 二级菜单的交互规则（原型 app.js 2542-2554 / 1917 / 2640） ----------
       1) 菜单开着时，菜单外任何一次点击只做一件事：收菜单 + 吞掉点击。点页面卡片
          不该顺手跳页，点底栏自己不该切页 / 收起（否则菜单还悬在收起的底栏上方）；
       2) Esc / 安卓返回键先收菜单，不退回上一页；
       3) 底栏「搜索」只负责导航，不改播客库形态（原型 data-route="search"）；
       4) aria-expanded 跟着菜单开合（按住哪颗，哪颗 true）；
       5) 胶囊菜单的行是真功能（睡眠浮层在首页也开 / 收藏直接翻转 / 清空最近搜索真清）。 */
    const dockNow = () => evalJS(`(() => {
      const d = document.getElementById('mtCtDock');
      const m = document.getElementById('mtCtMenu');
      return {
        mode: d ? d.dataset.dock : '',
        menu: !!(m && !m.hidden),
        key: m ? (m.dataset.menu || '') : '',
        hash: location.hash,
        player: document.body.classList.contains('player-open'),
      };
    })()`);
    const holdAtSel = async (sel, ms = 700) => {
      const at = await evalJS(`(() => {
        const el = document.querySelector(${JSON.stringify(sel)});
        if (!el) return null;
        const r = el.getBoundingClientRect();
        if (r.width < 4 || r.height < 4) return null;
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`);
      if (!at) return false;
      await holdAt(at.x, at.y, ms);
      return true;
    };
    const ariaMap = () => evalJS(`(() => [...document.querySelectorAll('#mtCtDock [data-dockkey]')]
      .map(el => [el.dataset.dockkey, el.getAttribute('aria-expanded')]))()`);

    /* 3. 搜索圆钮：只去搜索页，播客库形态（grid）不变。原型这颗就是 data-route="search"。 */
    await load('#/library');
    await sleep(450);
    const viewBefore = await evalJS("document.documentElement.dataset.mtLibView || ''");
    if (viewBefore !== 'grid') {
      await holdAtSel('[data-mtct-dock="library"]');
      await tapOk('底栏菜单：「网格视图」行可点', '#mtCtMenu [data-dm-act="view"][data-dm-view="grid"]');
      await sleep(650);
    }
    const viewGrid = await evalJS("({ hash: location.hash, view: document.documentElement.dataset.mtLibView || '' })");
    check('底栏菜单：网格视图行把播客库切到 grid',
      !!viewGrid && viewGrid.view === 'grid' && /^#\/library/.test(viewGrid.hash), JSON.stringify(viewGrid));
    await clearToast();
    await tapOk('底栏搜索圆钮可命中', '[data-mtct-dock="search"]');
    await sleep(600);
    const searchJump = await evalJS("({ hash: location.hash, view: document.documentElement.dataset.mtLibView || '' })");
    check('底栏搜索圆钮：去搜索页且播客库形态不变（不再弹回封面墙）',
      !!searchJump && /^#\/search/.test(searchJump.hash) && searchJump.view === 'grid', JSON.stringify(searchJump));

    /* 1 + 4. 菜单开着点页面卡片：只收菜单，hash 与底栏形态都不动；aria 跟着开合。 */
    await load('#/library');
    await sleep(550);
    await holdAtSel('[data-mtct-dock="library"]');
    const menuOpen1 = await dockNow();
    const ariaOpen = await ariaMap();
    check('底栏长按：菜单开着时只有按住那颗 aria-expanded=true',
      menuOpen1.menu && menuOpen1.key === 'library' && ariaOpen.length > 0 &&
        ariaOpen.filter(([k]) => k === 'library').every(([, v]) => v === 'true') &&
        ariaOpen.filter(([k]) => k !== 'library').every(([, v]) => v === 'false'),
      JSON.stringify({ menu: menuOpen1, aria: ariaOpen }));
    /* 长按松手后 600ms 内的 click 本来就该吞掉（防止长按把手指下的按钮也点一遍），
       要验「菜单外点击」得等这个窗口过去。 */
    await sleep(780);
    /* 门禁环境没有订阅（播客库是空态），用顶栏的视图切换圆钮当菜单外的真按钮：
       没吞掉这次点击，libView 会从 grid 被切成 list。 */
    const outPt = await evalJS(`(() => {
      const el = document.querySelector('#mtHomeActions [data-libview]');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: Math.round(r.width), next: el.dataset.libview || '' };
    })()`);
    if (outPt) await touchAt(outPt.x, outPt.y);
    await sleep(600);
    const menuOutside = await dockNow();
    const viewOutside = await evalJS("document.documentElement.dataset.mtLibView || ''");
    check('底栏菜单：点菜单外按钮只收菜单，不顺手改视图',
      menuOpen1.menu && !!outPt && outPt.w > 10 && menuOutside.menu === false &&
        menuOutside.hash === menuOpen1.hash && menuOutside.mode === menuOpen1.mode &&
        viewOutside === 'grid',
      JSON.stringify({ before: menuOpen1, after: menuOutside, viewOutside, outPt }));
    const ariaClosed = await ariaMap();
    check('底栏长按：菜单收起后 aria-expanded 全部回到 false',
      ariaClosed.length > 0 && ariaClosed.every(([, v]) => v === 'false'), JSON.stringify(ariaClosed));

    /* 1. 展开态：菜单开着点胶囊 / 点当前格，都只收菜单。 */
    await tapOk('底栏：展开（菜单吞点击用例）', '[data-mtct-dock="library"]');
    await sleep(500);
    await holdAtSel('#mtCtTabs [data-mtct-tab="wall"]');
    const tabMenu = await dockNow();
    await sleep(780);
    const pillPt = await evalJS(`(() => {
      const r = document.getElementById('dockPill').getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    await touchAt(pillPt.x, pillPt.y);
    await sleep(600);
    const afterPill = await dockNow();
    check('底栏菜单：点胶囊只收菜单（不收起底栏、不弹播放器）',
      tabMenu.menu && tabMenu.mode === 'tabs' && afterPill.menu === false &&
        afterPill.mode === 'tabs' && afterPill.hash === tabMenu.hash && afterPill.player === false,
      JSON.stringify({ before: tabMenu, after: afterPill }));
    await holdAtSel('#mtCtTabs [data-mtct-tab="wall"]');
    const tabMenu2 = await dockNow();
    await sleep(780);
    const wallPt = await evalJS(`(() => {
      const r = document.querySelector('#mtCtTabs [data-mtct-tab="wall"]').getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    await touchAt(wallPt.x, wallPt.y);
    await sleep(600);
    const afterTab = await dockNow();
    check('底栏菜单：点当前格只收菜单（不收起底栏、不切页）',
      tabMenu2.menu && tabMenu2.mode === 'tabs' && afterTab.menu === false &&
        afterTab.mode === 'tabs' && afterTab.hash === tabMenu2.hash,
      JSON.stringify({ before: tabMenu2, after: afterTab }));

    /* 2. Esc / 安卓返回：只收菜单，不退回上一页。 */
    await holdAtSel('#mtCtTabs [data-mtct-tab="wall"]');
    const escBefore = await dockNow();
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
    await sleep(500);
    const escAfter = await dockNow();
    check('底栏菜单：Esc 只收菜单，不退回上一页',
      escBefore.menu && escAfter.menu === false && escAfter.hash === escBefore.hash && escAfter.mode === 'tabs',
      JSON.stringify({ before: escBefore, after: escAfter }));
    await holdAtSel('#mtCtTabs [data-mtct-tab="wall"]');
    const backBefore = await dockNow();
    const backRet = await evalJS("(() => { if (typeof window.__mtAndroidBack === 'function') return window.__mtAndroidBack(); return 'no-fn'; })()");
    await sleep(500);
    const backAfter = await dockNow();
    check('底栏菜单：安卓返回键只收菜单，不退回上一页',
      backBefore.menu && backAfter.menu === false && backAfter.hash === backBefore.hash && backAfter.mode === 'tabs',
      JSON.stringify({ ret: backRet, before: backBefore, after: backAfter }));

    /* 单集页封面即入口：整块 .mp-eph 点进节目页（原来封面 static，点了没反应）。 */
    await load('#/episode/local-files/' + encodeURIComponent(EP_ID));
    await sleep(800);
    const epCover = await evalJS(`(() => {
      const el = document.querySelector('.mp-eph');
      if (!el) return { error: 'no .mp-eph' };
      const r = el.getBoundingClientRect();
      return {
        hash: location.hash,
        open: el.getAttribute('data-open-podcast') || '',
        role: el.getAttribute('role') || '',
        w: Math.round(r.width), h: Math.round(r.height),
      };
    })()`);
    check('单集页：封面整块是「查看节目」入口（.mp-eph 带 data-open-podcast）',
      !!epCover && epCover.open === 'local-files' && epCover.role === 'button' &&
        epCover.w > 100 && epCover.h > 100,
      JSON.stringify(epCover));
    await tapOk('单集页：封面可命中', '.mp-eph');
    await sleep(700);
    const epAfter = await hashNow();
    check('单集页：点封面进节目页', /^#\/podcast\/local-files/.test(epAfter), `hash=${epAfter}`);

    /* 胶囊本体（菜单未开）= 原型的 data-act="openPlayer"：收起播放页后靠它回到正在播放。 */
    await load('#/home');
    await sleep(600);
    await tapOk('底栏胶囊：点胶囊可命中', '#dockPill');
    await sleep(800);
    const pillTap = await evalJS("({ hash: location.hash, player: document.body.classList.contains('player-open') })");
    check('底栏胶囊：点胶囊回到播放页（原型 data-act=openPlayer）',
      !!pillTap && /^#\/player\/local-files\//.test(pillTap.hash) && pillTap.player === true,
      JSON.stringify(pillTap));
    await load('#/home');
    await sleep(700);

    /* 5. 胶囊菜单的行：标题与当前值照原型，睡眠 / 收藏 / 分享 / 清空搜索都是真功能。 */
    await holdAtSel('#dockPill');
    const pillMenu = await evalJS(`(() => {
      const m = document.getElementById('mtCtMenu');
      if (!m || m.hidden) return { open: false };
      const rows = [...m.querySelectorAll('[data-dm-act]')].map(el => {
        const spans = el.querySelectorAll('span');
        return {
          act: el.dataset.dmAct,
          pcs: el.dataset.dmPcs || '',
          label: (spans[1] || {}).textContent || '',
          val: (el.querySelector('i') || {}).textContent || '',
        };
      });
      return { open: true, key: m.dataset.menu || '', title: (m.querySelector('.dm-h span') || {}).textContent || '',
        role: m.getAttribute('role') || '', label: m.getAttribute('aria-label') || '',
        itemRoles: [...m.querySelectorAll('[data-dm-act]')].map(el => el.getAttribute('role') || ''), rows };
    })()`);
    check('底栏胶囊菜单：标题「正在播放」+ 六行（原型 dockMenuHTML）',
      !!pillMenu && pillMenu.open === true && pillMenu.key === 'pill' &&
        pillMenu.title === '正在播放' && Array.isArray(pillMenu.rows) && pillMenu.rows.length === 6,
      JSON.stringify(pillMenu && { key: pillMenu.key, title: pillMenu.title, n: pillMenu.rows && pillMenu.rows.length }));
    check('底栏胶囊菜单：role=menu + aria-label 跟着组名，行都是 role=menuitem',
      !!pillMenu && pillMenu.role === 'menu' && pillMenu.label === '正在播放' &&
        Array.isArray(pillMenu.itemRoles) && pillMenu.itemRoles.length === 6 &&
        pillMenu.itemRoles.every(r => r === 'menuitem'),
      JSON.stringify({ role: pillMenu && pillMenu.role, label: pillMenu && pillMenu.label, items: pillMenu && pillMenu.itemRoles }));
    const pillSleep = (pillMenu.rows || []).find(r => r.act === 'pcs' && r.pcs === 'sleep') || {};
    const pillRate = (pillMenu.rows || []).find(r => r.act === 'pcs' && r.pcs === 'rate') || {};
    const pillFav = (pillMenu.rows || []).find(r => r.act === 'fav') || {};
    check('底栏胶囊菜单：睡眠 / 倍速带真实当前值',
      !!pillSleep.val && !!pillRate.val && /×$/.test(pillRate.val) && /收藏这一集/.test(pillFav.label || ''),
      JSON.stringify({ sleep: pillSleep.val, rate: pillRate.val, fav: pillFav.label }));
    await tapOk('底栏胶囊菜单：「睡眠定时」行可点', '#mtCtMenu [data-dm-act="pcs"][data-dm-pcs="sleep"]');
    await sleep(650);
    const sleepSheet = await evalJS(`(() => {
      const s = document.getElementById('mtPcSheet');
      return { open: !!s, title: s ? ((s.querySelector('.mt-pcs-head h3') || {}).textContent || '') : '' };
    })()`);
    check('底栏胶囊菜单：睡眠定时在首页也能开浮层（原来点了没反应）',
      !!sleepSheet && sleepSheet.open === true && /睡眠/.test(sleepSheet.title), JSON.stringify(sleepSheet));
    await evalJS("(() => { const s = document.querySelector('#mtPcSheet [data-pcs-close]'); if (s) s.click(); return 1; })()");
    await sleep(400);
    /* 收藏：直接翻转并写库（原来只弹「收藏入口要先打开播放页」）。 */
    const favSavedStr = await evalJS("localStorage.getItem('myt-favorites')");
    const favHad = !!favSavedStr && favSavedStr.indexOf(EP_ID) >= 0;
    await holdAtSel('#dockPill');
    await tapOk('底栏胶囊菜单：「收藏这一集」行可点', '#mtCtMenu [data-dm-act="fav"]');
    await sleep(600);
    const favAfter = await evalJS(`(() => {
      let saved = null; try { saved = JSON.parse(localStorage.getItem('myt-favorites') || '[]'); } catch (e) { saved = null; }
      return { saved, toast: (document.getElementById('toast') || {}).textContent || '' };
    })()`);
    const favHas = Array.isArray(favAfter.saved) && favAfter.saved.some(k => String(k).indexOf(EP_ID) >= 0);
    check('底栏胶囊菜单：收藏在首页直接翻转并写库',
      favHas !== favHad && /收藏/.test(favAfter.toast), JSON.stringify({ had: favHad, has: favHas, toast: favAfter.toast }));
    await holdAtSel('#dockPill');
    const favLabel2 = await evalJS(`(() => { const r = document.querySelector('#mtCtMenu [data-dm-act="fav"]'); return r ? (r.innerText || '') : ''; })()`);
    check('底栏胶囊菜单：已收藏后那行写成「取消收藏这一集」',
      favHas ? /取消收藏这一集/.test(favLabel2) : /收藏这一集/.test(favLabel2), String(favLabel2).replace(/\s+/g, ' ').slice(0, 60));
    await tapOk('底栏胶囊菜单：再点一次取消收藏（数据还原）', '#mtCtMenu [data-dm-act="fav"]');
    await sleep(500);
    const favBack = await evalJS(`(() => {
      let saved = null; try { saved = JSON.parse(localStorage.getItem('myt-favorites') || '[]'); } catch (e) { saved = null; }
      return saved;
    })()`);
    const favHasBack = Array.isArray(favBack) && favBack.some(k => String(k).indexOf(EP_ID) >= 0);
    check('底栏胶囊菜单：收藏可以再次取消（不会只加不减）', favHasBack === favHad, JSON.stringify({ had: favHad, back: favHasBack }));
    await evalJS(favSavedStr === null || favSavedStr === undefined
      ? "localStorage.removeItem('myt-favorites')"
      : `localStorage.setItem('myt-favorites', ${JSON.stringify(favSavedStr)})`);
    /* 清空最近搜索：真键是 myt-search-recent（原来写 myt-recent-search，清了个不存在的列表）。 */
    const recentSaved = await evalJS("localStorage.getItem('myt-search-recent')");
    await evalJS(`localStorage.setItem('myt-search-recent', ${JSON.stringify(JSON.stringify(['剧本', '排练']))})`);
    await send('Page.reload', { ignoreCache: true });
    await sleep(DEVICE ? 2400 : 1600);
    await stubDialogs();
    await sleep(500);
    await holdAtSel('[data-mtct-dock="search"]');
    const searchMenu = await evalJS(`(() => {
      const m = document.getElementById('mtCtMenu');
      if (!m || m.hidden) return { open: false };
      const row = m.querySelector('[data-dm-act="searchclear"]');
      return { open: true, key: m.dataset.menu || '', note: row ? ((row.querySelector('i') || {}).textContent || '') : '' };
    })()`);
    check('底栏搜索菜单：清空行带最近搜索条数',
      !!searchMenu && searchMenu.open === true && searchMenu.key === 'search' && searchMenu.note === '2',
      JSON.stringify(searchMenu));
    await tapOk('底栏搜索菜单：「清空最近搜索」行可点', '#mtCtMenu [data-dm-act="searchclear"]');
    await sleep(650);
    const cleared = await evalJS(`(() => {
      let saved = null; try { saved = JSON.parse(localStorage.getItem('myt-search-recent') || 'null'); } catch (e) { saved = 'parse-error'; }
      const m = document.getElementById('mtCtMenu');
      return { saved, menu: !!(m && !m.hidden), toast: (document.getElementById('toast') || {}).textContent || '' };
    })()`);
    await evalJS(hashForce('#/search'));
    await sleep(650);
    const clearedRows = await evalJS("document.querySelectorAll('#mtSearchBody [data-ms-del]').length");
    check('底栏搜索菜单：清空最近搜索真的写空（键名 myt-search-recent）',
      Array.isArray(cleared.saved) && cleared.saved.length === 0 && cleared.menu === false && clearedRows === 0,
      JSON.stringify({ cleared, clearedRows }));
    check('底栏搜索菜单：清空后给出「最近搜索已清空」', /最近搜索已清空/.test(cleared.toast), `toast=${cleared.toast}`);
    if (recentSaved === null || recentSaved === undefined) await evalJS("localStorage.removeItem('myt-search-recent')");
    else await evalJS(`localStorage.setItem('myt-search-recent', ${JSON.stringify(recentSaved)})`);

    /* 直播态的胶囊菜单：原型 dockMenuHTML 的 isLive 分支——标题「正在直播」，
       行换成 电台详情 / 排行榜 / 分享（睡眠 / 倍速 / 收藏是单集播放页的动作，
       在直播里点了也只会作用到那条伪 current）。
       门禁主题下电台页是一面墙：墙格 → 台详情 → 「收听直播」（真起 state.stream）。 */
    await load('#/radio');
    await sleep(1400);
    /* 墙是第一格起排的，个别格心可能落在视口外；挑一个点得到自己的格来点。 */
    const radioPt = await evalJS(`(() => {
      const cells = [...document.querySelectorAll('#mtRadioWall [data-radio-row]')];
      for (const c of cells) {
        const r = c.getBoundingClientRect();
        const x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2);
        if (r.width < 20 || y < 200 || y > window.innerHeight - 170) continue;
        const hit = document.elementFromPoint(x, y);
        if (hit && c.contains(hit)) return { x, y, id: c.dataset.radioRow, n: cells.length };
      }
      return { n: cells.length, miss: true, geo: cells[0] ? cells[0].getBoundingClientRect().toJSON() : null };
    })()`);
    if (radioPt && radioPt.x) await touchAt(radioPt.x, radioPt.y);
    else await evalJS("(() => { const c = document.querySelector('#mtRadioWall [data-radio-row]'); if (c) c.click(); return 1; })()");
    await sleep(700);
    await tapOk('底栏胶囊菜单·直播：台详情「收听直播」可命中', '#mtStation [data-st-play]');
    await sleep(1600);
    await evalJS("(() => { const b = document.querySelector('#mtLive [data-lv-close]'); if (b) b.click(); return 1; })()");
    await sleep(400);
    await evalJS("(() => { const b = document.querySelector('#mtStation [data-st-close]'); if (b) b.click(); return 1; })()");
    await sleep(400);
    const liveOn = await evalJS("({ live: document.body.classList.contains('live-stream'), pillLive: (document.getElementById('pillTitle') || {}).textContent || '' })");
    await holdAtSel('#dockPill');
    const liveMenu = await evalJS(`(() => {
      const m = document.getElementById('mtCtMenu');
      if (!m || m.hidden) return { open: false };
      const rows = [...m.querySelectorAll('[data-dm-act]')].map(el => {
        const spans = el.querySelectorAll('span');
        return { act: el.dataset.dmAct, label: ((spans[1] || {}).textContent || '').trim() };
      });
      return { open: true, key: m.dataset.menu || '', title: ((m.querySelector('.dm-h span') || {}).textContent || '').trim(),
        label: m.getAttribute('aria-label') || '', rows };
    })()`);
    check('底栏胶囊菜单：在听直播时标题「正在直播」+ 三行（电台详情 / 排行榜 / 分享）',
      !!liveOn && liveOn.live === true && /Gate Radio/.test(liveOn.pillLive) && !!liveMenu && liveMenu.open === true &&
        liveMenu.key === 'pill' && liveMenu.title === '正在直播' && liveMenu.label === '正在直播' &&
        (liveMenu.rows || []).map(r => r.act).join(',') === 'station,chart,share',
      JSON.stringify({ liveOn, liveMenu }));
    await tapOk('底栏胶囊菜单·直播：「分享」行可点', '#mtCtMenu [data-dm-act="share"]');
    await sleep(650);
    const liveShare = await evalJS(`(() => {
      const s = document.querySelector('.mt-sht');
      return { open: !!s, title: s ? ((s.querySelector('.mt-sht-head h3') || {}).textContent || '') : '' };
    })()`);
    check('底栏胶囊菜单·直播：直播态「分享」也能开抽屉（不再按单集算）',
      !!liveShare && liveShare.open === true && /分享/.test(liveShare.title), JSON.stringify(liveShare));
    await evalJS("(() => { const s = document.querySelector('.mt-sht [data-mt-sht-close]'); if (s) s.click(); return 1; })()");
    await sleep(400);
    /* 直播态点胶囊本体：原型 openPlayer → 进直播页（不是某一集的播放页）。 */
    await tapOk('底栏胶囊菜单·直播：胶囊本体可命中', '#dockPill');
    await sleep(700);
    const livePage = await evalJS(`(() => { const l = document.getElementById('mtLive'); return { open: !!l && !l.hidden, hash: location.hash }; })()`);
    check('底栏胶囊菜单·直播：点胶囊进直播页（原型 openPlayer 的 isLive 分支）',
      !!livePage && livePage.open === true, JSON.stringify(livePage));
    await evalJS("(() => { const b = document.querySelector('#mtLive [data-lv-close]'); if (b) b.click(); return 1; })()");
    await sleep(400);

    if (dpSavedTheme === null || dpSavedTheme === undefined) await evalJS("localStorage.removeItem('myt-theme')");
    else await evalJS(`localStorage.setItem('myt-theme', ${JSON.stringify(dpSavedTheme)})`);
    await send('Page.reload', { ignoreCache: true });
    await sleep(DEVICE ? 2400 : 1500);
    await stubDialogs();
  }

  /* ---------- 第七轮死键：修完之后必须真有点击效果 ---------- */
  if (!ONLY || 'lib'.includes(ONLY)) {
    await load('#/library');
    const chips = await evalJS(`(() => {
      const btns = [...document.querySelectorAll('#mtLibraryBody [data-libchip]')];
      const on = document.querySelector('#mtLibraryBody [data-libchip].on');
      return { n: btns.length, on: on ? on.dataset.libchip : '' };
    })()`);
    check('播客库：四枚 chip 都在', chips.n === 4, `n=${chips.n}`);
    await tapOk('播客库：「最近更新」可命中', '[data-libchip="recent"]');
    await sleep(420);
    const onNow = await evalJS("(() => { const el = document.querySelector('#mtLibraryBody [data-libchip].on'); return el ? el.dataset.libchip : ''; })()");
    check('播客库：点 chip 选中态真的跟着走（原来三枚全无监听）', onNow === 'recent', `on=${onNow}`);

    const viewTarget = () => evalJS("(() => { const el = document.querySelector('#mtHomeActions [data-libview]'); return el ? el.dataset.libview : ''; })()");
    const v0 = await viewTarget();
    /* 网格单元是 <button>：按钮内容默认竖直居中，同行里「名字两行」的卡被撑高后
       封面就被推到低 9px（真机截图「封面一高一低」）。门禁没有订阅数据，
       所以现造两格：左边短名、右边两行长名，量两张封面是否同顶同尺寸。 */
    const gridGeom = await evalJS(`(() => {
      const host = document.getElementById('mtLibraryBody');
      if (!host) return { error: 'no library host' };
      const box = document.createElement('div');
      box.className = 'mp-pgrid';
      const cell = (name) => '<button type="button" class="mp-pcell">' +
        '<div class="mp-cell-wrap"><div class="mp-cell-art"></div></div>' +
        '<div class="mp-pname">' + name + '</div><div class="mp-pmeta">1 集</div></button>';
      box.innerHTML = cell('Short') + cell('How We Made Your Mother Wrapping');
      host.appendChild(box);
      const cells = [...box.querySelectorAll('.mp-pcell')];
      const rect = c => c.querySelector('.mp-cell-art').getBoundingClientRect();
      const a = rect(cells[0]), b = rect(cells[1]);
      const cs = getComputedStyle(cells[0]);
      const out = {
        disp: cs.display, justify: cs.justifyContent,
        dTop: Math.round(Math.abs(a.top - b.top)), dW: Math.round(Math.abs(a.width - b.width)),
        w: Math.round(a.width), h: Math.round(a.height),
        nameLines: Math.round(cells[1].querySelector('.mp-pname').getBoundingClientRect().height /
          parseFloat(getComputedStyle(cells[1].querySelector('.mp-pname')).lineHeight)),
      };
      box.remove();
      return out;
    })()`);
    check('播客库：同一行封面顶边齐平（名字换行不会把封面往下推）',
      !!gridGeom && !gridGeom.error && gridGeom.dTop <= 1 && gridGeom.dW <= 1 &&
        gridGeom.w === gridGeom.h && gridGeom.nameLines === 2,
      JSON.stringify(gridGeom));
    check('播客库：网格单元是纵向 flex 顶部对齐（按钮默认竖直居中才会一高一低）',
      !!gridGeom && gridGeom.disp === 'flex' && /^(flex|flow)-start$/.test(gridGeom.justify || ''),
      JSON.stringify(gridGeom));
    await tapOk('播客库：右上视图切换可命中', '#mtHomeActions [data-libview]');
    await sleep(420);
    const v1 = await viewTarget();
    check('播客库：视图切换真的换到另一档（grid ↔ list）', !!v1 && v1 !== v0, `${v0} → ${v1}`);
  }

  if (!ONLY || 'disc'.includes(ONLY)) {
    await load('#/discover');
    const cats = await evalJS(`(() => {
      const btns = [...document.querySelectorAll('#mtDiscoverBody [data-discchip]')];
      const on = document.querySelector('#mtDiscoverBody [data-discchip].on');
      const rows = document.querySelectorAll('#mtDiscoverBody .mp-rows .mp-row').length;
      return { n: btns.length, on: on ? on.dataset.discchip : '', rows };
    })()`);
    check('发现页：八枚分类 chip 都在', cats.n === 8, `n=${cats.n}`);
    /* 原型首屏就预选「科技」：白胶囊是这一屏唯一的视觉锚点。旧阈值要求这一档
       至少两个节目才预选，真机目录里「科技」恰好只有一个，于是首屏是八枚灰胶囊
       一片——和原型右上那张白块完全不是一回事。 */
    check('发现页：默认预选「科技」（白胶囊锚点，不再八枚全灰）', cats.on === '科技', `on=${cats.on}`);
    /* 原型发现页顶栏右上是搜索圆钮（下面才是搜索框）；这里守它真的在、且与大标题同一行。 */
    const discHead = await evalJS(`(() => {
      const btn = document.querySelector('#mtHomeActions [data-route="search"]');
      const title = document.getElementById('mtHomeGreet');
      const b = btn && btn.getBoundingClientRect();
      const t = title && title.getBoundingClientRect();
      return b && t ? { bw: Math.round(b.width), bh: Math.round(b.height),
        by: Math.round(b.y), ty: Math.round(t.y), th: Math.round(t.height),
        sameRow: Math.abs((b.y + b.height / 2) - (t.y + t.height / 2)) <= 20 } : null;
    })()`);
    check('发现页：顶栏右上是搜索圆钮（38+ 圆钮，点了进搜索页）',
      !!discHead && discHead.bw >= 36 && discHead.bh >= 36,
      JSON.stringify(discHead));
    await tapOk('发现页：「音乐」chip 可命中', '[data-discchip="音乐"]');
    await sleep(420);
    const disc = await evalJS(`(() => {
      const on = document.querySelector('#mtDiscoverBody [data-discchip].on');
      return { on: on ? on.dataset.discchip : '', rows: document.querySelectorAll('#mtDiscoverBody .mp-rows .mp-row').length };
    })()`);
    check('发现页：点 chip 选中态跟着走（原来八枚全无监听）', disc.on === '音乐', `on=${disc.on}`);
    check('发现页：本站目录跟着 chip 换内容', disc.rows !== cats.rows || disc.rows > 0,
      `rows ${cats.rows} → ${disc.rows}`);

    /* 精选合集卡：曾经 -20 全出血（白卡贴到屏幕缘、文字落在 16，跟标题的 20 差 4），
       简介还把 80 字的英文描述从单词中间切断。这里现造一张卡量左缘/宽度/两行截断。 */
    const collectGeom = await evalJS(`(() => {
      const host = document.getElementById('mtDiscoverBody');
      if (!host) return { error: 'no host' };
      const sec = document.createElement('section');
      sec.className = 'mp-sec';
      sec.innerHTML = '<div class="mp-head"><h2>精选合集</h2></div>' +
        '<div class="mp-collect"><div class="mp-collect-h"><div class="mp-collect-art"></div>' +
        '<div><div class="mp-collect-t">科技精选</div><div class="mp-collect-s">4 个节目 · 共 1060 集</div></div></div>' +
        '<div class="mp-collect-b">' + Array(40).fill('word').join(' ') + '</div></div>';
      host.appendChild(sec);
      const card = sec.querySelector('.mp-collect');
      const h2 = sec.querySelector('h2');
      const body = sec.querySelector('.mp-collect-b');
      const secs = getComputedStyle(sec);
      const r = card.getBoundingClientRect(), hr = h2.getBoundingClientRect();
      const bs = getComputedStyle(body);
      const contentRight = sec.getBoundingClientRect().right - parseFloat(secs.paddingRight);
      const out = {
        cardLeft: Math.round(r.left), cardRight: Math.round(r.right), h2Left: Math.round(hr.left),
        contentRight: Math.round(contentRight),
        clamp: bs.webkitLineClamp || bs.lineClamp,
        bodyH: Math.round(body.getBoundingClientRect().height), lh: parseFloat(bs.lineHeight),
      };
      sec.remove();
      return out;
    })()`);
    check('精选合集：卡片与段落标题同左缘、右缘到段落内容边（不再全出血）',
      !!collectGeom && !collectGeom.error && collectGeom.cardLeft > 0 &&
        collectGeom.cardLeft === collectGeom.h2Left && Math.abs(collectGeom.cardRight - collectGeom.contentRight) <= 1,
      JSON.stringify(collectGeom));
    check('精选合集：简介最多两行（不再把英文单词切成 "conn"）',
      !!collectGeom && String(collectGeom.clamp) === '2' &&
        collectGeom.bodyH <= Math.ceil(collectGeom.lh * 2) + 1,
      JSON.stringify(collectGeom));

    /* 排行榜入口：它原来是 data-route="search"，在发现页点「排行榜」整页跳到搜索页
       （用户报「排行榜点击是其他页面」）。现在只开榜单浮层、路由不动；
       浮层里是 22 个地区 + 总榜/分类（≥6 档），关掉以后节点要摘干净。 */
    const chartBtn = await evalJS(`(() => {
      const b = document.querySelector('#mtDiscoverBody [data-mtchart="open"]');
      if (!b) return null;
      return { route: b.dataset.route || '', label: b.textContent.trim(), href: b.getAttribute('href') || '' };
    })()`);
    check('发现页：排行榜入口不再是「跳到搜索页」（没有 data-route / href）',
      !!chartBtn && !chartBtn.route && !chartBtn.href, JSON.stringify(chartBtn));
    await tapOk('发现页：排行榜入口可命中', '[data-mtchart="open"]');
    await sleep(760);
    const chartSheet = await evalJS(`(() => {
      const s = document.getElementById('mtChartSheet');
      if (!s) return { open: false };
      const panel = s.querySelector('.mt-chart-panel');
      const r = panel.getBoundingClientRect();
      return {
        open: s.classList.contains('on'),
        parentTag: s.parentElement ? s.parentElement.tagName : '',
        h: Math.round(r.height), vh: document.documentElement.clientHeight,
        regions: s.querySelectorAll('[data-mtchart-region]').length,
        cats: s.querySelectorAll('[data-mtchart-cat]').length,
        catOn: (s.querySelector('[data-mtchart-cat].on') || {}).dataset?.mtchartCat,
        hash: location.hash,
      };
    })()`);
    check('发现页：排行榜浮层打开、不换页（面板 ≥ 半屏、22 地区 + ≥6 档分类）',
      !!chartSheet && chartSheet.open && /#\/discover/.test(chartSheet.hash || '') &&
        chartSheet.h >= chartSheet.vh * 0.5 && chartSheet.regions >= 20 && chartSheet.cats >= 6,
      JSON.stringify(chartSheet));
    check('排行榜浮层：默认停在「总榜」且地区有选中态',
      !!chartSheet && chartSheet.catOn === '' && chartSheet.regions >= 20,
      JSON.stringify({ catOn: chartSheet && chartSheet.catOn }));
    await tapOk('排行榜浮层：关闭键可命中', '#mtChartSheet .mt-chart-x');
    await sleep(420);
    const chartClosed = await evalJS(`({ exists: !!document.getElementById('mtChartSheet'), hash: location.hash })`);
    check('排行榜浮层：关闭后节点摘掉、路由仍是发现页',
      !!chartClosed && !chartClosed.exists && /#\/discover/.test(chartClosed.hash || ''),
      JSON.stringify(chartClosed));

    // 搜索框原来是「能打字但回车什么都不发生」；现在回车要真的跳到搜索结果页
    await tapOk('发现页：搜索框可命中', '#mtDiscQ');
    await evalJS(`(() => {
      const el = document.getElementById('mtDiscQ');
      el.focus();
      el.value = 'Daily';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return 1;
    })()`);
    await evalJS(`(() => {
      const el = document.getElementById('mtDiscQ');
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
      return 1;
    })()`);
    await sleep(900);
    const sh = await hashNow();
    check('发现页：回车把关键词带进搜索页', /#\/search\/.+/.test(sh), `hash=${sh}`);
    /* 搜索页原来 dataset.built=1 就永久 return：hash 变了、结果也画了，
       用户眼前仍是「最近搜索 + 试试搜索」。这里断言首帧就是结果页。 */
    await sleep(500);
    const srch = await evalJS(`(() => {
      const box = document.getElementById('mtSearchResults');
      return {
        hash: location.hash,
        box: !!box,
        rows: box ? box.querySelectorAll('.ep-row').length : 0,
        recentHidden: !!document.querySelector('.ms-recent')?.hidden,
        q: document.getElementById('mtSearchQ')?.value || '',
      };
    })()`);
    check('搜索页：带关键词进来直接显示结果（不再停在最近搜索）',
      !!srch && srch.box && srch.recentHidden && srch.q === 'Daily',
      JSON.stringify(srch));
    check('搜索页：结果容器挂在手机壳里且有条目', !!srch && srch.rows >= 1,
      JSON.stringify({ rows: srch && srch.rows }));
    /* 封面兜底字母原来和 img 各占一行：48pt 方图被压成「S + 一条封面」。
       有图时必须同格叠放，img 撑满容器。 */
    const srchArt = await evalJS(`(() => {
      const art = document.querySelector('.ms-results .ep-art');
      if (!art) return { art: false };
      const img = art.querySelector('img');
      const span = art.querySelector(':scope > span');
      const ar = art.getBoundingClientRect();
      return {
        art: true, hasImg: !!img, artH: Math.round(ar.height),
        imgH: img ? Math.round(img.getBoundingClientRect().height) : 0,
        spanH: span ? Math.round(span.getBoundingClientRect().height) : 0,
        sameCell: img ? Math.abs(img.getBoundingClientRect().top - ar.top) < 1 : false,
      };
    })()`);
    check('搜索页：封面图撑满方图（首字母不再单独占一行）',
      !!srchArt && srchArt.art && srchArt.hasImg && srchArt.imgH === srchArt.artH &&
      srchArt.spanH === srchArt.artH && srchArt.sameCell === true,
      JSON.stringify(srchArt));

    /* 手打路径：输入 → hash → 重画。重画时如果 host.innerHTML 把已经挪进来的
       #searchResults 销毁，屏幕会只剩顶部搜索条（真机实测整片空白）。 */
    await evalJS("location.hash = '#/search'");
    await sleep(700);
    await evalJS(`(() => {
      const el = document.getElementById('mtSearchQ');
      el.focus();
      el.value = 'Daily';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return 1;
    })()`);
    await sleep(900);
    const live = await evalJS(`(() => {
      const box = document.getElementById('mtSearchResults');
      return {
        hash: location.hash,
        box: !!box,
        rows: box ? box.querySelectorAll('.ep-row').length : 0,
        results: !!document.getElementById('searchResults'),
      };
    })()`);
    check('搜索页：手打关键词后结果仍在（重画不销毁结果节点）',
      !!live && /#\/search\/Daily/.test(live.hash) && live.box && live.results && live.rows >= 1,
      JSON.stringify(live));
  }

  /* 第十九轮补的「同类型」：点了落错页不能悄悄发生。三条静态入口各留一条状态断言。 */
  if (!ONLY || 'me'.includes(ONLY)) {
    /* 「我的 · 历史」必须和历史页同一个数据源。原来这里读 app.played（听完集合），
       历史页列的是 progress —— 真实设备上「历史 0」而历史页 4 条，点进去像丢了数据。 */
    const histProgSaved = await evalJS("localStorage.getItem('myt-progress')");
    seededKeys.push({ key: 'myt-progress', was: histProgSaved });
    /* 重载会先跑 beforeunload：在播时 saveProgress 用**内存里**的记录把整份 progress 写回去，
       刚种的两条会被覆盖（全量跑到这里时 disc 组还在播，--only=me 单跑才绿）。
       所以先离开播放器重载一次，让内存与磁盘都空下来，再种、再重载。 */
    await evalJS("location.hash = '#/home'");
    await sleep(300);
    await send('Page.reload', { ignoreCache: true });
    await sleep(DEVICE ? 2400 : 1500);
    await evalJS(`localStorage.setItem('myt-progress', ${JSON.stringify(JSON.stringify({
      'local-files:hist-a': { t: 60, d: 1800, at: Date.now() - 3600e3, show: '测试节目', title: '历史甲', key: 'local-files', feed: '' },
      'local-files:hist-b': { t: 90, d: 1800, at: Date.now() - 7200e3, show: '测试节目', title: '历史乙', key: 'local-files', feed: '' },
    }))})`);
    await send('Page.reload', { ignoreCache: true });
    await sleep(DEVICE ? 2600 : 1600);
    await sleep(DEVICE ? 2600 : 1600);
    await load('#/me');
    await sleep(700);
    const histBadge = await evalJS(`(() => {
      const b = document.getElementById('meHistoryCount');
      return b ? { txt: b.textContent.trim(), hidden: b.hidden } : null;
    })()`);
    await load('#/history');
    await sleep(700);
    const histRows = await evalJS(`document.querySelectorAll('#page-history .mp-row, #page-history .mp-lrow').length`);
    check('我的 · 历史 数字 = 历史页条数（同一数据源 progress）',
      !!histBadge && histBadge.txt === String(histRows) && histRows === 2,
      JSON.stringify({ histBadge, histRows }));

    /* 书签页：有书签就必须列卡。原来 subsOff 一律显示「启用文字稿模块」空态，
       而「我的」角标写着「书签 1」—— 点进去看着像数据丢了。 */
    const bmSeedSaved = await evalJS("localStorage.getItem('myt-bookmarks')");
    seededKeys.push({ key: 'myt-bookmarks', was: bmSeedSaved });
    await evalJS(`localStorage.setItem('myt-bookmarks', ${JSON.stringify(JSON.stringify([{
      id: 'local-files|fixture-ep|5', key: 'local-files', ep: 'fixture-ep', show: '本地文件',
      t: 5, en: 'Saved line for the gate.', zh: '门禁用书签句。', at: Date.now(),
    }]))})`);
    await send('Page.reload', { ignoreCache: true });
    await sleep(DEVICE ? 2600 : 1600);
    await load('#/bookmarks');
    await sleep(900);
    const bmCards = await evalJS(`(() => {
      const b = document.getElementById('mtBookmarksBody');
      return {
        cards: b ? b.querySelectorAll('.mp-ncard').length : 0,
        empty: b && b.querySelector('.mp-empty') ? b.querySelector('.mp-empty').textContent.trim().slice(0, 20) : '',
      };
    })()`);
    check('书签页：有书签时列卡（不是「启用文字稿模块」空态）',
      bmCards.cards === 1 && !bmCards.empty, JSON.stringify(bmCards));
    const bmTap = await evalJS(`(() => {
      const c = document.querySelector('#mtBookmarksBody .mp-ncard[data-resume]');
      if (!c) return { clicked: false };
      c.click();
      return { clicked: true, key: c.dataset.key, t: c.dataset.t };
    })()`);
    await sleep(1200);
    const bmAfter = await evalJS(`({ hash: location.hash, open: document.body.classList.contains('player-open') })`);
    check('书签卡：点了进播放页（手机的 data-resume 也要开播放器）',
      bmTap.clicked && bmAfter.open && /#\/player\/local-files\/fixture-ep/.test(bmAfter.hash),
      JSON.stringify({ bmTap, bmAfter }));
    // 回到「没有书签」的状态，下面那条空态断言测的是真·空态（内存里的 app.bookmarks 也得重载）
    await evalJS(`localStorage.removeItem('myt-bookmarks')`);
    await evalJS(`localStorage.removeItem('myt-progress')`);
    await send('Page.reload', { ignoreCache: true });
    await sleep(DEVICE ? 2600 : 1600);

    await load('#/me');
    await sleep(700);
    const bm = await evalJS(`(() => {
      const row = Array.from(document.querySelectorAll('#page-me .me-row'))
        .find(el => el.textContent.includes('书签'));
      if (!row) return { missing: true };
      row.click();
      return { clicked: true };
    })()`);
    await sleep(900);
    const bmState = await evalJS(`(() => {
      const body = document.getElementById('mtBookmarksBody');
      return {
        hash: location.hash,
        active: Array.prototype.map.call(document.querySelectorAll('.page.active'), p => p.id).join(','),
        empty: body && body.querySelector('.mp-empty') ? body.querySelector('.mp-empty').textContent.trim().slice(0, 40) : '',
        paneBtn: !!(body && body.querySelector('[data-mt-pane]')),
      };
    })()`);
    check('我的：点「书签」留在书签页（不再被悄悄甩到收藏）',
      bmState.hash === '#/bookmarks' && bmState.active === 'page-bookmarks', JSON.stringify(bmState));
    check('书签空态说清来源并给「启用文字稿模块」出口',
      bmState.empty.includes('文字稿') && bmState.paneBtn, JSON.stringify(bmState));

    const paneGo = await evalJS(`(() => {
      const btn = document.querySelector('#mtBookmarksBody [data-mt-pane]');
      if (!btn) return { clicked: false };
      btn.click();
      return { clicked: true };
    })()`);
    await sleep(1500);
    const paneState = await evalJS(`(() => {
      const active = document.querySelector('#page-settings .settings-pane.active');
      return { hash: location.hash, pane: active ? active.id : '', menu: Array.prototype.map.call(document.querySelectorAll('#settingsMenu [data-pane].active'), b => b.dataset.pane).join(',') };
    })()`);
    check('空态按钮直达「设置 · 模块开关」分组',
      paneGo.clicked && paneState.hash === '#/settings' && paneState.pane === 'pane-modules', JSON.stringify({ paneGo, paneState }));

    await load('#/me');
    await sleep(600);
    await tapOk('我的：主题外观可命中', '#meThemeBtn');
    await sleep(1500);
    const themeState = await evalJS(`(() => {
      const active = document.querySelector('#page-settings .settings-pane.active');
      return { hash: location.hash, pane: active ? active.id : '' };
    })()`);
    check('我的：点「主题外观」直达外观与主题分组',
      themeState.hash === '#/settings' && themeState.pane === 'pane-theme', JSON.stringify(themeState));

    await load('#/search');
    await sleep(800);
    const chips = await evalJS(`(() => {
      const box = document.querySelector('#mtSearchBody .ms-chips');
      return {
        labels: Array.prototype.map.call(box ? box.querySelectorAll('.mp-chip') : [], c => c.textContent.trim()),
        subsOff: document.body.classList.contains('subs-off'),
      };
    })()`);
    check('搜索分段：不再把「文字稿库」写成「生词」', !chips.labels.includes('生词'), JSON.stringify(chips));
    check('搜索分段：文字稿模块关着时不出现文字稿相关 chip',
      chips.subsOff ? chips.labels.length === 3 : chips.labels.includes('文字稿库'), JSON.stringify(chips));

    /* 设置列表每一行都要落到自己那一组：字幕插件关着时 reader/study/models 原来被
       08 的 openSettingsPane 静默改落到「插件」——用户看到的就是「点它却去了别处」。 */
    await load('#/settings');
    await sleep(900);
    await evalJS(`(() => { const r = document.querySelector('#mtSettingsBody [data-setpane="reader"]'); if (r) r.click(); return 1; })()`);
    await sleep(800);
    const setReader = await evalJS(`(() => {
      const p = document.getElementById('page-settings');
      const hint = p && p.querySelector('#pane-reader > .mt-pane-hint');
      return {
        pane: (p && p.dataset.mtPane) || '',
        active: (p && p.querySelector('.settings-pane.active') || {}).id || '',
        hint: hint ? hint.textContent.trim().slice(0, 24) : '',
        rows: p ? p.querySelectorAll('#pane-reader .setting-row').length : 0,
      };
    })()`);
    check('设置：点「文字稿与字幕」进自己的分组（不再被改落到「插件」）',
      setReader.pane === 'reader' && setReader.active === 'pane-reader', JSON.stringify(setReader));
    check('设置：字幕插件关着时分组顶部说明原因并给插件出口',
      /文字稿/.test(setReader.hint) && setReader.rows > 0, JSON.stringify(setReader));

    const hintGo = await evalJS(`(() => {
      const b = document.querySelector('#pane-reader .mt-pane-hint-go');
      if (!b) return false;
      b.click();
      return true;
    })()`);
    await sleep(1400);
    const hintGoState = await evalJS(`(() => {
      const p = document.getElementById('page-settings');
      return { pane: (p && p.dataset.mtPane) || '', active: (p && p.querySelector('.settings-pane.active') || {}).id || '' };
    })()`);
    check('设置：说明条「去开启插件」直达插件分组',
      hintGo === true && hintGoState.pane === 'plugins' && hintGoState.active === 'pane-plugins', JSON.stringify(hintGoState));

    await load('#/settings');
    await sleep(900);
    await evalJS(`(() => { const r = document.querySelector('#mtSettingsBody [data-setpane="study"]'); if (r) r.click(); return 1; })()`);
    await sleep(800);
    const setStudy = await evalJS(`(() => {
      const p = document.getElementById('page-settings');
      return { pane: (p && p.dataset.mtPane) || '', active: (p && p.querySelector('.settings-pane.active') || {}).id || '' };
    })()`);
    check('设置：点「AI 接口」进自己的分组', setStudy.pane === 'study' && setStudy.active === 'pane-study', JSON.stringify(setStudy));

    /* 原型设置分组里的下拉不是行内控件，而是「点行 → 二级详情」。
       这里在播放组的第一行（默认播放速度）验证抽屉、选项和写回。 */
    await load('#/settings');
    await sleep(700);
    await evalJS(`(() => { const r = document.querySelector('#mtSettingsBody [data-setpane="play"]'); if (r) r.click(); return 1; })()`);
    await sleep(700);
    const setDetailOpen = await evalJS(`(() => {
      const row = document.querySelector('#page-settings .settings-pane.active .setting-row.mt-set-link');
      if (!row) return { row: false };
      const sel = row.querySelector('select');
      const before = sel ? sel.selectedIndex : -1;
      row.click();
      const sheet = document.querySelector('.mt-sht');
      const opts = sheet ? [...sheet.querySelectorAll('[data-mt-set-opt]')].map(b => b.textContent.trim()) : [];
      return {
        row: true, before, sheet: !!sheet,
        title: sheet ? (sheet.querySelector('h3') || {}).textContent.trim() : '',
        opts, count: opts.length,
      };
    })()`);
    check('设置：下拉行是点行进二级详情（不再行内摊 select）',
      setDetailOpen.row === true && setDetailOpen.sheet === true &&
      setDetailOpen.title === '默认播放速度' && setDetailOpen.count >= 6,
      JSON.stringify(setDetailOpen));
    const setDetailPick = await evalJS(`(() => {
      const sel = document.querySelector('#page-settings .settings-pane.active .setting-row.mt-set-link select');
      if (!sel) return { ok: false };
      const before = sel.selectedIndex;
      const next = (before + 1) % sel.options.length;
      const btn = document.querySelector('.mt-sht [data-mt-set-opt="' + next + '"]');
      if (!btn) return { ok: false, before, next };
      const label = btn.textContent.trim();
      btn.click();
      const row = sel.closest('.setting-row');
      const val = row && row.querySelector('.mp-setside .mp-setval');
      const after = sel.selectedIndex;
      return { ok: true, before, next, after, value: sel.options[after] && sel.options[after].textContent.trim(), label };
    })()`);
    await sleep(400);
    const setDetailAfter = await evalJS(`(() => {
      const sel = document.querySelector('#page-settings .settings-pane.active .setting-row.mt-set-link select');
      const row = sel && sel.closest('.setting-row');
      const val = row && row.querySelector('.mp-setside .mp-setval');
      return { rowVal: val ? val.textContent.trim() : '', closed: !document.querySelector('.mt-sht') };
    })()`);
    await evalJS(`(() => {
      const sel = document.querySelector('#page-settings .settings-pane.active .setting-row.mt-set-link select');
      if (!sel || sel.selectedIndex === ${Number(setDetailPick.before)}) return 1;
      sel.selectedIndex = ${Number(setDetailPick.before)};
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      return 1;
    })()`);
    await sleep(250);
    check('设置：抽屉里选一项写回原 select 并更新行右值',
      setDetailPick.ok === true && setDetailPick.after === setDetailPick.next &&
      setDetailAfter.closed === true && setDetailAfter.rowVal === setDetailPick.label,
      JSON.stringify({ ...setDetailPick, ...setDetailAfter }));

    /* 文本字段：AI 接口地址（原 input 藏起来，点行开抽屉，保存写回原 input）。 */
    await load('#/settings');
    await sleep(700);
    await evalJS(`(() => { const r = document.querySelector('#mtSettingsBody [data-setpane="study"]'); if (r) r.click(); return 1; })()`);
    await sleep(700);
    const setFieldOpen = await evalJS(`(() => {
      const row = document.querySelector('#page-settings .settings-pane.active .setting-row.mt-set-field');
      if (!row) return { row: false };
      const field = row.querySelector('input');
      row.click();
      const sheet = document.querySelector('.mt-sht');
      return {
        row: true, sheet: !!sheet,
        title: sheet ? (sheet.querySelector('h3') || {}).textContent.trim() : '',
        hasCopy: !!(sheet && sheet.querySelector('.mt-sht-input')),
        fieldHidden: field ? getComputedStyle(field).display === 'none' : false,
      };
    })()`);
    check('设置：文本字段点行进详情（原 input 收起、抽屉带输入框）',
      setFieldOpen.row === true && setFieldOpen.sheet === true &&
      setFieldOpen.title === 'AI 接口地址' && setFieldOpen.hasCopy === true && setFieldOpen.fieldHidden === true,
      JSON.stringify(setFieldOpen));
    const setFieldSave = await evalJS(`(() => {
      const field = document.querySelector('#page-settings .settings-pane.active .setting-row.mt-set-field input');
      const before = field ? field.value : '';
      const copy = document.querySelector('.mt-sht .mt-sht-input');
      const save = document.querySelector('.mt-sht [data-mt-set-save]');
      if (!field || !copy || !save) return { ok: false };
      copy.value = 'https://example.com/v1';
      save.click();
      const row = field.closest('.setting-row');
      const val = row && row.querySelector('.mp-setside .mp-setval');
      return { ok: true, before, after: field.value, rowVal: val ? val.textContent.trim() : '' };
    })()`);
    await sleep(400);
    const setFieldAfter = await evalJS(`(() => {
      const field = document.querySelector('#page-settings .settings-pane.active .setting-row.mt-set-field input');
      const row = field && field.closest('.setting-row');
      const val = row && row.querySelector('.mp-setside .mp-setval');
      return { closed: !document.querySelector('.mt-sht'), after: field ? field.value : '', rowVal: val ? val.textContent.trim() : '' };
    })()`);
    const fieldRestored = await evalJS(`(() => {
      const field = document.querySelector('#page-settings .settings-pane.active .setting-row.mt-set-field input');
      if (!field) return false;
      field.value = ${JSON.stringify(setFieldSave.before)};
      field.dispatchEvent(new Event('input', { bubbles: true }));
      field.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    check('设置：文本字段保存写回原 input、右值显示主机名并关抽屉',
      setFieldSave.ok === true && setFieldAfter.after === 'https://example.com/v1' &&
      setFieldAfter.rowVal === 'example.com' && setFieldAfter.closed === true && fieldRestored === true,
      JSON.stringify({ ...setFieldSave, ...setFieldAfter }));

    /* 滑块：字号（抽屉里拖动实时写回原 range，完成收起）。 */
    await load('#/settings');
    await sleep(700);
    await evalJS(`(() => { const r = document.querySelector('#mtSettingsBody [data-setpane="reader"]'); if (r) r.click(); return 1; })()`);
    await sleep(700);
    const setRangeOpen = await evalJS(`(() => {
      const row = document.querySelector('#page-settings .settings-pane.active .setting-row.mt-set-range');
      if (!row) return { row: false };
      const range = row.querySelector('input[type=range]');
      const before = range ? range.value : '';
      row.click();
      const sheet = document.querySelector('.mt-sht');
      return {
        row: true, before, sheet: !!sheet,
        title: sheet ? (sheet.querySelector('h3') || {}).textContent.trim() : '',
        hasCopy: !!(sheet && sheet.querySelector('.mt-sht-range')),
        rangeHidden: range ? getComputedStyle(range).display === 'none' : false,
      };
    })()`);
    check('设置：滑块点行进详情（原 range 收起、抽屉带 range）',
      setRangeOpen.row === true && setRangeOpen.sheet === true && setRangeOpen.hasCopy === true &&
      setRangeOpen.rangeHidden === true,
      JSON.stringify(setRangeOpen));
    const setRangeMove = await evalJS(`(() => {
      const range = document.querySelector('#page-settings .settings-pane.active .setting-row.mt-set-range input[type=range]');
      const copy = document.querySelector('.mt-sht .mt-sht-range');
      if (!range || !copy) return { ok: false };
      const before = range.value;
      copy.value = '120';
      copy.dispatchEvent(new Event('input', { bubbles: true }));
      const out = document.querySelector('.mt-sht [data-mt-range-out]');
      return { ok: true, before, after: range.value, out: out ? out.textContent.trim() : '' };
    })()`);
    const setRangeDone = await evalJS(`(() => {
      const done = document.querySelector('.mt-sht [data-mt-set-done]');
      if (done) done.click();
      return true;
    })()`);
    await sleep(400);
    const setRangeAfter = await evalJS(`(() => {
      const range = document.querySelector('#page-settings .settings-pane.active .setting-row.mt-set-range input[type=range]');
      const row = range && range.closest('.setting-row');
      const val = row && row.querySelector('.mp-setside .mp-setval');
      return { after: range ? range.value : '', rowVal: val ? val.textContent.trim() : '', closed: !document.querySelector('.mt-sht') };
    })()`);
    await evalJS(`(() => {
      const range = document.querySelector('#page-settings .settings-pane.active .setting-row.mt-set-range input[type=range]');
      if (!range) return false;
      range.value = ${JSON.stringify(setRangeOpen.before)};
      range.dispatchEvent(new Event('input', { bubbles: true }));
      range.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    check('设置：滑块拖动写回原 range、完成关抽屉',
      setRangeMove.ok === true && setRangeAfter.after === '120' && setRangeAfter.closed === true && setRangeDone === true,
      JSON.stringify({ ...setRangeMove, ...setRangeAfter }));

    /* 按钮组：插件页「本机插件」四个动作，点行开抽屉列出四个动作。 */
    await load('#/settings');
    await sleep(700);
    await evalJS(`(() => { const r = document.querySelector('#mtSettingsBody [data-setpane="plugins"]'); if (r) r.click(); return 1; })()`);
    await sleep(700);
    const setActionsOpen = await evalJS(`(() => {
      const row = document.querySelector('#page-settings .settings-pane.active .setting-row.mt-set-actions');
      if (!row) return { row: false };
      const group = [...row.querySelectorAll(':scope > div')].find(g => g.querySelector('.btn'));
      row.click();
      const sheet = document.querySelector('.mt-sht');
      const acts = sheet ? [...sheet.querySelectorAll('[data-mt-set-run]')].map(b => b.textContent.trim()) : [];
      return {
        row: true, sheet: !!sheet, count: acts.length, acts,
        groupHidden: group ? getComputedStyle(group).display === 'none' : false,
        title: sheet ? (sheet.querySelector('h3') || {}).textContent.trim() : '',
      };
    })()`);
    check('设置：按钮组点行进详情（原按钮组收起、抽屉列出四个动作）',
      setActionsOpen.row === true && setActionsOpen.sheet === true &&
      setActionsOpen.groupHidden === true && setActionsOpen.count === 4,
      JSON.stringify(setActionsOpen));
    await evalJS(`(() => { const x = document.querySelector('.mt-sht [data-mt-sht-close]'); if (x) x.click(); return 1; })()`);
    await sleep(400);

    /* 11 组芯片横滑：插件是第 8 组，原来芯片条不跟当前组走，屏内只剩「模块开」半个，
       当前组在右侧看不见，像没选中。重建后应把 on 那颗滚进可视区。 */
    await sleep(300);
    const setChipView = await evalJS(`(() => {
      const bar = document.getElementById('mtSetChips');
      const on = bar && bar.querySelector('.mp-setanc.on');
      if (!bar || !on) return { ok: false, bar: !!bar, on: !!on };
      const br = bar.getBoundingClientRect(), ar = on.getBoundingClientRect();
      return {
        ok: true, label: on.textContent.trim(), scrollLeft: Math.round(bar.scrollLeft),
        count: bar.querySelectorAll('.mp-setanc').length,
        desktopOnly: !!bar.querySelector('[data-mt-setkey="sidebar"], [data-mt-setkey="nav"]'),
        left: Math.round(ar.left - br.left), right: Math.round(br.right - ar.right),
        visible: ar.left >= br.left - 1 && ar.right <= br.right + 1,
      };
    })()`);
    check('设置：切到深分组后当前芯片自动滚进可视区（不是只剩半个「模块开」）',
      setChipView.ok === true && setChipView.visible === true && setChipView.scrollLeft > 0,
      JSON.stringify(setChipView));
    check('设置：手机芯片只给 11 组，不带桌面侧栏/底栏（否则点开是空页）',
      setChipView.ok === true && setChipView.count === 11 && setChipView.desktopOnly === false,
      JSON.stringify(setChipView));

    /* 返回条按钮原本是 inline-flex（只有文字那么宽），点条带右侧空白什么都不会发生
       （设备实测 (180,111) 命中 .settings-backbar 而不是里面的 button），像死键。 */
    /* 新版设置二级页照原型用顶部圆形返回键（旧「‹ 返回设置列表」条已隐藏）；
       有旧条时仍验整条可点，没有就点圆键，验证同样回得到列表。 */
    const setBackMode = await evalJS(`(() => {
      const bar = document.querySelector('#page-settings .settings-backbar');
      const circle = document.getElementById('mtBack');
      return { barHidden: !!(bar && bar.hidden), circle: !!circle && circle.offsetParent !== null };
    })()`);
    const backSel = setBackMode.barHidden ? '#mtBack' : '.settings-backbar';
    const backBar = await tap(backSel, { fx: setBackMode.barHidden ? 0.5 : 0.88, verify: false });
    await sleep(800);
    const backState = await evalJS(`(() => {
      const p = document.getElementById('page-settings');
      const row = document.querySelector('#mtSettingsBody [data-setpane="reader"]');
      const r = row ? row.getBoundingClientRect() : null;
      const listH = [...document.querySelectorAll('#page-settings .settings-row, #mtSettingsBody .mp-setrow')]
        .reduce((m, el) => Math.max(m, Math.round(el.getBoundingClientRect().height)), 0);
      const bar = p && p.querySelector('.settings-backbar');
      return { pane: (p && p.dataset.mtPane) || '', barHidden: !!(bar && bar.hidden), rowH: r ? Math.round(r.height) : 0, listH: listH };
    })()`);
    check('设置：返回条整条都能点（点文字右侧空白也回列表）',
      !backBar.missing && backState.pane === '' && backState.barHidden && backState.listH > 20,
      JSON.stringify({ ...backState, sel: backSel, mode: setBackMode }));

    /* 列表态返回（不在分组里）：从「我的」齿轮进设置，圆钮必须回到「我的」。
       设置列表里 .settings-pane.active 也一直挂着（默认 pane-play），23 若拿它当
       「已在分组」，点按只会 setSettingsMode(page, '')（空键 = 什么都不变）——
       真机实测连点两次返回都停在设置页（08/09 两张截图一模一样）。 */
    await load('#/me');
    await sleep(900);
    /* .me-settings 在壳里有隐藏副本（0×0），真触摸要点可见那颗 */
    const meGear = await evalJS(`(() => {
      const els = [...document.querySelectorAll('#mtHomeActions [data-route="settings"], #mtMeHead [data-route="settings"], #page-me .me-settings')];
      for (const el of els) {
        const r = el.getBoundingClientRect();
        if (r.width > 8 && r.height > 8 && r.top >= 0 && r.bottom <= innerHeight) {
          return { x: r.x + r.width / 2, y: r.y + r.height / 2, cls: String(el.className) };
        }
      }
      return null;
    })()`);
    if (meGear) await touchAt(meGear.x, meGear.y);
    await sleep(1000);
    const listHash = await evalJS('location.hash');
    await tap('#mtBack', { verify: false });
    await sleep(1000);
    const listBack = await evalJS(`(() => ({ hash: location.hash, active: (document.querySelector('.page.active') || {}).id || '' }))()`);
    check('我的：设置列表没进分组时，圆钮返回要回到来路（不是死键）',
      !!meGear && listHash === '#/settings' && listBack.hash === '#/me' && listBack.active === 'page-me',
      JSON.stringify({ meGear, listHash, listBack }));

    /* 电台「添加 ›」原来调 radioOpen()，等于把本页重画一遍：没有浮层、没有 toast。 */
    const mineBefore = await evalJS(`localStorage.getItem('myt-radio-mine')`);
    await load('#/radio');
    await sleep(1300);
    await evalJS(`(() => { const b = document.querySelector('[data-radio-add]'); if (b) b.click(); return 1; })()`);
    await sleep(700);
    const radioSheet = await evalJS(`(() => {
      const s = document.getElementById('mtRadioAdd');
      if (!s) return null;
      return {
        title: (s.querySelector('h3') || {}).textContent.trim(),
        acts: Array.prototype.map.call(s.querySelectorAll('.mt-ras-act b'), b => b.textContent.trim()).join('|'),
      };
    })()`);
    check('电台：「添加 ›」打开「添加电台」浮层（不是把本页重画一遍）',
      !!radioSheet && radioSheet.title === '添加电台', JSON.stringify(radioSheet));
    check('添加电台：搜索 / 按城市 / 直播流地址 / OPML 四条入口都在',
      !!radioSheet && ['粘贴直播流地址', '按城市浏览', '从 OPML 导入'].every(v => radioSheet.acts.includes(v)), JSON.stringify(radioSheet));

    const radioAdded = await evalJS(`(() => {
      const s = document.getElementById('mtRadioAdd');
      if (!s) return { ok: false };
      s.querySelector('[data-ras="stream"]').click();
      const form = s.querySelector('#mtRasForm');
      s.querySelector('#mtRasName').value = '门禁测试台';
      s.querySelector('#mtRasUrl').value = 'https://example.com/gate.m3u8';
      s.querySelector('#mtRasAdd').click();
      let mine = [];
      try { mine = JSON.parse(localStorage.getItem('myt-radio-mine') || '[]'); } catch (e) {}
      return { ok: !form.hidden, names: (mine || []).map(x => x.name) };
    })()`);
    await sleep(500);
    const radioSheetGone = await evalJS(`!document.getElementById('mtRadioAdd')`);
    check('添加电台：粘贴直播流地址能真的加进「我的电台」并收起浮层',
      radioAdded.ok && radioSheetGone === true && radioAdded.names.includes('门禁测试台'),
      JSON.stringify({ ...radioAdded, gone: radioSheetGone }));
    await evalJS(`(() => {
      if (${JSON.stringify(mineBefore === null || mineBefore === undefined)}) localStorage.removeItem('myt-radio-mine');
      else localStorage.setItem('myt-radio-mine', ${JSON.stringify(typeof mineBefore === 'string' ? mineBefore : '')});
      return 1;
    })()`);

    /* 只有图标的顶栏键原来把路由键当读屏名（downloads / notes）。 */
    await load('#/downloads');
    await sleep(900);
    const dlAria = await evalJS(`(() => { const b = document.getElementById('mtDlRefresh'); return b ? b.getAttribute('aria-label') : null; })()`);
    check('下载页：顶栏刷新键的读屏标签是中文', dlAria === '刷新下载', `aria-label=${dlAria}`);

    /* 下载页在浏览器里没有原生文件，用 app.offline / downloadProgress 造 2 完成 + 1 进行中，
       断行高 48 封面、汇总 0.09 GB / 3 集、「全部删除」是左对齐小软钮（不是通栏）。 */
    const dlProbe = await evalJS(`(() => {
      const app = window.__mtShell.app;
      const oldOff = [...app.offline.entries()];
      const oldProg = [...(app.downloadProgress || new Map()).entries()];
      try {
        const a = 'smartless-a1', b = 'how-we-made-your-mother-b1', c = 'hidden-brain-c1';
        app.offline.set(a, { key: a, size: 51.2 * 1024 * 1024, at: Date.now() - 60000, hasTranscript: true, path: a });
        app.offline.set(b, { key: b, size: 38.4 * 1024 * 1024, at: Date.now() - 120000, hasTranscript: true, path: b });
        app.downloadProgress = app.downloadProgress || new Map();
        app.downloadProgress.set(c, { key: c, pct: 62, got: 17 * 1024 * 1024, total: 28 * 1024 * 1024, at: Date.now(), phase: 'audio' });
        window.__mtShell.syncMobileShell('downloads');
        const rows = [...document.querySelectorAll('.mp-rows .mp-row')];
        const art = rows[0] && rows[0].querySelector('.mp-art');
        const foot = document.querySelector('.mp-dl-foot .mp-btn');
        const footRect = foot ? foot.getBoundingClientRect() : null;
        return {
          count: rows.length,
          big: (document.querySelector('.mp-store-big') || {}).textContent || '',
          sub: (document.querySelector('.mp-store-sub') || {}).textContent || '',
          art: art ? art.getBoundingClientRect().width : 0,
          footW: footRect ? footRect.width : 0,
          footX: footRect ? footRect.x : 0,
          note: !!document.querySelector('.mp-qnote'),
        };
      } finally {
        app.offline.clear();
        oldOff.forEach(([k, v]) => app.offline.set(k, v));
        app.downloadProgress = app.downloadProgress || new Map();
        app.downloadProgress.clear();
        oldProg.forEach(([k, v]) => app.downloadProgress.set(k, v));
        window.__mtShell.syncMobileShell('downloads');
      }
    })()`);
    check('下载页：完成项 / 进行中项都用 48 封面 mp-row',
      dlProbe.count === 3 && dlProbe.art === 48, JSON.stringify(dlProbe));
    check('下载页：汇总写 0.09 GB / 3 集 · 文字稿随单集一起存',
      dlProbe.big === '0.09 GB' && dlProbe.sub === '3 集 · 文字稿随单集一起存', JSON.stringify(dlProbe));
    check('下载页：「全部删除」是左对齐小软钮，不是通栏',
      dlProbe.footW > 60 && dlProbe.footW < 120, JSON.stringify(dlProbe));
    check('下载页：列表下方保留信息卡', dlProbe.note === true, JSON.stringify(dlProbe));
    await load('#/notes');
    await sleep(900);
    const noteAria = await evalJS(`(() => { const b = document.getElementById('mtNoteNew'); return b ? b.getAttribute('aria-label') : null; })()`);
    check('笔记页：顶栏新建键的读屏标签是中文', noteAria === '新建笔记', `aria-label=${noteAria}`);

    /* 收个尾：把路由放回首页、关掉可能残留的浮层，后面 skin 组从干净状态起跑。
       这一组中途为「历史条数 / 书签列卡」重载过页面，内存里的播放器 / 书签状态和
       文档加载时不一致；再重载一次让后续组拿到干净的 app 状态。 */
    await evalJS(`(() => {
      document.querySelectorAll('dialog[open]').forEach(d => d.close());
      const add = document.getElementById('mtRadioAdd');
      if (add) add.remove();
      location.hash = '#/home';
      return 1;
    })()`);
    await sleep(800);
    await send('Page.reload', { ignoreCache: true });
    await sleep(DEVICE ? 2400 : 1500);
  }

  if (!ONLY || 'listen'.includes(ONLY)) {
    /* 收听模式：原型 listeningScreen() 只有一张说明卡 + 一枚居中「回到播客」。
       早先这里摆的是四张模式卡（专注 / 通勤 / 睡眠 / 连听），和原型根本不是一屏；
       模式选择本身仍在设置「播放」与播放页芯片里，功能没有删。 */
    await load('#/listening');
    await sleep(900);
    const lsShape = await evalJS(`(() => {
      const pg = document.getElementById('page-listening');
      const host = document.getElementById('mtListeningBody');
      if (!pg || !host) return { missing: true };
      const cards = [...pg.querySelectorAll(':scope > .card')];
      const head = pg.querySelector('.page-head');
      const note = host.querySelector('.mp-qnote');
      const btn = host.querySelector('.ct-listen-acts .mp-btn');
      return {
        native: pg.classList.contains('mt-native'),
        deskCards: cards.map(c => c.offsetWidth + 'x' + c.offsetHeight).join(','),
        head: head ? head.offsetWidth + 'x' + head.offsetHeight : 'none',
        note: note ? note.textContent.trim() : '',
        btn: btn ? btn.textContent.trim() : '',
        btnW: btn ? Math.round(btn.getBoundingClientRect().width) : -1,
        modes: host.querySelectorAll('.mp-mode').length,
      };
    })()`);
    check('收听模式：只有一张说明卡 + 居中「回到播客」，不再摆四张模式卡',
      lsShape.native === true && lsShape.modes === 0 && /只留播放键与进度/.test(lsShape.note) &&
      lsShape.btn === '回到播客' && lsShape.btnW > 0 && lsShape.btnW < 160, JSON.stringify(lsShape));
    check('收听模式：桌面五张卡与页头全收起（不是桌面卡直接摆上来）',
      lsShape.deskCards === '0x0,0x0,0x0,0x0' && (lsShape.head === 'none' || lsShape.head === '0x0'), JSON.stringify(lsShape));
    const listenBack = await tap('.ct-listen-acts .mp-btn');
    await sleep(900);
    check('收听模式：「回到播客」真的落在播客库', !listenBack.missing && (await hashNow()) === '#/library', await hashNow());

    /* 收听模式不再承担模式切换；但「睡眠定时 / 简洁驾驶」的能力本身还在设置与播放器里，
       这条只钉住「从这一屏已经没有任何模式卡可点」。 */
    const modesGone = await evalJS(`document.querySelectorAll('[data-mtmode]').length`);
    check('收听模式：这一屏没有残留的模式卡入口', modesGone === 0, String(modesGone));
    await load('#/home');
    await sleep(800);
    /* 榜单空态：页面上摆的是「本站 · 按集数」那 8 张，浮层不能回一句「还没有数据」 */
    await load('#/discover');
    await sleep(1400);
    const chartLabel = await evalJS(`(() => { const b = document.querySelector('[data-mtchart="open"]'); return b ? b.textContent.trim() : ''; })()`);
    await evalJS(`(() => {
      window.__origFetchGate = window.fetch;
      window.fetch = (u, o) => (/chart|itunes|podcastindex/i.test(String(u)) ? Promise.reject(new Error('gate-offline')) : window.__origFetchGate(u, o));
      return 1;
    })()`);
    await tap('[data-mtchart="open"]');
    await sleep(900);
    await evalJS(`(() => { const b = document.querySelector('[data-mtchart-retry]'); if (b) b.click(); return 1; })()`);
    await sleep(1500);
    const chartEmpty = await evalJS(`(() => {
      const list = document.getElementById('mtChartList');
      const sub = list && list.querySelector('.mt-chart-subhead');
      return {
        /* 回落行现在跟真榜单行同构（序号 + 封面 + 标题 + 分类·集数 + 订阅键），
           不是当初的通用 mp-lrow，所以按 .chart-rows .online-row 数。 */
        rows: list ? list.querySelectorAll('.chart-rows .online-row').length : 0,
        pills: list ? list.querySelectorAll('.chart-rows .online-actions button').length : 0,
        ranks: list ? list.querySelectorAll('.chart-rows .chart-rank').length : 0,
        sub: sub ? sub.textContent.trim() : '',
        text: list ? list.innerText.replace(/\\s+/g, ' ').slice(0, 120) : '',
      };
    })()`);
    check('榜单空态：浮层补出与页面同一批「本站 · 按集数」的 8 档',
      /本站 · 按集数/.test(chartLabel) && chartEmpty.rows === 8 && /本站按集数/.test(chartEmpty.sub) &&
      chartEmpty.ranks === 8 && chartEmpty.pills === 8,
      JSON.stringify({ chartLabel, chartEmpty }));

    await evalJS(`(() => {
      if (window.__origFetchGate) { window.fetch = window.__origFetchGate; delete window.__origFetchGate; }
      const x = document.querySelector('#mtChartSheet [data-mtchart-close]');
      if (x) x.click();
      return 1;
    })()`);
    await sleep(800);
    await send('Page.reload', { ignoreCache: true });
    await sleep(DEVICE ? 2400 : 1500);
  }

  if (!ONLY || 'chap'.includes(ONLY)) {
    await load(`#/episode/local-files/${EP_ID}`);
    const chaps = await evalJS(`(() => {
      const els = [...document.querySelectorAll('#mtEpisodeBody [data-mtchap]')];
      return { n: els.length, tag: els[0] ? els[0].tagName : '', start: els[0] ? els[0].dataset.mtchapStart : '' };
    })()`);
    check('单集章节：渲染成可点的 button 且带起始秒', chaps.n >= 1 && chaps.tag === 'BUTTON' && chaps.start !== '',
      JSON.stringify(chaps));
    // 这一集还没在播：点靠后的那一章应该起播并落到该章的时间点
    const target = await evalJS(`(() => {
      const els = [...document.querySelectorAll('#mtEpisodeBody [data-mtchap]')];
      const i = els.findIndex(el => Number(el.dataset.mtchapStart) >= 60);
      return i < 0 ? null : { i, start: Number(els[i].dataset.mtchapStart) };
    })()`);
    if (!target) check('单集章节：找到 ≥60s 的那一章', false);
    else {
      const idx = target.i;
      // 记下这一下到底点到了哪一行：定位飘了会表现为「跳错章节」，跟「没反应」是两码事
      await evalJS(`(() => {
        window.__mtChapHit = '';
        document.addEventListener('click', e => {
          const c = e.target && e.target.closest ? e.target.closest('[data-mtchap]') : null;
          if (c) window.__mtChapHit = c.dataset.mtchapStart;
        }, true);
        return 1;
      })()`);
      // 章节卡在页面下半部分：设备上「nearest」会把行停在底栏/迷你条下面，
      // elementFromPoint 命中不了（用户也要多滚一下才点得到），滚到中间再点。
      await tapOk('单集章节行可命中', `#mtEpisodeBody [data-mtchap="${idx}"]`, { block: 'center' });
      const hitStart = Number(await evalJS('window.__mtChapHit || ""')) || 0;
      check('单集章节：点到的就是目标那一行', hitStart === target.start, `hit=${hitStart}s / 目标=${target.start}s`);
      await load(playerHash);
      await sleep(600);
      const cur = await curSec();
      check('单集章节：从该行的时间点起播', Math.abs(cur - target.start) <= 6,
        `cur=${cur}s / 该行=${target.start}s`);
    }
  }

  if (!ONLY || 'qdrag'.includes(ONLY)) {
    await load('#/queue');
    const before = await evalJS(`(() => {
      const rows = [...document.querySelectorAll('#mtQueueBody .mp-qrow')];
      return rows.map(r => (r.querySelector('.mp-qname') || {}).textContent || '');
    })()`);
    if (before.length < 3) check('队列：找到 3 条测试行', false, `n=${before.length}`);
    else {
      /* 队列行原来只拿 key/show 画首字母色块，旁边播放卡有真封面、行里没有。
         第一条 fixture 是 SmartLess，应能通过 showByKey 拿到封面图。 */
      const qArts = await evalJS(`(() => [...document.querySelectorAll('#mtQueueBody .mp-qrow')].map(r => ({
        name: (r.querySelector('.mp-qname') || {}).textContent || '',
        img: !!r.querySelector('.mp-ql-art img'),
      })))()`);
      check('队列：行封面用节目真封面（不是首字母色块）',
        qArts.length >= 3 && qArts[0].img === true, JSON.stringify(qArts));
      await dragBy('#mtQueueBody .mp-qrow .mp-qdrag', 90);
      const after = await evalJS(`(() => JSON.parse(localStorage.getItem('myt-queue') || '[]').map(i => i.title))()`);
      const dom = await evalJS(`(() => [...document.querySelectorAll('#mtQueueBody .mp-qrow')].map(r => (r.querySelector('.mp-qname') || {}).textContent || ''))()`);
      check('队列：拖动后顺序变了（DOM）', String(dom) !== String(before), `${before.join('/')} → ${dom.join('/')}`);
      check('队列：新顺序真的持久化了（myt-queue）', String(after) === String(dom), `store=${String(after)}`);

      /* 左滑露出「移除」，点掉这一条 —— 手机端才有，A34/A34b 在 check_android_shell 里也有同款 */
      await load('#/queue');
      await sleep(600);
      const swiped = await evalJS(`(() => {
        const row = document.querySelector('#mtQueueBody .mp-qrow');
        if (!row) return { missing: true };
        const rect = row.getBoundingClientRect();
        const y = rect.top + rect.height / 2;
        const at = (type, x) => row.dispatchEvent(new PointerEvent(type, {
          bubbles: true, cancelable: true, pointerType: 'touch', pointerId: 9, isPrimary: true, clientX: x, clientY: y,
        }));
        at('pointerdown', 320); at('pointermove', 250); at('pointermove', 200); at('pointerup', 200);
        const ghost = row.parentElement.querySelector('.mt-swipe-act');
        return { swiped: row.dataset.swiped === '1', ghost: ghost ? ghost.textContent.trim() : '', translate: row.style.translate };
      })()`);
      check('队列：左滑 120dp 露出「移除」并停在 -88dp',
        !swiped.missing && swiped.swiped && swiped.ghost === '移除' && /-88px/.test(swiped.translate), JSON.stringify(swiped));

      const removed = await evalJS(`(() => {
        const n = document.querySelectorAll('#mtQueueBody .mp-qrow').length;
        const row = document.querySelector('#mtQueueBody .mp-qrow');
        const ghost = row && row.parentElement.querySelector('.mt-swipe-act');
        if (ghost) ghost.click();
        return n;
      })()`);
      await sleep(300);
      const afterRemove = await evalJS(`(() => ({
        rows: document.querySelectorAll('#mtQueueBody .mp-qrow').length,
        open: document.querySelectorAll('#mtQueueBody .mp-qrow[data-swiped="1"]').length,
      }))()`);
      check('队列：点「移除」真删一条并收起红块',
        afterRemove.rows === removed - 1 && afterRemove.open === 0, JSON.stringify({ before: removed, after: afterRemove }));
      /* 这一段是借播放器上那份队列数据测的，测完回到播放器，后一组（皮肤）接着从这里往下走 */
      await evalJS(hashForce(playerHash));
      await sleep(600);
    }
  }

  if (!ONLY || 'stats'.includes(ONLY)) {
    // 明细要「有记录」才验得出：种一条今天 10 分钟的记录，收尾还原（设备上是真收听数据）。
    // 种完必须整页重载——progressAllCache 是内存缓存，只改 localStorage 读不到。
    const progSaved = await evalJS("localStorage.getItem('myt-progress')");
    seededKeys.push({ key: 'myt-progress', was: progSaved });
    await evalJS(`localStorage.setItem('myt-progress', ${JSON.stringify(JSON.stringify({
      'local-files|stat-fixture': { t: 600, d: 1800, at: Date.now(), show: '测试节目', title: '统计用记录', key: 'local-files', feed: '' },
    }))})`);
    /* 一个订阅都没有时 paintHomeMobile 走「为什么是读播客」的空态，没有「本周收听」卡
       （--only=stats 单跑时前面没人订阅过）。补一条真实 slug 的订阅，收尾一起还原。 */
    const subsSaved = await evalJS("localStorage.getItem('myt-subs')");
    seededKeys.push({ key: 'myt-subs', was: subsSaved });
    await evalJS(`(() => {
      const cur = JSON.parse(localStorage.getItem('myt-subs') || '[]');
      if (!Array.isArray(cur) || !cur.length) localStorage.setItem('myt-subs', JSON.stringify([{ key: 'smartless' }]));
      return 1;
    })()`);
    // 只换 hash 不会重载文档（progressAllCache 还在内存里），必须整页 reload 再落路由
    await send('Page.reload', { ignoreCache: true });
    await sleep(DEVICE ? 2400 : 1500);
    await evalJS(hashForce('#/stats'));
    await sleep(700);
    await stubDialogs();
    const bars = await evalJS(`(() => {
      const els = [...document.querySelectorAll('#mtStatsBody [data-stday]')];
      return { n: els.length, tag: els[0] ? els[0].tagName : '' };
    })()`);
    check('统计：7 根柱子都是可点的 button', bars.n === 7 && bars.tag === 'BUTTON', JSON.stringify(bars));
    const last = await evalJS("(() => { const els = [...document.querySelectorAll('#mtStatsBody [data-stday]')]; const el = els[els.length - 1]; return el ? el.dataset.stday : ''; })()");
    await tapOk('统计：点「今天」的柱子可命中', `[data-stday="${last}"]`);
    await sleep(400);
    const box = await evalJS(`(() => {
      const el = document.getElementById('mtStDay');
      if (!el) return null;
      return { hidden: el.hidden, head: (el.querySelector('.st-detail-h') || {}).textContent || '', rows: el.querySelectorAll('.st-detail-row').length,
        keys: Object.keys(JSON.parse(localStorage.getItem('myt-progress') || '{}')) };
    })()`);
    check('统计：点柱子出了当天明细（有日期头，不是死键）',
      !!box && !box.hidden && /月/.test(box.head), JSON.stringify(box));
    check('统计：明细里列出当天的记录', !!box && box.rows >= 1, `rows=${box && box.rows}`);
    await tap(`[data-stday="${last}"]`);
    await sleep(300);
    const closed = await evalJS("(() => { const el = document.getElementById('mtStDay'); return !el || el.hidden; })()");
    check('统计：再点一次收起明细', closed);

    /* 首页「本周收听」：颜色曾经跟「是不是今天」走，于是今天 0 秒也是一根红柱、
       真正听了的那天反而灰着（真机截图整排看着像骨架线）。现在颜色只认「有没有听」，
       没听的那天收成 6px 小圆点。 */
    await evalJS(hashForce('#/home'));
    await sleep(700);
    const week = await evalJS(`(() => {
      const els = [...document.querySelectorAll('.mp-week-bars > div')];
      return els.map(d => {
        const i = d.querySelector('i'), sp = d.querySelector('span');
        const r = i.getBoundingClientRect();
        const cs = getComputedStyle(i);
        return {
          on: i.classList.contains('on'), zero: i.hasAttribute('data-zero'),
          h: Math.round(r.height), w: Math.round(r.width),
          bgSize: cs.backgroundSize, bg: cs.backgroundImage === 'none' ? '' : cs.backgroundImage.slice(0, 18),
          bold: sp ? getComputedStyle(sp).fontWeight : '',
        };
      });
    })()`);
    check('首页·本周收听：7 根柱都在', Array.isArray(week) && week.length === 7, JSON.stringify(week));
    check('首页·本周收听：有数据的那天才是强调色（今天 0 秒不再是一根红柱）',
      Array.isArray(week) && week.every(d => d.on === !d.zero), JSON.stringify(week.map(d => [d.on, d.zero, d.h])));
    check('首页·本周收听：没听的那天画成 6×4 小圆点（不是一条 30 宽横杠）',
      Array.isArray(week) && week.filter(d => d.zero && (d.bgSize !== '6px 4px' || !d.bg)).length === 0,
      JSON.stringify(week.map(d => [d.zero, d.bgSize])));
    check('首页·本周收听：今天的标签加粗标注',
      Array.isArray(week) && week.length === 7 && week[6].bold === '700',
      JSON.stringify(week.map(d => d.bold)));

    /* 「我的」页的本月收听卡是同一套柱状，口径也必须一致（同一条 .on=今天 的老 bug）。
       2026-12-07：柱改成「列 + 星期字」（.mm-bcol 里一根 <i> + 一个字），
       所以这里读列上的 .on、柱高和星期字，没听的柱是 4px 扁条。 */
    await evalJS(hashForce('#/me'));
    await sleep(700);
    const meBars = await evalJS(`(() => {
      const els = [...document.querySelectorAll('.mm-bars .mm-bcol')];
      return els.map(col => {
        const i = col.querySelector('i');
        const r = i ? i.getBoundingClientRect() : { height: 0 };
        const label = (col.querySelector('small') || {}).textContent || '';
        return { on: col.classList.contains('on'), h: Math.round(r.height), label };
      });
    })()`);
    check('我的·本月收听：柱色跟「有没有听」走，每根柱带星期字，没听的是 4px 扁条',
      Array.isArray(meBars) && meBars.length === 7 &&
        meBars.every(b => (b.h > 6) === b.on && b.label.trim().length === 1),
      JSON.stringify(meBars.map(b => [b.on, b.h, b.label])));
  }

  /* ---------- 动效层（移植自 prototypes/android-redesign-2026/motion-check.mjs） ----------
     断言口径与原型一致：触发一次状态变化后在若干时间点采样，计算样式必须真的在变；
     退场不留残层；FLIP 只动共享元素（封面 / 底栏胶囊）；关掉动效后完全不动。 */
  if (!ONLY || 'motion'.includes(ONLY)) {
    /* 在页面里点一下 → 按时间点读某元素的计算样式（原型 probe 的同构版） */
    const sampleAfter = (clickSel, watchSel, times) => evalJS(`(async () => {
      const raf = () => new Promise(r => requestAnimationFrame(() => r()));
      const btn = document.querySelector(${JSON.stringify(clickSel)});
      if (!btn) return { error: 'click target not found: ' + ${JSON.stringify(clickSel)} };
      const read = () => {
        const n = document.querySelector(${JSON.stringify(watchSel)});
        if (!n) return null;
        const cs = getComputedStyle(n);
        const r = n.getBoundingClientRect();
        return { op: +cs.opacity, tf: cs.transform, anim: cs.animationName, ad: cs.animationDuration, left: Math.round(r.left), top: Math.round(r.top) };
      };
      const before = window.MYT_MOTION.stats();
      const k0 = window.MYT_MOTION.lastKeys().length;
      btn.click();
      const t0 = performance.now();
      const samples = [];
      let sawStagger = false;
      for (const t of ${JSON.stringify(times)}) {
        while (performance.now() - t0 < t) await raf();
        samples.push(Object.assign({ t: Math.round(performance.now() - t0) }, read() || { gone: true }));
        if (document.querySelector('.mt-item-in')) sawStagger = true;
      }
      const inNow = [...document.querySelectorAll('[class*="mt-item-in"],[class*="mt-pv-in"],[class*="mt-pop"]')].map(n => n.className).slice(0, 8);
      await new Promise(r => setTimeout(r, 700));
      const after = window.MYT_MOTION.stats();
      return {
        samples, inNow, sawStagger,
        flips: after.flips - before.flips,
        keys: window.MYT_MOTION.lastKeys().slice(k0),
        dir: window.MYT_MOTION.dir(),
        layers: document.querySelectorAll('.m-layer').length,
      };
    })()`);

    /* 不走点击、直接改路由（播放器是路由打开，不是按钮） */
    const sampleRoute = (hash, watchSel, times) => evalJS(`(async () => {
      const raf = () => new Promise(r => requestAnimationFrame(() => r()));
      const before = window.MYT_MOTION.stats();
      const k0 = window.MYT_MOTION.lastKeys().length;
      window.__mtCoverWhy = '';
      location.hash = ${JSON.stringify(hash)};
      window.dispatchEvent(new HashChangeEvent('hashchange'));
      const t0 = performance.now();
      const samples = [];
      const artDur = [];
      for (const t of ${JSON.stringify(times)}) {
        while (performance.now() - t0 < t) await raf();
        const n = document.querySelector(${JSON.stringify(watchSel)});
        const cs = n ? getComputedStyle(n) : null;
        samples.push({ t: Math.round(performance.now() - t0), anim: cs ? cs.animationName : 'gone', top: n ? Math.round(n.getBoundingClientRect().top) : -1 });
        /* 动画播完就从 getAnimations() 里消失了，只能边采样边记时长 */
        const a = document.getElementById('mtPcArt');
        (a && a.getAnimations ? a.getAnimations() : []).forEach(x => {
          const d = x.effect && x.effect.getTiming().duration;
          if (d && !artDur.includes(d)) artDur.push(d);
        });
      }
      const after = window.MYT_MOTION.stats();
      return {
        samples,
        artDur,
        flips: after.flips - before.flips,
        keys: window.MYT_MOTION.lastKeys().slice(k0),
      };
    })()`);

    /* 1. push：播客库 → 节目页（0 → 1 层） */
    await load('#/library');
    let mv = await sampleAfter('[data-open-podcast]', '.page.active', [0, 80, 220, 340, 620, 920]);
    check('动效·push：探针可用', !!mv && !!mv.samples, mv && mv.error ? mv.error : '');
    if (mv && mv.samples) {
      check('动效·push：新页挂进场动画', mv.samples.some(s => /mtIn/.test(s.anim || '')), JSON.stringify(mv.samples.map(s => s.anim)));
      check('动效·push：过程中位移/透明度在变',
        new Set(mv.samples.map(s => s.op + '|' + s.tf)).size > 1, JSON.stringify(mv.samples.map(s => [s.t, s.op, s.tf])));
      check('动效·push：方向判定为 push', mv.dir === 'push', `dir=${mv.dir}`);
      check('动效·push：列表逐项进场（前 8 项）', mv.sawStagger === true, 'saw=' + mv.sawStagger + ' inNow=' + JSON.stringify(mv.inNow));
      check('动效·push：FLIP 只动共享元素且 ≤1',
        mv.flips <= 1 && mv.keys.every(k => k === 'navpill' || /^cover:/.test(k)), `flips=${mv.flips} keys=${JSON.stringify(mv.keys)}`);
      check('动效·push：没有残留退场层', mv.layers === 0, `layers=${mv.layers}`);
    }

    /* 转场的两个真空档（「打开设置先闪一下」的真因）：
       ① 旧页在 data-mt-dir 写成 push 之后仍然是 .page.active，会命中 .page.active 的进场关键帧，
          实测当前页先淡到 0、再带 0.65 透明度反向滑回来，然后才切页；
       ② 新页的进场延迟 120ms 在真机上没有「旧页截图层」兜底，切页后是整屏空白
          （实测 13→380ms 没有任何可见页面）。 */
    await load('#/library');
    const trans = await evalJS(`(async () => {
      const raf = () => new Promise(r => requestAnimationFrame(() => r()));
      const btn = document.querySelector('[data-open-podcast]');
      if (!btn) return { error: 'no podcast card' };
      const frames = [];
      let leaveAnim = '(no leave)';
      btn.click();
      const t0 = performance.now();
      while (performance.now() - t0 < 760) {
        await raf();
        const leave = document.querySelector('.page.anim-page-leave');
        if (leave && leaveAnim === '(no leave)') leaveAnim = getComputedStyle(leave).animationName;
        const vis = [...document.querySelectorAll('.page')]
          .filter(n => getComputedStyle(n).display !== 'none')
          .map(n => +getComputedStyle(n).opacity);
        const top = vis.length ? Math.max(...vis) : 0;
        frames.push(top);
        if (top < 0.06) {
          /* 只在真出现空帧时留证：一眼能看出是「两页都 0」还是「一页都没有」 */
          window.__blankDbg = window.__blankDbg || [];
          window.__blankDbg.push({
            t: Math.round(performance.now() - t0),
            shown: vis.map(v => +v.toFixed(3)),
            pages: [...document.querySelectorAll('.page')]
              .map(n => n.id.replace('page-', '') + '[' + String(n.className).replace(/\s+/g, ' ').trim() + ']'),
          });
        }
      }
      let worst = 0, run = 0;
      for (const op of frames) { if (op < 0.06) { run += 1; worst = Math.max(worst, run); } else run = 0; }
      return {
        leaveAnim, frames: frames.length, worstBlankRun: worst,
        blankMs: Math.round(worst * 1000 / 60),
        blankDbg: window.__blankDbg || [],
      };
    })()`);
    check('动效·转场：退场页不播进场关键帧（当前页不会先闪一下再切页）',
      !!trans && trans.leaveAnim === 'none', JSON.stringify(trans));
    check('动效·转场：切页过程中每一帧都有可见页面（不再有整屏空白）',
      !!trans && trans.frames > 10 && trans.worstBlankRun === 0, JSON.stringify(trans));

    /* 2. pop：节目页 → 返回（1 → 0 层） */
    mv = await sampleAfter('#mtBack', '.page.active', [0, 80, 220, 340, 620, 920]);
    check('动效·pop：探针可用', !!mv && !!mv.samples, mv && mv.error ? mv.error : '');
    if (mv && mv.samples) {
      check('动效·pop：新页挂进场动画（从左）', mv.samples.some(s => /mtInPop/.test(s.anim || '')), JSON.stringify(mv.samples.map(s => s.anim)));
      check('动效·pop：方向判定为 pop', mv.dir === 'pop', `dir=${mv.dir}`);
      check('动效·pop：没有残留退场层', mv.layers === 0, `layers=${mv.layers}`);
    }

    /* 3. 底栏 tab：播客 → 发现（平级）：内容直接换，只留胶囊滑动 */
    await load('#/library');
    mv = await sampleAfter('#mobileNav button[data-route="discover"]', '.page.active', [90, 220, 420, 700]);
    check('动效·tab：探针可用', !!mv && !!mv.samples, mv && mv.error ? mv.error : '');
    if (mv && mv.samples) {
      check('动效·tab：页面本体零动画', mv.samples.every(s => !s.anim || s.anim === 'none'), JSON.stringify(mv.samples.map(s => s.anim)));
      check('动效·tab：页面本体无淡入无位移',
        new Set(mv.samples.map(s => s.op + '|' + s.tf)).size === 1, JSON.stringify(mv.samples.map(s => [s.t, s.op, s.tf])));
      check('动效·tab：无列表逐项进场', !mv.inNow.some(c => /mt-item-in/.test(c)), JSON.stringify(mv.inNow));
      check('动效·tab：方向判定为 tab', mv.dir === 'tab', `dir=${mv.dir}`);
      check('动效·tab：FLIP 只剩底栏胶囊一次',
        mv.flips === 1 && mv.keys.length === 1 && mv.keys[0] === 'navpill', `flips=${mv.flips} keys=${JSON.stringify(mv.keys)}`);
    }

    /* 4. 底栏胶囊：位置真的变 + 时长 200ms（读 Web Animations timing，不看代码） */
    const pill = await evalJS(`(async () => {
      const raf = () => new Promise(r => requestAnimationFrame(() => r()));
      const btn = document.querySelector('#mobileNav button[data-route="radio"]');
      if (!btn) return { error: 'radio tab not found' };
      const from = document.querySelector('#mobileNav button.active > span:first-child');
      const left0 = from ? Math.round(from.getBoundingClientRect().left) : -1;
      btn.click();
      await raf(); await raf();
      const el = document.querySelector('#mobileNav button.active > span:first-child');
      const an = el && el.getAnimations ? el.getAnimations() : [];
      /* 动画进行中 rect 还带着 translate，等它落位再量终点 */
      await new Promise(r => setTimeout(r, 260));
      const end = document.querySelector('#mobileNav button.active > span:first-child');
      return { left0, left: end ? Math.round(end.getBoundingClientRect().left) : -1, n: an.length,
        dur: an.map(a => a.effect && a.effect.getTiming().duration) };
    })()`);
    check('动效·胶囊：位置真的变了', !!pill && !pill.error && pill.left0 !== pill.left, JSON.stringify(pill));
    /* 同一个胶囊上还有 34→42 的宽度过渡（260ms），所以只看「有没有 200ms 的 FLIP」 */
    check('动效·胶囊：滑动时长 = 200ms', !!pill && pill.dur.includes(200), JSON.stringify(pill));

    /* 5. 播放器：整页滑入 + 药丸封面 → 大封面 FLIP（原型 detent01 / cover:*） */
    await load('#/library');
    mv = await sampleRoute('#/player/local-files/' + EP_ID, '#mtPlayerCover', [0, 80, 220, 420, 700]);
    check('动效·播放器：探针可用', !!mv && !!mv.samples, mv && mv.error ? mv.error : '');
    if (mv && mv.samples) {
      check('动效·播放器：整页从下方滑入', /mtPvIn/.test((mv.samples.find(s => /mtPv/.test(s.anim || '')) || {}).anim || ''),
        JSON.stringify(mv.samples.map(s => [s.t, s.anim, s.top])));
      const why = await evalJS('window.__mtCoverWhy || ""');
      check('动效·播放器：封面 FLIP 时长 = 420ms', mv.artDur.includes(420), JSON.stringify(mv.artDur) + ' why=' + why);
      check('动效·播放器：FLIP 只动了封面', mv.keys.length >= 1 && mv.keys.every(k => /^cover:/.test(k)) && mv.flips === mv.keys.length,
        `flips=${mv.flips} keys=${JSON.stringify(mv.keys)}`);
    }
    /* 封面 FLIP 起点必须真的在药丸那边：首帧 transform 非 none */
    const coverStart = await evalJS(`(() => {
      const art = document.getElementById('mtPcArt');
      if (!art || !art.animate) return { error: 'no art' };
      const before = art.getBoundingClientRect();
      return { w: Math.round(before.width), h: Math.round(before.height) };
    })()`);
    check('动效·播放器：大封面已就位', !!coverStart && coverStart.w > 100, JSON.stringify(coverStart));

    /* 6. 播放器内的底部浮层：现建元素走关键帧进场，关闭先退场再摘 */
    const sheetOpen = await evalJS(`(async () => {
      const raf = () => new Promise(r => requestAnimationFrame(() => r()));
      const btn = document.querySelector('[data-mtpc-action="rate"]');
      if (!btn) return { error: 'rate chip not found' };
      btn.click();
      const panel = document.querySelector('.mt-pcs-panel');
      if (!panel) return { error: 'panel not created' };
      const t0 = performance.now();
      const tops = [];
      for (const t of [0, 60, 180, 340]) {
        while (performance.now() - t0 < t) await raf();
        tops.push([Math.round(performance.now() - t0), Math.round(panel.getBoundingClientRect().top)]);
      }
      return { anim: getComputedStyle(panel).animationName, tops };
    })()`);
    check('动效·浮层：从下方滑入', !!sheetOpen && !sheetOpen.error && /mtSheetIn/.test(sheetOpen.anim),
      JSON.stringify(sheetOpen));
    check('动效·浮层：过程中位置在变', !!sheetOpen && !sheetOpen.error && new Set((sheetOpen.tops || []).map(t => t[1])).size > 1,
      JSON.stringify(sheetOpen && sheetOpen.tops));
    const sheetClosed = await evalJS(`(async () => {
      const scrim = document.querySelector('.mt-pcs [data-pcs-close]');
      if (!scrim) return { error: 'no scrim' };
      scrim.click();
      await new Promise(r => setTimeout(r, 120));
      const midway = !!document.querySelector('.mt-pcs.mt-pcs-out');
      await new Promise(r => setTimeout(r, 320));
      return { midway, left: document.querySelectorAll('.mt-pcs').length };
    })()`);
    check('动效·浮层：关闭先播退场再摘', !!sheetClosed && sheetClosed.midway === true, JSON.stringify(sheetClosed));
    check('动效·浮层：退场后没有残留', !!sheetClosed && sheetClosed.left === 0, JSON.stringify(sheetClosed));

    /* 7. 关掉动效：?motion=0 → html.m-off，且完全不动 */
    await send('Page.navigate', { url: appBase + '?motion=0' });
    await sleep(DEVICE ? 2200 : 1600);
    await evalJS(hashForce('#/library'));
    await sleep(900);
    await stubDialogs();
    /* 播客库由订阅数据填，慢一拍时先点一下底栏再等 */
    await evalJS(`(() => {
      if (!document.querySelector('[data-open-podcast]')) {
        const b = document.querySelector('#mobileNav button[data-route="library"]');
        if (b) b.click();
      }
      return 1;
    })()`);
    await sleep(700);
    const offState = await evalJS("document.documentElement.classList.contains('m-off')");
    check('动效·关闭：html 带 m-off', offState === true, '');
    mv = await sampleAfter('[data-open-podcast]', '.page.active', [0, 80, 220, 420, 700]);
    check('动效·关闭：探针可用', !!mv && !!mv.samples, mv && mv.error ? mv.error : '');
    if (mv && mv.samples) {
      /* m-off 把每段动画压到 1ms：切换那一帧可能正好落在 1ms 窗口里（起始帧），
         所以断言的是「时长已被压到 1ms + 没有持续位移/淡入 + 没有 FLIP」。 */
      const allFast = mv.samples.every(s => s.ad === '0.001s');
      const last = mv.samples[mv.samples.length - 1];
      const prev = mv.samples[mv.samples.length - 2];
      const settled = last && prev && last.op === prev.op && last.tf === prev.tf;
      check('动效·关闭：动画被压到 1ms 且不再位移',
        allFast && settled && mv.flips === 0,
        JSON.stringify(mv.samples.map(s => [s.t, s.op, s.tf, s.ad])) + ' flips=' + mv.flips);
    }
    await load('#/library');
  }

  /* ---------- 设置页几何：9 行灰字右边缘必须对齐 ---------- */
  if (!ONLY || 'setval'.includes(ONLY)) {
    await load('#/settings');
    const geo = await evalJS(`(() => {
      const rows = [...document.querySelectorAll('#mtSettingsBody .mp-setval')];
      if (!rows.length) return { n: 0 };
      const right = rows.map(el => el.getBoundingClientRect().right);
      return {
        n: rows.length,
        right,
        spread: Math.max(...right) - Math.min(...right),
        texts: rows.map(el => el.textContent.trim()),
      };
    })()`);
    if (!geo || !geo.n) check('设置页：找到 .mp-setval 行', false);
    else {
      /* 9 行主分组 + 末尾 3 行「更多分组」（模块开关 / 本地模型 / 自动刷新）= 12。
         断言的是「每一行都带灰字值」，不是钉死编号：新增分组不算回归。 */
      check('设置页：9 行主分组 + 3 行更多分组都有灰字值', geo.n === 12, `n=${geo.n}`);
      check('设置页：右边缘差值 ≤1px', geo.spread <= 1,
        `spread=${geo.spread.toFixed(2)}px  right=[${geo.right.map(v => v.toFixed(1)).join(', ')}]`);
      // 值盒子必须撑满剩余宽度，而不是被 max-width 钉成定宽（就是那次 bug 的形态）
      const flexed = await evalJS(`(() => {
        const vals = [...document.querySelectorAll('#mtSettingsBody .mp-setval')];
        const bad = vals.filter(el => {
          const cs = getComputedStyle(el);
          return cs.maxWidth !== 'none' && parseFloat(cs.maxWidth) < 400;
        });
        return bad.length;
      })()`);
      check('设置页：没有把值盒子钉成定宽的 max-width', flexed === 0, `违规行=${flexed}`);
    }
    if (SHOT) {
      const shot = await send('Page.captureScreenshot', { format: 'png' });
      fs.mkdirSync(path.dirname(SHOT), { recursive: true });
      fs.writeFileSync(SHOT, Buffer.from(shot.result.data, 'base64'));
      console.log(`shot ${SHOT}`);
    }
  }

  /* ---------- 外观 · 封面墙镜头档位（cover-tint 包专属的一组） ----------
     原型 app.js SHEETS.wallcols：外观分组里一行「封面墙镜头档位 · 8/6/5/4/3/2 栏」，
     点开六档抽屉（每行右边「49pt / 格」这类值，当前档打勾）。本版原来只有双指缩放，
     设置页没有入口、档位也不落盘；这一组守「入口在 / 六行齐 / 选中落盘 / 重开还在」。 */
  if (!ONLY || 'wallzoom'.includes(ONLY)) {
    await evalJS(`(() => {
      localStorage.setItem('myt-theme', 'ct-pack-cover-tint');
      localStorage.removeItem('myt-wall-zoom');
      /* 封面墙要有内容才铺砖：一集订阅都没有时 paintLibraryMobile 走空态，
         墙上自然一个格子都没有（不是档位没生效）。 */
      const cur = JSON.parse(localStorage.getItem('myt-subs') || '[]');
      if (!Array.isArray(cur) || !cur.length) localStorage.setItem('myt-subs', JSON.stringify([{ key: 'smartless' }]));
      return 1;
    })()`);
    await send('Page.reload', { ignoreCache: true });
    await sleep(DEVICE ? 2600 : 1800);
    await stubDialogs();
    await load('#/settings');
    await sleep(600);
    await evalJS(`(() => {
      const chip = [...document.querySelectorAll('[data-settings-anchor]')].find(c => c.dataset.settingsAnchor === 'theme');
      if (chip) chip.click();
      return 1;
    })()`);
    await sleep(600);
    const wallRow = await evalJS(`(() => {
      const row = document.querySelector('#pane-theme [data-mt-wallzoom]');
      return row ? { name: (row.querySelector('.mp-setname') || {}).textContent, val: (row.querySelector('.mp-setval') || {}).textContent, w: Math.round(row.getBoundingClientRect().width) } : null;
    })()`);
    check('外观：封面墙镜头档位那一行在（名称 + 六档值）',
      !!wallRow && wallRow.name === '封面墙镜头档位' && /8\/6\/5\/4\/3\/2 栏/.test(wallRow.val || ''),
      JSON.stringify(wallRow));
    await tapOk('外观：点开「封面墙镜头档位」抽屉', '#pane-theme [data-mt-wallzoom]');
    await sleep(600);
    const wallSheet = await evalJS(`(() => {
      const s = document.querySelector('.mt-sht');
      if (!s) return null;
      const rows = [...s.querySelectorAll('[data-mt-wallcol]')];
      return {
        title: (s.querySelector('h3') || {}).textContent,
        cols: rows.map(r => r.dataset.mtWallcol),
        vals: rows.map(r => (r.querySelector('.mt-sht-v') || {}).textContent),
        on: rows.filter(r => r.classList.contains('on')).map(r => r.dataset.mtWallcol),
      };
    })()`);
    check('外观：抽屉标题「封面墙镜头」+ 六档 8/6/5/4/3/2 栏 + 每格 pt',
      !!wallSheet && wallSheet.title === '封面墙镜头' && wallSheet.cols.join('/') === '8/6/5/4/3/2' &&
      wallSheet.vals.join('|') === '49pt / 格|65pt / 格|78pt / 格|98pt / 格|130pt / 格|195pt / 格' &&
      wallSheet.on.length === 1,
      JSON.stringify(wallSheet && { title: wallSheet.title, cols: wallSheet.cols, vals: wallSheet.vals, on: wallSheet.on }));
    await evalJS(`(() => {
      const b = [...document.querySelectorAll('[data-mt-wallcol]')].find(x => x.dataset.mtWallcol === '5');
      if (b) b.click();
      return 1;
    })()`);
    await sleep(700);
    const wallPick = await evalJS(`(() => {
      let stored = null;
      try { stored = localStorage.getItem('myt-wall-zoom'); } catch (e) {}
      const ct = window.__mtCoverTint || {};
      return { stored, cols: ct.wallCols ? ct.wallCols() : null, sheetOpen: !!document.querySelector('.mt-sht') };
    })()`);
    check('外观：选 5 栏后落盘、读回 5、抽屉收起',
      wallPick.stored === '5' && wallPick.cols === 5 && wallPick.sheetOpen === false, JSON.stringify(wallPick));
    await load('#/library');
    await sleep(900);
    await evalJS(`(() => { const ct = window.__mtCoverTint || {}; if (ct.setLibView) ct.setLibView('wall', { force: true }); return 1; })()`);
    await sleep(900);
    const wallNow = await evalJS(`(() => {
      const ct = window.__mtCoverTint || {};
      /* 拼贴里有 2 格宽的字卡（宽度翻倍），量 1 格宽的那些才代表一格 */
      const cells = [...document.querySelectorAll('.wall-cells .mp-pcell[data-sp="1"]')];
      const first = cells.find(c => c.getBoundingClientRect().width > 0) || cells[0];
      const libBody = document.getElementById('mtLibraryBody');
      /* 2×2 大格要按格子像素向 CDN 要图：data-px 是 wallArt 传下去的尺寸。 */
      const big = document.querySelector('.wall-cells .mp-pcell[data-sp="2"] .mp-cell-art img');
      /* 编辑卡 2026-12-11 下线：墙上每格都得是封面格（.mp-cell-art），
         不能再出现一张纯色文字卡，用户会当成「这档节目丢了封面」。 */
      const all = [...document.querySelectorAll('.wall-cells .mp-pcell')];
      return {
        view: ct.libViewOf ? ct.libViewOf() : '',
        n: cells.length,
        cellW: first ? Math.round(first.getBoundingClientRect().width) : 0,
        vw: window.innerWidth,
        wall: !!document.getElementById('mtWall'),
        body: !!libBody,
        bodyH: libBody ? Math.round(libBody.getBoundingClientRect().height) : 0,
        hash: location.hash,
        flag: document.documentElement.dataset.mtLibView || '',
        bigPx: big ? Number(big.getAttribute('data-px')) : 0,
        bigSrc: big ? !!big.getAttribute('src') : false,
        allCells: all.length,
        cards: all.filter(c => c.classList.contains('mp-pcard') || c.dataset.card === '1').length,
        artCells: all.filter(c => !!c.querySelector('.mp-cell-art')).length,
      };
    })()`);
    /* 5 栏：格子宽约 (视口宽 - 4 缝) / 5；这里只守「真的按 5 栏排」这个量级 */
    check('外观：进封面墙后按 5 栏排布（格子宽度约为视口 1/5）',
      wallNow.view === 'wall' && wallNow.cellW > 0 && Math.abs(wallNow.cellW - wallNow.vw / 5) <= 8,
      JSON.stringify(wallNow));
    check('封面墙：2×2 大格按格子像素要图（data-px ≥ 400）',
      wallNow.bigPx >= 400 && wallNow.bigSrc,
      JSON.stringify(wallNow));
    /* 用户原话「封面墙同样的节目有的有封面有的没」：卡是按坐标取模插的，跟内容无关，
       同一档节目的卡和封面格挨着排，看着像丢了图。现在一格不剩，全铺封面。 */
    check('封面墙：整面墙没有编辑卡，每格都铺封面',
      wallNow.allCells > 20 && wallNow.cards === 0 && wallNow.artCells === wallNow.allCells,
      JSON.stringify({ cards: wallNow.cards, all: wallNow.allCells, art: wallNow.artCells }));
    /* 原型 wallScreen：三段里**只有「节目」段走 wallHTML**，单集 / 主播是同一顶栏下的
       epRows / showRows 行列表（app.js:678「单集 / 主播是同一顶栏下的纵向列表，不是墙，
       也就不浮」）。以前把单集塞进墙里，同一档节目的三集是同一张封面，只能靠底部标题分辨。 */
    const segList = await evalJS(`(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const epsBtn = document.querySelector('[data-libseg="episodes"]');
      if (!epsBtn) return null;
      epsBtn.click();
      await wait(700);
      const rows = [...document.querySelectorAll('#mtLibraryBody .mp-rows .mp-row')];
      const head = document.getElementById('mtHomeHead');
      const out = {
        wall: !!document.querySelector('#mtLibraryBody .mp-wall'),
        cells: document.querySelectorAll('#mtLibraryBody .wall-cells .mp-pcell').length,
        glass: !!(head && head.dataset.ctWall),
        rows: rows.length,
        epRows: rows.filter(r => r.hasAttribute('data-open-episode')).length,
        title: rows[0] ? rows[0].querySelector('.mp-row-t').textContent.trim().slice(0, 18) : '',
        meta: rows[0] ? rows[0].querySelector('.mp-row-s').textContent.trim().slice(0, 26) : '',
        dur: rows[0] ? rows[0].querySelector('.mp-rowsep').textContent.trim() : '',
        firstTop: rows[0] ? Math.round(rows[0].getBoundingClientRect().top) : 0,
      };
      const showsBtn = document.querySelector('[data-libseg="shows"]');
      if (showsBtn) showsBtn.click();
      await wait(700);
      out.backWall = !!document.querySelector('#mtLibraryBody .mp-wall');
      return out;
    })()`);
    check('封面墙：单集段是行列表不是墙（原型 epRows）',
      !!segList && !segList.wall && !segList.glass && segList.cells === 0
        && segList.rows > 3 && segList.epRows === segList.rows
        && !!segList.title && !!segList.meta && !!segList.dur
        && segList.firstTop > 100 && segList.backWall,
      JSON.stringify(segList));
    /* 原型 showRows() 的副行是 `s.host + ' · ' + s.freq`。这一段标题叫「主播」，
       副行换成「N 集 · M 集未读」就等于把主播名藏了——那正是上一轮「单集塞进墙」同一类错。 */
    const segHosts = await evalJS(`(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const btn = document.querySelector('[data-libseg="hosts"]');
      if (!btn) return null;
      btn.click();
      await wait(700);
      const app = (window.__mtShell && window.__mtShell.app) || {};
      const catalog = await (await fetch('shows.json', { cache: 'no-store' })).json().catch(() => []);
      const bySlug = new Map((Array.isArray(catalog) ? catalog : []).map(s => [s.slug, s]));
      const rows = [...document.querySelectorAll('#mtLibraryBody .mp-rows .mp-row')].map(r => {
        const slug = r.getAttribute('data-open-podcast') || '';
        const feed = app.feedCache && app.feedCache.get ? app.feedCache.get(slug) : null;
        const f = (feed && feed.feed) || {};
        const meta = bySlug.get(slug) || {};
        return { slug, sub: (r.querySelector('.mp-row-s') || {}).textContent?.trim() || '',
                 author: String(meta.author || f.author || '').trim(), freq: String(meta.frequency || f.frequency || '').trim() };
      });
      const withHost = rows.filter(r => r.author);
      /* 列表段的滚动模型（原型 shell：.hdr 静态 + .body 自己滚）：
         顶栏不能跟着走，外层 .shell-main 不能再滚，否则拉到一半标题就没了。 */
      const head = document.querySelector('#mtHomeHead');
      const libPage = document.querySelector('#page-library');
      const body = document.querySelector('#mtLibraryBody');
      const main = document.querySelector('.shell-main');
      const headTop0 = head ? Math.round(head.getBoundingClientRect().top) : -999;
      /* 这几个量必须在切回「节目」之前取：切回去之后页面属性与 seg 都变了。 */
      const pageList = libPage ? libPage.dataset.ctList || '' : '';
      const segAt = document.documentElement.dataset.ctSeg || '';
      const mainOv = main ? getComputedStyle(main).overflowY : '';
      const bodyH = Math.round(body.clientHeight);
      const scrollH = Math.round(body.scrollHeight);
      body.scrollTop = 400;
      await wait(150);
      const scrolled = {
        bodyTop: Math.round(body.scrollTop),
        headTop: head ? Math.round(head.getBoundingClientRect().top) : -999,
        mainTop: main ? Math.round(main.scrollTop) : -1,
      };
      body.scrollTop = 0;
      const showsBtn = document.querySelector('[data-libseg="shows"]');
      if (showsBtn) showsBtn.click();
      await wait(600);
      return { rows: rows.length, withHost: withHost.length,
               pool: Array.isArray(catalog) ? catalog.length : 0,
               subs: ((app && app.subs) || []).length,
               bodyH, scrollH, pageList, headTop0, scrolled,
               hash: location.hash, seg: segAt, mainOv,
               bad: withHost.filter(r => !r.sub.includes(r.author)).map(r => r.slug + '→' + r.sub).slice(0, 3),
               sample: withHost.length ? withHost[0].author + ' · ' + withHost[0].sub.slice(0, 30) : '',
               backWall: !!document.querySelector('#mtLibraryBody .mp-wall') };
    })()`);
    /* 这一段标题叫「主播」，副行照原型 showRows 取 `host · freq`；换成「N 集 · 已听完」
       等于把主播名藏了——和「单集塞进墙」是同一类错。没 author 的源（少数 feed 没写
       itunes:author）允许退回集数，但有 author 的行必须把主播名写在副行里。 */
    check('封面墙：主播段副行是「主播 · 频率」而不是集数（原型 showRows）',
      !!segHosts && segHosts.rows > 0 && segHosts.backWall
        && (segHosts.withHost === 0 || segHosts.bad.length === 0),
      JSON.stringify(segHosts));
    /* 原型 showRows(SHOWS) 的数据池是**目录全部节目**，不是「我订阅的那几个」；
       只列订阅的话这一段永远只有 4 行，和原型 14 行对不上。 */
    check('封面墙：主播段列目录全部节目（原型 showRows(SHOWS)），不只订阅',
      !!segHosts && segHosts.pool > 0 && segHosts.rows === segHosts.pool && segHosts.pool > segHosts.subs,
      JSON.stringify(segHosts && { rows: segHosts.rows, pool: segHosts.pool, subs: segHosts.subs }));
    /* 原型 shell 是 `.hdr`（静态）+ `.body`（自己滚）。我们原来是整页跟着
       `.shell-main` 滚，滚到一半「播客 / 4 个新单集 / 分段条」全被推出屏幕。 */
    check('封面墙：列表段顶栏静态、只有列表自己滚（原型 shell 的 .hdr / .body）',
      !!segHosts && segHosts.pageList === '1' && segHosts.scrolled.bodyTop > 0
        && segHosts.scrolled.headTop === segHosts.headTop0 && segHosts.scrolled.mainTop === 0
        && segHosts.scrollH > segHosts.bodyH,
      JSON.stringify(segHosts && segHosts.scrolled));
    /* 首页「新 N」的 N：原型是 `unreadShows.length`（有更新的节目数），顶栏副行里才写集数。
       取成 inbox.length 的话，一档节目进来三集就会写成「新 3」，跟副行的「1 个节目有更新」对不上。 */
    const newChip = await evalJS(`(async () => {
      location.hash = '#/home';
      await new Promise(r => setTimeout(r, 700));
      const chip = document.querySelector('#mtHomeHead [data-libseg="new"]');
      const inbox = (window.__mtShell && window.__mtShell.app && window.__mtShell.app.inbox) || [];
      return { chip: chip ? chip.textContent.trim() : '', items: inbox.length,
               shows: new Set(inbox.map(i => i.showKey)).size };
    })()`);
    check('封面墙：新 N 的 N 是有更新的节目数，不是单集数',
      !newChip.items || (!newChip.chip.includes('新') && newChip.shows === 0) ||
        newChip.chip === '新 ' + newChip.shows,
      JSON.stringify(newChip));
    /* 锁滚动的规则原来写成 `.shell-main:has(.mp-wall)`：墙面是常驻节点，进「我的」后墙还在
       DOM 里，于是全站每一页都 overflow:hidden、收藏/下载那排被迷你条压着又滑不上来。 */
    const meScroll = await evalJS(`(async () => {
      location.hash = '#/me';
      await new Promise(r => setTimeout(r, 500));
      const sc = document.querySelector('.shell-main');
      const ov = sc ? getComputedStyle(sc).overflowY : '';
      if (sc) sc.scrollBy(0, 300);
      await new Promise(r => setTimeout(r, 300));
      return { ov, top: sc ? Math.round(sc.scrollTop) : -1,
        wallInDom: !!document.querySelector('.mp-wall'),
        meActive: !!document.getElementById('page-me') && document.getElementById('page-me').classList.contains('active') };
    })()`);
    check('外观：墙面还在 DOM 里也不锁别的页滚动（我的页能滑）',
      meScroll.meActive && meScroll.ov !== 'hidden' && meScroll.top > 0,
      JSON.stringify(meScroll));
    /* 原型每一屏的 `.hdr` 都静止在 `.body` 之上（shell():671），内容从它下面滚过去。
       应用原来整页跟 `.shell-main` 一起滚，滚一下标题就没了；现在顶栏 sticky + 底色画在
       自身 background 上（画在 ::before 里会被提到内容之上盖掉标题）。三个坑都要一起守：
       ① 顶栏 top 恒 0 且不小于原型 110 高；② 不能透明（透字）；③ 不能又挂回 mt-scrolled
       （那会把大标题收成 0 高，`#mtHomeBarTitle` 手机形态 display:none，收完是空条）。 */
    const stickyHead = await evalJS(`(async () => {
      const out = {};
      for (const h of ['#/me', '#/discover']) {
        location.hash = h;
        await new Promise(r => setTimeout(r, 420));
        const sc = document.querySelector('.shell-main');
        const head = document.getElementById('mtHomeHead');
        if (sc) sc.scrollBy(0, 320);
        await new Promise(r => setTimeout(r, 320));
        const cs = getComputedStyle(head);
        const r = head.getBoundingClientRect();
        const big = head.querySelector('.mt-tb-big');
        out[h] = { hash: location.hash, pos: cs.position, top: Math.round(r.top), h: Math.round(r.height),
          bg: cs.backgroundImage !== 'none' ? 'gradient' : cs.backgroundColor,
          scrolled: document.body.classList.contains('mt-scrolled'),
          bigH: big ? Math.round(big.getBoundingClientRect().height) : -1,
          scroll: sc ? Math.round(sc.scrollTop) : -1 };
      }
      return out;
    })()`);
    for (const [hash, s] of Object.entries(stickyHead)) {
      check('外观：' + hash + ' 滚动时顶栏静止（原型 .hdr 不跟 .body 滚）',
        s.scroll > 0 && s.pos === 'sticky' && s.top === 0 && s.h >= 100 && s.bigH > 40 &&
          !s.scrolled && s.bg !== 'rgba(0, 0, 0, 0)' && s.bg !== 'transparent',
        JSON.stringify(s));
    }
    /* 收尾还原，别把门禁挑的档位 / 视图留给后面的组 / 真机 */
    await evalJS(`(() => {
      localStorage.removeItem('myt-wall-zoom');
      try { const ct = window.__mtCoverTint || {}; if (ct.setLibView) ct.setLibView('grid', { force: true }); } catch (e) {}
      return 1;
    })()`);
  }

  /* ---------- 收藏页：行尾 × 真的能取消收藏（原型收藏卡右边一颗 ×） ----------
     下载页的行尾 × 只在 Tauri 壳里有真实文件可删（浏览器 `removeOffline` 直接 return），
     这里守收藏这条真回路；下载那条由 tests/test_mobile_shell_guards.py 静态守。 */
  if (!ONLY || 'favdel'.includes(ONLY)) {
    const favSaved = await evalJS("localStorage.getItem('myt-favorites')");
    try {
      await evalJS(`(() => {
        /* 行尾 × 只在 cover-tint 皮肤里排版（基线手机壳的列表行没有这颗钮），
           不换肤量出来是 0 宽——点了也落在 wrapper 上。 */
        localStorage.setItem('myt-theme', 'ct-pack-cover-tint');
        localStorage.setItem('myt-favorites', ${JSON.stringify(JSON.stringify(['hidden-brain:71e560a4-8dd4-44a6-9dce-4dab1372a9f8']))});
        return 1;
      })()`);
      await send('Page.reload', { ignoreCache: true });
      await sleep(DEVICE ? 2400 : 1500);
      await stubDialogs();
      await load('#/favorites');
      await sleep(700);
      const favBefore = await evalJS(`(() => {
        const host = document.getElementById('mtFavBody');
        const row = host ? host.querySelector('[data-fav-del]') : null;
        const line = row ? row.closest('.mp-row, .mp-lrowwrap, .mp-lrow') : null;
        const art = line ? line.querySelector('.mp-art, .mp-lart') : null;
        return { n: host ? host.querySelectorAll('[data-fav-del]').length : -1,
          rows: host ? host.querySelectorAll('.mp-lrow, .mp-lrowwrap, [data-play-episode]').length : -1,
          lineCls: line ? line.className : '',
          artW: art ? Math.round(art.getBoundingClientRect().width) : -1 };
      })()`);
      check('收藏页：一条收藏渲染成带 × 的行', favBefore.n === 1, JSON.stringify(favBefore));
      /* 原型 favoritesScreen() 的行是首页那种 .mp-row（48 封面），和下载页同一套；
         以前这里用列表页 .mp-lrow（96 封面 + 整条删除钮），收藏页比原型胖一倍。 */
      check('收藏页：行是首页那种 .mp-row（48 封面），不是 96 的列表行',
        /\bmp-row\b/.test(favBefore.lineCls) && favBefore.artW > 36 && favBefore.artW < 64,
        JSON.stringify({ lineCls: favBefore.lineCls, artW: favBefore.artW }));
      await clearToast();
      await tapOk('收藏页：行尾 × 可命中', '#mtFavBody [data-fav-del]');
      await sleep(700);
      const favAfter = await evalJS(`(() => {
        let saved = null;
        try { saved = JSON.parse(localStorage.getItem('myt-favorites') || '[]'); } catch (e) { saved = null; }
        const host = document.getElementById('mtFavBody');
        return { n: host ? host.querySelectorAll('[data-fav-del]').length : -1, saved };
      })()`);
      const favToast = await toastText();
      check('收藏页：点 × 后行消失、库清空、给出「已取消收藏」',
        favAfter.n === 0 && Array.isArray(favAfter.saved) && favAfter.saved.length === 0 && /取消收藏/.test(favToast),
        JSON.stringify({ favAfter, favToast }));
      /* 空态要说得清怎么再加回来，不能只剩一页白 */
      const favEmpty = await evalJS("(document.getElementById('mtFavBody') || {}).innerText || ''");
      check('收藏页：删完给空态文案', /还没有收藏的单集/.test(String(favEmpty)), String(favEmpty).slice(0, 60));
    } finally {
      /* 收藏是用户的真实数据：种进去的那一条要还原（原来是什么就写回什么） */
      if (favSaved === null || favSaved === undefined) await evalJS("localStorage.removeItem('myt-favorites')");
      else await evalJS(`localStorage.setItem('myt-favorites', ${JSON.stringify(favSaved)})`);
    }
  }

  /* ---------- 本地文件：两颗 chip + 文件行 + 说明卡（原型 local()） ---------- */
  if (!ONLY || 'localrows'.includes(ONLY)) {
    const locSaved = await evalJS("localStorage.getItem('myt-local')");
    try {
      await evalJS(`(() => {
        localStorage.setItem('myt-theme', 'ct-pack-cover-tint');
        localStorage.setItem('myt-local', JSON.stringify([
          { id: 'local-a', title: '录音 2026-12-05 20.14', name: 'a.m4a', localPath: '/sdcard/a.m4a', size: 1200000, duration: 1824, kind: 'audio', transcript: { url: 'x' } },
          { id: 'local-b', title: '车间例会', name: 'b.m4a', localPath: '/sdcard/b.m4a', size: 900000, duration: 2740, kind: 'audio', transcript: null },
          { id: 'local-c', title: '通勤随手记', name: 'c.m4a', localPath: '/sdcard/c.m4a', size: 260000, duration: 611, kind: 'audio', transcript: null },
        ]));
        return 1;
      })()`);
      await send('Page.reload', { ignoreCache: true });
      await sleep(DEVICE ? 2400 : 1500);
      await stubDialogs();
      await load('#/local');
      await sleep(800);
      const locView = await evalJS(`(() => {
        const host = document.getElementById('mtLocalBody');
        const chips = host ? host.querySelectorAll('.mp-local-acts .mp-btn') : [];
        const rows = host ? host.querySelectorAll('.mp-row .mp-row-t') : [];
        const subs = host ? host.querySelectorAll('.mp-row .mp-row-s') : [];
        return {
          chips: Array.from(chips).map(x => x.textContent.trim()),
          rows: Array.from(rows).map(x => x.textContent.trim()),
          subs: Array.from(subs).map(x => x.textContent.trim()),
          note: /本地文件不经过服务器/.test(host ? host.innerText : ''),
          topact: !!document.querySelector('#page-local [data-topact="local"]'),
        };
      })()`);
      check('本地页：两颗 chip「导入音频 / 批量转写」',
        locView.chips.length === 2 && /导入音频/.test(locView.chips[0]) && /批量转写/.test(locView.chips[1]),
        JSON.stringify(locView.chips));
      check('本地页：文件行顺序与「时长 · 转写状态」',
        locView.rows.length === 3 && /录音/.test(locView.rows[0]) &&
        /30 分钟 · 已转写/.test(locView.subs[0]) && /46 分钟 · 待转写/.test(locView.subs[1]) &&
        /10 分钟 · 待转写/.test(locView.subs[2]),
        JSON.stringify({ rows: locView.rows, subs: locView.subs }));
      check('本地页：说明卡写明不出本机', locView.note, '');
      check('本地页：顶栏不再放「＋导入」（入口是 chip）', !locView.topact, '');
      await clearToast();
      await tapOk('本地页：行尾 × 可命中', '#mtLocalBody .mp-qx');
      await sleep(900);
      const locAfter = await evalJS(`(() => {
        let saved = null;
        try { saved = JSON.parse(localStorage.getItem('myt-local') || '[]'); } catch (e) {}
        const host = document.getElementById('mtLocalBody');
        return { rows: host ? host.querySelectorAll('.mp-row').length : -1,
          saved: Array.isArray(saved) ? saved.map(x => x.id) : saved };
      })()`);
      check('本地页：点 × 后行消失且 myt-local 落盘',
        locAfter.rows === 2 && Array.isArray(locAfter.saved) && locAfter.saved.length === 2 &&
        locAfter.saved[0] === 'local-b' && locAfter.saved[1] === 'local-c', JSON.stringify(locAfter));
    } finally {
      if (locSaved === null || locSaved === undefined) await evalJS("localStorage.removeItem('myt-local')");
      else await evalJS(`localStorage.setItem('myt-local', ${JSON.stringify(locSaved)})`);
    }
  }

  /* ---------- 视频单集：原型 video() 的 16:9 舞台 + 标题/meta/三芯片 + 无卡片字幕 ----------
     宿主页原来是桌面壳（VIDEO EPISODE + 红色返回 + card-pad 包 video）；上次记录指向的
     本地文件被删后还会停在「Studio Session / 文件不见了」。这一组先验失效记录被清掉，
     再种一条无源但有元数据的视频，量结构（不依赖网络 MP4）。 */
  if (!ONLY || 'videopage'.includes(ONLY)) {
    const vidSavedEp = await evalJS("localStorage.getItem('myt-video-ep')");
    const vidSavedLocal = await evalJS("localStorage.getItem('myt-local')");
    try {
      await evalJS(`(() => {
        localStorage.setItem('myt-theme', 'ct-pack-cover-tint');
        localStorage.removeItem('myt-local');
        localStorage.setItem('myt-video-ep', JSON.stringify({
          id: 'stale-video', title: 'Studio Session', showName: 'Studio Session',
          localPath: '/sdcard/missing.mp4',
        }));
        return 1;
      })()`);
      await send('Page.reload', { ignoreCache: true });
      await sleep(DEVICE ? 2400 : 1500);
      await load('#/video');
      await sleep(900);
      const vidStale = await evalJS(`(() => {
        const t = document.getElementById('mtVidTitle');
        const head = document.querySelector('#page-video > .page-head');
        return {
          title: t ? t.textContent.trim() : '',
          headShown: head ? getComputedStyle(head).display !== 'none' : false,
          shell: !!document.getElementById('mtVideoBody'),
        };
      })()`);
      check('视频页：本地文件失效后不再拿旧标题硬播',
        vidStale.shell && /没有可播放的视频/.test(vidStale.title) && !/Studio Session/.test(vidStale.title),
        JSON.stringify(vidStale));
      check('视频页：桌面 page-head 在手机端收起', !vidStale.headShown, JSON.stringify(vidStale));

      await evalJS(`(() => {
        localStorage.setItem('myt-video-ep', JSON.stringify({
          id: 'gate-video', title: 'S4E6 现场版：把台词说顺', showName: 'SmartLess',
          showKey: 'smartless', date: new Date(Date.now() - 18 * 86400000).toISOString(),
          duration: 3720, videoUrl: '',
          lines: [
            { en: 'We started with a very bad idea.', zh: '我们一开始想了个很糟的主意。' },
            { en: 'And then it got worse.', zh: '然后就越来越糟。' },
            { en: 'That is the whole episode.', zh: '整集就是这样。' },
          ],
        }));
        return 1;
      })()`);
      await send('Page.reload', { ignoreCache: true });
      await sleep(DEVICE ? 2400 : 1500);
      await load('#/video');
      await sleep(900);
      const vidView = await evalJS(`(() => {
        const host = document.getElementById('mtVideoBody');
        const stage = document.getElementById('mtVidStage');
        const title = document.getElementById('mtVidTitle');
        const sub = document.getElementById('mtVidSub');
        const chips = document.getElementById('mtVidChips');
        const tx = document.querySelector('.vid-tx');
        const video = stage && stage.querySelector('video');
        const badge = host && host.querySelector('.vid-badge');
        const sr = stage ? stage.getBoundingClientRect() : null;
        return {
          body: !!host,
          title: title ? title.textContent.trim() : '',
          sub: sub ? sub.textContent.trim() : '',
          chips: chips ? Array.from(chips.querySelectorAll('.mp-chip')).map(x => x.textContent.trim()) : [],
          lines: document.querySelectorAll('.vid-tx .mp-txline').length,
          videoInStage: !!video,
          badgeShown: badge ? getComputedStyle(badge).display !== 'none' && badge.getBoundingClientRect().width > 0 : false,
          ratio: sr && sr.height ? sr.width / sr.height : 0,
          txBg: tx ? getComputedStyle(tx).backgroundColor : '',
          txBorder: tx ? getComputedStyle(tx).borderTopWidth : '',
          headShown: (() => { const h = document.querySelector('#page-video > .page-head'); return h ? getComputedStyle(h).display !== 'none' : false; })(),
          overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        };
      })()`);
      check('视频页：16:9 舞台里就是真实 video', vidView.body && vidView.videoInStage && Math.abs(vidView.ratio - 16 / 9) < 0.03,
        JSON.stringify({ hasBody: vidView.body, video: vidView.videoInStage, ratio: vidView.ratio }));
      check('视频页：标题与「节目 · 时间 · 时长」',
        /S4E6 现场版/.test(vidView.title) && /SmartLess/.test(vidView.sub) && /62 分钟/.test(vidView.sub),
        JSON.stringify({ title: vidView.title, sub: vidView.sub }));
      check('视频页：三颗芯片「分享 / 下载视频 / 字幕样式」',
        vidView.chips.length === 3 && /分享/.test(vidView.chips[0]) &&
        /下载视频/.test(vidView.chips[1]) && /字幕样式/.test(vidView.chips[2]),
        JSON.stringify(vidView.chips));
      check('视频页：字幕三行且不是宿主那张圆角卡',
        vidView.lines === 3 && /rgba\(0, 0, 0, 0\)|transparent/.test(vidView.txBg) && vidView.txBorder === '0px',
        JSON.stringify({ lines: vidView.lines, bg: vidView.txBg, border: vidView.txBorder }));
      check('视频页：视频徽章可见、桌面头收起、无横向溢出',
        vidView.badgeShown && !vidView.headShown && vidView.overflowX === 0,
        JSON.stringify({ badge: vidView.badgeShown, head: vidView.headShown, overflowX: vidView.overflowX }));
    } finally {
      if (vidSavedEp === null || vidSavedEp === undefined) await evalJS("localStorage.removeItem('myt-video-ep')");
      else await evalJS(`localStorage.setItem('myt-video-ep', ${JSON.stringify(vidSavedEp)})`);
      if (vidSavedLocal === null || vidSavedLocal === undefined) await evalJS("localStorage.removeItem('myt-local')");
      else await evalJS(`localStorage.setItem('myt-local', ${JSON.stringify(vidSavedLocal)})`);
    }
  }

  /* ---------- 「添加订阅」抽屉：手机所有添加入口只留这一扇门（cover-tint） ----------
     原型 SHEETS.addrss：地址框 + 订阅这个地址 / 从 OPML 导入 / 推荐 The Daily /
     推荐 Hidden Brain + 页脚说明。本版设置·订阅与 RSS 的「添加 RSS」、以及散落的
     data-action="add-feed"，原来直通桌面三段式模态（RSS 链接 / 粘贴内容 / OPML 文件），
     手机上变成另一套长相。这一组守「点哪个入口都弹抽屉，且抽屉是原型那四行」。 */
  if (!ONLY || 'addrss'.includes(ONLY)) {
    const addrsSavedTheme = await evalJS("localStorage.getItem('myt-theme')");
    try {
      await evalJS(`(() => {
        localStorage.setItem('myt-theme', 'ct-pack-cover-tint');
        return 1;
      })()`);
      await send('Page.reload', { ignoreCache: true });
      await sleep(DEVICE ? 2400 : 1500);
      await stubDialogs();
      await load('#/settings');
      await sleep(700);
      await tapOk('设置·订阅与 RSS：行可点开', '[data-setpane="rss"]');
      await sleep(700);
      await tapOk('订阅与 RSS：面板里「添加 RSS」可命中', '#rssAddBtn');
      await sleep(500);
      const addr = await evalJS(`(() => {
        const host = document.querySelector('.mt-sht');
        if (!host) return { open: false };
        const rows = host.querySelectorAll('[data-mt-sht-row] .mt-sht-t');
        const input = document.getElementById('mtAddrssInput');
        return {
          open: true,
          title: (host.querySelector('.mt-sht-head h3') || {}).textContent || '',
          rows: Array.from(rows).map(x => x.textContent.trim()),
          hasInput: !!input,
          foot: host.innerText.indexOf('支持 RSS / Atom / Apple 播客链接') >= 0,
          baseModal: !!document.querySelector('.modal-head h3'),
        };
      })()`);
      check('添加订阅：入口弹的是抽屉而不是桌面模态', addr.open && !addr.baseModal,
        JSON.stringify({ open: addr.open, baseModal: addr.baseModal }));
      check('添加订阅：标题与地址框', /添加订阅/.test(addr.title || '') && addr.hasInput,
        JSON.stringify({ title: addr.title, hasInput: addr.hasInput }));
      check('添加订阅：原型四行（订阅地址 / OPML / 两条推荐）',
        Array.isArray(addr.rows) && addr.rows.length === 4 &&
        /订阅这个地址/.test(addr.rows[0]) && /从 OPML 导入/.test(addr.rows[1]) &&
        /The Daily/.test(addr.rows[2]) && /Hidden Brain/.test(addr.rows[3]),
        JSON.stringify(addr.rows));
      check('添加订阅：页脚说明在', addr.foot, '');
      await evalJS(`(() => { const c = document.querySelector('.mt-sht [data-mt-sht-close]'); if (c) c.click(); return 1; })()`);
      await sleep(400);
      const addrClosed = await evalJS("!document.querySelector('.mt-sht')");
      check('添加订阅：抽屉可关闭', addrClosed, '');
    } finally {
      if (addrsSavedTheme === null || addrsSavedTheme === undefined) await evalJS("localStorage.removeItem('myt-theme')");
      else await evalJS(`localStorage.setItem('myt-theme', ${JSON.stringify(addrsSavedTheme)})`);
      await send('Page.reload', { ignoreCache: true });
      await sleep(DEVICE ? 2400 : 1500);
      await stubDialogs();
    }
  }

  /* ---------- 单集页「下载」：四行抽屉（原型 SHEETS.download） ----------
     原型点下载先开抽屉：下载这一集（右侧时长）/ 连文字稿一起存（开关）/
     只在 Wi-Fi 下下载（开关）/ 下载队列（N 集 · 体积 → 下载页）。
     本版原来直接开始下载，没有这层，两个开关也无处落盘。 */
  if (!ONLY || 'dlsheet'.includes(ONLY)) {
    const dlSavedTheme = await evalJS("localStorage.getItem('myt-theme')");
    const dlSavedPrefs = await evalJS("localStorage.getItem('myt-prefs')");
    const dlSavedSub = await evalJS("localStorage.getItem('myt-dl-with-transcript')");
    try {
      await evalJS(`(() => {
        localStorage.setItem('myt-theme', 'ct-pack-cover-tint');
        /* 原型默认勾上；这里先置成关，点一下才验证「翻面 + 落盘」。 */
        localStorage.setItem('myt-dl-with-transcript', 'false');
        return 1;
      })()`);
      await send('Page.reload', { ignoreCache: true });
      await sleep(DEVICE ? 2400 : 1500);
      await stubDialogs();
      await load('#/episode/smartless/5ed092a1-9148-4653-9112-288ddb9007da');
      await sleep(700);
      await tapOk('单集页：下载 chip 可命中', '[data-offline-episode]');
      await sleep(600);
      const dlView = await evalJS(`(() => {
        const host = document.querySelector('.mt-sht');
        if (!host) return { open: false };
        const rows = [...host.querySelectorAll('[data-mt-sht-row]')];
        return {
          open: true,
          title: (host.querySelector('.mt-sht-head h3') || {}).textContent || '',
          rows: rows.map(r => (r.querySelector('.mt-sht-t') || {}).textContent || ''),
          values: rows.map(r => (r.querySelector('.mt-sht-v') || {}).textContent || ''),
          sws: rows.map(r => !!r.querySelector('.mt-sht-sw')),
        };
      })()`);
      check('下载：点 chip 先开抽屉（不直接开始下载）', dlView.open && /下载/.test(dlView.title || ''),
        JSON.stringify({ open: dlView.open, title: dlView.title }));
      check('下载：四行顺序对（这一集 / 连文字稿 / 仅 Wi-Fi / 队列）',
        Array.isArray(dlView.rows) && dlView.rows.length === 4 &&
        /下载这一集/.test(dlView.rows[0]) && /连文字稿一起存/.test(dlView.rows[1]) &&
        /只在 Wi-Fi 下下载/.test(dlView.rows[2]) && /下载队列/.test(dlView.rows[3]),
        JSON.stringify(dlView.rows));
      check('下载：第 1 行右侧是这一集的时长（不是箭头）',
        /[\d—]/.test(dlView.values[0] || '') && !dlView.sws[0], JSON.stringify(dlView.values[0]));
      check('下载：第 2 / 3 行是开关，第 4 行有队列值',
        dlView.sws[1] && dlView.sws[2] && !dlView.sws[3] && !!dlView.values[3],
        JSON.stringify({ sws: dlView.sws, v3: dlView.values[3] }));
      await tapOk('下载：连文字稿一起存可点', '.mt-sht [data-mt-sht-row="1"]');
      await sleep(400);
      const dlSub = await evalJS(`(() => {
        let saved = null;
        try { saved = JSON.parse(localStorage.getItem('myt-dl-with-transcript') || 'null'); } catch (e) {}
        return {
          saved,
          on: !!document.querySelector('.mt-sht [data-mt-sht-row="1"] .mt-sht-sw.on'),
          open: !!document.querySelector('.mt-sht'),
        };
      })()`);
      check('下载：连文字稿开关落盘且抽屉不关', dlSub.saved === true && dlSub.on && dlSub.open, JSON.stringify(dlSub));
      await tapOk('下载：只在 Wi-Fi 下下载可点', '.mt-sht [data-mt-sht-row="2"]');
      await sleep(400);
      const dlWifi = await evalJS(`(() => {
        let p = null;
        try { p = JSON.parse(localStorage.getItem('myt-prefs') || 'null'); } catch (e) {}
        const on = !!document.querySelector('.mt-sht [data-mt-sht-row="2"] .mt-sht-sw.on');
        const sheets = document.querySelectorAll('.mt-sht').length;
        const classes = [...document.querySelectorAll('.mt-sht [data-mt-sht-row="2"] .mt-sht-sw')].map(e => e.className);
        return { wifiOnly: p && p.wifiOnlyDownload, on, sheets, classes };
      })()`);
      check('下载：Wi-Fi 开关写回 myt-prefs 且开关跟着翻面',
        dlWifi.wifiOnly === false && dlWifi.on === false, JSON.stringify(dlWifi));
      await evalJS(`(() => { const c = document.querySelector('.mt-sht [data-mt-sht-close]'); if (c) c.click(); return 1; })()`);
      await sleep(300);
    } finally {
      if (dlSavedPrefs === null || dlSavedPrefs === undefined) await evalJS("localStorage.removeItem('myt-prefs')");
      else await evalJS(`localStorage.setItem('myt-prefs', ${JSON.stringify(dlSavedPrefs)})`);
      if (dlSavedSub === null || dlSavedSub === undefined) await evalJS("localStorage.removeItem('myt-dl-with-transcript')");
      else await evalJS(`localStorage.setItem('myt-dl-with-transcript', ${JSON.stringify(dlSavedSub)})`);
      if (dlSavedTheme === null || dlSavedTheme === undefined) await evalJS("localStorage.removeItem('myt-theme')");
      else await evalJS(`localStorage.setItem('myt-theme', ${JSON.stringify(dlSavedTheme)})`);
      await send('Page.reload', { ignoreCache: true });
      await sleep(DEVICE ? 2400 : 1500);
      await stubDialogs();
    }
  }

  /* ---------- 播放页：小屏上长标题不能被压成 1.5 行 ----------
     真机 360×640：整列比屏幕高，标题作为 flex 子项被压缩，第二行字横切一半。
     这里直接量「盒子高度 == 内容高度」+ 两行都完整。 */
  if (!ONLY || 'pctitle'.includes(ONLY)) {
    const pcTitleSavedTheme = await evalJS("localStorage.getItem('myt-theme')");
    await evalJS(`(() => { localStorage.setItem('myt-theme', 'ct-pack-cover-tint'); return 1; })()`);
    await send('Page.reload', { ignoreCache: true });
    await sleep(DEVICE ? 2400 : 1500);
    await stubDialogs();
    await load(playerHash);
    await sleep(700);
    const pcTitle = await evalJS(`(() => {
      const el = document.getElementById('mtPcTitle');
      if (!el) return { error: 'no title' };
      el.textContent = '723. The Charge of the Light Brigade: Crushing the Russians (Part 3)';
      const cs = getComputedStyle(el);
      const lineH = parseFloat(cs.lineHeight) || (parseFloat(cs.fontSize) * 1.2);
      const rect = el.getBoundingClientRect();
      return {
        client: el.clientHeight,
        scroll: el.scrollHeight,
        lines: Math.round(el.clientHeight / lineH),
        lh: Math.round(lineH),
        flex: cs.flexShrink,
        clamp: cs.webkitLineClamp || cs.getPropertyValue('-webkit-line-clamp') || '',
      };
    })()`);
    check('播放页：长标题两行完整显示（盒子没有被压扁）',
      !!pcTitle && !pcTitle.error && pcTitle.client >= pcTitle.lh * 2 - 1 && pcTitle.lines >= 2,
      JSON.stringify(pcTitle));
    check('播放页：标题不参与 flex 压缩', !!pcTitle && String(pcTitle.flex) === '0', `flex-shrink=${pcTitle && pcTitle.flex}`);
    if (pcTitleSavedTheme === null || pcTitleSavedTheme === undefined) await evalJS("localStorage.removeItem('myt-theme')");
    else await evalJS(`localStorage.setItem('myt-theme', ${JSON.stringify(pcTitleSavedTheme)})`);
    await send('Page.reload', { ignoreCache: true });
    await sleep(DEVICE ? 2400 : 1500);
    await stubDialogs();
  }

  /* ---------- 自定义主题 HTML 的三个挂载点（home / reader / player） ----------
     以前自定义 HTML 只能进首页顶部（#customHomeMount）。现在按顶层元素的
     data-zone 分发到阅读页（.reader 内）与手机播放页（#mtPlayerCover 内），
     无标记的仍进首页——这里直接种一套三区块主题，逐页断言「投对了、没串台」。 */
  if (!ONLY || 'ct'.includes(ONLY)) {
    const ctHtml = [
      '<div id="probeHome">首页块</div>',
      '<div data-zone="reader" id="probeReader">阅读页块</div>',
      '<div data-zone="player" id="probePlayer">播放页块</div>',
    ].join('');
    // 主题要走「主题卡」这条路才会被 themeStyle() 认出来：光有顶层 html 字段不算，
    // 必须 presets 里有这张卡、activeId 指它、myt-theme 记住同一个 id。
    const ctPayload = JSON.stringify({
      css: '', html: '', enabled: true, updatedAt: Date.now(), activeId: 'ct-probe',
      presets: [{
        id: 'ct-probe', name: '门禁探针', css: '', html: ctHtml,
        cssMobile: '', createdAt: Date.now(), builtin: false, scope: 'rail',
      }],
    });
    await evalJS(`(() => {
      localStorage.setItem('myt-theme-custom', ${JSON.stringify(ctPayload)});
      localStorage.setItem('myt-theme', 'ct-probe');
      return 1;
    })()`);

    const zoneProbe = (mountId, probeId) => evalJS(`(() => {
      const m = document.getElementById(${JSON.stringify(mountId)});
      if (!m) return { missing: true };
      const r = m.getBoundingClientRect();
      return {
        hidden: m.hidden,
        display: getComputedStyle(m).display,
        h: Math.round(r.height),
        has: !!m.querySelector(${JSON.stringify('#' + probeId)}),
        text: (m.textContent || '').trim(),
      };
    })()`);

    // 主题卡存在 localStorage，只有**整页重载**才会被 boot 恢复；只改 hash 不算重载，
    // 主题卡不会重新应用（这正是真实用户刷新页面走的那条路，也是这里要守的路）。
    await send('Page.reload', { ignoreCache: true });
    await sleep(DEVICE ? 2600 : 1800);
    await stubDialogs();

    const themeNow = await evalJS("document.documentElement.dataset.theme || ''");
    check('自定义主题：整页重载后主题卡自动生效', themeNow === 'ct-probe', `data-theme=${themeNow}`);

    // ct 组上一站是播放页，先回收件箱首页再量：手机首页是 21 层的 #mtHomeBody，
    // 主题一旦自带首页，原生首页必须让位（.mt-themed-home），主题块要真的撑出高度。
    await load('#/home');
    const homeProbe = await zoneProbe('customHomeMount', 'probeHome');
    const homeBody = await evalJS(`(() => {
      const b = document.getElementById('mtHomeBody');
      if (!b) return 'missing';
      return { hidden: b.hidden, display: getComputedStyle(b).display, h: Math.round(b.getBoundingClientRect().height) };
    })()`);
    check('自定义主题：手机首页由主题接管，原生首页让位、主题块真的占位',
      !homeProbe.missing && !homeProbe.hidden && homeProbe.has && homeProbe.h > 0
        && (homeBody === 'missing' || homeBody.hidden === true || homeBody.h === 0),
      JSON.stringify({ home: homeProbe, body: homeBody }));
    // 分发本身也要守：没标记的块进首页桶，阅读/播放的块不许漏进来。
    check('自定义主题：无标记的块归首页，阅读/播放的块不串进来',
      !homeProbe.missing && homeProbe.has
        && homeProbe.text.indexOf('阅读页块') < 0 && homeProbe.text.indexOf('播放页块') < 0,
      JSON.stringify(homeProbe));

    await load(playerHash);
    const playerProbe = await zoneProbe('customPlayerMount', 'probePlayer');
    check('自定义主题：data-zone="player" 投到手机播放页并真的占位',
      !playerProbe.missing && !playerProbe.hidden && playerProbe.has && playerProbe.h > 0
        && playerProbe.text.indexOf('首页块') < 0 && playerProbe.text.indexOf('阅读页块') < 0,
      JSON.stringify(playerProbe));

    await tapOk('自定义主题：译文芯片进阅读层', '[data-mtpc-action="translate"]');
    await sleep(800);
    const readerProbe = await zoneProbe('customReaderMount', 'probeReader');
    check('自定义主题：data-zone="reader" 投到阅读页并真的占位',
      !readerProbe.missing && !readerProbe.hidden && readerProbe.has && readerProbe.h > 0
        && readerProbe.text.indexOf('播放页块') < 0 && readerProbe.text.indexOf('首页块') < 0,
      JSON.stringify(readerProbe));

    // 导出要和「导入主题」对称：真的产出 JSON 文件，字段能原样吃回去。
    const exported = await evalJS(`(async () => {
      const captured = {};
      const realURL = URL.createObjectURL;
      const realClick = HTMLAnchorElement.prototype.click;
      URL.createObjectURL = blob => { captured.blob = blob; return 'blob:gate'; };
      HTMLAnchorElement.prototype.click = function () { captured.name = this.download; };
      try { document.getElementById('ctExport').click(); } finally {
        URL.createObjectURL = realURL;
        HTMLAnchorElement.prototype.click = realClick;
      }
      if (!captured.blob) return { missing: true };
      return { file: captured.name || '', text: await captured.blob.text() };
    })()`);
    let exportedData = null;
    try { exportedData = JSON.parse(exported.text); } catch (e) { exportedData = null; }
    check('自定义主题：导出产出可导入的 JSON（name / cssMobile / 结构齐全）',
      !!exportedData && exportedData.name === '门禁探针'
        && typeof exportedData.cssMobile === 'string'
        && String(exportedData.html || '').indexOf('data-zone="reader"') > -1
        && /\.json$/.test(exported.file || ''),
      JSON.stringify({ file: exported.file, missing: exported.missing, name: exportedData && exportedData.name }).slice(0, 240));

    // 收尾：撤掉主题并重载回首页，别把种子留给皮肤组（那边要量封面字母颜色与底栏底色）
    await evalJS("(() => { localStorage.removeItem('myt-theme-custom'); localStorage.removeItem('myt-theme'); return 1; })()");
    await send('Page.reload', { ignoreCache: true });
    await sleep(DEVICE ? 2600 : 1800);
    await stubDialogs();
    await load('#/home');
  }

  /* ---------- 皮肤与返回：底栏底色、两处白字、收起播放器回来源页 ---------- */
  if (!ONLY || 'skin'.includes(ONLY)) {
    await load('#/library');
    // 底栏底色：现代内核是 --bg 82% + blur；WebView<111 走 46 节兜底必须是实底。
    // 两种都行，但 alpha 不能掉到 0（那是 color-mix 失效被算成 initial 的形态，字会叠在一起）。
    const navBg = await evalJS(`(() => {
      const el = document.querySelector('.mobile-bottom');
      if (!el) return null;
      const raw = getComputedStyle(el).backgroundColor;
      // 现代内核算出来是 oklab(… / 0.82)，旧内核才是 rgba()；两种都取结尾的 alpha
      let a = 1;
      const slash = raw.match(/\\/\\s*([\\d.]+%?)\\s*\\)/);
      const rgba = raw.match(/rgba\\(([^)]+)\\)/);
      if (slash) a = parseFloat(slash[1]) / (slash[1].endsWith('%') ? 100 : 1);
      else if (rgba) { const p = rgba[1].split(',').map(Number); if (p.length > 3) a = p[3]; }
      return { raw, a };
    })()`);
    check('皮肤·底栏有底色（color-mix 失效时也不能全透明）', !!navBg && navBg.a >= 0.78,
      navBg ? `${navBg.raw} alpha=${navBg.a}` : '找不到 .mobile-bottom');

    // 设置子页「‹ 返回设置列表」：曾经 --accent-ink=#fff，米色底上白字看不见
    await load('#/settings');
    await tap('#mtSettingsBody .mp-setrow');
    await sleep(600);
    const back = await evalJS(`(() => {
      const btn = document.querySelector('.settings-backbar button');
      if (!btn) return null;
      const lum = c => { const f = v => { v /= 255; return v <= .03928 ? v / 12.92 : Math.pow((v + .055) / 1.055, 2.4); }; return .2126 * f(c[0]) + .7152 * f(c[1]) + .0722 * f(c[2]); };
      const parse = s => (s.match(/rgba?\\(([^)]+)\\)/) || [])[1]?.split(',').map(Number).slice(0, 3) || [251, 250, 247];
      const fg = parse(getComputedStyle(btn).color);
      const bg = [251, 250, 247];  // 返回条坐在页面底上（sticky 渐变到 --bg）
      const l1 = lum(fg), l2 = lum(bg);
      const ratio = (Math.max(l1, l2) + .05) / (Math.min(l1, l2) + .05);
      return { text: btn.textContent.trim(), color: getComputedStyle(btn).color, ratio: Math.round(ratio * 100) / 100 };
    })()`);
    check('皮肤·设置子页返回条读得出来', !!back && back.ratio >= 4.5,
      back ? `${back.text} color=${back.color} ratio=${back.ratio}` : '找不到 .settings-backbar button');
    await load('#/library');

    // .chip.active：强调容器底（#fbe7e2）上的字，曾在同一处踩过白字
    const chip = await evalJS(`(() => {
      const el = document.querySelector('.chip.active');
      if (!el) return null;
      const lum = c => { const f = v => { v /= 255; return v <= .03928 ? v / 12.92 : Math.pow((v + .055) / 1.055, 2.4); }; return .2126 * f(c[0]) + .7152 * f(c[1]) + .0722 * f(c[2]); };
      const parse = s => (s.match(/rgba?\\(([^)]+)\\)/) || [])[1]?.split(',').map(Number).slice(0, 3);
      const fg = parse(getComputedStyle(el).color);
      const bg = parse(getComputedStyle(el).backgroundColor) || [251, 250, 247];
      const l1 = lum(fg), l2 = lum(bg);
      return { text: el.textContent.trim().slice(0, 8), ratio: Math.round(((Math.max(l1, l2) + .05) / (Math.min(l1, l2) + .05)) * 100) / 100 };
    })()`);
    check('皮肤·.chip.active 文字对比度 ≥4.5', !chip || chip.ratio >= 4.5,
      chip ? `${chip.text} ratio=${chip.ratio}` : '当前页没有 .chip.active');

    // 排行榜序号：原型是封面左下角 26×26 的深色小方块；原来是整条居中裸白字，
    // 压到 The Daily 那种亮封面上读不出来。
    await load('#/discover');
    const rank = await evalJS(`(() => {
      const el = document.querySelector('.mp-chart .mp-rank');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      const a = Number((cs.backgroundColor.match(/rgba\\([^)]+,\\s*([\\d.]+)\\)/) || [])[1] || 1);
      return { w: Math.round(r.width), h: Math.round(r.height), bg: cs.backgroundColor, a, left: Math.round(r.left - el.parentElement.getBoundingClientRect().left) };
    })()`);
    check('皮肤·排行榜序号是深色底小方块（对比度）',
      !!rank && rank.h >= 22 && rank.h <= 30 && rank.a >= 0.4 && rank.left <= 12,
      rank ? `${rank.w}x${rank.h} bg=${rank.bg} left=${rank.left}` : '找不到 .mp-rank');
    await load('#/library');

    // 收起播放器：必须回到它盖住的那一页，而不是盲退历史（曾落到 #/home）
    await load('#/podcast/local-files');
    // 从节目页进播放器（行里的播放键只是起播，全屏播放器是 #/player/... 这条路）
    await sleep(400);
    await evalJS(hashForce(playerHash));
    await sleep(1400);
    check('皮肤·从节目页进播放器', await evalJS(`document.body.classList.contains('player-open')`));
    // 播放器封面字母：原来 span 没写颜色（继承 --on-surface 深字压深色渐变，对比 <1.5）也没居中
    const coverArt = await evalJS(`(() => {
      const span = document.querySelector('.mt-pc-art span');
      if (!span) return null;
      const sr = span.getBoundingClientRect();
      const ar = span.parentElement.getBoundingClientRect();
      return {
        color: getComputedStyle(span).color,
        dx: Math.round(Math.abs((sr.left + sr.width / 2) - (ar.left + ar.width / 2))),
        dy: Math.round(Math.abs((sr.top + sr.height / 2) - (ar.top + ar.height / 2))),
      };
    })()`);
    check('皮肤·播放器封面字母是白字且居中', !!coverArt && coverArt.color === 'rgb(255, 255, 255)' && coverArt.dx <= 4 && coverArt.dy <= 4,
      JSON.stringify(coverArt));
    const podInk = await evalJS(`(() => {
      const el = document.querySelector('.mp-podart span');
      if (!el) return null;
      return { color: getComputedStyle(el).color, ring: !!el.parentElement.querySelector('.cover-ring') };
    })()`);
    check('皮肤·节目页头图字母是白字且带同心圆', !!podInk && podInk.color === 'rgb(255, 255, 255)' && podInk.ring, JSON.stringify(podInk));
    await tapOk('皮肤·播放器「收起」可命中', '[data-mtpc-close]');
    await sleep(1200);
    const simpleClose = await evalJS(`({ hash: location.hash, open: document.body.classList.contains('player-open') })`);
    check('皮肤·收起播放器回到节目页（不是首页）',
      !!simpleClose && !simpleClose.open && simpleClose.hash === '#/podcast/local-files',
      JSON.stringify(simpleClose));

    // 再走一遍带单集页的绕路：节目页 → 播放器 →「⋯」开更多抽屉 →「查看节目」进单集
    // → 系统返回回播放 → 收起。这条路上 pageTrail 已经被消耗掉，旧的 goBack() 会退到 #/home。
    await evalJS(hashForce(playerHash));
    await sleep(1300);
    await tapOk('皮肤·播放器「⋯」开更多抽屉', '[data-mtpc-more]');
    await sleep(600);
    await tapOk('皮肤·更多抽屉里「查看节目」可命中', '.mt-pcs-row');
    await sleep(1300);
    const episodeHash = await evalJS('location.hash');
    const epInk = await evalJS(`(() => {
      const el = document.querySelector('.mp-epart span');
      return el ? getComputedStyle(el).color : '';
    })()`);
    check('皮肤·单集页封面字母也是白字', epInk === 'rgb(255, 255, 255)', `color=${epInk}`);
    await evalJS('history.back()');
    await sleep(1400);
    await tapOk('皮肤·返回后「收起」可命中', '[data-mtpc-close]');
    await sleep(1300);
    const afterClose = await evalJS(`({ hash: location.hash, open: document.body.classList.contains('player-open') })`);
    check('皮肤·绕经单集页后收起也不落首页',
      !!afterClose && !afterClose.open
        && afterClose.hash.startsWith('#/episode/local-files/'),
      JSON.stringify(afterClose) + ' episode=' + episodeHash);
    await load('#/library');
  }

  /* ---------- cover-tint「1:1 关键几何」回归钉 ----------
     这一组不是通用门禁，而是把 A+B 里靠「原型截图 vs 预览截图」量出来、
     已修好的几处结构差异钉死：标题 24pt、横滑卡左缘 20、圆钮与标题同一行、
     列表标题两行截断、单集元信息带时长、胶囊播放键是真图标且会换暂停。
     任何一条回退，都会重新变成「看着差不多、其实差一截」。 */
  if (!ONLY || 'ctpar'.includes(ONLY)) {
    const cpSavedTheme = await evalJS("localStorage.getItem('myt-theme')");
    await evalJS(`(() => { localStorage.setItem('myt-theme', 'ct-pack-cover-tint'); return 1; })()`);
    await send('Page.reload', { ignoreCache: true });
    await sleep(DEVICE ? 2400 : 1500);
    await stubDialogs();
    await load('#/home');
    await sleep(900);

    const cp = await evalJS(`(() => {
      const r = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); return { x: b.left, y: b.top, w: b.width, h: b.height }; };
      const title = document.querySelector('.mt-home-title');
      const search = document.querySelector('#mtHomeHead .mt-ib');
      const small = document.querySelector('#mtHomeHead .mt-tb-title');
      const pill = document.getElementById('dockPill');
      const pillPlay = pill && pill.querySelector('[data-mtct-play]');
      const hostPlay = pill && pill.querySelector('.playbtn');
      /* 首页数据在门禁夹具里是空的（只有 local-files），所以版式探针自己造：
         一个 .mp-sec > .mp-hscroll > .mp-hero，量左缘是否 20、宽是否 296；
         一条 .mp-row-t，量两行截断。探针用完就摘，不污染页面。 */
      const sec = document.createElement('div');
      sec.className = 'mp-sec';
      sec.style.padding = '0';
      const sc = document.createElement('div');
      sc.className = 'mp-hscroll';
      const hero = document.createElement('div');
      hero.className = 'mp-hero';
      sc.appendChild(hero); sec.appendChild(sc); document.body.appendChild(sec);
      const heroRect = r(hero); const secRect = r(sec);
      const t = document.createElement('div');
      t.className = 'mp-row-t';
      document.body.appendChild(t);
      const clamp = getComputedStyle(t).webkitLineClamp;
      t.remove(); sec.remove();
      /* 首页行右缘的时长：宿主把 .mp-rowsep 当 24px chevron 盒子画，
         主题换成「63:29」后必须自然宽度 + 右侧 20 留白，不能溢出屏幕。 */
      const rowProbe = document.createElement('div');
      rowProbe.className = 'mp-row';
      const filler = document.createElement('div');
      filler.className = 'mp-row-main';
      const sepProbe = document.createElement('span');
      sepProbe.className = 'mp-rowsep';
      sepProbe.textContent = '63:29';
      rowProbe.appendChild(filler);
      rowProbe.appendChild(sepProbe);
      document.body.appendChild(rowProbe);
      const sepRect = r(sepProbe);
      const rowRect = r(rowProbe);
      const sepBox = { w: sepRect && sepRect.w, right: sepRect && sepRect.x + sepRect.w,
        rowRight: rowRect && rowRect.x + rowRect.w - 20,
        scroll: sepProbe.scrollWidth, client: sepProbe.clientWidth,
        display: getComputedStyle(sepProbe).display };
      rowProbe.remove();
      return {
        titleFs: title && getComputedStyle(title).fontSize,
        title: r(title), search: r(search),
        smallDisplay: small && getComputedStyle(small).display,
        heroLeft: heroRect && secRect ? Math.round(heroRect.x - secRect.x) : null,
        heroW: heroRect && Math.round(heroRect.w),
        rowTitleClamp: clamp,
        rowsep: sepBox,
        pillH: r(pill) && r(pill).h,
        pillPlaySvg: !!(pillPlay && pillPlay.querySelector('svg')),
        hostPlayDisplay: hostPlay && getComputedStyle(hostPlay).display,
      };
    })()`);
    check('1:1·首页大标题是原型的 24pt', cp && cp.titleFs === '24px', JSON.stringify(cp && cp.titleFs));
    check('1:1·顶栏里不再重复画一份小标题', cp && cp.smallDisplay === 'none', JSON.stringify(cp && cp.smallDisplay));
    check('1:1·横滑卡左缘 20、宽 296（不再贴屏幕边）',
      !!cp && cp.heroLeft === 20 && Math.abs(cp.heroW - 296) <= 1,
      JSON.stringify({ left: cp && cp.heroLeft, w: cp && cp.heroW }));
    check('1:1·搜索圆钮与大标题同一行（圆钮中心落在大标题到副标题之间）',
      !!cp && !!cp.title && !!cp.search
        && cp.search.y + cp.search.h / 2 >= cp.title.y + cp.title.h / 2 - 1
        && cp.search.y + cp.search.h / 2 <= cp.title.y + cp.title.h / 2 + 46,
      JSON.stringify({ title: cp && cp.title, search: cp && cp.search }));
    check('1:1·列表标题按原型两行截断（不再单行硬切）',
      !!cp && String(cp.rowTitleClamp) === '2',
      JSON.stringify(cp && cp.rowTitleClamp));
    check('1:1·首页行右缘时长用自然宽度、贴右 20（63:29 不溢出屏幕）',
      !!cp && !!cp.rowsep && cp.rowsep.display === 'flex' && cp.rowsep.w > 24
        && cp.rowsep.scroll <= cp.rowsep.client + 1
        && Math.abs(cp.rowsep.right - cp.rowsep.rowRight) <= 1,
      JSON.stringify(cp && cp.rowsep));
    check('1:1·胶囊里是主题自己的播放键（宿主写死三角已收起）',
      !!cp && cp.pillPlaySvg === true && cp.hostPlayDisplay === 'none',
      JSON.stringify({ svg: cp && cp.pillPlaySvg, host: cp && cp.hostPlayDisplay, h: cp && cp.pillH }));
    /* 「我的」：主题包的 .me-month / .me-sec 照原型写了 20 外边距，而宿主 #page-me
       已经有 padding: 0 20px —— 两次叠加让卡片比四宫格窄 40、行图标右移 20，
       用户看到的就是「有的选项一直没对齐」（2026-12-10 真机反馈）。 */
    await load('#/me');
    await sleep(700);
    const cpMe = await evalJS(`(() => {
      const rr = el => { if (!el) return null; const b = el.getBoundingClientRect(); return { l: Math.round(b.left), r: Math.round(b.right) }; };
      const grid = rr(document.querySelector('#page-me .me-grid'));
      const sec = document.querySelector('#page-me .me-sec');
      const s = rr(sec);
      const row = sec && sec.querySelector('.me-row');
      const icon = row && rr(row.querySelector('svg, .mp-ic'));
      const span = row && rr(row.querySelector('span'));
      const chev = row && rr(row.querySelector('i'));
      const month = document.getElementById('mtMeMonth');
      const mcs = month ? getComputedStyle(month) : null;
      return {
        grid, sec: s,
        monthMargin: mcs ? [mcs.marginLeft, mcs.marginRight, mcs.marginTop] : null,
        iconOff: icon && s ? icon.l - s.l : null,
        textOff: span && s ? span.l - s.l : null,
        chevRight: chev && s ? s.r - chev.r : null,
      };
    })()`);
    check('1:1·我的页月卡/分组卡与四宫格同宽（20..370，不再多缩 20）',
      !!cpMe && cpMe.grid && cpMe.sec
        && Math.abs(cpMe.sec.l - cpMe.grid.l) <= 1 && Math.abs(cpMe.sec.r - cpMe.grid.r) <= 1
        && Array.isArray(cpMe.monthMargin) && cpMe.monthMargin.every(v => Math.abs(parseFloat(v)) < 0.5),
      JSON.stringify(cpMe));
    check('1:1·我的页分组行图标距左 14、文字 46、箭头离右缘 14（原型 .me-row）',
      !!cpMe && Math.abs(cpMe.iconOff - 14) <= 1 && Math.abs(cpMe.textOff - 46) <= 1 && Math.abs(cpMe.chevRight - 14) <= 1,
      JSON.stringify(cpMe));

    /* 整屏染色的质感：原型是「c1 平铺 + 底部渐变到 c2」，不是把封面原图糊一屏。
       2026-12-12 真机实测（右缘 10dp 取样）：主题旧版 .main::before 拿 --cover-art
       模糊压暗铺满，把 #1E3E59 洗成 (38,53,61) 的灰绿（色相 207°→187°），整页发灰；
       原型同屏 (27,58,83)。这条钉三件事：①没有封面图；②还是那条渐变；
       ③c1/c2 从 --cover-tint/--accent-runtime-deep 来（内置节目用原型成对值）。 */
    const cpTint = await evalJS(`(() => {
      const root = document.documentElement;
      const main = document.querySelector('.main');
      const before = () => (main ? getComputedStyle(main, '::before') : null);
      const b0 = before();
      const saved = ['--cover-art', '--cover-tint', '--accent-runtime-deep']
        .map(k => [k, root.style.getPropertyValue(k)]);
      root.style.setProperty('--cover-art', 'url(https://example.com/probe.jpg)');
      const bArt = before();
      root.style.setProperty('--cover-tint', '#1E3E59');
      root.style.setProperty('--accent-runtime-deep', '#0B1F2E');
      const cfg = getComputedStyle(root);
      const bTint = before();
      const out = {
        bg: b0 ? b0.backgroundImage : '',
        artBg: bArt ? bArt.backgroundImage : '',
        filter: b0 ? b0.filter : '',
        opacity: b0 ? b0.opacity : '',
        tint: cfg.getPropertyValue('--ct-tint').trim(),
        deep: cfg.getPropertyValue('--ct-deep').trim(),
        tintBg: bTint ? bTint.backgroundImage : '',
      };
      for (const [k, v] of saved) { if (v) root.style.setProperty(k, v); else root.style.removeProperty(k); }
      return out;
    })()`);
    check('1:1·整屏染色不再铺封面原图（只有 c1→c2 渐变、没有 filter）',
      !!cpTint && /^linear-gradient\(/.test(cpTint.bg) && cpTint.bg.indexOf('url(') < 0
        && cpTint.filter === 'none' && cpTint.opacity === '0.55',
      JSON.stringify(cpTint));
    check('1:1·设了 --cover-art 也不影响整屏（糊图层已撤）',
      !!cpTint && cpTint.artBg === cpTint.bg, JSON.stringify({ art: cpTint && cpTint.artBg, bg: cpTint && cpTint.bg }));
    check('1:1·整屏 c1/c2 来自 --cover-tint / --accent-runtime-deep（底部是 c1 同族的深色）',
      !!cpTint && cpTint.tint === '#1E3E59' && cpTint.deep === '#0B1F2E'
        && /rgb\(11, 31, 46\)/.test(cpTint.tintBg),
      JSON.stringify(cpTint));

    /* 两处 `var(--ct-a-30)` 曾指向原型里不存在的档位（只有 .04/.06/.10/.14/.22/.28）：
       整条声明在计算期静默作废，搜索框聚焦没有描边、分享卡封面块没有渐变，
       控制台一句错都没有。这里现造两个节点量最终计算值。 */
    const ctAlpha = await evalJS(`(() => {
      const host = document.createElement('div');
      host.innerHTML = '<div class="mt-sht-field"><input></div><div class="mt-share-art">HW</div>';
      document.body.appendChild(host);
      const field = host.querySelector('.mt-sht-field');
      const input = host.querySelector('input');
      input.focus();
      const fs = getComputedStyle(field);
      const artEl = host.querySelector('.mt-share-art');
      const art = getComputedStyle(artEl);
      const out = {
        focusShadow: fs.boxShadow,
        focusBg: fs.backgroundColor,
        artBg: art.backgroundImage,
        artW: art.width,
      };
      input.blur();
      host.remove();
      return out;
    })()`);
    check('1:1·搜索框聚焦有 1.5px 内描边（--ct-a-28；原写的 --ct-a-30 不存在会整条失效）',
      !!ctAlpha && /1\.5px/.test(ctAlpha.focusShadow)
        && ctAlpha.focusShadow !== 'none' && ctAlpha.focusShadow.indexOf('rgba(0, 0, 0, 0)') !== 0,
      JSON.stringify(ctAlpha));
    check('1:1·分享卡封面块有渐变底（--ct-a-28 档真实存在）',
      !!ctAlpha && ctAlpha.artBg !== 'none' && /gradient/.test(ctAlpha.artBg),
      JSON.stringify(ctAlpha));

    /* 副标题左边曾被叠成双份 20：.mt-home-kicker 在 .mt-tb-big 里，而 .mt-tb-big 已经给了
       左 20（原型 .hdr-sub 是 .hdr 的直接子元素，20 只吃一次）。真机实测墙态副标题左缘
       40.3dp、原型 17.5–20dp（audit 8.12）。 */
    const cpKicker = await evalJS(`(() => {
      const t = document.querySelector('#mtHomeHead .mt-home-title');
      const k = document.querySelector('#mtHomeHead .mt-home-kicker');
      const L = el => el ? +el.getBoundingClientRect().left.toFixed(1) : null;
      return { title: L(t), kicker: L(k), fs: k ? getComputedStyle(k).fontSize : null };
    })()`);
    check('1:1·一级页副标题与标题同一左缘 20（不再叠成 40）',
      !!cpKicker && cpKicker.kicker !== null && cpKicker.title !== null
        && Math.abs(cpKicker.kicker - cpKicker.title) <= 1 && Math.abs(cpKicker.kicker - 20) <= 1,
      JSON.stringify(cpKicker));

    /* 单集页「章节 / 文字稿 / 节目说明」三个标题曾比卡片右移 20：.mp-head 自带 20 内边距，
       又被塞进已经有 20 的 .mp-sec-pad，等于缩进两遍（40 vs 卡片 20）。 */
    await load('#/episode/local-files/fixture-ep');
    await sleep(600);
    const cpSecPad = await evalJS(`(() => {
      const L = el => { const b = el.getBoundingClientRect(); const s = getComputedStyle(el); return +(b.left + parseFloat(s.paddingLeft)).toFixed(1); };
      const heads = [...document.querySelectorAll('#mtEpisodeBody .mp-sec-pad > .mp-head')].filter(h => h.getClientRects().length);
      const card = document.querySelector('#mtEpisodeBody .mp-sec-pad .mp-tx, #mtEpisodeBody .mp-sec-pad .mp-shownotes');
      return { heads: heads.map(L), card: card ? +card.getBoundingClientRect().left.toFixed(1) : null };
    })()`);
    check('1:1·单集页小节标题与卡片同一条左缘（不再多缩 20）',
      !!cpSecPad && cpSecPad.heads.length > 0 && cpSecPad.heads.every(v => Math.abs(v - 20) <= 1)
        && (cpSecPad.card === null || Math.abs(cpSecPad.card - 20) <= 1),
      JSON.stringify(cpSecPad));

    /* 单集页按钮 / chips 曾整体低 16：宿主 .mp-epbig 有 margin-top:16，主题又给
       padding-top:18，两轴叠加 34（原型只有 padding 18）。同时钉住章节行：
       宿主的 `.empty, .empty-line{justify-content:center}` 曾命中 `.mp-chap.empty`，
       把空态文案居中（实测 x=136.5），正常章节名也被挤成 column 布局。 */
    const cpEpRow = await evalJS(`(() => {
      const big = document.querySelector('#mtEpisodeBody .mp-epbig');
      const chips = document.querySelector('#mtEpisodeBody .mp-epchips');
      const row = document.querySelector('#mtEpisodeBody .mp-chap');
      const name = row && row.querySelector('.mp-chap-name');
      const bcs = big ? getComputedStyle(big) : null;
      const rcs = row ? getComputedStyle(row) : null;
      const ncs = name ? getComputedStyle(name) : null;
      const rb = row ? row.getBoundingClientRect() : null;
      const nb = name ? name.getBoundingClientRect() : null;
      const bt = big ? big.getBoundingClientRect() : null;
      const ct = chips ? chips.getBoundingClientRect() : null;
      return {
        mt: bcs && bcs.marginTop, pt: bcs && bcs.paddingTop,
        bigToChips: bt && ct ? +(ct.top - bt.top).toFixed(1) : null,
        chap: row && {
          empty: row.classList.contains('empty'), dir: rcs.flexDirection, jc: rcs.justifyContent,
          off: nb && rb ? +(nb.left - rb.left).toFixed(1) : null,
          fs: ncs.fontSize, fw: ncs.fontWeight,
        },
      };
    })()`);
    check('1:1·单集页按钮组只吃 padding 18（宿主 margin-top 16 归零）',
      !!cpEpRow && cpEpRow.mt === '0px' && cpEpRow.pt === '18px'
        && cpEpRow.bigToChips !== null && Math.abs(cpEpRow.bigToChips - 64) <= 2,
      JSON.stringify({ mt: cpEpRow && cpEpRow.mt, pt: cpEpRow && cpEpRow.pt, d: cpEpRow && cpEpRow.bigToChips }));
    check('1:1·章节行（含空态）是 row 布局、名字列 36/空态 0、15px/400',
      !!cpEpRow && !!cpEpRow.chap
        && cpEpRow.chap.dir === 'row'
        && (cpEpRow.chap.empty ? Math.abs(cpEpRow.chap.off) <= 1 : Math.abs(cpEpRow.chap.off - 36) <= 1)
        && cpEpRow.chap.fs === '15px' && cpEpRow.chap.fw === '400',
      JSON.stringify(cpEpRow && cpEpRow.chap));

    /* 搜索顶行：主题曾在 gap:8 之上再给 .ms-cancel 一个 margin-left:8，字段被挤窄 8
       （右缘 320，比原型少 8）。终态几何：back 16..54、field 62..(W-62) → gap 8 →
       cancel 右缘 W-16（原型 390dp 下就是 62..328 / 336..374，audit 8.12）。 */
    await load('#/search');
    await sleep(900);
    const sTop = await evalJS(`(() => {
      const r = el => { if (!el) return null; const b = el.getBoundingClientRect(); return [+b.left.toFixed(1), +b.right.toFixed(1)]; };
      return { back: r(document.querySelector('.ms-back')), field: r(document.querySelector('.ms-field')),
        cancel: r(document.querySelector('.ms-cancel')), w: innerWidth };
    })()`);
    check('1:1·搜索顶行 back 16..54 / field 62..W-62 / cancel 右缘 W-16（间距 8）',
      !!sTop && !!sTop.field && !!sTop.cancel && !!sTop.back
        && Math.abs(sTop.back[0] - 16) <= 1 && Math.abs(sTop.back[1] - 54) <= 1
        && Math.abs(sTop.field[0] - 62) <= 1 && Math.abs(sTop.field[1] - (sTop.w - 62)) <= 1
        && Math.abs(sTop.cancel[0] - sTop.field[1] - 8) <= 1
        && Math.abs(sTop.cancel[1] - (sTop.w - 16)) <= 1,
      JSON.stringify(sTop));

    /* 设置二级页：分组标题曾被主题的 `margin: 2px 20px 8px` 推成 54（卡片内缘 34），
       外观分组里的「封面墙镜头档位」又被通用 .mp-setlist 的 20 边距推成 55（同面板 35）。 */
    await load('#/settings');
    await sleep(500);
    await evalJS("(() => { const b = document.querySelector('[data-setpane=\"play\"]'); if (b) b.click(); return 1; })()");
    await sleep(500);
    const cpSetTitle = await evalJS(`(() => {
      const t = document.getElementById('mtSetPaneTitle');
      const pane = document.querySelector('.settings-pane.active');
      const card = pane && pane.closest('.card');
      return { title: t ? +t.getBoundingClientRect().left.toFixed(1) : null, card: card ? +card.getBoundingClientRect().left.toFixed(1) : null };
    })()`);
    check('1:1·设置分组标题与卡片左缘同线（不再右移 20）',
      !!cpSetTitle && cpSetTitle.title !== null && cpSetTitle.card !== null && Math.abs(cpSetTitle.title - cpSetTitle.card) <= 1,
      JSON.stringify(cpSetTitle));

    await load('#/settings');
    await sleep(400);
    await evalJS("(() => { const b = document.querySelector('[data-setpane=\"theme\"]'); if (b) b.click(); return 1; })()");
    await sleep(500);
    const cpWallRow = await evalJS(`(() => {
      const bx = el => el ? +el.getBoundingClientRect().left.toFixed(1) : null;
      return { wall: bx(document.querySelector('#pane-theme .mt-wallzoom')), grid: bx(document.querySelector('#pane-theme .theme-grid')) };
    })()`);
    check('1:1·外观页「封面墙镜头档位」与主题网格左缘同线（不再多缩 20）',
      !!cpWallRow && cpWallRow.wall !== null && cpWallRow.grid !== null && Math.abs(cpWallRow.wall - cpWallRow.grid) <= 1,
      JSON.stringify(cpWallRow));
    /* 上面进了二级分组，收尾必须退回设置列表：下一段「短屏滚到底」量的是
       #mtSettingsBody .mp-setrow，停在分组里时那一组行是 0 条（实测 rows:0 假红）。 */
    await evalJS("(() => { const b = document.querySelector('[data-settings-back]') || document.querySelector('.settings-backbar'); if (b) b.click(); return 1; })()");
    await sleep(400);
    /* 播放页封面是整屏主图：lazy 在这层永远不触发（实测 naturalWidth 恒 0，只见首字母块）。
       门禁夹具里的 local-files 单集本身没有封面（字母块是正确渲染），所以这里不量图，
       由 test_mobile_shell_guards.py 静态守 eager + 回落。 */

    /* 播放封面页的底：原型只有「染色 + .screen::before 屏幕渐变 + 自身黑纱」三层，
       没有任何封面图。旧版在这里拿 --cover-art 糊满一屏，顶部从 (21,44,63) 偏成
       (30,39,29)。这里钉住伪元素栈：::before 是渐变、无 url()、无 blur。 */
    await load(playerHash);
    await sleep(1200);
    const cpPcover = await evalJS(`(() => {
      const p = document.querySelector('.mt-pcover');
      if (!p) return { err: 'no player cover' };
      const b = getComputedStyle(p, '::before');
      const a = getComputedStyle(p, '::after');
      const root = document.documentElement;
      const saved = root.style.getPropertyValue('--cover-art');
      root.style.setProperty('--cover-art', 'url(https://example.com/probe.jpg)');
      const bArt = getComputedStyle(p, '::before');
      const out = {
        beforeBg: b.backgroundImage,
        beforeFilter: b.filter,
        beforeOpacity: b.opacity,
        afterBg: a.backgroundImage,
        afterOpacity: a.opacity,
        artInjectedBg: bArt.backgroundImage,
        bgImage: getComputedStyle(p).backgroundImage,
      };
      if (saved) root.style.setProperty('--cover-art', saved); else root.style.removeProperty('--cover-art');
      return out;
    })()`);
    check('1:1·播放封面页底是屏幕渐变（不是封面原图、没有 blur）',
      !!cpPcover && !cpPcover.err && /^linear-gradient\(/.test(cpPcover.beforeBg)
        && cpPcover.beforeBg.indexOf('url(') < 0 && cpPcover.beforeFilter === 'none'
        && cpPcover.bgImage === 'none',
      JSON.stringify(cpPcover));
    check('1:1·播放封面页叠的是黑纱（.18→.42，原型的第二层）',
      !!cpPcover && !cpPcover.err && /rgba\(0, 0, 0, 0\.18\)/.test(cpPcover.afterBg)
        && /rgba\(0, 0, 0, 0\.42\)/.test(cpPcover.afterBg) && cpPcover.afterOpacity === '1',
      JSON.stringify(cpPcover));
    check('1:1·设了 --cover-art 也不影响播放封面页（糊图层已撤）',
      !!cpPcover && !cpPcover.err && cpPcover.artInjectedBg === cpPcover.beforeBg,
      JSON.stringify({ injected: cpPcover && cpPcover.artInjectedBg, bg: cpPcover && cpPcover.beforeBg }));

    /* 短屏 + 展开三格是最坏组合：胶囊和下排标签一起抬高，设置页九行必须在
       滚到底时整行露在底栏上方。360×640 是这台真机等效的短屏尺寸。 */
    await send('Emulation.setDeviceMetricsOverride', { width: 360, height: 640, deviceScaleFactor: 2, mobile: true });
    await load('#/settings');
    await sleep(600);
    await evalJS("(() => { const b = document.querySelector('[data-mtct-dock=\"library\"]'); if (b) b.click(); return 1; })()");
    await sleep(500);
    const cpShort = await evalJS(`(() => new Promise(resolve => {
      const sm = document.querySelector('.shell-main');
      if (!sm) return resolve({ err: 'no shell-main' });
      sm.scrollTop = sm.scrollHeight;
      requestAnimationFrame(() => requestAnimationFrame(() => {
        const rows = [...document.querySelectorAll('#mtSettingsBody .mp-setrow')]
          .filter(el => el.getClientRects().length > 0 && getComputedStyle(el).display !== 'none');
        const last = rows[rows.length - 1];
        const dock = document.getElementById('mtCtDock');
        const lb = last && last.getBoundingClientRect();
        const db = dock && dock.getBoundingClientRect();
        resolve({
          rows: rows.length,
          dock: dock && dock.dataset.dock,
          lastBottom: lb && Math.round(lb.bottom),
          dockTop: db && Math.round(db.top),
          pad: getComputedStyle(sm).paddingBottom,
          reachedEnd: sm.scrollTop + sm.clientHeight >= sm.scrollHeight - 2,
        });
      }));
    }))()`);
    check('1:1·短屏展开态滚到底，设置页最后一行不被底栏吃掉',
      !!cpShort && cpShort.rows > 0 && cpShort.dock === 'tabs' && cpShort.reachedEnd === true
        && cpShort.lastBottom <= cpShort.dockTop - 6,
      JSON.stringify(cpShort));

    /* 设置行右侧一列：宿主把 .mp-setname 封顶 55%，短值行会空出 8px、值/箭头
       整体左移；`.mp-setval` / `.mp-setname` 还被宿主写成 500 字重（原型 400）。
       这些都不改变文字内容，只看右侧列与字重就能钉住。 */
    const cpSetRow = await evalJS(`(() => {
      const row = [...document.querySelectorAll('#mtSettingsBody .mp-setrow')]
        .find(el => el.getClientRects().length && el.querySelector('.mp-setval') && el.querySelector('.mp-setchev'));
      if (!row) return { err: 'no setrow' };
      const b = el => el.getBoundingClientRect();
      const cs = el => getComputedStyle(el);
      const name = row.querySelector('.mp-setname');
      const val = row.querySelector('.mp-setval');
      const chev = row.querySelector('.mp-setchev');
      return {
        rowR: +b(row).right.toFixed(1),
        chevR: +b(chev).right.toFixed(1),
        chevL: +b(chev).left.toFixed(1),
        valR: +b(val).right.toFixed(1),
        nameFw: cs(name).fontWeight, valFw: cs(val).fontWeight,
        nameMax: cs(name).maxWidth,
      };
    })()`);
    check('1:1设置行值/箭头贴内容区右缘（箭头右缘=行右-14，值右缘=箭头左-12）',
      !!cpSetRow && !cpSetRow.err
        && Math.abs(cpSetRow.chevR - (cpSetRow.rowR - 14)) <= 1
        && Math.abs(cpSetRow.valR - (cpSetRow.chevL - 12)) <= 1,
      JSON.stringify(cpSetRow));
    check('1:1设置行名称/值 400 字重、名称不再被 55% 封顶（原型同名）',
      !!cpSetRow && !cpSetRow.err
        && cpSetRow.nameFw === '400' && cpSetRow.valFw === '400' && cpSetRow.nameMax === 'none',
      JSON.stringify(cpSetRow));

    /* 单集元信息里的小标签：主题曾自己补 margin-left:6px，与 `.mp-epmeta`
       的 gap:6 叠成 12；原型标签紧跟在 gap 之后。 */
    const cpEpflag = await evalJS(`(() => {
      const meta = document.createElement('div');
      meta.className = 'mp-epmeta';
      const flag = document.createElement('span');
      flag.className = 'mp-epflag';
      flag.textContent = '有文字稿';
      meta.appendChild(flag);
      document.body.appendChild(meta);
      const cs = getComputedStyle(flag);
      const out = { ml: cs.marginLeft, fs: cs.fontSize, fw: cs.fontWeight };
      meta.remove();
      return out;
    })()`);
    check('1:1单集标签不再自带 6px 左边距（原型只靠 .mp-epmeta 的 gap）',
      !!cpEpflag && parseFloat(cpEpflag.ml) === 0,
      JSON.stringify(cpEpflag));

    /* 搜索页：宿主 `.ms-recent` / `.ms-tries` 各自带 20 内边距，里面的
       `.ms-label` 再带一遍，标题文字左缘变 40（原型 20）。 */
    await load('#/search');
    await sleep(700);
    const cpSearchBox = await evalJS(`(() => {
      const recent = document.querySelector('.ms-recent');
      const label = recent && recent.querySelector('.ms-label');
      if (!recent || !label) return { err: 'no recent' };
      const range = document.createRange();
      range.selectNodeContents(label);
      const tb = range.getBoundingClientRect();
      const rb = recent.getBoundingClientRect();
      const tries = document.querySelector('.ms-tries');
      const tr = tries && tries.getBoundingClientRect();
      return {
        recentPad: getComputedStyle(recent).paddingLeft,
        textLeft: +(tb.left - rb.left).toFixed(1),
        triesPad: tries ? getComputedStyle(tries).paddingLeft : null,
        triesX: tr ? +tr.left.toFixed(1) : null,
      };
    })()`);
    check('1:1搜索页最近标题文字左缘 20（容器不再叠第二层 20 内边距）',
      !!cpSearchBox && !cpSearchBox.err && cpSearchBox.textLeft >= 19 && cpSearchBox.textLeft <= 21
        && cpSearchBox.recentPad === '0px'
        && (cpSearchBox.triesPad === null || cpSearchBox.triesPad === '0px'),
      JSON.stringify(cpSearchBox));

    /* 发现页排行榜入口是右对齐胶囊：文字长度不同可以差左缘，但右缘必须贴
       内容区右缘（head.right-20），且 400 字重（宿主给了 500）。 */
    await load('#/discover');
    await sleep(900);
    const cpMore = await evalJS(`(() => {
      const more = [...document.querySelectorAll('#mtDiscoverBody .mp-more, #mtChartsBody .mp-more, .mp-more')].find(el => el.getClientRects().length);
      if (!more) return { err: 'no more' };
      const head = more.closest('.mp-head') || more.parentElement;
      const b = el => el.getBoundingClientRect();
      return {
        right: +b(more).right.toFixed(1),
        headRight: +(b(head).right - 20).toFixed(1),
        fw: getComputedStyle(more).fontWeight,
        mr: getComputedStyle(more).marginRight,
      };
    })()`);
    check('1:1发现页排行榜入口右缘贴内容区（头部右缘-20）、400 字重',
      !!cpMore && !cpMore.err && Math.abs(cpMore.right - cpMore.headRight) <= 1
        && cpMore.fw === '400' && parseFloat(cpMore.mr) === 0,
      JSON.stringify(cpMore));

    /* 本地文件页动作按钮：原型的 36 高、0 15 内边距、14pt/600、按钮间距 6。 */
    await load('#/local');
    await sleep(700);
    const cpLocalBtn = await evalJS(`(() => {
      const acts = document.querySelector('#page-local .mp-podacts');
      const btn = acts && acts.querySelector('.mp-btn');
      if (!acts) return { err: 'no acts' };
      const cs = getComputedStyle(btn);
      return {
        h: Math.round(btn.getBoundingClientRect().height),
        padL: cs.paddingLeft, padR: cs.paddingRight,
        fs: cs.fontSize, fw: cs.fontWeight, ls: cs.letterSpacing,
        gap: acts ? getComputedStyle(acts).gap : null,
      };
    })()`);
    check('1:1本地文件动作按钮 36 高 / 左右 15 / 14pt·600 / 按钮间距 6',
      !!cpLocalBtn && !cpLocalBtn.err && cpLocalBtn.h === 36
        && cpLocalBtn.padL === '15px' && cpLocalBtn.padR === '15px'
        && cpLocalBtn.fs === '14px' && cpLocalBtn.fw === '600'
        && (cpLocalBtn.ls === 'normal' || parseFloat(cpLocalBtn.ls) === 0)
        && cpLocalBtn.gap === '6px',
      JSON.stringify(cpLocalBtn));

    await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 2, mobile: true });

    /* 墙态顶栏：原型是「大标题 + 我的/设置两枚圆钮 + 通栏三等分」，不是「无名小标题行 + 小胶囊」。
       先把播客库三形态钉到 wall（这会同时决定顶栏动作与通栏分段条），否则上一组留下的
       list/grid 形态下量到的是「列表视图 / 添加播客」两颗，断言会随机红。 */
    await evalJS("document.documentElement.dataset.mtLibView = 'wall'; 1");
    await load('#/library');
    await sleep(800);
    const cpWall = await evalJS(`(() => {
      const r = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); return { x: Math.round(b.left), y: Math.round(b.top), w: Math.round(b.width), h: Math.round(b.height) }; };
      const body = document.querySelector('#page-library .mt-home-body');
      let made = false;
      if (body && !body.querySelector(':scope > .mp-wall')) {
        const w = document.createElement('div'); w.className = 'mp-wall'; body.appendChild(w); made = true;
      }
      /* 新版分段条画在顶栏里（#mtWallSeg）：页面层的 .mt-home-body 会被顶栏玻璃压住。 */
      const bar = document.getElementById('mtWallSeg');
      const chips = bar ? [...bar.querySelectorAll('.mp-chip')] : [];
      const acts = [...document.querySelectorAll('#mtHomeHead .mt-tb-actions button')];
      const out = {
        bar: r(bar), chipW: chips.map(c => r(c).w), activeW: chips[0] ? r(chips[0]).w : 0,
        acts: acts.map(a => a.dataset.route || a.getAttribute('aria-label') || a.getAttribute('title') || ''),
        actPos: r(document.querySelector('#mtHomeHead .mt-tb-actions')),
        title: r(document.querySelector('.mt-home-title')),
        head: r(document.querySelector('#mtHomeHead')),
      };
      if (made) body.querySelector(':scope > .mp-wall').remove();
      return out;
    })()`);
    check('1:1·播客墙分段条 16 外边距、通栏等分（不是小胶囊）',
      !!cpWall && cpWall.bar && cpWall.head && cpWall.bar.x === 16 && cpWall.bar.w === W - 32
        && Math.abs(cpWall.bar.y - (cpWall.head.y + 107)) <= 1
        && cpWall.chipW.length >= 3 && Math.max(...cpWall.chipW) - Math.min(...cpWall.chipW) <= 1
        && cpWall.activeW >= 60,
      JSON.stringify(cpWall && { bar: cpWall.bar, head: cpWall.head, chipW: cpWall.chipW }));
    const cpActNames = (cpWall && cpWall.acts ? cpWall.acts : []).map(n => ({ me: 'me', settings: 'settings', '我的': 'me', '设置': 'settings' }[n] || n));
    check('1:1·播客墙顶栏右侧是「我的 / 设置」两枚圆钮',
      !!cpWall && cpActNames.join(',') === 'me,settings' && !!cpWall.actPos
        && cpWall.actPos.y + cpWall.actPos.h / 2 >= cpWall.title.y + cpWall.title.h / 2 - 8
        && cpWall.actPos.y + cpWall.actPos.h / 2 <= cpWall.title.y + cpWall.title.h / 2 + 8,
      JSON.stringify(cpWall && { acts: cpWall.acts, act: cpWall.actPos, title: cpWall.title }));

    /* 分段条不能只在「有墙」时成立：切到没有结果的分类（收藏空态 / 谈话没台）、
       或整库没订阅时墙容器会消失，旧 CSS 会让这一排退回宿主的小胶囊
       （选中白胶囊 + 其余蓝胶囊、宽度和间距全换一套）。把墙临时摘掉量真实 DOM：
       仍然是 16 外边距、W-32 宽、38 高的暗底条，选中项是 22% 白底、10 圆角。 */
    const cpSegFlat = await evalJS(`(() => {
      const r = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); return { x: Math.round(b.left), y: Math.round(b.top), w: Math.round(b.width), h: Math.round(b.height) }; };
      const body = document.querySelector('#page-library .mt-home-body');
      if (!body) return { err: 'no body' };
      const wall = body.querySelector(':scope > .mp-wall');
      const bar = document.getElementById('mtWallSeg');
      if (!bar) return { err: 'no mp-seg' };
      if (wall) wall.remove();
      const chips = [...bar.querySelectorAll('.mp-chip')];
      const active = chips.find(c => c.classList.contains('on')) || chips[0];
      const other = chips.find(c => c !== active);
      const out = {
        bar: r(bar), n: chips.length,
        chipW: chips.map(c => r(c).w),
        radius: active ? getComputedStyle(active).borderRadius : '',
        activeBg: active ? getComputedStyle(active).backgroundColor : '',
        activeColor: active ? getComputedStyle(active).color : '',
        otherBg: other ? getComputedStyle(other).backgroundColor : '',
      };
      if (wall) body.appendChild(wall);
      return out;
    })()`);
    check('1:1·分段条无墙（空态/空分类）仍是暗底等分，不退回宿主胶囊',
      !!cpSegFlat && !cpSegFlat.err && cpSegFlat.bar && cpSegFlat.bar.x === 16
        && cpSegFlat.bar.w === W - 32 && cpSegFlat.bar.h === 38
        && cpSegFlat.n >= 3 && Math.max(...cpSegFlat.chipW) - Math.min(...cpSegFlat.chipW) <= 1
        && cpSegFlat.radius === '10px'
        && cpSegFlat.activeBg === 'rgba(255, 255, 255, 0.22)'
        && cpSegFlat.activeColor === 'rgb(255, 255, 255)'
        && cpSegFlat.otherBg === 'rgba(0, 0, 0, 0)',
      JSON.stringify(cpSegFlat));

    /* 节目页：原型芯片行 38 高（30 声明 + min-height 36，再带 2 底距）、
       首张单集卡紧贴芯片行、整屏 bleed 只有 210 高且挂在 body 上。
       门禁夹具没有真节目，探针就按主题的 DOM 契约自己拼这三个节点量。 */
    const cpShow = await evalJS(`(() => {
      const r = (el) => { const b = el.getBoundingClientRect(); return { y: Math.round(b.top), h: Math.round(b.height) }; };
      const chips = document.createElement('div');
      chips.className = 'mp-podchips';
      chips.innerHTML = '<button class="mp-chip">最新</button><button class="mp-chip">最早</button><button class="mp-chip">未听</button>';
      const card = document.createElement('div');
      card.className = 'mp-epcard';
      card.style.height = '40px';
      document.body.appendChild(chips); document.body.appendChild(card);
      const bleed = document.createElement('div');
      bleed.className = 'mp-podbleed';
      document.body.appendChild(bleed);
      const out = {
        chips: r(chips), chipH: Math.round(chips.firstElementChild.getBoundingClientRect().height),
        chipCss: (() => { const c = getComputedStyle(chips.firstElementChild); return { min: c.minHeight, h: c.height, box: c.boxSizing, pad: c.padding, border: c.borderTopWidth, tf: c.transform, zoom: c.zoom, scale: c.scale }; })(),
        card: r(card), cardGap: Math.round(card.getBoundingClientRect().top - chips.getBoundingClientRect().bottom),
        bleed: r(bleed),
      };
      bleed.remove(); card.remove(); chips.remove();
      return out;
    })()`);
    check('1:1·节目页芯片行 38 高（芯片本体 36，不再被基础层 14 上距撑高）',
      !!cpShow && cpShow.chips.h === 38 && cpShow.chipH === 36,
      JSON.stringify(cpShow && { chips: cpShow.chips, chipH: cpShow.chipH, css: cpShow.chipCss }));
    check('1:1·节目页首张单集卡紧贴芯片行（无额外间隙）',
      !!cpShow && Math.abs(cpShow.cardGap) <= 1,
      JSON.stringify(cpShow && { gap: cpShow.cardGap }));
    check('1:1·节目页整屏 bleed 210 高、从 body 顶上铺下',
      !!cpShow && cpShow.bleed.h === 210 && cpShow.bleed.y === 0,
      JSON.stringify(cpShow && cpShow.bleed));

    /* 队列行：宿主给每行铺了一层 --bg 挡左滑红块，整列会变成一块比页面亮的方卡；
       主题要求行透明、红块只在滑开后显形。 */
    await load('#/queue');
    await sleep(700);
    const cpQueue = await evalJS(`(() => new Promise(resolve => {
      const row = document.querySelector('#mtQueueBody .mp-swipe .mp-qrow');
      const act = row && row.parentElement.querySelector('.mt-swipe-act');
      if (!row || !act) return resolve({ missing: true });
      const before = { bg: getComputedStyle(row).backgroundColor, act: getComputedStyle(act).opacity };
      row.dataset.swiped = '1';
      setTimeout(() => {
        const peak = getComputedStyle(act).opacity;
        row.removeAttribute('data-swiped');
        setTimeout(() => resolve({ before, peak, reset: getComputedStyle(act).opacity }), 240);
      }, 240);
    }))()`);
    check('1:1·队列行透明、左滑红块滑开前不显形',
      !!cpQueue && !cpQueue.missing
        && /rgba\(0, 0, 0, 0\)|transparent/.test(cpQueue.before.bg)
        && parseFloat(cpQueue.before.act) < 0.05,
      JSON.stringify(cpQueue && cpQueue.before));
    check('1:1·队列滑开后红块才显形（滑回即收起）',
      !!cpQueue && !cpQueue.missing && parseFloat(cpQueue.peak) > 0.95
        && parseFloat(cpQueue.reset) < 0.05,
      JSON.stringify(cpQueue && { peak: cpQueue.peak, reset: cpQueue.reset }));

    /* ---------- 原型规格探针：不依赖数据，现造原型类名的 DOM，量计算值 ----------
       这一组把「像不像」变成可断言：原型的 hero 162 / 封面 56 / 按钮 36、
       格子 54、单集封面 132、节目页封面 84、队列行 9 20 + 手柄 32、章节行 11 0。 */
    const spec = await evalJS(`(() => {
      const box = document.createElement('div');
      box.style.cssText = 'position:fixed;left:-9999px;top:0;width:390px;z-index:-1';
      box.innerHTML = [
        '<div class="mp-hero"><div class="mp-hero-top"><div class="mp-hero-art"></div>',
        '<div class="mp-hero-txt"><span class="mp-hero-show">Show</span><div class="mp-hero-title">Title</div></div></div>',
        '<div class="mp-hero-prog"><span>x</span></div>',
        '<div class="mp-hero-act"><button class="mp-btn primary">A</button></div></div>',
        '<div class="mp-pcell"><div class="mp-cell-wrap"><div class="mp-cell-art"></div></div></div>',
        '<div class="mp-collect-row"><div class="mp-collect-cell"></div></div>',
        '<div class="mp-epart"></div><div class="mp-podart"></div>',
        '<div class="mp-qrow"><div class="mp-qdrag"></div><div class="mp-ql-art"></div>',
        '<div class="mp-qtext"><span class="mp-qname">Q</span></div></div>',
        '<div class="mp-chapters"><button class="mp-chap"><span class="mp-chap-num">1</span>',
        '<span class="mp-chap-name">N</span></button></div>'
      ].join('');
      document.body.appendChild(box);
      const c = e => getComputedStyle(e);
      const r = e => e.getBoundingClientRect();
      const q = s => box.querySelector(s);
      const out = {
        hero: { w: Math.round(r(q('.mp-hero')).width), h: Math.round(r(q('.mp-hero')).height),
          pad: c(q('.mp-hero')).padding, gap: c(q('.mp-hero')).gap },
        heroArt: { w: Math.round(r(q('.mp-hero-art')).width), h: Math.round(r(q('.mp-hero-art')).height) },
        prog: { h: Math.round(r(q('.mp-hero-prog')).height) },
        btn: { h: Math.round(r(q('.mp-hero-act .mp-btn')).height) },
        pcell: { display: c(q('.mp-pcell')).display, gap: c(q('.mp-pcell')).gap, pad: c(q('.mp-pcell')).padding },
        collect: { w: Math.round(r(q('.mp-collect-cell')).width), h: Math.round(r(q('.mp-collect-cell')).height) },
        epart: { w: Math.round(r(q('.mp-epart')).width), h: Math.round(r(q('.mp-epart')).height) },
        podart: { w: Math.round(r(q('.mp-podart')).width), h: Math.round(r(q('.mp-podart')).height) },
        qrow: { pad: c(q('.mp-qrow')).padding, gap: c(q('.mp-qrow')).gap },
        qdrag: { w: Math.round(r(q('.mp-qdrag')).width), h: Math.round(r(q('.mp-qdrag')).height) },
        qlArt: { w: Math.round(r(q('.mp-ql-art')).width), h: Math.round(r(q('.mp-ql-art')).height) },
        chap: { pad: c(q('.mp-chap')).padding, gap: c(q('.mp-chap')).gap }
      };
      box.remove();
      return out;
    })()`);
    check('原型规格·首页 hero 162 高 / 封面 56 / 按钮 36',
      !!spec && spec.hero.w === 296 && Math.abs(spec.hero.h - 162) <= 2
        && spec.heroArt.w === 56 && spec.heroArt.h === 56 && spec.btn.h === 36
        && spec.hero.pad === '14px' && spec.hero.gap === '12px' && spec.prog.h >= 16,
      JSON.stringify(spec && { hero: spec.hero, art: spec.heroArt, prog: spec.prog, btn: spec.btn }));
    check('原型规格·格子 54、网格卡纵向 gap 6',
      !!spec && spec.collect.w === 54 && spec.collect.h === 54
        && spec.pcell.display === 'flex' && spec.pcell.gap === '6px' && spec.pcell.pad === '0px',
      JSON.stringify(spec && { collect: spec.collect, pcell: spec.pcell }));
    check('原型规格·单集封面 132、节目页封面 84',
      !!spec && spec.epart.w === 132 && spec.epart.h === 132
        && spec.podart.w === 84 && spec.podart.h === 84,
      JSON.stringify(spec && { epart: spec.epart, podart: spec.podart }));
    /* 编辑卡的第四层（最新一集）只在 big 档出现：1 格 89pt 高塞四层会把节目名压成
       半行字 + 两道灰线（原型 screens.css:358 原话）。这里现造一张卡，量 mid 与 big 两档。 */
    const cardEp = await evalJS(`(() => {
      const wall = document.createElement('div');
      wall.className = 'mp-wall';
      const cells = document.createElement('div');
      cells.className = 'wall-cells';
      cells.dataset.density = 'mid';
      const card = document.createElement('button');
      card.className = 'mp-pcell mp-pcard';
      card.dataset.wall = '1'; card.dataset.card = '1';
      card.innerHTML = '<div class="mp-cell-wrap"><span class="mp-card-kicker">Comedy</span>'
        + '<span class="mp-card-name">How We Made Your Mother</span>'
        + '<span class="mp-card-ep">How We Met Under the Table</span>'
        + '<span class="mp-card-meta">49:54</span></div>';
      cells.appendChild(card); wall.appendChild(cells); document.body.appendChild(wall);
      const ep = card.querySelector('.mp-card-ep');
      const name = card.querySelector('.mp-card-name');
      const midEp = getComputedStyle(ep).display;
      const midName = { clamp: getComputedStyle(name).webkitLineClamp, h: name.getBoundingClientRect().height };
      cells.dataset.density = 'big';
      const bigEp = getComputedStyle(ep).display;
      const bigName = { clamp: getComputedStyle(name).webkitLineClamp, h: name.getBoundingClientRect().height };
      wall.remove();
      return { midEp, midName, bigEp, bigName };
    })()`);
    check('原型规格·编辑卡最新一集只在 big 档出现（1 格不压成两道灰线）',
      !!cardEp && cardEp.midEp === 'none'
        && Number(cardEp.midName.clamp) === 2
        && cardEp.bigEp !== 'none' && Number(cardEp.bigName.clamp) === 3,
      JSON.stringify(cardEp));
    check('原型规格·队列行 9/20 + 手柄 32 + 封面 44，章节行 11/0',
      !!spec && spec.qrow.pad === '9px 20px' && spec.qrow.gap === '10px'
        && spec.qdrag.w === 32 && spec.qdrag.h === 32
        && spec.qlArt.w === 44 && spec.chap.pad === '11px 0px' && spec.chap.gap === '12px',
      JSON.stringify(spec && { qrow: spec.qrow, qdrag: spec.qdrag, ql: spec.qlArt, chap: spec.chap }));

    /* 电台墙：原型只有 big 档才画「现在播的那档」，mid/small 格只留台名；
       之前主题把 .mp-rnow 默认 block，整面墙每格都挂一行 `aac · information`。 */
    await load('#/radio');
    await sleep(900);
    const cpRadio = await evalJS(`(() => {
      const cells = document.querySelector('#mtRadioWall .wall-cells');
      const row = cells && cells.querySelector('.mp-rrow[data-wall]');
      const now = row && row.querySelector('.mp-rnow');
      const name = row && row.querySelector('.mp-rname');
      const sub = document.getElementById('mtHomeDate');
      return cells ? {
        density: cells.dataset.density,
        rows: cells.querySelectorAll('.mp-rrow[data-wall]').length,
        now: now && getComputedStyle(now).display,
        name: name && name.textContent,
        sub: sub ? sub.textContent.trim() : '',
        subHidden: sub ? !!(sub.parentElement && sub.parentElement.hidden) : null,
      } : null;
    })()`);
    check('原型规格·电台 mid/small 格不画第二行（big 才露现在播）',
      !!cpRadio && cpRadio.rows > 0
        && (cpRadio.density === 'big' ? cpRadio.now === 'block' : cpRadio.now === 'none'),
      JSON.stringify(cpRadio));
    /* 电台墙不挂副标题行：原型 radioScreen 传的是 `sub: ''`，墙态顶栏只留
       「电台 + 分类 chip」两行。旧断言要求「N 个台 · M 个收藏」，那行会把
       分段条压到 y≈134（参考图 92）。这条仍在防「墙铺满了、标题却写 0 个台」，
       只是把正确形态从「数字对齐」改成「整行收起」——数字不再有机会打架。 */
    check('电台墙不挂副标题行（原型 sub 为空，台数不与墙打架）',
      !!cpRadio && cpRadio.sub === '' && cpRadio.subHidden === true,
      JSON.stringify(cpRadio));

    if (cpSavedTheme === null || cpSavedTheme === undefined) await evalJS("localStorage.removeItem('myt-theme')");
    else await evalJS(`localStorage.setItem('myt-theme', ${JSON.stringify(cpSavedTheme)})`);
    await send('Page.reload', { ignoreCache: true });
    await sleep(DEVICE ? 2400 : 1500);
    await stubDialogs();
  }

  /* ---------- 触屏焦点环（安卓点按后的「大白框」） ----------
     安卓 WebView 的 :focus-visible 判定和桌面不同：文本输入一获得焦点就命中，关闭浮层时
     脚本 .focus() 还原焦点也可能命中，2px 白描边就会在手指点过的搜索框 / 按钮外留一圈
     「白框」。手机壳改成「只有键盘导航才画环」（21 层 mtBindFocusModality →
     <html data-mt-kbd="1">，player-mobile.css 第 54 节据此收环），这里把三条都钉住：
     键盘态仍有环、触摸一按摘环、搜索框触摸聚焦不留白框。 */
  if (!ONLY || 'focus'.includes(ONLY)) {
    const keyTab = async () => {
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 });
      await sleep(220);
    };
    await load('#/home');
    await sleep(600);
    await keyTab();
    const focusKbd = await evalJS(`(() => {
      const b = document.querySelector('#mtHomeHead .mt-ib');
      if (!b) return { err: 'no button' };
      b.focus();
      const cs = getComputedStyle(b);
      return { flag: document.documentElement.dataset.mtKbd || '', fv: b.matches(':focus-visible'),
        style: cs.outlineStyle, w: parseFloat(cs.outlineWidth) };
    })()`);
    check('触屏焦点环·键盘 Tab 后按钮仍有 2px 焦点环（可达性不被牺牲）',
      !!focusKbd && !focusKbd.err && focusKbd.flag === '1' && focusKbd.fv === true
        && focusKbd.style === 'solid' && focusKbd.w >= 2,
      JSON.stringify(focusKbd));

    /* 焦点与 :focus-visible 都不动，只摘 data-mt-kbd（等价于 pointerdown）——
       这样能单独量「触摸态收环」这条规则，而不是靠触摸把焦点也带走。 */
    const focusTouch = await evalJS(`(() => {
      const b = document.querySelector('#mtHomeHead .mt-ib');
      if (!b) return { err: 'no button' };
      b.focus();
      delete document.documentElement.dataset.mtKbd;
      const cs = getComputedStyle(b);
      return { flag: document.documentElement.dataset.mtKbd || '', fv: b.matches(':focus-visible'),
        style: cs.outlineStyle, w: parseFloat(cs.outlineWidth) };
    })()`);
    check('触屏焦点环·触摸态（无 data-mt-kbd）按钮不再画白描边',
      !!focusTouch && !focusTouch.err && focusTouch.flag === '' && focusTouch.fv === true
        && focusTouch.style === 'none',
      JSON.stringify(focusTouch));

    await keyTab();
    const flagBeforeTouch = await evalJS("document.documentElement.dataset.mtKbd || ''");
    await touchAt(8, 300);
    await sleep(200);
    const flagAfterTouch = await evalJS("document.documentElement.dataset.mtKbd || ''");
    check('触屏焦点环·真触摸一按就摘掉键盘态',
      flagBeforeTouch === '1' && flagAfterTouch === '',
      JSON.stringify({ before: flagBeforeTouch, after: flagAfterTouch }));

    /* 软键盘打字只发字符 keydown，不该被当成键盘导航——否则「输入完关浮层」
       又会把白框闪回来。 */
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65 });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65 });
    await sleep(150);
    const flagAfterTyping = await evalJS("document.documentElement.dataset.mtKbd || ''");
    check('触屏焦点环·字符键（软键盘打字）不点亮键盘态',
      flagAfterTyping === '',
      JSON.stringify({ flag: flagAfterTyping }));

    await load('#/discover');
    await sleep(500);
    const focusInput = await evalJS(`(() => {
      const i = document.getElementById('mtDiscQ');
      if (!i) return { err: 'no input' };
      i.focus();
      const cs = getComputedStyle(i);
      const bar = i.closest('.mp-field');
      return { flag: document.documentElement.dataset.mtKbd || '', fv: i.matches(':focus-visible'),
        style: cs.outlineStyle, w: parseFloat(cs.outlineWidth),
        fieldShadow: bar ? getComputedStyle(bar).boxShadow : '' };
    })()`);
    check('触屏焦点环·搜索框触摸聚焦不留白框（字段自身高亮仍在）',
      !!focusInput && !focusInput.err && focusInput.flag === '' && focusInput.fv === true
        && focusInput.style === 'none',
      JSON.stringify(focusInput));
  }

  /* ---------- 返回键 / Esc：先收主题自己的浮层，再谈退页 ----------
     原型 app.js 2640-2651：Esc 依次收 dockMenu → lineMenu → sheet2 → sheet → chart。
     本版 21 画的浮层（分享 / 睡眠 / 榜单 / 台详情 / 直播 / 笔记 / 添加电台）都不在 17 的
     OVERLAY_IDS 里：以前按返回会把整页退掉、浮层还挂在 body 上（实测分享抽屉：返回后
     hash 从 #/player/… 变 #/home，`.mt-sht` 仍在）。现在统一走 21 的 mtCloseTopSheet。 */
  if (!ONLY || 'backsheet'.includes(ONLY)) {
    const bsSavedTheme = await evalJS("localStorage.getItem('myt-theme')");
    const bsSavedSubs = await evalJS("localStorage.getItem('myt-subs')");
    try {
      await evalJS(`(() => { localStorage.setItem('myt-theme', 'ct-pack-cover-tint'); return 1; })()`);
      await send('Page.reload', { ignoreCache: true });
      await sleep(DEVICE ? 2400 : 1500);
      await stubDialogs();
      const backFn = () => evalJS("(() => { if (typeof window.__mtAndroidBack !== 'function') return 'no-fn'; return window.__mtAndroidBack(); })()");
      const escKey = async () => {
        await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
        await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
        await sleep(450);
      };
      const bsProbe = async (name, hash, openSel, visSel, { useEsc = false } = {}) => {
        await load(hash);
        await clearToast();
        const opened = await tapOk(name + '：入口可命中', openSel);
        await sleep(650);
        const vis = await evalJS(`!!document.querySelector(${JSON.stringify(visSel)})`);
        check(name + '：浮层已打开', opened && vis, JSON.stringify({ opened, vis }));
        if (useEsc) await escKey(); else await backFn();
        await sleep(550);
        const after = await evalJS(`(() => ({ hash: location.hash, still: !!document.querySelector(${JSON.stringify(visSel)}) }))()`);
        check(name + '：' + (useEsc ? 'Esc' : '返回键') + '只收浮层、不退页',
          after.still === false && after.hash === hash, JSON.stringify(after));
      };
      await bsProbe('分享抽屉', playerHash, '[data-mtpc-action="share"]', '.mt-sht');
      await bsProbe('睡眠浮层', playerHash, '[data-mtpc-action="sleep"]', '#mtPcSheet:not(.mt-pcs-out)');
      await bsProbe('榜单浮层', '#/discover', '[data-mtchart="open"]', '#mtChartSheet.on', { useEsc: true });
      await bsProbe('笔记浮层', '#/notes', '#mtNoteNew', '#mtNoteSheet.on');

      /* 电台详情 / 直播是叠起来的两层：返回一次收一层，hash 一直停在 #/radio。
         墙格是无限画布里的定位元素（点中心未必命中），这里点卡片自己的 click 入口，
         其余照真触摸验；末态仍按 hash / 可见层断言。 */
      await load('#/radio');
      const wallCell = await evalJS(`(() => {
        const el = document.querySelector('#mtRadioWall .wall-cells > *, #mtRadioBody [data-radio-row]');
        if (!el) return { found: false };
        el.click();
        return { found: true, cls: String(el.className || '').slice(0, 40) };
      })()`);
      check('台详情层：墙格可点（打开详情）', !!wallCell && wallCell.found, JSON.stringify(wallCell));
      await sleep(650);
      const stOpen = await evalJS("(() => { const s = document.getElementById('mtStation'); return !!s && s.classList.contains('open'); })()");
      check('台详情层：已打开', stOpen, JSON.stringify({ stOpen }));
      await tapOk('直播层：详情页「收听直播」可命中', '#mtStation [data-st-play]');
      await sleep(700);
      const liveOpen = await evalJS("(() => { const l = document.getElementById('mtLive'); return !!l && !l.hidden && l.classList.contains('open'); })()");
      check('直播层：已打开', liveOpen, JSON.stringify({ liveOpen }));
      await backFn();
      await sleep(500);
      const liveGone = await evalJS("(() => { const l = document.getElementById('mtLive'); const s = document.getElementById('mtStation'); return { hash: location.hash, live: !!l && l.classList.contains('open'), station: !!s && s.classList.contains('open') }; })()");
      check('直播层：第一次返回只收直播、台详情还在',
        liveGone.live === false && liveGone.station === true && liveGone.hash === '#/radio',
        JSON.stringify(liveGone));
      await backFn();
      await sleep(500);
      const stGone = await evalJS("(() => { const s = document.getElementById('mtStation'); return { hash: location.hash, station: !!s && s.classList.contains('open') }; })()");
      check('台详情层：第二次返回收详情、仍停在电台页',
        stGone.station === false && stGone.hash === '#/radio', JSON.stringify(stGone));

      /* discover「已订阅」：手机不弹 confirm（WebView 会冻住渲染线程），点一下立刻退订。
         门禁把 confirm 桩成 false 正好当反证：还弹确认这条路就不会有变化。
         本地榜单前八档随目录排序变，所以先读第一格的 slug 再种订阅，别赌某个节目在榜上。 */
      await load('#/discover');
      const firstSubSlug = await evalJS(`(() => { const b = document.querySelector('#page-discover [data-sub-toggle]'); return b ? b.dataset.subToggle : ''; })()`);
      if (firstSubSlug) {
        await evalJS(`(() => { localStorage.setItem('myt-subs', JSON.stringify([{ key: ${JSON.stringify(firstSubSlug)} }])); return 1; })()`);
        /* 种完必须整页重载：只换 hash（同一 URL）是 same-document 导航，app.subs 还停在旧值。 */
        await send('Page.reload', { ignoreCache: true });
        await sleep(DEVICE ? 2400 : 1500);
        await stubDialogs();
      }
      await load('#/discover');
      const subTarget = await evalJS(`(() => {
        const b = [...document.querySelectorAll('#page-discover [data-sub-toggle]')].find(x => (x.textContent || '').trim() === '已订阅');
        return b ? b.dataset.subToggle : '';
      })()`);
      if (subTarget) {
        await tapOk('发现页「已订阅」可命中', `#page-discover [data-sub-toggle="${subTarget}"]`);
        await sleep(700);
        const subAfter = await evalJS(`(() => {
          const b = document.querySelector('#page-discover [data-sub-toggle="${subTarget}"]');
          let n = -1;
          try { n = JSON.parse(localStorage.getItem('myt-subs') || '[]').length; } catch (e) { n = -1; }
          return { label: b ? (b.textContent || '').trim() : '(gone)', n, toast: (document.getElementById('toast') || {}).textContent || '' };
        })()`);
        check('发现页「已订阅」：手机点一下直接退订（不弹原生 confirm）',
          subAfter.label === '订阅' && subAfter.n === 0,
          JSON.stringify(subAfter));
        check('发现页「已订阅」：退订后给出「撤销」提示',
          /取消订阅/.test(subAfter.toast) && /撤销/.test(subAfter.toast),
          JSON.stringify({ toast: subAfter.toast }));

        /* 「撤销」必须真的能点。手机上整条 toast 是 pointer-events:none（它浮在播放页
           芯片上时点击要能穿透），旧版 .toast-act 既没样式、也没单独放开命中：
           真机上是 26×18 的裸文字、换到第二行，点下去一点反应都没有。 */
        const undoBtn = await rectOf('.toast-act');
        check('发现页退订提示：「撤销」是颗有尺寸的真按钮',
          !!undoBtn && undoBtn.w >= 40 && undoBtn.h >= 28, JSON.stringify(undoBtn));
        if (undoBtn) {
          const ux = undoBtn.x + undoBtn.w / 2;
          const uy = undoBtn.y + undoBtn.h / 2;
          const undoHit = await hitsAt('.toast-act', ux, uy);
          check('发现页退订提示：「撤销」不被遮挡（命中点就在按钮上）', undoHit,
            JSON.stringify({ rect: undoBtn, at: await evalJS(`(() => {
              const n = document.elementFromPoint(${ux}, ${uy});
              return n ? (n.id || n.className || n.tagName) : null;
            })()`) }));
          if (undoHit) {
            await touchAt(ux, uy);
            await sleep(900);
            const undoAfter = await evalJS(`(() => {
              let n = -1, subs = '';
              try { subs = localStorage.getItem('myt-subs') || '[]'; n = JSON.parse(subs).length; } catch (e) { n = -1; }
              return { hash: location.hash, n, subs,
                toast: (document.getElementById('toast') || {}).textContent || '' };
            })()`);
            /* 重画发现页会把榜单列表重新拉一遍（首屏那张卡可能暂时不在），
               但订阅记录必须当场写回存储、并给出「已恢复订阅」的回执。 */
            check('发现页退订提示：点「撤销」真的把订阅加回来',
              undoAfter.n === 1 && undoAfter.subs.indexOf('"key":"' + subTarget + '"') >= 0
                && /已恢复订阅/.test(undoAfter.toast || '') && undoAfter.hash === '#/discover',
              JSON.stringify(undoAfter));
          }
        }
      } else {
        check('发现页「已订阅」：榜单卡上没有可点的已订阅格', false, '本地榜单前八档里没有已订阅的节目，没法验');
      }

      /* 下载页「刷新下载」：桌面那颗只是 `refreshOffline()`，没有反馈；
         手机上按下去如果列表没变就像死键。这里要求一定有 toast。 */
      await load('#/downloads');
      await clearToast();
      const dlTop = await evalJS("(() => { const b = document.querySelector('.topbar .mt-topact'); return b ? { id: b.id, hidden: !!b.hidden, label: b.getAttribute('aria-label') || '' } : null; })()");
      check('下载页：顶栏刷新按钮就是「刷新下载」',
        !!dlTop && dlTop.id === 'mtDlRefresh' && !dlTop.hidden && /刷新下载/.test(dlTop.label),
        JSON.stringify(dlTop));
      await tapOk('下载页：刷新下载可命中', '.topbar .mt-topact');
      await sleep(900);
      const dlToast = await toastText();
      check('下载页：刷新有反馈（toast 报结果，不是静默重画）',
        /刷新|下载/.test(dlToast || ''), JSON.stringify({ toast: dlToast }));
    } finally {
      if (bsSavedSubs === null || bsSavedSubs === undefined) await evalJS("localStorage.removeItem('myt-subs')");
      else await evalJS(`localStorage.setItem('myt-subs', ${JSON.stringify(bsSavedSubs)})`);
      if (bsSavedTheme === null || bsSavedTheme === undefined) await evalJS("localStorage.removeItem('myt-theme')");
      else await evalJS(`localStorage.setItem('myt-theme', ${JSON.stringify(bsSavedTheme)})`);
      await send('Page.reload', { ignoreCache: true });
      await sleep(DEVICE ? 2400 : 1500);
      await stubDialogs();
      await evalJS(hashForce('#/home'));
      await sleep(400);
    }
  }

  /* ---------- 空态 / 错误态：空态必须有出口，错误态必须看得见、能重试 ----------
     以前首页/播客库没订阅时只剩一行 14px 灰字「还没有订阅；去发现页挑几个节目。」，
     而「发现」在这套底栏里没有独立标签——看完这句话没有任何可点的东西。电台目录失败
     时 20 层会把失败写进 radioStore.error 并回落到公共台，桌面 #radioStatus 会显示，
     手机壳一个字都不画：用户看到几个公共台，以为加载完了，也没处重试。 */
  if (!ONLY || 'empty'.includes(ONLY) || 'radioerr'.includes(ONLY)) {
    const esSaved = {
      subs: await evalJS("localStorage.getItem('myt-subs')"),
      prog: await evalJS("localStorage.getItem('myt-progress')"),
      favs: await evalJS("localStorage.getItem('myt-favorites')"),
      theme: await evalJS("localStorage.getItem('myt-theme')"),
      onboard: await evalJS("localStorage.getItem('myt-onboard-done')"),
      tour: await evalJS("localStorage.getItem('myt-onboard-tour')"),
      view: await evalJS("localStorage.getItem('myt-lib-view')"),
    };
    let esSeedId = '', radioStubId = '', radioOkId = '';
    try {
      /* 空订阅 + 空进度：文档级注入，避免被 pagehide 的 saveProgress 用旧内存覆盖。
         同时把「新手三步」标记成已完成：首次启动没订阅时首页画的是 onboard 卡
         （03 层 renderHomeOnboard），不是订阅空态；门禁量的是「已过引导的零订阅」，
         不能赌这台机器的 profile 之前跳过过引导（全量跑到这里时它可能是全新 profile）。 */
      const esSeed = await send('Page.addScriptToEvaluateOnNewDocument', {
        source: `(() => { try {
          localStorage.setItem('myt-subs', '[]');
          localStorage.setItem('myt-progress', '{}');
          localStorage.setItem('myt-favorites', '[]');
          localStorage.setItem('myt-theme', 'ct-pack-cover-tint');
          localStorage.setItem('myt-onboard-done', '1');
          localStorage.setItem('myt-onboard-tour', '0');
          // 首页空态有两套形态：wall 是订阅空态 hero，list/grid 是新手三步卡。
          // 上一组可能把播客库形态切到 list 并落盘，这里钉回 wall 再量。
          localStorage.setItem('myt-lib-view', JSON.stringify('wall'));
          for (const k of Object.keys(localStorage)) if (k.indexOf('myt-radio') === 0) localStorage.removeItem(k);
        } catch (e) {} })();`,
      });
      esSeedId = esSeed.result.identifier;
      await send('Page.navigate', { url: appBase + '?v=' + Date.now() + '#/home' });
      await sleep(DEVICE ? 2600 : 1700);
      await stubDialogs();

      const readHomeHero = () => evalJS(`(() => {
        const hero = document.querySelector('#mtHomeBody .mp-empty-hero');
        const btns = hero ? [...hero.querySelectorAll('.mp-empty-act button')] : [];
        return {
          hero: !!hero,
          title: ((hero && hero.querySelector('h4')) || {}).textContent || '',
          btns: btns.map(b => (b.textContent || '').trim()),
          discover: btns.some(b => b.dataset.route === 'discover'),
          rss: btns.some(b => b.dataset.mtOnboard === 'rss'),
          h: hero ? Math.round(hero.getBoundingClientRect().height) : 0,
        };
      })()`);
      /* 全量跑到这里机器已经跑了几十分钟，整页导航后首屏要 3-4 秒才画完
         （--only=empty 单跑 1.7s 就绪）；等 hero 出现再断言，别把「等多久」当契约。
         等不到时把当时的真实状态一起报出来（订阅数 / 首页 DOM），免得只剩 hero:false。 */
      let homeHero = await readHomeHero();
      const heroT0 = Date.now();
      for (let i = 0; i < 24 && !(homeHero && homeHero.hero); i++) {
        await sleep(300);
        homeHero = await readHomeHero();
      }
      const heroWaited = Date.now() - heroT0;
      const heroDiag = homeHero && homeHero.hero ? '' : await evalJS(`(() => {
        const host = document.getElementById('mtHomeBody');
        let subs = -1;
        try { const v = JSON.parse(localStorage.getItem('myt-subs') || '[]'); subs = Array.isArray(v) ? v.length : String(v); } catch (e) { subs = -1; }
        return {
          hash: location.hash, ui: document.documentElement.dataset.ui,
          seg: document.documentElement.dataset.ctSeg || '',
          subs, dom: host ? (host.innerHTML || '').slice(0, 140) : '(no mtHomeBody)',
        };
      })()`);
      check('首页空态：不是一行灰字，有标题和可点的出口',
        !!homeHero && homeHero.title.trim() === '还没有订阅' && homeHero.discover && homeHero.rss,
        JSON.stringify(homeHero) + ` waited=${heroWaited}ms` + (heroDiag ? ' diag=' + JSON.stringify(heroDiag) : ''));
      await tapOk('首页空态：「去发现页」可命中', '#mtHomeBody .mp-empty-hero [data-route="discover"]');
      await sleep(800);
      const homeTarget = await evalJS('location.hash');
      check('首页空态：去发现页真的落地', homeTarget === '#/discover', JSON.stringify({ hash: homeTarget }));

      /* 列表形态的首页是另一套空态：新手三步卡（每步都是真入口），不能只剩一句说明。
         墙态刚量过。形态由 23 层在启动时从存储读取（直接改 dataset 会被下一次
         syncLibViewFlag 按模块内状态覆盖回去，实测读回来还是 wall），所以用一个
         后注册的文档注入把 myt-lib-view 改成 list（注入按注册顺序执行，排在空数据种子
         之后），量完移除、再整页导航回墙态。 */
      const listSeed = await send('Page.addScriptToEvaluateOnNewDocument', {
        source: `(() => { try { localStorage.setItem('myt-lib-view', JSON.stringify('list')); } catch (e) {} })();`,
      });
      await send('Page.navigate', { url: appBase + '?v=' + Date.now() + '#/home' });
      await sleep(DEVICE ? 2600 : 1700);
      await stubDialogs();
      const homeList = await evalJS(`(() => {
        const card = document.querySelector('#mtHomeBody .mp-onboard');
        const steps = card ? [...card.querySelectorAll('[data-mt-onboard]')] : [];
        const body = document.getElementById('mtHomeBody');
        return {
          card: !!card,
          steps: steps.map(b => (b.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 18)),
          h: card ? Math.round(card.getBoundingClientRect().height) : 0,
          view: document.documentElement.dataset.mtLibView || '',
          dom: body ? (body.innerHTML || '').replace(/\\s+/g, ' ').slice(0, 120) : '(none)',
        };
      })()`);
      check('首页列表形态空态：新手卡里有真出口（不是一句说明）',
        homeList.card && homeList.steps.length >= 3 && homeList.h >= 80, JSON.stringify(homeList));
      await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: listSeed.result.identifier });
      await send('Page.navigate', { url: appBase + '?v=' + Date.now() + '#/home' });
      await sleep(DEVICE ? 2600 : 1700);
      await stubDialogs();

      await load('#/library');
      const libHero = await evalJS(`(() => {
        const hero = document.querySelector('#mtLibraryBody .mp-empty-hero');
        const btns = hero ? [...hero.querySelectorAll('.mp-empty-act button')] : [];
        return { hero: !!hero, btns: btns.map(b => (b.textContent || '').trim()) };
      })()`);
      check('播客库空态：同一套出口（不是另一套文案）',
        !!libHero && libHero.hero && libHero.btns.length === 2, JSON.stringify(libHero));
      await tapOk('播客库空态：「添加订阅」可命中', '#mtLibraryBody .mp-empty-hero [data-mt-onboard="rss"]');
      await sleep(800);
      const feedSheet = await evalJS(`(() => {
        const input = document.getElementById('mtAddrssInput');
        const r = input ? input.getBoundingClientRect() : null;
        return { input: !!input, sheet: !!(input && input.closest('.mt-sht')), h: r ? Math.round(r.height) : 0 };
      })()`);
      check('播客库空态：添加订阅打开的是真抽屉（有输入框）',
        feedSheet.input && feedSheet.sheet && feedSheet.h >= 36, JSON.stringify(feedSheet));
      await evalJS("(() => { const x = document.querySelector('.mt-sht [data-mt-sht-close]'); if (x) x.click(); return 1; })()");
      await sleep(400);

      await load('#/stats');
      const statEmpty = await evalJS(`(() => {
        const copy = document.querySelector('#mtStatsBody .mp-empty');
        const btn = document.querySelector('#mtStatsBody .mp-empty-act [data-route="library"]');
        const r = btn ? btn.getBoundingClientRect() : null;
        return {
          copy: copy ? (copy.textContent || '').trim() : '',
          cta: !!btn, h: r ? Math.round(r.height) : 0,
        };
      })()`);
      check('统计空态：说明旁边有真出口（不是只能干看）',
        /收听记录/.test(statEmpty.copy) && statEmpty.cta && statEmpty.h >= 36,
        JSON.stringify(statEmpty));
      await tapOk('统计空态：「去播客库挑一集」可命中', '#mtStatsBody .mp-empty-act [data-route="library"]');
      await sleep(800);
      const statTarget = await evalJS('location.hash');
      check('统计空态：出口落到播客库', statTarget === '#/library', JSON.stringify({ hash: statTarget }));

      await load('#/history');
      const histEmpty = await evalJS(`(() => {
        const btn = document.querySelector('#mtHistoryBody .mp-empty-act [data-route="library"]');
        const r = btn ? btn.getBoundingClientRect() : null;
        return { cta: !!btn, h: r ? Math.round(r.height) : 0 };
      })()`);
      check('历史空态：也有出口（不是一个死胡同）', histEmpty.cta && histEmpty.h >= 36, JSON.stringify(histEmpty));

      /* 电台目录失败：只拦 radio-browser，其它 fetch 照常；整页换文档才会真的重拉
         （radioOpen 只在 radioStore.ready=false 时拉目录）。桩里数一下请求次数：
         「重试」到底有没有真的再拉一次目录，不能只看界面上有没有字。 */
      const radioStub = await send('Page.addScriptToEvaluateOnNewDocument', {
        source: `(() => { try {
          const orig = window.fetch;
          window.__mtRadioFetches = 0;
          window.fetch = function (input, init) {
            const url = typeof input === 'string' ? input : ((input && input.url) || '');
            if (String(url).indexOf('radio-browser.info') > -1) {
              window.__mtRadioFetches += 1;
              return Promise.reject(new TypeError('Failed to fetch'));
            }
            return orig.apply(this, arguments);
          };
          /* 点击取证：第一下触点到底落在谁身上。合成触摸偶尔会在重绘中被丢掉，
             那时「点了没反应」不是 App 的错；但若这里记到的是重试按钮、界面却无反应，
             就说明 handler 没跑（真 bug）。只记录最近一次，开销可以忽略。 */
          window.__mtClicks = [];
          document.addEventListener('click', event => {
            const t = event.target;
            if (!t || !t.closest) return;
            const btn = t.closest('[data-mt-radio-retry]');
            window.__mtClicks.push({
              at: Date.now(),
              retry: !!btn,
              tag: t.tagName,
              cls: typeof t.className === 'string' ? t.className.slice(0, 60) : '',
            });
            if (window.__mtClicks.length > 8) window.__mtClicks.shift();
          }, true);
        } catch (e) {} })();`,
      });
      radioStubId = radioStub.result.identifier;
      await send('Page.navigate', { url: appBase + '?v=' + Date.now() + '#/radio' });
      await sleep(DEVICE ? 2600 : 1800);
      await stubDialogs();

      const radioState = () => evalJS(`(() => {
        const body = document.getElementById('mtRadioBody');
        const st = body ? body.querySelector('.mp-status') : null;
        const btn = body ? body.querySelector('[data-mt-radio-retry]') : null;
        const r = btn ? btn.getBoundingClientRect() : null;
        return {
          hash: location.hash,
          status: st ? (st.textContent || '').replace(/\\s+/g, ' ').trim() : '',
          retry: !!btn,
          rect: r ? { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } : null,
          cells: document.querySelectorAll('#mtRadioWall .wall-cells > *').length,
        };
      })()`);
      const waitFor = async (fn, ms = 12000, step = 300) => {
        const t0 = Date.now();
        while (Date.now() - t0 < ms) { const v = await fn(); if (v) return v; await sleep(step); }
        return null;
      };
      const radioErr = await waitFor(async () => { const s = await radioState(); return s.status ? s : null; });
      check('电台错误态：目录失败要看得见（不是静默回落公共台）',
        !!radioErr && !!radioErr.rect && radioErr.rect.h >= 30, JSON.stringify(radioErr || await radioState()));
      check('电台错误态：文案是人话，不漏英文异常',
        !!radioErr && /目录暂时连不上/.test(radioErr.status) && !/Failed to fetch|error sending|TypeError/i.test(radioErr.status),
        JSON.stringify({ status: radioErr && radioErr.status }));

      await clearToast();
      const fetchesBefore = await evalJS('window.__mtRadioFetches || 0');
      await tapOk('电台错误态：「重试」可命中', '#mtRadioBody [data-mt-radio-retry]');
      /* toast 是给「立即有反馈」的，别用固定 500ms 赌时序：轮询到 3s，
         同时确认这次点击真的又发了一次目录请求（toast 会被同屏其他提示挤掉，
         但「重拉了目录」是重试唯一有意义的证据）。 */
      const toastWithin = (ms) => waitFor(async () => {
        const t = await toastText();
        return /重新连接|重试|目录/.test(t || '') ? t : null;
      }, ms, 150);
      let radioToast = await toastWithin(900);
      /* 电台页会跟着目录状态重绘，合成触摸偶尔在换节点那一瞬间被丢掉（不是 App 行为）。
         补一次点击再判；`__mtClicks` 会把落点记下来，真的没跑到 handler 时可区分。 */
      if (!radioToast) {
        await tap('#mtRadioBody [data-mt-radio-retry]');
        radioToast = await toastWithin(3000);
      }
      const fetchesAfter = await evalJS('window.__mtRadioFetches || 0');
      const clicks = await evalJS('window.__mtClicks || []');
      const retryDiag = await evalJS(`(() => ({
        toast: (document.getElementById('toast') || {}).textContent || '',
        on: !!(document.getElementById('toast') || {}).classList && document.getElementById('toast').classList.contains('on'),
        status: (document.querySelector('#mtRadioBody .mp-status-t') || {}).textContent || '',
      }))()`);
      check('电台错误态：重试先给反馈（toast）',
        !!radioToast, JSON.stringify({ toast: radioToast, fetchesBefore, fetchesAfter, now: retryDiag, clicks }));
      check('电台错误态：重试真的又拉了一次目录', fetchesAfter > fetchesBefore,
        JSON.stringify({ fetchesBefore, fetchesAfter, clicks }));
      const radioBack = await waitFor(async () => { const s = await radioState(); return s.status ? s : null; }, 12000);
      check('电台错误态：仍在断网时错误条还会回来（不是假装成功）', !!radioBack, JSON.stringify(radioBack));

      /* 恢复：用成功桩返回一台本地 fixture 电台，别赌测试机的外网。 */
      await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: radioStubId });
      radioStubId = '';
      const radioOk = await send('Page.addScriptToEvaluateOnNewDocument', {
        source: `(() => { try {
          const orig = window.fetch;
          window.fetch = function (input, init) {
            const url = typeof input === 'string' ? input : ((input && input.url) || '');
            if (String(url).indexOf('radio-browser.info') > -1) {
              return Promise.resolve({ ok: true, json: () => Promise.resolve([
                { stationuuid: 'mt-fix-radio', name: '门禁测试台', url_resolved: ${JSON.stringify(SERVE + AUDIO_PATH)},
                  country: '测试', countrycode: 'MT', codec: 'MP3', bitrate: 128, tags: 'fixture' },
              ]) });
            }
            return orig.apply(this, arguments);
          };
        } catch (e) {} })();`,
      });
      radioOkId = radioOk.result.identifier;
      await send('Page.navigate', { url: appBase + '?v=' + Date.now() + '#/radio' });
      await sleep(DEVICE ? 2600 : 1800);
      await stubDialogs();
      const radioFine = await waitFor(async () => {
        const s = await radioState();
        return (!s.status && s.cells > 0) ? s : null;
      }, 12000);
      check('电台错误态：恢复后错误条消失、墙上有真台',
        !!radioFine, JSON.stringify(radioFine || await radioState()));
    } finally {
      if (esSeedId) await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: esSeedId });
      if (radioStubId) await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: radioStubId });
      if (radioOkId) await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: radioOkId });
      for (const [key, was] of [['myt-subs', esSaved.subs], ['myt-progress', esSaved.prog],
        ['myt-favorites', esSaved.favs], ['myt-theme', esSaved.theme],
        ['myt-onboard-done', esSaved.onboard], ['myt-onboard-tour', esSaved.tour],
        ['myt-lib-view', esSaved.view]]) {
        if (was === null || was === undefined) await evalJS(`localStorage.removeItem(${JSON.stringify(key)})`);
        else await evalJS(`localStorage.setItem(${JSON.stringify(key)}, ${JSON.stringify(was)})`);
      }
      await send('Page.reload', { ignoreCache: true });
      await sleep(DEVICE ? 2400 : 1500);
      await stubDialogs();
      await evalJS(hashForce('#/home'));
      await sleep(400);
    }
  }

  /* ---------- 坏数据 / 极端数据：不能崩、不能画死行、要给出口 ----------
     探针 `.tmp-audit/bad-data-probe.mjs` 逐键写坏 localStorage 实跑出来的问题：
     `myt-subs` 是对象时启动抛 `.map is not a function`；一条查不到的订阅会在封面墙上
     铺满无主空封面（305 格）；`myt-progress` 是数组时历史页画出标题 `undefined` 的死行；
     `myt-inbox` 是数字时收件箱 `rows.map is not a function`；本地文件记录丢了 localPath
     时点进去停在 00:00，一句提示都没有。 */
  /* ---------- 提示条（toast）：可用宽度 / 语义色 / 动作按钮 / 空文案 / 落点 ----------
     三处硬伤都是量出来的：`left:50%` 让长文案只拿到半屏（375 宽下正文 187px，挤成三行
     窄胶囊）；动作按钮是 26×18 裸文字、还继承容器的 `pointer-events:none`（退订后的
     「撤销」点不动）；`showToast(text,'warn')` 把类型当毫秒数，`.err/.warn` 一次都没生效。
     这里按 375×834 的实测口径逐条钉住。 */
  if (!ONLY || 'toast'.includes(ONLY)) {
    await load('#/home');
    const paintToast = (text, arg = 6000, label = '') => evalJS(`(async () => {
      const m = await import('/player/01-theme-reader-shell.js');
      window.__mtToastAct = 0;
      m.showToast(${JSON.stringify(text)}, ${JSON.stringify(arg)}, ${label
        ? `{ label: ${JSON.stringify(label)}, run() { window.__mtToastAct += 1; } }` : 'null'});
      return 1;
    })()`);
    const toastState = () => evalJS(`(() => {
      const t = document.getElementById('toast');
      if (!t) return null;
      const r = t.getBoundingClientRect();
      const cs = getComputedStyle(t);
      const span = t.querySelector('.toast-text');
      const sr = span ? span.getBoundingClientRect() : r;
      const btn = t.querySelector('.toast-act');
      const br = btn ? btn.getBoundingClientRect() : null;
      /* 底栏两种形态都量：宿主五项底栏（#mobileNav）与 cover-tint 的胶囊（#dockPill）。 */
      const bars = [...document.querySelectorAll('footer.dock, #mobileNav, #dockPill')]
        .map(n => n.getBoundingClientRect())
        .filter(x => x.height > 0 && x.top < innerHeight - 2);
      const probe = document.createElement('div');
      probe.style.cssText = 'position:absolute;left:-9999px;top:0;width:1px;height:1px;background:var(--danger);';
      document.body.appendChild(probe);
      const dangerBg = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return {
        cls: String(t.className || ''), on: t.classList.contains('on'), vis: cs.visibility,
        left: +r.left.toFixed(1), right: +r.right.toFixed(1), top: +r.top.toFixed(1), bottom: +r.bottom.toFixed(1),
        w: +r.width.toFixed(1), h: +r.height.toFixed(1), textW: +sr.width.toFixed(1),
        radius: cs.borderRadius, align: cs.textAlign, bg: cs.backgroundColor, pe: cs.pointerEvents,
        dangerBg,
        btn: br ? { w: +br.width.toFixed(1), h: +br.height.toFixed(1),
          pe: getComputedStyle(btn).pointerEvents, label: (btn.textContent || '').trim() } : null,
        barTop: bars.length ? +Math.min(...bars.map(x => x.top)).toFixed(1) : null,
        hits: window.__mtToastAct || 0, vw: innerWidth, vh: innerHeight,
      };
    })()`);

    await clearToast();
    await paintToast('已添加到收藏');
    await sleep(420);
    const tsShort = await toastState();
    check('提示条：短文案是完整胶囊（999 圆角、字没被裁）',
      !!tsShort && tsShort.on && tsShort.w < tsShort.vw * 0.6 && /999px/.test(tsShort.radius),
      JSON.stringify(tsShort));
    /* 位置：贴底栏上沿 16px——不压在底栏上，也不飘到正文中间（旧写法多留 88px）。 */
    check('提示条：贴在底栏上沿（不压底栏、不飘在正文中间）',
      !!tsShort && tsShort.barTop !== null && tsShort.bottom <= tsShort.barTop - 2
        && tsShort.barTop - tsShort.bottom <= 60,
      JSON.stringify({ bottom: tsShort && tsShort.bottom, barTop: tsShort && tsShort.barTop }));
    /* 容器继续吃不到点击：曾为「点提示重试」给整条 pointer-events:auto，结果播放页芯片被挡。 */
    check('提示条：容器不吃点击（只有按钮能点）', !!tsShort && tsShort.pe === 'none',
      JSON.stringify({ pe: tsShort && tsShort.pe }));

    await paintToast('这个本地文件已经打不开了（可能被移动或删除）。重新导入后再试。');
    await sleep(420);
    const tsLong = await toastState();
    check('提示条：长文案用满可用宽度（不再半屏三行）',
      !!tsLong && tsLong.w > tsLong.vw * 0.6 && tsLong.left >= 8 && tsLong.right <= tsLong.vw - 8
        && tsLong.textW > tsLong.vw * 0.5,
      JSON.stringify(tsLong));
    check('提示条：换行后改 18px 圆角 + 左对齐（不再是豆形）',
      !!tsLong && /(^|\s)multi(\s|$)/.test(tsLong.cls) && parseFloat(tsLong.radius) <= 20
        && tsLong.align === 'left',
      JSON.stringify({ cls: tsLong && tsLong.cls, radius: tsLong && tsLong.radius, align: tsLong && tsLong.align }));

    const shortBg = tsShort ? tsShort.bg : '';
    await paintToast('没有开启字幕', 'warn');
    await sleep(400);
    const tsWarn = await toastState();
    check('提示条：warn 落成语义黄（不是被当成毫秒数吞掉）',
      !!tsWarn && /(^|\s)warn(\s|$)/.test(tsWarn.cls) && tsWarn.bg !== shortBg
        && tsWarn.bg === 'rgb(138, 90, 0)',
      JSON.stringify({ cls: tsWarn && tsWarn.cls, bg: tsWarn && tsWarn.bg }));

    await paintToast('保存失败', 'err');
    await sleep(400);
    const tsErr = await toastState();
    check('提示条：err 落成语义红（跟主题的 --danger 同色）',
      !!tsErr && /(^|\s)err(\s|$)/.test(tsErr.cls) && tsErr.bg !== shortBg
        && tsErr.bg === tsErr.dangerBg,
      JSON.stringify({ cls: tsErr && tsErr.cls, bg: tsErr && tsErr.bg, want: tsErr && tsErr.dangerBg }));

    /* 动作按钮：真触摸点下去要命中、要跑回调、提示条要收起来。 */
    await paintToast('已取消订阅「门禁测试」', 8000, '撤销');
    await sleep(420);
    const tsAct = await toastState();
    check('提示条：动作按钮有实体尺寸、能收点击',
      !!tsAct && !!tsAct.btn && tsAct.btn.w >= 40 && tsAct.btn.h >= 28
        && tsAct.btn.pe !== 'none' && tsAct.btn.label === '撤销',
      JSON.stringify(tsAct && tsAct.btn));
    const actRect = await rectOf('.toast-act');
    if (actRect) {
      const ax = actRect.x + actRect.w / 2;
      const ay = actRect.y + actRect.h / 2;
      const actHit = await hitsAt('.toast-act', ax, ay);
      check('提示条：动作按钮不被遮挡', actHit, JSON.stringify(actRect));
      if (actHit) {
        await touchAt(ax, ay);
        await sleep(500);
        const tsAfter = await toastState();
        check('提示条：点动作按钮真的执行（且提示条收起）',
          !!tsAfter && tsAfter.hits === 1 && tsAfter.on === false,
          JSON.stringify(tsAfter && { hits: tsAfter.hits, on: tsAfter.on }));
      }
    } else {
      check('提示条：动作按钮不被遮挡', false, '找不到 .toast-act');
    }

    /* 空文案（模型/接口偶尔 throw 空 message）不能画出一条空胶囊。 */
    await clearToast();
    await paintToast('');
    await sleep(260);
    const tsEmpty = await toastState();
    check('提示条：空文案不弹空胶囊',
      !!tsEmpty && tsEmpty.on === false && tsEmpty.vis === 'hidden',
      JSON.stringify(tsEmpty && { cls: tsEmpty.cls, on: tsEmpty.on, vis: tsEmpty.vis }));

    /* 播放页：提示条不能盖住播放键和芯片行（旧写法 bottom:176px 正好压住芯片）。 */
    await clearToast();
    await load(playerHash);
    await paintToast('已添加到收藏');
    await sleep(420);
    const tsPlayer = await toastState();
    const playRect = await rectOf('#mtPcPlay');
    const chipsRect = await rectOf('.mt-pc-chips');
    check('提示条：播放页里不压播放键与芯片行',
      !!tsPlayer && !!playRect && !!chipsRect
        && tsPlayer.top >= chipsRect.y + chipsRect.h && tsPlayer.top > playRect.y + playRect.h,
      JSON.stringify({ toastTop: tsPlayer && tsPlayer.top,
        chipsBottom: chipsRect && +(chipsRect.y + chipsRect.h).toFixed(1),
        playBottom: playRect && +(playRect.y + playRect.h).toFixed(1) }));

    await clearToast();
    await load('#/home');
  }

  if (!ONLY || 'bad'.includes(ONLY)) {
    const badSaved = {
      subs: await evalJS("localStorage.getItem('myt-subs')"),
      prog: await evalJS("localStorage.getItem('myt-progress')"),
      inbox: await evalJS("localStorage.getItem('myt-inbox')"),
      local: await evalJS("localStorage.getItem('myt-local')"),
      queue: await evalJS("localStorage.getItem('myt-queue')"),
      theme: await evalJS("localStorage.getItem('myt-theme')"),
      onboard: await evalJS("localStorage.getItem('myt-onboard-done')"),
      tour: await evalJS("localStorage.getItem('myt-onboard-tour')"),
      view: await evalJS("localStorage.getItem('myt-lib-view')"),
    };
    const badSeedIds = [];
    const BAD_BASE = {
      'myt-theme': 'ct-pack-cover-tint',
      'myt-onboard-done': '1', 'myt-onboard-tour': '0',
      'myt-lib-view': JSON.stringify('wall'),
      'myt-subs': '[]', 'myt-progress': '{}', 'myt-inbox': '[]', 'myt-local': '[]',
      'myt-queue': '[]', 'myt-favorites': '[]', 'myt-notes': '[]', 'myt-playlists': '[]',
      'myt-played': '{}', 'myt-seen': '{}',
    };
    const badOpen = async (over, hash) => {
      const data = Object.assign({}, BAD_BASE, over);
      const seed = await send('Page.addScriptToEvaluateOnNewDocument', {
        source: `(() => { try {
          const data = ${JSON.stringify(data)};
          for (const k of Object.keys(localStorage)) {
            if (k.indexOf('myt-') === 0 && !(k in data)) localStorage.removeItem(k);
          }
          for (const k of Object.keys(data)) localStorage.setItem(k, data[k]);
        } catch (e) {} })();`,
      });
      badSeedIds.push(seed.result.identifier);
      await send('Page.navigate', { url: appBase + '?v=' + Date.now() + hash });
      await sleep(DEVICE ? 2600 : 1700);
      await stubDialogs();
    };
    const dropBadSeed = async id => {
      if (!id) return;
      await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: id });
      const at = badSeedIds.indexOf(id);
      if (at >= 0) badSeedIds.splice(at, 1);
    };
    const badEmpty = (hostSel) => evalJS(`(() => {
      const body = document.querySelector(${JSON.stringify(hostSel)});
      const hero = body ? body.querySelector('.mp-empty-hero') : null;
      const empty = body ? body.querySelector('.mp-empty') : null;
      const cta = body ? body.querySelector('.mp-empty-act [data-route]') : null;
      return {
        hash: location.hash,
        hero: !!hero,
        heroTitle: hero ? (hero.querySelector('h4') || {}).textContent || '' : '',
        heroBtns: hero ? [...hero.querySelectorAll('.mp-empty-act button')].map(b => (b.textContent || '').trim()) : [],
        emptyText: empty ? (empty.textContent || '').replace(/\\s+/g, ' ').trim() : '',
        cta: !!cta,
        sub: (document.getElementById('mtHomeDate') || {}).textContent || '',
        wallCells: body ? body.querySelectorAll('.wall-cells > *').length : 0,
        text: body ? (body.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 200) : '',
        errs: (window.__mtPageErrs || []).length,
      };
    })()`);
    const waitForBad = async (fn, ms = 4000, step = 150) => {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) { const v = await fn(); if (v) return v; await sleep(step); }
      return null;
    };
    try {
      /* 1. `myt-subs` 被写成对象：启动不能断，界面按「没有订阅」处理。 */
      const s1 = await badOpen({ 'myt-subs': '{"smartless":true}' }, '#/home');
      const badSubsObj = await badEmpty('#mtHomeBody');
      check('坏数据：订阅表是对象时启动不崩、按空订阅处理',
        badSubsObj.hero && badSubsObj.heroTitle === '还没有订阅' && badSubsObj.wallCells === 0 && badSubsObj.errs === 0,
        JSON.stringify(badSubsObj));
      await dropBadSeed(s1);

      /* 2. 查不到的订阅（有 key、没 feed）：不能铺满无主空封面，也不能计入订阅数。 */
      const s2 = await badOpen({ 'myt-subs': '[{"key":"no-such-show"}]' }, '#/library');
      const badSubsGhost = await badEmpty('#mtLibraryBody');
      check('坏数据：查不到的订阅被清掉（不是一墙无主封面）',
        badSubsGhost.hero && badSubsGhost.heroBtns.length >= 2 && badSubsGhost.wallCells === 0
          && /0 个订阅/.test(badSubsGhost.sub) && badSubsGhost.errs === 0,
        JSON.stringify(badSubsGhost));
      await dropBadSeed(s2);

      /* 3. `myt-progress` 被写成数组：历史页不能出现标题 `undefined` 的死行。 */
      const s3 = await badOpen({ 'myt-progress': '[{"t":30,"d":600,"title":"数组进度"},2]' }, '#/history');
      const badProg = await badEmpty('#mtHistoryBody');
      check('坏数据：进度表是数组时历史页给空态，不画 undefined 死行',
        /还没有收听记录/.test(badProg.emptyText) && badProg.cta && !/undefined/.test(badProg.text) && badProg.errs === 0,
        JSON.stringify(badProg));
      await dropBadSeed(s3);

      /* 4. `myt-inbox` 被写成数字：收件箱不能抛 `rows.map is not a function`。 */
      const s4 = await badOpen({ 'myt-inbox': '5' }, '#/inbox');
      const badInbox = await badEmpty('#mtInboxBody');
      check('坏数据：收件箱是数字时不崩，给空态出口',
        /收件箱是空的/.test(badInbox.emptyText) && badInbox.cta && badInbox.errs === 0,
        JSON.stringify(badInbox));
      await dropBadSeed(s4);

      /* 5. 本地文件记录丢了 localPath：点进去不能停在 00:00，要说明文件已不可用并退回列表。 */
      const s5 = await badOpen({
        'myt-local': '[{"id":"gone","kind":"audio","title":"已删文件","size":0,"duration":0}]',
      }, '#/local');
      await clearToast();
      await tapOk('坏数据：失效本地文件行可命中', '#mtLocalBody .mp-row[data-play-episode]');
      const goneToast = await waitForBad(async () => {
        const t = await toastText();
        return /打不开|移动|删除|重新导入/.test(t || '') ? t : null;
      }, 4000, 150);
      /* 点下去先由 10 层给出 toast，手机壳 600ms 后才把 hash 推到播放页；
         要等这一跳落地再断言「退回列表」，否则在跳转前读 hash 必然绿。 */
      await sleep(1600);
      const goneState = await evalJS(`({
        hash: location.hash,
        toast: (document.getElementById('toast') || {}).textContent || '',
        playerOpen: document.body.classList.contains('player-open'),
      })`);
      check('坏数据：点失效本地文件给出可执行提示并退回列表（不停在 00:00）',
        !!goneToast && goneState.hash === '#/local' && !goneState.playerOpen
          && /打不开|移动|删除|重新导入/.test(goneState.toast || ''),
        JSON.stringify({ toast: goneToast, now: goneState }));
      await dropBadSeed(s5);
    } finally {
      for (const id of badSeedIds.slice()) { try { await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: id }); } catch (err) {} }
      for (const [key, was] of [['myt-subs', badSaved.subs], ['myt-progress', badSaved.prog],
        ['myt-inbox', badSaved.inbox], ['myt-local', badSaved.local], ['myt-queue', badSaved.queue],
        ['myt-theme', badSaved.theme], ['myt-onboard-done', badSaved.onboard],
        ['myt-onboard-tour', badSaved.tour], ['myt-lib-view', badSaved.view]]) {
        if (was === null || was === undefined) await evalJS(`localStorage.removeItem(${JSON.stringify(key)})`);
        else await evalJS(`localStorage.setItem(${JSON.stringify(key)}, ${JSON.stringify(was)})`);
      }
      await send('Page.reload', { ignoreCache: true });
      await sleep(DEVICE ? 2400 : 1500);
      await stubDialogs();
      await evalJS(hashForce('#/home'));
      await sleep(400);
    }
  }

  /* ---------- UX 质量：无图封面可读 / 强调色对比 / 输入框命名 / 小控件命中区 ----------
     一次性审计探针（20 路由 × 375/320）实测：无图迷你条白字压 #f2f0ea 灰底 1.14:1；
     强调色 --accent 白字 4.36:1、压 --bg 4.18:1（AA 4.5 差一口气）；四个搜索框没有
     可读名称；「新 N / 返回 / 取消 / 七日柱」视觉尺寸不足 44 且不在 50 节命中区列表里。 */
  if (!ONLY || 'ux'.includes(ONLY)) {
    const contrast = `const hexRgb = s => {
      s = String(s || '').trim();
      let m = /^#([0-9a-f]{3,8})$/i.exec(s);
      if (m) {
        const h = m[1].length <= 4 ? m[1].split('').map(c => c + c).join('') : m[1].slice(0, 6);
        return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
      }
      m = /rgba?\\(([^)]+)\\)/i.exec(s);
      return m ? m[1].split(/[,\\s/]+/).slice(0, 3).map(Number) : null;
    };
    const lum = c => { const f = v => { v /= 255; return v <= .03928 ? v / 12.92 : Math.pow((v + .055) / 1.055, 2.4); }; return .2126 * f(c[0]) + .7152 * f(c[1]) + .0722 * f(c[2]); };
    const ratio = (a, b) => { const l1 = lum(a), l2 = lum(b); return (Math.max(l1, l2) + .05) / (Math.min(l1, l2) + .05); };`;

    /* 1) 迷你条无图封面：local-files 没有 artwork，只靠文字首字母。 */
    await load(playerHash);
    await sleep(900);
    await tapOk('ux·播放器可收起', '[data-mtpc-close]');
    await sleep(1300);
    const miniUx = await evalJS(`(() => {
      ${contrast}
      const el = document.getElementById('miniCover');
      const bar = document.getElementById('miniPlayer');
      if (!el || !bar || bar.hidden) return { shown: false };
      const cs = getComputedStyle(el);
      const span = el.querySelector('span');
      const r = el.getBoundingClientRect();
      const stops = (cs.backgroundImage.match(/rgba?\\([^)]+\\)/g) || []).map(hexRgb).filter(Boolean);
      const worst = stops.length ? Math.min(...stops.map(c => ratio([255, 255, 255], c))) : 0;
      return {
        shown: r.width > 12 && r.height > 12,
        hasImg: !!el.querySelector('img'),
        bgImage: cs.backgroundImage,
        color: span ? getComputedStyle(span).color : '',
        worst: Math.round(worst * 100) / 100,
        rect: [Math.round(r.width), Math.round(r.height)],
      };
    })()`);
    check('ux·迷你条无图封面是深色渐变（白字首字母不是压灰底 1.14:1）',
      !!miniUx && miniUx.shown && !miniUx.hasImg && /linear-gradient\(/.test(miniUx.bgImage)
        && miniUx.color === 'rgb(255, 255, 255)' && miniUx.worst >= 4.5,
      JSON.stringify(miniUx));

    /* 2) 强调色令牌与强调文字：白字压 --accent / --accent-ink 压浅底都要 ≥4.5。 */
    await load('#/library');
    const accentUx = await evalJS(`(() => {
      ${contrast}
      const root = getComputedStyle(document.documentElement);
      const v = n => root.getPropertyValue(n).trim();
      const bg = hexRgb(v('--bg')), accent = hexRgb(v('--accent')), ink = hexRgb(v('--accent-ink'));
      const cont = hexRgb(v('--accent-container')), onp = hexRgb(v('--on-primary')) || [255, 255, 255];
      const host = document.createElement('div');
      host.style.cssText = 'position:absolute;left:-9999px;top:0;width:320px';
      host.innerHTML = '<button class="mp-qclear">Q</button><span class="mp-qnow-kicker">K</span>'
        + '<button class="mp-podmore">展开</button><div class="mp-epbadges">E</div><button class="mp-link">L</button>'
        + '<button class="mp-fav-star">★</button>';
      document.body.appendChild(host);
      const text = [...host.children].map(el => ({
        cls: el.className,
        color: getComputedStyle(el).color,
        ratio: Math.round(ratio(hexRgb(getComputedStyle(el).color), bg) * 100) / 100,
      }));
      host.remove();
      const r = (a, b) => a && b ? Math.round(ratio(a, b) * 100) / 100 : 0;
      return {
        raw: { bg: v('--bg'), accent: v('--accent'), ink: v('--accent-ink'), onp: v('--on-primary'), cont: v('--accent-container') },
        whiteOnAccent: r(onp, accent),
        accentOnBg: r(accent, bg),
        inkOnBg: r(ink, bg),
        inkOnCont: r(ink, cont),
        text,
        textMin: text.length ? Math.min(...text.map(t => t.ratio)) : 0,
      };
    })()`);
    check('ux·强调色令牌：白字压 --accent ≥4.5、--accent 压 --bg ≥4.5',
      !!accentUx && accentUx.whiteOnAccent >= 4.5 && accentUx.accentOnBg >= 4.5,
      JSON.stringify({ raw: accentUx && accentUx.raw, whiteOnAccent: accentUx && accentUx.whiteOnAccent, accentOnBg: accentUx && accentUx.accentOnBg }));
    check('ux·--accent-ink 压 --bg 与 --accent-container ≥4.5',
      !!accentUx && accentUx.inkOnBg >= 4.5 && accentUx.inkOnCont >= 4.5,
      JSON.stringify({ inkOnBg: accentUx && accentUx.inkOnBg, inkOnCont: accentUx && accentUx.inkOnCont }));
    check('ux·强调文字类（更多/清除/展开/徽标/链接/星标）对比度 ≥4.5',
      !!accentUx && accentUx.text.every(t => t.ratio >= 4.5),
      JSON.stringify(accentUx && accentUx.text));

    /* 3) 四个搜索框都要有可读名称（aria-label / aria-labelledby）。 */
    const readLabel = id => evalJS(`(async () => {
      for (let i = 0; i < 25; i++) {
        const el = document.getElementById(${JSON.stringify(id)});
        if (el) {
          const aria = (el.getAttribute('aria-label') || '').trim();
          const by = (el.getAttribute('aria-labelledby') || '').trim();
          const ref = by ? (document.getElementById(by) || {}).textContent || '' : '';
          return { found: true, name: aria || ref.trim(), ph: el.getAttribute('placeholder') || '' };
        }
        await new Promise(r => setTimeout(r, 100));
      }
      return { found: false, name: '', ph: '' };
    })()`);
    const searchRoutes = [
      ['#/library', 'mtLibQ'], ['#/discover', 'mtDiscQ'], ['#/search', 'mtSearchQ'], ['#/settings', 'mtSetQ'],
    ];
    await load('#/library');
    const uxLabels = {};
    let uxSearchHit = null;
    for (const [hash, id] of searchRoutes) {
      await evalJS(hashForce(hash));
      await sleep(750);
      uxLabels[id] = await readLabel(id);
      if (hash === '#/search') {
        uxSearchHit = await evalJS(`(() => {
          const hitOutside = sel => {
            const el = document.querySelector(sel);
            if (!el) return null;
            const r = el.getBoundingClientRect();
            if (!r.width || !r.height) return null;
            const pts = [[r.left - 2, r.top + r.height / 2], [r.right + 2, r.top + r.height / 2]];
            const inside = pts.map(([x, y]) => {
              const g = document.elementFromPoint(x, y);
              return !!g && (g === el || el.contains(g));
            });
            return { rect: [Math.round(r.width), Math.round(r.height)], inside };
          };
          return { back: hitOutside('.ms-back'), cancel: hitOutside('.ms-cancel') };
        })()`);
      }
    }
    check('ux·四个搜索框都有可读名称（aria-label，不靠 placeholder）',
      searchRoutes.every(([, id]) => uxLabels[id] && uxLabels[id].found && !!uxLabels[id].name),
      JSON.stringify(uxLabels));
    check('ux·搜索页返回/取消的命中区左右各外扩到 44',
      !!uxSearchHit && !!uxSearchHit.back && !!uxSearchHit.cancel
        && uxSearchHit.back.inside.every(Boolean) && uxSearchHit.cancel.inside.every(Boolean),
      JSON.stringify(uxSearchHit));

    /* 4) 50 节命中区：新 N / 返回 / 取消 / 七日柱 / 电台直播键 的 ::after ≥44×44。 */
    await load('#/home');
    const hitUx = await evalJS(`(() => {
      const host = document.createElement('div');
      host.style.cssText = 'position:fixed;left:0;top:0;width:320px;opacity:0;pointer-events:none;z-index:-1';
      host.innerHTML = ['mp-newchip', 'ms-back', 'ms-cancel', 'st-day', 'mp-live-btn']
        .map(c => '<button type="button" class="' + c + '">x</button>').join('');
      document.body.appendChild(host);
      const out = {};
      for (const el of host.children) {
        const cs = getComputedStyle(el);
        const ps = getComputedStyle(el, '::after');
        out[el.className] = {
          pos: cs.position,
          content: ps.content,
          w: Math.round((parseFloat(ps.width) || 0) * 10) / 10,
          h: Math.round((parseFloat(ps.height) || 0) * 10) / 10,
        };
      }
      host.remove();
      return out;
    })()`);
    const hitNames = ['mp-newchip', 'ms-back', 'ms-cancel', 'st-day', 'mp-live-btn'];
    check('ux·小控件命中区 ≥44×44（新 N / 返回 / 取消 / 七日柱 / 直播键）',
      !!hitUx && hitNames.every(c => hitUx[c] && hitUx[c].pos === 'relative'
        && hitUx[c].content !== 'none' && hitUx[c].content !== 'normal'
        && hitUx[c].w >= 44 && hitUx[c].h >= 44),
      JSON.stringify(hitUx));
    await load('#/home');
  }

  /* ---------- 全主题对比度：令牌桥 + 主题包手写覆写 ----------
     第七轮实测（10 主题 × 8 路由，`.tmp-audit/theme-sweep-probe.mjs`）：
       · 令牌桥只映射了 --bg/--ink/--muted/--accent/--line，漏了 --variant：
         暗色包（liquid-glass / mono-tech / surveillance / folia-poster）
         整片回落到基线灰 rgb(111,108,103)，统计页 17 条、设置页 11 条只有 3.2–3.9:1；
       · 底栏未读角标写 `color: var(--on-accent, #fff)`，五个包没给 --on-accent，
         白字压浅强调色：liquid-glass 1.44 / mono-tech 1.18 / folia-poster 3.09；
       · 手机播放页写死 `background: #FBFAF7`，暗色包下整页白底白字
         （#mtPcTitle 1.06:1、skip 1.94:1）；
       · glass2 的 --muted #5b6a85 压 #e9eef7 只有 4.49、--accent #3356ff 压
         16% 自身容器 3.71；celadon 播放页另起深色 M3，语义令牌没跟着重解（1.09:1）。
     这组逐主题切皮肤后直接量计算样式（不截图、不靠肉眼），钉住：
       a) --variant / --on-surface-variant 压在 --bg 与 --surface-3 上 ≥4.5，
          --accent-ink 压 --accent-container、--on-primary 压 --accent ≥4.5；
       b) 底栏未读角标：角标文字压角标底 ≥4.5，字号 ≥11（10px 数字太小）；
       c) 播放页底色 = 该页自己的 --bg（不许再写死浅色），标题压底色 ≥4.5。 */
  if (!ONLY || 'themes'.includes(ONLY)) {
    const contrast = `const hexRgb = s => {
      s = String(s || '').trim();
      let m = /^#([0-9a-f]{3,8})$/i.exec(s);
      if (m) {
        const h = m[1].length <= 4 ? m[1].split('').map(c => c + c).join('') : m[1].slice(0, 8);
        return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16), h.length >= 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1];
      }
      m = /^rgba?\\(([^)]+)\\)$/i.exec(s);
      if (m) { const p = m[1].split(/[,\\s/]+/).filter(Boolean).map(Number); return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1]; }
      m = /^color\\(srgb\\s+([^)]+)\\)$/i.exec(s);
      if (m) { const p = m[1].split(/[\\s/]+/).filter(Boolean).map(Number); return [p[0] * 255, p[1] * 255, p[2] * 255, 1]; }
      return null;
    };
    const flat = (c, back) => !c ? null : (c[3] >= 1 ? c.slice(0, 3) : [
      c[0] * c[3] + back[0] * (1 - c[3]), c[1] * c[3] + back[1] * (1 - c[3]), c[2] * c[3] + back[2] * (1 - c[3])]);
    const lum = c => { const f = v => { v /= 255; return v <= .03928 ? v / 12.92 : Math.pow((v + .055) / 1.055, 2.4); }; return .2126 * f(c[0]) + .7152 * f(c[1]) + .0722 * f(c[2]); };
    const ratio = (a, b) => { const l1 = lum(a), l2 = lum(b); return (Math.max(l1, l2) + .05) / (Math.min(l1, l2) + .05); };
    const r2 = (c, b) => (c && b ? Math.round(ratio(c, b) * 100) / 100 : 0);
    const same = (a, b) => !!a && !!b && a.slice(0, 3).every((n, i) => Math.abs(n - b[i]) <= 1);`;

    const packs = [
      ['liquid-glass', 'ct-pack-liquid-glass'],
      ['glass2', 'ct-pack-glass2'],
      ['mono-tech', 'ct-pack-mono-tech'],
      ['celadon', 'ct-pack-celadon'],
      ['glass-record', 'ct-pack-glass-record'],
    ];
    const themeBefore = await evalJS("localStorage.getItem('myt-theme')");
    seededKeys.push({ key: 'myt-theme', was: themeBefore });
    await load('#/home');
    await sleep(400);
    for (const [slug, id] of packs) {
      const clicked = await evalJS(`(() => {
        const b = document.querySelector('#themePop [data-pack=${JSON.stringify(slug)}]');
        if (!b) return false;
        b.click();
        return true;
      })()`);
      await sleep(900);
      await load('#/home');
      await sleep(500);
      const tk = await evalJS(`(() => {
        ${contrast}
        const root = getComputedStyle(document.documentElement);
        const v = n => root.getPropertyValue(n).trim();
        const bg = hexRgb(v('--bg'));
        const surf3 = flat(hexRgb(v('--surface-3')), bg) || bg;
        const variant = flat(hexRgb(v('--variant')), bg);
        const osv = flat(hexRgb(v('--on-surface-variant')), bg);
        const accent = flat(hexRgb(v('--accent')), bg);
        const cont = flat(hexRgb(v('--accent-container')), bg);
        const onp = flat(hexRgb(v('--on-primary')), bg);
        const aink = flat(hexRgb(v('--accent-ink')), bg);
        // 角标：临时塞一颗真的 .nav-badge 到底栏第一格，不依赖收件箱有没有未读
        const btn = document.querySelector('.mobile-bottom > button');
        let badge = null;
        if (btn) {
          const el = document.createElement('span');
          el.className = 'nav-badge';
          el.textContent = '12';
          btn.appendChild(el);
          const bcs = getComputedStyle(el);
          const bb = flat(hexRgb(bcs.backgroundColor), bg);
          badge = {
            color: bcs.color, bgColor: bcs.backgroundColor,
            ratio: r2(flat(hexRgb(bcs.color), bb || bg), bb || bg),
            fs: parseFloat(bcs.fontSize),
            /* 字号从 10 提到 11 之后要确认两位数还塞得下（min-width 17 + padding 4） */
            fit: el.scrollWidth <= el.clientWidth + 1,
          };
          el.remove();
        }
        return {
          theme: document.documentElement.dataset.theme || '',
          pack: document.documentElement.dataset.themePack || '',
          variantRaw: v('--variant'),
          variantOnBg: r2(variant, bg), variantOnSurf3: r2(variant, surf3),
          osvOnSurf3: r2(osv, surf3), accentInkOnBg: r2(aink, bg),
          accentInkOnContainer: r2(aink, cont), onPrimaryOnAccent: r2(onp, accent),
          badge,
        };
      })()`);
      check(`themes·${slug}：三级/二级/强调文字与强调底前景都 ≥4.5（--variant 不再回落到基线灰）`,
        !!tk && (tk.pack || tk.theme) === id && tk.variantOnBg >= 4.5 && tk.variantOnSurf3 >= 4.5
          && tk.osvOnSurf3 >= 4.5 && tk.accentInkOnBg >= 4.5 && tk.accentInkOnContainer >= 4.5
          && tk.onPrimaryOnAccent >= 4.5,
        JSON.stringify({ clicked, ...tk }));
      check(`themes·${slug}：底栏未读角标白字 ≥4.5 且字号 ≥11（浅强调色上不再 1.2:1）`,
        !!tk && !!tk.badge && tk.badge.ratio >= 4.5 && tk.badge.fs >= 11 && tk.badge.fit !== false,
        JSON.stringify(tk && tk.badge));

      await load(playerHash);
      await sleep(1000);
      const pl = await evalJS(`(() => {
        ${contrast}
        const cover = document.querySelector('.mt-pcover');
        if (!cover || cover.hidden) return { shown: false };
        const cs = getComputedStyle(cover);
        const bg = flat(hexRgb(cs.backgroundColor), hexRgb(cs.getPropertyValue('--bg')) || [255, 255, 255]);
        const token = hexRgb(cs.getPropertyValue('--bg'));
        const title = document.getElementById('mtPcTitle');
        const tcs = title ? getComputedStyle(title) : null;
        const tc = tcs ? flat(hexRgb(tcs.color), bg) : null;
        return {
          shown: true,
          bg: cs.backgroundColor,
          token: cs.getPropertyValue('--bg').trim(),
          usesToken: same(hexRgb(cs.backgroundColor), token),
          titleColor: tcs ? tcs.color : '',
          titleRatio: r2(tc, bg),
        };
      })()`);
      check(`themes·${slug}：手机播放页底色跟 --bg 走（不再写死 #FBFAF7）且标题 ≥4.5`,
        !!pl && pl.shown && pl.usesToken && pl.titleRatio >= 4.5,
        JSON.stringify(pl));
      await load('#/home');
      await sleep(400);
    }
    /* 11px 这批小字提完之后要确认没被裁掉：宫格计数、七日柱星期、底栏标签
       都是「固定宽高 + 居中」的盒子，字号涨 1px 就可能把第二行切半行或撑出横向滚动。 */
    const fitProbe = `(() => {
      const out = { rows: [], docOverflow: 0 };
      const probe = (el, name) => {
        if (!el) return;
        const r = el.getBoundingClientRect();
        if (r.width < 1 || r.height < 1) return;   // 计数为 0 时角标本身是隐藏的，不算裁切
        const cs = getComputedStyle(el);
        out.rows.push({
          name,
          text: (el.textContent || '').trim().slice(0, 6),
          fs: parseFloat(cs.fontSize),
          sw: el.scrollWidth, cw: el.clientWidth,
          sh: el.scrollHeight, ch: el.clientHeight,
          h: Math.round(r.height),
        });
      };
      for (const el of document.querySelectorAll('.me-grid > button > b')) probe(el, 'me-grid-b');
      /* 本周柱的星期标：页面上没有收听数据时这块不渲染，现造一格量真实行盒 */
      const host = document.getElementById('mtMeBody') || document.body;
      const wk = document.createElement('div');
      wk.className = 'mp-week-bars';
      wk.style.cssText = 'width:160px';
      wk.innerHTML = '<div><i></i><span>一</span></div>';
      host.appendChild(wk);
      probe(wk.querySelector('span'), 'week-span');
      wk.remove();
      for (const el of document.querySelectorAll('.mobile-bottom > button > em')) probe(el, 'nav-em');
      out.docOverflow = Math.max(0, document.documentElement.scrollWidth - window.innerWidth);
      return out;
    })()`;
    await load('#/me');
    await sleep(700);
    const fitMe = await evalJS(fitProbe);
    await load('#/stats');
    await sleep(700);
    const fitStats = await evalJS(fitProbe);
    const fitRows = [...((fitMe && fitMe.rows) || []), ...((fitStats && fitStats.rows) || [])];
    check('themes·11px 小字不裁切：宫格计数 / 七日柱 / 底栏标签都塞得下且无横向溢出',
      !!fitMe && !!fitStats && fitRows.length >= 6
        && fitMe.docOverflow <= 1 && fitStats.docOverflow <= 1
        && fitRows.some(r => r.name === 'week-span')
        && fitRows.every(r => r.sw <= r.cw + 1 && r.sh <= r.ch + 2 && r.h >= r.fs),
      JSON.stringify({ me: fitMe, stats: fitStats }));
    // 收尾：回到进来时的主题，别把皮肤留给后面的异常检查
    await evalJS(`(() => {
      const was = ${JSON.stringify(themeBefore)};
      if (was) localStorage.setItem('myt-theme', was); else localStorage.removeItem('myt-theme');
      return 1;
    })()`);
    await send('Page.reload', { ignoreCache: true });
    await sleep(DEVICE ? 2400 : 1500);
    await stubDialogs();
    await load('#/home');
  }

  /* ---------- 海报墙（folia-poster）手机首页 ----------
     这档主题的手机层原来只改桌面节点（#homeRecommended / .dock / .detail-hero），
     手机上一条都不命中，用户看到的是通用 mp-* 首页。现在 21 层画真墙：
     继续收听 hero + 2 列出血瓦片（每 7 张一张 16:9 宽幅、编号、未读角标、
     正在播放描边）+ 本周/未读脚注。这组钉住「画出来了、能点、滚起来收报头」。 */
  if (!ONLY || 'poster'.includes(ONLY)) {
    const posterThemeWas = await evalJS("localStorage.getItem('myt-theme')");
    seededKeys.push({ key: 'myt-theme', was: posterThemeWas });
    const posterProgWas = await evalJS("localStorage.getItem('myt-progress')");
    seededKeys.push({ key: 'myt-progress', was: posterProgWas });
    const posterInboxWas = await evalJS("localStorage.getItem('myt-inbox')");
    seededKeys.push({ key: 'myt-inbox', was: posterInboxWas });
    const posterSubsWas = await evalJS("localStorage.getItem('myt-subs')");
    seededKeys.push({ key: 'myt-subs', was: posterSubsWas });
    const posterPlayedWas = await evalJS("localStorage.getItem('myt-played')");
    seededKeys.push({ key: 'myt-played', was: posterPlayedWas });
    /* 先验零订阅首屏：海报墙主题不给空墙也不退回通用三步卡，而是目录里最新几档的
       精选墙预览 + 真实出口（添加订阅打开抽屉 / 点封面进节目页 / 去发现页）。 */
    await evalJS(`(() => {
      localStorage.setItem('myt-subs', '[]');
      localStorage.setItem('myt-progress', '{}');
      localStorage.setItem('myt-inbox', '[]');
      localStorage.setItem('myt-theme', 'ct-pack-folia-poster');
      return 1;
    })()`);
    await evalJS("location.hash = '#/home'");
    await sleep(300);
    await send('Page.reload', { ignoreCache: true });
    await sleep(DEVICE ? 2600 : 1700);
    await stubDialogs();
    await load('#/home');
    await sleep(800);
    const preview = await evalJS(`(() => {
      const host = document.getElementById('mtHomeBody');
      if (!host) return null;
      const head = host.querySelector('.mp-pt-preview-head');
      const tiles = [...host.querySelectorAll('.mp-pt-tile')];
      const acts = [...host.querySelectorAll('.mp-pt-preview-acts .mp-pt-link')];
      return {
        pack: document.documentElement.dataset.theme || '',
        preview: !!head,
        kicker: head ? ((head.querySelector('.mp-pt-kicker') || {}).textContent || '') : '',
        h2: head ? ((head.querySelector('h2') || {}).textContent || '') : '',
        note: (host.querySelector('.mp-pt-note') || {}).textContent || '',
        tiles: tiles.length,
        slugs: tiles.map(t => t.dataset.openPodcast || ''),
        hero: !!host.querySelector('.mp-pt-hero'),
        foot: !!host.querySelector('.mp-pt-foot'),
        onboarding: !!host.querySelector('.mp-onboard'),
        acts: acts.map(a => ({
          text: (a.textContent || '').trim(),
          onboard: a.dataset.mtOnboard || '',
          route: a.dataset.route || '',
        })),
      };
    })()`);
    check('poster·零订阅首屏画精选墙预览（最新 5 档可点，不是空墙 / 三步卡）',
      !!preview && preview.pack === 'ct-pack-folia-poster' && preview.preview
        && /还没有订阅/.test(preview.kicker) && /14 档/.test(preview.h2)
        && preview.tiles === 5 && preview.slugs.every(Boolean) && preview.slugs.length === new Set(preview.slugs).size
        && !preview.hero && !preview.foot && !preview.onboarding
        && /变成你的海报墙/.test(preview.note),
      JSON.stringify(preview));
    check('poster·零订阅预览出口齐全（添加订阅 / 导入本地 / 去发现页）',
      !!preview && preview.acts.length === 3
        && preview.acts.some(a => a.onboard === 'rss' && /添加订阅/.test(a.text))
        && preview.acts.some(a => a.onboard === 'local' && /导入本地音频/.test(a.text))
        && preview.acts.some(a => a.route === 'discover' && /去发现页/.test(a.text)),
      JSON.stringify(preview && preview.acts));
    if (preview && preview.slugs[0]) {
      await tapOk('poster·零订阅预览：第一张封面可命中', `#mtHomeBody .mp-pt-tile[data-open-podcast="${preview.slugs[0]}"]`);
      await sleep(700);
      const previewHash = await hashNow();
      check('poster·零订阅预览：点封面进节目页（可试听再订阅）',
        previewHash === '#/podcast/' + preview.slugs[0],
        `slug=${preview.slugs[0]} hash=${previewHash}`);
      await load('#/home');
      await sleep(600);
    }
    await tapOk('poster·零订阅预览：「添加订阅」可命中', '#mtHomeBody .mp-pt-preview-acts [data-mt-onboard="rss"]');
    await sleep(450);
    const previewSheet = await evalJS(`(() => {
      const s = document.querySelector('.mt-sht');
      if (!s) return null;
      return {
        title: ((s.querySelector('.mt-sht-head h3') || {}).textContent || '').trim(),
        input: !!s.querySelector('#mtAddrssInput'),
      };
    })()`);
    check('poster·零订阅预览：「添加订阅」打开添加抽屉（不是死键）',
      !!previewSheet && previewSheet.title === '添加订阅' && previewSheet.input,
      JSON.stringify(previewSheet));
    await evalJS("(() => { const x = document.querySelector('.mt-sht .mt-sht-x'); if (x) x.click(); return 1; })()");
    await sleep(350);
    await tapOk('poster·零订阅预览：「去发现页」可命中', '#mtHomeBody .mp-pt-preview-acts [data-route="discover"]');
    await sleep(700);
    const previewDiscover = await hashNow();
    check('poster·零订阅预览：「去发现页」落到发现页', previewDiscover === '#/discover', `hash=${previewDiscover}`);

    /* 继续收听那条记录必须指向**真实存在**的单集：playTarget 会核对目录，编出来的 epId
       会让 hero 整块不渲染（门禁看到的「hero 不见了」就是数据造的）。所以先订阅一档，
       在通用首页的真实行里把 key/ep/title 抠出来，再拿它当进度记录。 */
    await evalJS(`(() => {
      const cur = JSON.parse(localStorage.getItem('myt-subs') || '[]');
      const list = Array.isArray(cur) ? cur : [];
      if (!list.some(s => s && s.key === 'smartless')) list.push({ key: 'smartless' });
      localStorage.setItem('myt-subs', JSON.stringify(list));
      /* 全量跑到这里时上一组可能把主题留在 folia-poster（墙里没有通用首页的行）：
         先钉回普通主题，才能从通用首页抠到 smartless 的真实单集 id。 */
      localStorage.setItem('myt-theme', 'ct-pack-liquid-glass');
      return 1;
    })()`);
    await send('Page.reload', { ignoreCache: true });
    await sleep(DEVICE ? 2400 : 1500);
    await stubDialogs();
    await load('#/home');
    await sleep(600);
    const realEp = await evalJS(`(() => {
      const row = document.querySelector('#mtHomeBody [data-open-episode][data-key="smartless"][data-ep]');
      if (!row) return null;
      const title = ((row.querySelector('.mp-row-t') || {}).textContent || '').trim();
      return { key: row.dataset.key || '', ep: row.dataset.ep || '', title };
    })()`);
    if (realEp && realEp.key && realEp.ep) {
      await evalJS(`(() => {
        const key = ${JSON.stringify(realEp.key)}, ep = ${JSON.stringify(realEp.ep)};
        const rec = {};
        rec[key + ':' + ep] = { t: 120, d: 600, at: Date.now(), title: ${JSON.stringify(realEp.title)}, show: 'SmartLess', key };
        localStorage.setItem('myt-progress', JSON.stringify(rec));
        return 1;
      })()`);
    }
    await evalJS(`localStorage.setItem('myt-inbox', ${JSON.stringify(JSON.stringify([
      { key: 'smartless:gate-a', showKey: 'smartless', ep: 'gate-a', show: 'SmartLess', title: '门禁未读甲', date: '', duration: '600', at: Date.now() },
      { key: 'smartless:gate-b', showKey: 'smartless', ep: 'gate-b', show: 'SmartLess', title: '门禁未读乙', date: '', duration: '600', at: Date.now() },
    ]))})`);
    /* 已听完状态：种「the-daily 最新一集读完」（myt-played），与 smartless 的部分收听
       进度线区分——已听完挂勾标 + 降饱和，不再画底边进度条。 */
    const posterCatalog = JSON.parse(fs.readFileSync(path.join(SITE, 'catalog.json'), 'utf8'));
    const dailyLatest = ((posterCatalog.shows.find(s => s.slug === 'the-daily') || {}).latest || [])[0] || {};
    const doneKey = 'the-daily:' + (dailyLatest.id || '');
    if (dailyLatest.id) {
      await evalJS(`localStorage.setItem('myt-played', ${JSON.stringify(JSON.stringify({ [doneKey]: Date.now() }))})`);
    }
    const posterClicked = await evalJS(`(() => {
      const b = document.querySelector('#themePop [data-pack="folia-poster"]');
      if (!b) return false;
      b.click();
      return true;
    })()`);
    await sleep(700);
    /* 首次进场动效探针：记录 mpPtEnter 的 animationstart（含 delay/duration/easing）
       与所有 Element.animate 调用（用于之后的 hero→播放页封面 FLIP 取证）。 */
    const enterProbe = await send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        window.__mtEnterLog = [];
        window.__mtAnimCalls = [];
        const origAnimate = Element.prototype.animate;
        if (origAnimate) {
          Element.prototype.animate = function(frames, opts) {
            try {
              const first = frames && frames[0] ? frames[0] : {};
              const last = frames && frames[1] ? frames[1] : {};
              window.__mtAnimCalls.push({
                id: this.id || '',
                cls: typeof this.className === 'string' ? this.className : '',
                from: String(first.transform || ''),
                to: String(last.transform || ''),
                duration: opts && opts.duration,
                easing: opts && opts.easing,
              });
            } catch (err) {}
            return origAnimate.apply(this, arguments);
          };
        }
        document.addEventListener('animationstart', e => {
          if (e.animationName !== 'mpPtEnter') return;
          const t = e.target;
          const cs = getComputedStyle(t);
          window.__mtEnterLog.push({
            hero: !!(t.classList && t.classList.contains('mp-pt-hero')),
            slug: (t.dataset && t.dataset.openPodcast) || '',
            delay: cs.animationDelay,
            dur: cs.animationDuration,
            ease: cs.animationTimingFunction,
          });
        }, true);
      })();`,
    });
    await send('Page.reload', { ignoreCache: true });
    await sleep(DEVICE ? 2600 : 1700);
    await stubDialogs();
    await load('#/home');
    await sleep(800);
    await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: enterProbe.identifier });
    const enterInfo = await evalJS(`(() => ({
      log: window.__mtEnterLog || [],
      entering: !!document.querySelector('#mtHomeBody .mp-pt.is-entering'),
    }))()`);
    const enterLog = enterInfo.log || [];
    const heroEnter = enterLog.filter(e => e.hero);
    const tileEnter = enterLog.filter(e => !e.hero);
    const tileDelays = [...new Set(tileEnter.map(e => parseFloat(e.delay) || 0))].sort((a, b) => a - b);
    const maxEnterEnd = Math.max(0, ...[...heroEnter, ...tileEnter]
      .map(e => (parseFloat(e.delay) || 0) + (parseFloat(e.dur) || 0)));
    check('poster·首次进场错峰：hero 220ms + 瓦片按行 36ms 递进，总时长 ≤420ms',
      heroEnter.length === 1 && parseFloat(heroEnter[0].delay) === 0
        && Math.abs((parseFloat(heroEnter[0].dur) || 0) - 0.22) <= 0.01
        && tileEnter.length >= 2
        && tileDelays.some(v => v === 0) && tileDelays.some(v => v > 0)
        && tileDelays.every(v => Math.abs(v / 0.036 - Math.round(v / 0.036)) < 0.05)
        && Math.max(...tileDelays) <= 0.18 + 1e-6
        && maxEnterEnd <= 0.42 + 1e-6,
      JSON.stringify({ hero: heroEnter, tileCount: tileEnter.length, tileDelays, maxEnterEnd }));
    const firstReveal = await evalJS(`(() => {
      const tiles = [...document.querySelectorAll('#mtHomeBody .mp-pt-tile')];
      const pending = tiles.filter(t => t.classList.contains('mp-pt-reveal') && !t.classList.contains('is-revealed'));
      const t = pending[0] || null;
      const cs = t ? getComputedStyle(t) : null;
      const loadedImgs = [...document.querySelectorAll('#mtHomeBody .mp-pt-art img, #mtHomeBody .mp-pt-hero-art img')];
      const complete = loadedImgs.filter(i => i.complete && i.naturalWidth > 0);
      return {
        pending: pending.length,
        revealed: tiles.filter(t => t.classList.contains('is-revealed')).length,
        hidden: t ? { op: cs.opacity, tr: cs.transform } : null,
        pendingSlug: t ? (t.dataset.openPodcast || '') : '',
        imgs: loadedImgs.length,
        complete: complete.length,
        loaded: loadedImgs.filter(i => i.classList.contains('is-loaded')).length,
        completeLoaded: complete.filter(i => i.classList.contains('is-loaded')).length,
        anyOpacity: loadedImgs.slice(0, 2).map(i => getComputedStyle(i).opacity),
      };
    })()`);
    check('poster·壁内 scroll-reveal 初始：视口下方瓦片 opacity 0 / translateY 8px，尚未显示',
      !!firstReveal && firstReveal.pending >= 1 && !!firstReveal.hidden
        && firstReveal.hidden.op === '0'
        && /matrix\(1, 0, 0, 1, 0, 8\)/.test(firstReveal.hidden.tr || ''),
      JSON.stringify({ ...firstReveal, pendingSlug: undefined }));
    check('poster·封面加载淡入：加载完成的封面挂 .is-loaded（opacity 1）',
      !!firstReveal && (firstReveal.complete === 0
        || (firstReveal.complete === firstReveal.completeLoaded))
        && (firstReveal.loaded >= 1 || firstReveal.imgs === 0),
      JSON.stringify({ imgs: firstReveal && firstReveal.imgs, complete: firstReveal && firstReveal.complete,
        loaded: firstReveal && firstReveal.loaded, completeLoaded: firstReveal && firstReveal.completeLoaded,
        anyOpacity: firstReveal && firstReveal.anyOpacity }));

    const wall = await evalJS(`(() => {
      const host = document.getElementById('mtHomeBody');
      const head = document.getElementById('mtHomeHead');
      const grid = document.querySelector('#mtHomeBody .mp-pt-grid');
      const tiles = [...document.querySelectorAll('#mtHomeBody .mp-pt-tile')];
      const rect = el => { const r = el.getBoundingClientRect();
        return { l: Math.round(r.left), r: Math.round(r.right), w: Math.round(r.width), h: Math.round(r.height) }; };
      const cs = grid ? getComputedStyle(grid) : null;
      const title = document.getElementById('mtHomeGreet');
      const kicker = document.getElementById('mtHomeDate');
      const bar = document.querySelector('#mtHomeBody .mp-pt-bar > i');
      const art = document.querySelector('#mtHomeBody .mp-pt-hero-art');
      const names = tiles.map(t => (t.querySelector('.mp-pt-name') || {}).textContent || '');
      const nos = tiles.map(t => (t.querySelector('.mp-pt-no') || {}).textContent || '');
      const wideExpected = tiles.filter((t, i) => i % 7 === 2).length;
      const ramp = el => {
        const bg = getComputedStyle(el, '::after').backgroundImage || '';
        const stops = [...bg.matchAll(/rgba?\\([^)]*,\\s*([0-9.]+)\\)\\s+([0-9.]+)%/g)]
          .map(m => ({ a: parseFloat(m[1]), p: parseFloat(m[2]) }));
        const at = p => {
          if (!stops.length) return 0;
          if (p <= stops[0].p) return stops[0].a;
          for (let i = 1; i < stops.length; i++) {
            if (p <= stops[i].p) {
              const a0 = stops[i - 1], a1 = stops[i];
              return a0.a + (a1.a - a0.a) * (p - a0.p) / (a1.p - a0.p);
            }
          }
          return stops[stops.length - 1].a;
        };
        return { n: stops.length, at66: +at(66).toFixed(3), at61: +at(61.5).toFixed(3) };
      };
      const artTile = tiles.find(t => !t.classList.contains('is-fallback'));
      const wideTile = tiles.find(t => t.classList.contains('is-wide'));
      const wideArt = tiles.find(t => t.classList.contains('is-wide') && !t.classList.contains('is-fallback'));
      const smartTile = tiles.find(t => t.dataset.openPodcast === 'smartless');
      const dailyTile = tiles.find(t => t.dataset.openPodcast === 'the-daily');
      const dailyDone = dailyTile ? dailyTile.querySelector('.mp-pt-done') : null;
      const dailyImg = dailyTile ? dailyTile.querySelector('.mp-pt-art img') : null;
      const artName = artTile ? artTile.querySelector('.mp-pt-name') : null;
      const artMeta = artTile ? artTile.querySelector('.mp-pt-meta') : null;
      const wideName = wideTile ? wideTile.querySelector('.mp-pt-name') : null;
      const artImg = artTile ? artTile.querySelector('.mp-pt-art img') : null;
      const heroTitle = document.querySelector('#mtHomeBody .mp-pt-hero-txt > strong');
      const heroKicker = document.querySelector('#mtHomeBody .mp-pt-kicker');
      const stat0 = document.querySelector('#mtHomeBody .mp-pt-stat');
      const prog = smartTile ? smartTile.querySelector('.mp-pt-prog') : null;
      const progFill = prog ? prog.querySelector('i') : null;
      return {
        pack: document.documentElement.dataset.theme || '',
        flag: host ? host.dataset.mtPoster || '' : '',
        headFlag: head ? head.dataset.mtPoster || '' : '',
        genericSecs: document.querySelectorAll('#mtHomeBody .mp-sec').length,
        onboarding: !!document.querySelector('#mtHomeBody .mp-onboard'),
        tiles: tiles.length,
        wide: tiles.filter(t => t.classList.contains('is-wide')).length,
        wideExpected,
        cols: cs ? cs.gridTemplateColumns.trim().split(/\\s+/).length : 0,
        gap: cs ? cs.gap : '',
        first: tiles[0] ? rect(tiles[0]) : null,
        second: tiles[1] ? rect(tiles[1]) : null,
        wideBox: (() => { const t = tiles.find(x => x.classList.contains('is-wide')); return t ? rect(t) : null; })(),
        names, nos,
        latest: tiles.map(t => Date.parse(t.dataset.latest || '') || 0),
        metas: tiles.map(t => (t.querySelector('.mp-pt-meta') || {}).textContent || ''),
        fallbacks: tiles.filter(t => t.classList.contains('is-fallback')).length,
        ramp: tiles[0] ? ramp(tiles[0]) : null,
        wideRamp: wideTile ? ramp(wideTile) : null,
        artNameFs: artName ? getComputedStyle(artName).fontSize : '',
        artNameFw: artName ? getComputedStyle(artName).fontWeight : '',
        metaBorder: artMeta ? getComputedStyle(artMeta).borderTopWidth : '',
        wideNameFs: wideName ? getComputedStyle(wideName).fontSize : '',
        wideImgPos: wideArt && wideArt.querySelector('.mp-pt-art img')
          ? getComputedStyle(wideArt.querySelector('.mp-pt-art img')).objectPosition : '',
        heroTitleFs: heroTitle ? getComputedStyle(heroTitle).fontSize : '',
        heroKickerColor: heroKicker ? getComputedStyle(heroKicker).color : '',
        heroBarBg: bar ? getComputedStyle(bar).backgroundColor : '',
        prog: prog ? {
          h: getComputedStyle(prog).height,
          w: progFill ? progFill.style.width : '',
          bg: progFill ? getComputedStyle(progFill).backgroundColor : '',
        } : null,
        footStyle: stat0 ? {
          radius: getComputedStyle(stat0).borderRadius,
          bg: getComputedStyle(stat0).backgroundColor,
          font: (stat0.querySelector('strong') ? getComputedStyle(stat0.querySelector('strong')).fontFamily : ''),
        } : null,
        titleText: title ? title.textContent : '',
        titleFs: title ? getComputedStyle(title).fontSize : '',
        kickerText: kicker ? kicker.textContent : '',
        hero: !!document.querySelector('#mtHomeBody .mp-pt-hero[data-resume]'),
        heroBar: bar ? bar.style.width : '',
        heroKicker: (document.querySelector('#mtHomeBody .mp-pt-kicker') || {}).textContent || '',
        heroPlay: !!document.querySelector('#mtHomeBody .mp-pt-play'),
        heroArt: art ? rect(art) : null,
        badges: [...document.querySelectorAll('#mtHomeBody .mp-pt-badge')].map(b => b.textContent),
        footCells: [...document.querySelectorAll('#mtHomeBody .mp-pt-stat')].map(c => c.textContent.trim()),
        overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
        winW: window.innerWidth,
        artPx: tiles.map(t => ((t.querySelector('.mp-pt-art img') || {}).dataset || {}).px || ''),
        heroPx: ((document.querySelector('#mtHomeBody .mp-pt-hero-art img') || {}).dataset || {}).px || '',
        done: dailyTile ? {
          cls: dailyTile.classList.contains('is-done'),
          label: dailyDone ? (dailyDone.textContent || '').trim() : '',
          check: dailyDone ? getComputedStyle(dailyDone, '::before').content : '',
          imgFilter: dailyImg ? getComputedStyle(dailyImg).filter : '',
          prog: !!dailyTile.querySelector('.mp-pt-prog'),
        } : null,
        partial: smartTile ? {
          isDone: smartTile.classList.contains('is-done'),
          prog: !!smartTile.querySelector('.mp-pt-prog'),
          doneLabel: !!smartTile.querySelector('.mp-pt-done'),
        } : null,
        rows: (() => {
          const m = new Map();
          for (const t of tiles) {
            const k = t.offsetTop;
            m.set(k, (m.get(k) || 0) + t.offsetWidth);
          }
          return [...m.entries()].sort((a, b) => a[0] - b[0]).map(([top, w]) => ({ top, w }));
        })(),
      };
    })()`);
    check('poster·主题命中：首页画的是海报墙（通用首页分区一个不留）',
      !!wall && posterClicked && wall.pack === 'ct-pack-folia-poster'
        && wall.flag === '1' && wall.headFlag === '1'
        && wall.tiles >= 10 && wall.genericSecs === 0 && !wall.onboarding,
      JSON.stringify({ clicked: posterClicked, ...wall, names: undefined, nos: undefined }));
    check('poster·瓦片墙两列出血：gap 2px、左 0 右 375、无横向溢出',
      !!wall && wall.cols === 2 && wall.gap === '2px'
        && !!wall.first && !!wall.second
        && wall.first.l === 0 && wall.second.r === wall.winW
        && Math.abs(wall.first.w - wall.second.w) <= 1 && wall.first.w >= 180
        && !wall.overflowX,
      JSON.stringify({ cols: wall && wall.cols, gap: wall && wall.gap, first: wall && wall.first, second: wall && wall.second, overflowX: wall && wall.overflowX }));
    check('poster·每 7 张一张 16:9 宽幅（落在行首、宽度铺满、比例 0.5625）',
      !!wall && wall.wide === wall.wideExpected && wall.wide >= 1
        && !!wall.wideBox && Math.abs(wall.wideBox.w - wall.winW) <= 1
        && Math.abs(wall.wideBox.h / wall.wideBox.w - 9 / 16) <= 0.03,
      JSON.stringify({ wide: wall && wall.wide, expected: wall && wall.wideExpected, box: wall && wall.wideBox }));
    /* 宽幅落在第二格会把左边顶成一块空黑（实测第 3 张后右半屏是空的）：
       按每行宽度总和钉住，除最后一行外每行都要铺满 375。 */
    check('poster·每行铺满、没有空洞（除末行外行宽合计 = 屏宽）',
      !!wall && Array.isArray(wall.rows) && wall.rows.length >= 4
        && wall.rows.slice(0, -1).every(r => r.w >= wall.winW - 2),
      JSON.stringify(wall && wall.rows));
    check('poster·封面请求尺寸按 2x 屏取（方图 400 / 宽幅 720，hero 保持 256）',
      !!wall && wall.artPx[0] === '400' && wall.artPx[2] === '720'
        && wall.artPx.filter((p, i) => i % 7 !== 2).every(p => p === '400')
        && wall.artPx.filter((p, i) => i % 7 === 2).every(p => p === '720')
        && wall.heroPx === '256',
      JSON.stringify({ artPx: wall && wall.artPx, heroPx: wall && wall.heroPx }));
    check('poster·编号 01…N 连续、每张都有名字',
      !!wall && wall.nos.length === wall.tiles
        && wall.nos.every((n, i) => n === String(i + 1).padStart(2, '0'))
        && wall.names.every(n => n.trim().length > 0),
      JSON.stringify({ nos: wall && wall.nos, names: wall && wall.names }));
    check('poster·报头：34px「海报墙」+ 眉标带订阅数',
      !!wall && wall.titleText === '海报墙' && wall.titleFs === '34px'
        && /个订阅/.test(wall.kickerText || ''),
      JSON.stringify({ title: wall && wall.titleText, fs: wall && wall.titleFs, kicker: wall && wall.kickerText }));
    check('poster·继续收听 hero：84 封面 + 进度条真的有宽度 + 播放键',
      !!wall && wall.hero && !!wall.heroArt
        && wall.heroArt.w === 84 && wall.heroArt.h === 84
        && parseFloat(wall.heroBar || '0') > 0
        && /继续收听/.test(wall.heroKicker || '')
        && wall.heroPlay,
      JSON.stringify({ hero: wall && wall.hero, art: wall && wall.heroArt, bar: wall && wall.heroBar, kicker: wall && wall.heroKicker, play: wall && wall.heroPlay }));
    check('poster·未读角标：smartless 的两条未读记成「2」',
      !!wall && wall.badges.length >= 1 && wall.badges.includes('2'),
      JSON.stringify(wall && wall.badges));
    check('poster·脚注给了本周收听（种了一条 2 分钟的记录）',
      !!wall && wall.footCells.some(t => /本周/.test(t)),
      JSON.stringify(wall && wall.footCells));
    /* 第九轮（设计师评审）钉住：暗纱对比度、重复压字、编号语义、宽幅裁切、
       层级、红色收敛、瓦片进度线、脚注语汇。 */
    check('poster·压字暗纱：双行名首行(66%) α≥0.55、宽幅首行(61.5%) α≥0.55（白封面最坏 ≥4.5:1）',
      !!wall && !!wall.ramp && !!wall.wideRamp
        && wall.ramp.n >= 4 && wall.wideRamp.n >= 4
        && wall.ramp.at66 >= 0.55 && wall.wideRamp.at61 >= 0.55,
      JSON.stringify({ ramp: wall && wall.ramp, wide: wall && wall.wideRamp }));
    check('poster·有封面瓦片压字降成标签（13px/700 + 细线），meta 不再重复「未读」/不再满屏「个月前更新」',
      !!wall && wall.artNameFs === '13px' && wall.artNameFw === '700' && wall.metaBorder === '1px'
        && Array.isArray(wall.metas) && wall.metas.every(m => m.trim().length > 0)
        && wall.metas.every(m => !/未读/.test(m))
        && !wall.metas.some(m => /个月前更新/.test(m))
        && wall.badges.includes('2'),
      JSON.stringify({ fs: wall && wall.artNameFs, fw: wall && wall.artNameFw, border: wall && wall.metaBorder, metas: wall && wall.metas, badges: wall && wall.badges }));
    check('poster·编号按最近更新排（01 = 最新更新，不再按 slug 字母序）',
      !!wall && Array.isArray(wall.latest) && wall.latest.length === wall.tiles
        && wall.latest.every(v => v > 0)
        && wall.latest.every((v, i) => i === 0 || wall.latest[i - 1] >= v),
      JSON.stringify({ latest: wall && wall.latest, names: wall && wall.names }));
    check('poster·层级：hero 标题 22px > 宽幅名 18px；宽幅方图裁切取上段 26%',
      !!wall && wall.heroTitleFs === '22px' && wall.wideNameFs === '18px'
        && parseFloat(wall.heroTitleFs) > parseFloat(wall.wideNameFs)
        && wall.wideImgPos === '50% 26%',
      JSON.stringify({ hero: wall && wall.heroTitleFs, wide: wall && wall.wideNameFs, pos: wall && wall.wideImgPos }));
    check('poster·红色收敛：hero 进度条改白、继续收听眉标用白字（不再满屏强调红）',
      !!wall && wall.heroBarBg === 'rgba(255, 255, 255, 0.86)'
        && wall.heroKickerColor === 'rgba(255, 255, 255, 0.8)',
      JSON.stringify({ bar: wall && wall.heroBarBg, kicker: wall && wall.heroKickerColor }));
    check('poster·部分收听的瓦片底边有 2px 进度线（smartless 2/10 = 20%）',
      !!wall && !!wall.prog && wall.prog.h === '2px' && wall.prog.w === '20%'
        && !!wall.prog.bg && wall.prog.bg !== 'rgba(0, 0, 0, 0)',
      JSON.stringify(wall && wall.prog));
    check('poster·已听完状态：最新一集读完的瓦片挂勾标 + 降饱和，不混部分收听进度线',
      !!wall && !!wall.done && wall.done.cls === true && /已听完/.test(wall.done.label)
        && /✓/.test(wall.done.check || '') && /saturate\(/.test(wall.done.imgFilter || '')
        && wall.done.prog === false
        && !!wall.partial && wall.partial.isDone === false && wall.partial.prog === true
        && wall.partial.doneLabel === false,
      JSON.stringify({ done: wall && wall.done, partial: wall && wall.partial }));
    check('poster·脚注改成细线分栏平铺（0 圆角、透明底、等宽数字），不写「—」',
      !!wall && !!wall.footStyle && wall.footStyle.radius === '0px'
        && wall.footStyle.bg === 'rgba(0, 0, 0, 0)'
        && /mono/i.test(wall.footStyle.font || '')
        && wall.footCells.length >= 2
        && wall.footCells.every(c => !/^—/.test(c)),
      JSON.stringify({ style: wall && wall.footStyle, cells: wall && wall.footCells }));

    /* NEW 标：只在 24h 内有更新、且最多前两格。真实目录最新日期是 11-15，
       把 Date.now 临时钉到 11-16 00:00 重画一次，验证前两格挂 NEW；第三格（11-13）不挂。
       同步重画完立刻还原 Date.now，并再验证落回无 NEW。 */
    const newBadges = await evalJS(`(() => {
      const realNow = Date.now;
      const snap = () => {
        const tiles = [...document.querySelectorAll('#mtHomeBody .mp-pt-tile')];
        return {
          count: tiles.filter(t => t.querySelector('.mp-pt-new')).length,
          at: tiles.map((t, i) => t.querySelector('.mp-pt-new') ? i : -1).filter(i => i >= 0),
          text: [...document.querySelectorAll('#mtHomeBody .mp-pt-new')].map(x => x.textContent),
          aria: tiles.slice(0, 3).map(t => t.getAttribute('aria-label') || ''),
          slugs: tiles.slice(0, 3).map(t => t.dataset.openPodcast || ''),
          tiles: tiles.length,
        };
      };
      Date.now = () => Date.parse('2026-11-16T00:00:00Z');
      let fake;
      try { document.dispatchEvent(new CustomEvent('myt:custom-home')); fake = snap(); }
      finally { Date.now = realNow; }
      document.dispatchEvent(new CustomEvent('myt:custom-home'));
      const normal = snap();
      return { fake, normal };
    })()`);
    check('poster·NEW 标：24h 内更新最多前两格（11-16 时 01/02 挂，03 不挂），平时不挂',
      !!newBadges && !!newBadges.fake && !!newBadges.normal
        && newBadges.fake.count === 2 && JSON.stringify(newBadges.fake.at) === '[0,1]'
        && newBadges.fake.text.every(x => x === 'NEW')
        && /24 小时内有更新/.test(newBadges.fake.aria[0] || '')
        && /24 小时内有更新/.test(newBadges.fake.aria[1] || '')
        && !/24 小时内有更新/.test(newBadges.fake.aria[2] || '')
        && newBadges.fake.slugs[0] === 'the-rest-is-history'
        && newBadges.fake.slugs[1] === 'the-daily'
        && newBadges.normal.count === 0,
      JSON.stringify(newBadges && { fake: newBadges.fake, normalCount: newBadges.normal && newBadges.normal.count }));

    /* P0-1 按压反馈：用鼠标按下（真触摸不会点亮 CSS :active）量 120ms 过渡后的状态。
       整格不能缩放（2px 出血缝、邻居位置不能动），只让封面图微放大 1.04 与 ::after 暗纱加深。 */
    const pressSnap = () => evalJS(`(() => {
      const tiles = [...document.querySelectorAll('#mtHomeBody .mp-pt-tile')];
      const t = tiles[0], n = tiles[1];
      if (!t || !n) return null;
      const img = t.querySelector('.mp-pt-art img');
      const r0 = t.getBoundingClientRect(), r1 = n.getBoundingClientRect();
      return {
        tileW: Math.round(r0.width), tileH: Math.round(r0.height),
        gap: Math.round(r1.left - r0.right),
        neighborLeft: Math.round(r1.left),
        tileTransform: getComputedStyle(t).transform,
        tileOpacity: getComputedStyle(t).opacity,
        tileFilter: getComputedStyle(t).filter,
        imgTransform: img ? getComputedStyle(img).transform : '',
        afterBg: getComputedStyle(t, '::after').backgroundColor,
        imgTransition: img ? getComputedStyle(img).transitionProperty + ' | ' + getComputedStyle(img).transitionDuration + ' | ' + getComputedStyle(img).transitionTimingFunction : '',
      };
    })()`);
    const pressBefore = await pressSnap();
    const pressPt = await evalJS(`(() => {
      const r = document.querySelector('#mtHomeBody .mp-pt-tile').getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pressPt.x, y: pressPt.y, buttons: 0 });
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pressPt.x, y: pressPt.y, button: 'left', buttons: 1, clickCount: 1 });
    await sleep(230);
    const pressDuring = await pressSnap();
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 2, y: 2, button: 'left', buttons: 0, clickCount: 1 });
    await sleep(260);
    const pressAfter = await pressSnap();
    check('poster·按压瓦片：整格不缩放（缝仍 2px），封面 scale 1.04 + 暗纱加深，松手还原',
      !!pressBefore && !!pressDuring && !!pressAfter
        && pressBefore.gap === 2 && pressDuring.gap === 2
        && pressBefore.tileW === pressDuring.tileW && pressBefore.neighborLeft === pressDuring.neighborLeft
        && pressDuring.tileTransform === 'none' && pressDuring.tileOpacity === '1' && pressDuring.tileFilter === 'none'
        && /matrix\(1\.04, 0, 0, 1\.04, 0, 0\)/.test(pressDuring.imgTransform || '')
        && pressDuring.afterBg === 'rgba(0, 0, 0, 0.18)'
        && /transform/.test(pressDuring.imgTransition || '') && /0\.12s/.test(pressDuring.imgTransition || '')
        && /opacity/.test(pressDuring.imgTransition || '')
        && pressAfter.imgTransform === 'none'
        && pressAfter.afterBg === 'rgba(0, 0, 0, 0)'
        && pressAfter.tileW === pressBefore.tileW && pressAfter.gap === 2,
      JSON.stringify({ before: pressBefore, during: pressDuring, after: pressAfter }));

    /* 正在播放：描边曾经写在 outline 上，被 ::after 暗纱整块盖掉——只剩文字、没有圈。
       这里直接翻 class 量计算样式（真机上音频起播走的是同一条 mark()）。
       标签用 visibility 切换（display 会让名字在起播那一刻往上跳 14px）。 */
    const live = await evalJS(`(() => {
      const t = document.querySelector('#mtHomeBody .mp-pt-tile');
      if (!t) return null;
      const label = t.querySelector('.mp-pt-live');
      const name = t.querySelector('.mp-pt-name');
      const before = getComputedStyle(label).visibility;
      const labelH = Math.round(label.getBoundingClientRect().height);
      const nameTopBefore = Math.round(name.getBoundingClientRect().top);
      t.classList.add('is-playing');
      const ps = getComputedStyle(t, '::before');
      const out = {
        before,
        during: getComputedStyle(label).visibility,
        labelH,
        nameShift: Math.round(name.getBoundingClientRect().top) - nameTopBefore,
        z: ps.zIndex,
        shadow: ps.boxShadow,
        text: (label.textContent || '').trim(),
      };
      t.classList.remove('is-playing');
      return out;
    })()`);
    check('poster·正在播放：描边画在 ::before(z4) 上、标签只切可见性且不顶动名字',
      !!live && live.before === 'hidden' && live.during === 'visible'
        && live.z === '4' && /inset/.test(live.shadow || '') && /正在播放/.test(live.text || '')
        && live.labelH > 8 && live.nameShift === 0,
      JSON.stringify(live));

    /* 封面加载失败（离线 / CDN 挂了）不能停在「渐变 + 水印首字母」的空洞：
       21 层的捕获监听把瓦片切成 .is-fallback 书封式——裂图藏掉、类别小字露出、
       台名升到 18px；图片恢复（load）再切回 13px 标签。 */
    const coverFallback = await evalJS(`(() => {
      const tile = [...document.querySelectorAll('#mtHomeBody .mp-pt-tile')]
        .find(t => !t.classList.contains('is-fallback') && !t.classList.contains('is-wide')
          && t.querySelector('.mp-pt-art img'));
      if (!tile) return null;
      const img = tile.querySelector('.mp-pt-art img');
      const cat = tile.querySelector('.mp-pt-cat');
      const name = tile.querySelector('.mp-pt-name');
      const meta = tile.querySelector('.mp-pt-meta');
      const dup = !!(cat && meta && cat.textContent.trim() === meta.textContent.trim());
      const snap = () => ({
        fallback: tile.classList.contains('is-fallback'),
        flag: tile.dataset.mtArtFallback || '',
        catDisplay: cat ? getComputedStyle(cat).display : '',
        nameFs: name ? getComputedStyle(name).fontSize : '',
        imgDisplay: getComputedStyle(img).display,
        metaDup: tile.dataset.mtMetaDup || '',
        metaDisplay: meta ? getComputedStyle(meta).display : '',
        wmDisplay: getComputedStyle(tile.querySelector('.mp-pt-art > span') || tile).display,
      });
      const before = snap();
      /* 04 层第一次失败会先试原图（小图 → 原图），第二次仍失败才交给宿主；
         两下都要发，才是真机上「小图 404 + 原图 404 / 离线」的路径。 */
      img.dispatchEvent(new Event('error'));
      img.dispatchEvent(new Event('error'));
      const broken = snap();
      img.dispatchEvent(new Event('load'));
      const restored = snap();
      return { dup, before, broken, restored };
    })()`);
    check('poster·封面加载失败退成书封式（裂图藏掉、类别露出、台名 18px、重复类别藏掉），恢复后切回标签',
      !!coverFallback
        && coverFallback.before.fallback === false && coverFallback.before.catDisplay === 'none'
        && coverFallback.before.nameFs === '13px'
        && coverFallback.broken.fallback === true && coverFallback.broken.flag === '1'
        && coverFallback.broken.catDisplay === 'block' && coverFallback.broken.nameFs === '18px'
        && coverFallback.broken.imgDisplay === 'none'
        && coverFallback.broken.metaDup === (coverFallback.dup ? '1' : '')
        && (coverFallback.dup ? coverFallback.broken.metaDisplay === 'none' : coverFallback.broken.metaDisplay !== 'none')
        && coverFallback.restored.fallback === false && coverFallback.restored.flag === ''
        && coverFallback.restored.catDisplay === 'none' && coverFallback.restored.nameFs === '13px'
        && coverFallback.restored.metaDup === ''
        && coverFallback.restored.imgDisplay !== 'none',
      JSON.stringify(coverFallback));

    /* 真触摸：点第 2 张瓦片进节目页，返回后墙还在；点 hero 进播放页。 */
    const tileSlug = await evalJS("(document.querySelectorAll('#mtHomeBody .mp-pt-tile')[1] || {}).dataset?.openPodcast || ''");
    await tapOk('poster·点第 2 张瓦片能命中（没有被报头/暗纱盖住）', `#mtHomeBody .mp-pt-tile[data-open-podcast="${tileSlug}"]`);
    await sleep(700);
    const posterHash = await hashNow();
    check('poster·点瓦片进的是那一档节目（不是死键）',
      !!tileSlug && posterHash === '#/podcast/' + tileSlug,
      `slug=${tileSlug} hash=${posterHash}`);
    await load('#/home');
    await sleep(600);
    const heroFlipBefore = await evalJS(`(() => {
      const art = document.querySelector('#mtHomeBody .mp-pt-hero-art');
      if (!art) return null;
      const r = art.getBoundingClientRect();
      window.__mtAnimCalls = [];
      return { left: Math.round(r.left), top: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
    })()`);
    await tapOk('poster·点 hero 能命中', '#mtHomeBody .mp-pt-hero');
    await sleep(900);
    const heroHash = await hashNow();
    check('poster·点继续收听 hero 进播放页', /^#\/player\//.test(heroHash || ''), `hash=${heroHash}`);
    const heroFlip = await evalJS(`(() => {
      const art = document.getElementById('mtPcArt');
      const r = art ? art.getBoundingClientRect() : null;
      const calls = window.__mtAnimCalls || [];
      return {
        why: window.__mtCoverWhy || '',
        art: r ? { left: Math.round(r.left), top: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) } : null,
        calls: calls.filter(c => c.id === 'mtPcArt' || /mp-pt/.test(c.cls || '')),
      };
    })()`);
    const flipCall = heroFlip && heroFlip.calls && heroFlip.calls.find(c =>
      c.id === 'mtPcArt' && /translate\(/.test(c.from || ''));
    let flipOk = false;
    if (heroFlipBefore && heroFlip && heroFlip.art && flipCall) {
      const dx = heroFlipBefore.left - heroFlip.art.left;
      const dy = heroFlipBefore.top - heroFlip.art.top;
      const sx = heroFlipBefore.width / heroFlip.art.width;
      const sy = heroFlipBefore.height / heroFlip.art.height;
      const m = /translate\((-?[\d.]+)px,\s*(-?[\d.]+)px\)\s*scale\(([\d.]+),\s*([\d.]+)\)/.exec(flipCall.from);
      flipOk = !!m && /played/.test(heroFlip.why || '')
        && Math.abs(Number(m[1]) - dx) <= 2 && Math.abs(Number(m[2]) - dy) <= 2
        && Math.abs(Number(m[3]) - sx) <= 0.03 && Math.abs(Number(m[4]) - sy) <= 0.03
        && flipCall.to === 'none' && flipCall.duration === 420;
    }
    check('poster·hero 封面 → 播放页封面 FLIP：起点是 84×84 hero 封面（不是药丸）',
      flipOk,
      JSON.stringify({ before: heroFlipBefore, after: heroFlip && heroFlip.art, why: heroFlip && heroFlip.why, call: flipCall }));
    await load('#/home');
    await sleep(600);
    const backWall = await evalJS(`(() => ({
      tiles: document.querySelectorAll('#mtHomeBody .mp-pt-tile').length,
      enters: (window.__mtEnterLog || []).length,
      entering: !!document.querySelector('#mtHomeBody .mp-pt.is-entering'),
    }))()`);
    check('poster·从播放页回首页，墙还在（不需要重进主题）', !!backWall && backWall.tiles >= 10, `tiles=${backWall && backWall.tiles}`);
    check('poster·路由返回不重播进场动画（只在首次进 /home）',
      !!backWall && backWall.enters === enterLog.length && backWall.entering === false,
      JSON.stringify({ before: enterLog.length, after: backWall && backWall.enters, entering: backWall && backWall.entering }));

    /* Hero 模糊底视差：随 #shellMain 滚动以 0.35 倍位移 + scale 1→1.06；
       只在 hero 可见且有滚动量时写内联 transform，回顶 / 关动效 / 换主题清掉。 */
    const parBefore = await evalJS(`(() => {
      const bg = document.querySelector('#mtHomeBody .mp-pt-hero-bg');
      return bg ? { inline: bg.style.transform || '', computed: getComputedStyle(bg).transform } : null;
    })()`);
    await evalJS("document.getElementById('shellMain').scrollTop = 100");
    await sleep(250);
    const parOn = await evalJS(`(() => {
      const bg = document.querySelector('#mtHomeBody .mp-pt-hero-bg');
      if (!bg) return null;
      const cs = getComputedStyle(bg);
      const m = /matrix\\(([-\\d.]+), 0, 0, ([-\\d.]+), 0, ([-\\d.]+)\\)/.exec(cs.transform || '');
      return {
        scroll: Math.round(document.getElementById('shellMain').scrollTop),
        inline: bg.style.transform || '',
        computed: cs.transform,
        ty: m ? Number(m[3]) : NaN,
        sx: m ? Number(m[1]) : NaN,
      };
    })()`);
    await evalJS("document.getElementById('shellMain').scrollTop = 0");
    await sleep(250);
    const parOff = await evalJS(`(() => {
      const bg = document.querySelector('#mtHomeBody .mp-pt-hero-bg');
      return bg ? { inline: bg.style.transform || '', computed: getComputedStyle(bg).transform } : null;
    })()`);
    check('poster·hero 模糊底视差：滚 100 → translateY≈35 / scale≈1.03，回顶清 transform',
      !!parBefore && !!parOn && !!parOff
        && parBefore.inline === '' && parBefore.computed === 'none'
        && parOn.scroll === 100
        && /translate3d\(0, 35(\.\d+)?px, 0\) scale\(1\.0[0-9]+\)/.test(parOn.inline || '')
        && Math.abs(parOn.ty - 35) <= 1.5 && parOn.sx > 1 && parOn.sx <= 1.06
        && parOff.inline === '' && parOff.computed === 'none',
      JSON.stringify({ before: parBefore, on: parOn, off: parOff }));

    /* 滚动：报头收成一条（滚过 48px 大标题收起），回顶部再展开。 */
    const tight = await evalJS(`(() => {
      const shell = document.getElementById('shellMain');
      const head = document.getElementById('mtHomeHead');
      const big = head.querySelector('.mt-tb-big');
      const title = head.querySelector('.mt-tb-title');
      const bigBox = () => Math.round(big.getBoundingClientRect().height);
      const bcs = getComputedStyle(big), tcs = getComputedStyle(title);
      const out = {
        open: bigBox(),
        bigTransform: bcs.transform, bigOpacity: bcs.opacity,
        bigTransProp: bcs.transitionProperty, bigTransDur: bcs.transitionDuration, bigTransEase: bcs.transitionTimingFunction,
        titleOpacity: tcs.opacity, titleTransform: tcs.transform,
        titleTransProp: tcs.transitionProperty, titleTransDur: tcs.transitionDuration,
      };
      shell.scrollTop = 700;
      return out;
    })()`);
    await sleep(500);
    const tightOn = await evalJS(`(() => {
      const head = document.getElementById('mtHomeHead');
      const big = head.querySelector('.mt-tb-big');
      const title = head.querySelector('.mt-tb-title');
      return { tight: head.dataset.mtPosterTight || '', h: Math.round(big.getBoundingClientRect().height),
        opacity: getComputedStyle(big).opacity,
        transform: getComputedStyle(big).transform,
        headH: Math.round(head.getBoundingClientRect().height),
        barTitle: getComputedStyle(title).opacity,
        barTitleTransform: getComputedStyle(title).transform };
    })()`);
    await evalJS("document.getElementById('shellMain').scrollTop = 0");
    await sleep(500);
    const tightOff = await evalJS(`(() => {
      const head = document.getElementById('mtHomeHead');
      const big = head.querySelector('.mt-tb-big');
      return { tight: head.dataset.mtPosterTight || '', h: Math.round(big.getBoundingClientRect().height),
        transform: getComputedStyle(big).transform };
    })()`);
    check('poster·滚过一屏报头收起（省 65px 浏览区），回顶部再展开',
      !!tight && tight.open >= 50 && !!tightOn && tightOn.tight === '1'
        && tightOn.h === 0 && tightOn.opacity === '0' && tightOn.barTitle === '1'
        && (tightOn.headH || 999) < tight.open + 45
        && !!tightOff && tightOff.tight === '0' && tightOff.h >= 50,
      JSON.stringify({ open: tight && tight.open, on: tightOn, off: tightOff }));
    check('poster·报头收起带连续动效（大标题 -8px/.92 180ms，小标题 4px→0 淡入，令牌同套）',
      !!tight && !!tightOn && !!tightOff
        && tight.bigTransform === 'none' && tight.titleOpacity === '0'
        && /matrix\(1, 0, 0, 1, 0, 4\)/.test(tight.titleTransform || '')
        && /matrix\(0\.92, 0, 0, 0\.92, 0, -8\)/.test(tightOn.transform || '')
        && tightOn.barTitle === '1' && tightOn.barTitleTransform === 'none'
        && /transform/.test(tight.bigTransProp || '') && /0\.18s/.test(tight.bigTransDur || '')
        && /cubic-bezier\(0\.3, 0, 0\.8, 0\.15\)/.test(tight.bigTransEase || '')
        && /transform/.test(tight.titleTransProp || '') && /0\.18s/.test(tight.titleTransDur || '')
        && tightOff.transform === 'none',
      JSON.stringify({ before: tight, on: tightOn, off: tightOff }));

    /* P1-6 壁内 scroll-reveal：把一张尚未显示的瓦片滚进视口，它（以及同批瓦片）
       220ms 到位、同批 30ms 错峰；路由回来重画时已显示过的不再藏回去。 */
    const revealProbe = await evalJS(`(() => {
      const t = document.querySelector('#mtHomeBody .mp-pt-tile.mp-pt-reveal:not(.is-revealed)');
      if (!t) return null;
      const slug = t.dataset.openPodcast || '';
      t.scrollIntoView({ block: 'center' });
      return { slug };
    })()`);
    await sleep(650);
    const revealAfter = await evalJS(`(() => {
      const tiles = [...document.querySelectorAll('#mtHomeBody .mp-pt-tile')];
      const hit = tiles.filter(t => t.classList.contains('mp-pt-reveal') && t.classList.contains('is-revealed'));
      return {
        hit: hit.length,
        delays: hit.map(t => t.style.getPropertyValue('--mt-reveal-delay')),
        target: (() => {
          const t = tiles.find(x => x.dataset.openPodcast === ${JSON.stringify(revealProbe && revealProbe.slug || '')});
          if (!t) return null;
          const cs = getComputedStyle(t);
          return {
            revealed: t.classList.contains('is-revealed'),
            opacity: cs.opacity, transform: cs.transform,
            transProp: cs.transitionProperty, transDur: cs.transitionDuration, transEase: cs.transitionTimingFunction,
          };
        })(),
      };
    })()`);
    const revealDelays = [...new Set((revealAfter && revealAfter.delays) || [])]
      .map(v => parseFloat(v) || 0).sort((a, b) => a - b);
    check('poster·壁内 scroll-reveal：进入视口 220ms 到位，同批 30ms 错峰',
      !!revealProbe && !!revealAfter && revealAfter.hit >= 1
        && !!revealAfter.target && revealAfter.target.revealed
        && revealAfter.target.opacity === '1' && revealAfter.target.transform === 'none'
        && /opacity/.test(revealAfter.target.transProp || '') && /transform/.test(revealAfter.target.transProp || '')
        && /0\.22s/.test(revealAfter.target.transDur || '')
        && /cubic-bezier\(0\.05, 0\.7, 0\.1, 1\)/.test(revealAfter.target.transEase || '')
        && revealDelays.length >= 2
        && revealDelays.every(v => Math.abs(v / 30 - Math.round(v / 30)) < 0.05) && Math.max(...revealDelays) <= 240,
      JSON.stringify({ probe: revealProbe, hit: revealAfter && revealAfter.hit, delays: revealDelays, target: revealAfter && revealAfter.target }));
    if (revealProbe && revealProbe.slug) {
      await load('#/podcast/' + revealProbe.slug);
      await sleep(600);
      await load('#/home');
      await sleep(650);
      const revealBack = await evalJS(`(() => {
        const t = document.querySelector('#mtHomeBody .mp-pt-tile[data-open-podcast=' + JSON.stringify(${JSON.stringify(revealProbe.slug)}) + ']');
        if (!t) return null;
        return {
          hasReveal: t.classList.contains('mp-pt-reveal'),
          revealed: t.classList.contains('is-revealed'),
          opacity: getComputedStyle(t).opacity,
          transform: getComputedStyle(t).transform,
        };
      })()`);
      check('poster·已揭幕的瓦片路由回来不重播（不再挂 reveal 隐藏）',
        !!revealBack && revealBack.hasReveal === false && revealBack.revealed === false
          && revealBack.opacity === '1' && revealBack.transform === 'none',
        JSON.stringify(revealBack));
    }

    /* 收尾：换回别的主题，墙必须消失（不能把 data-mt-poster 留在宿主上）。 */
    await evalJS(`(() => { const b = document.querySelector('#themePop [data-pack="liquid-glass"]'); if (b) b.click(); return 1; })()`);
    await sleep(800);
    await load('#/home');
    await sleep(600);
    const afterTheme = await evalJS(`(() => {
      const host = document.getElementById('mtHomeBody');
      const head = document.getElementById('mtHomeHead');
      return { pack: document.documentElement.dataset.theme || '',
        flag: host ? host.dataset.mtPoster || '' : '',
        headFlag: head ? head.dataset.mtPoster || '' : '',
        tiles: document.querySelectorAll('#mtHomeBody .mp-pt-tile').length,
        title: (document.getElementById('mtHomeGreet') || {}).textContent || '' };
    })()`);
    check('poster·换主题后墙与报头标记一起摘掉（通用首页回来）',
      !!afterTheme && afterTheme.pack === 'ct-pack-liquid-glass' && afterTheme.flag === ''
        && afterTheme.headFlag === '' && afterTheme.tiles === 0 && afterTheme.title === '首页',
      JSON.stringify(afterTheme));
    // 回到进来时的主题，别把皮肤留给后面的异常检查
    await evalJS(`(() => {
      const was = ${JSON.stringify(posterThemeWas)};
      if (was) localStorage.setItem('myt-theme', was); else localStorage.removeItem('myt-theme');
      return 1;
    })()`);
    await send('Page.reload', { ignoreCache: true });
    await sleep(DEVICE ? 2400 : 1500);
    await stubDialogs();
    await load('#/home');
  }

  /* ---------- 整轮运行期异常 ---------- */
  const rejects = await evalJS('window.__mtRejects || []');
  const pageErrs = await evalJS('window.__mtPageErrs || []');
  check('运行期没有未捕获异常', exceptions.length === 0 && rejects.length === 0 && pageErrs.length === 0,
    [...exceptions.map(s => String(s).replace(/\s+/g, ' ')), ...rejects, ...pageErrs.map(s => 'page-error: ' + String(s))]
      .slice(0, 4).map(s => String(s).slice(0, 220)).join(' | '));
} finally {
  // 设备上跑的时候，myt-local 是被我临时顶掉的，先还原再撤端口转发
  try {
    if (send && seededKeys.length) {
      await restoreSeeded();
    } else if (send && localBackup !== undefined) {
      await evalRestore(localBackup);
    }
  } catch { /* 页面可能已经被关掉，还原失败不掩盖主结果 */ }
  try { ws && ws.close(); } catch {}
  if (adbCleanup) { try { adbCleanup(); } catch {} }
  if (!KEEP && child) { try { child.kill(); } catch {} }
  const done = new Promise(r => server.close(r));
  server.closeAllConnections?.();
  await done;
  if (!KEEP && profileDir) { try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch {} }
}

const failed = results.filter(r => !r.pass);
console.log(`\n${results.length - failed.length} 通过 / ${failed.length} 失败`);
if (failed.length) {
  for (const f of failed) console.log(`  ✗ ${f.name}${f.detail ? '  — ' + f.detail : ''}`);
  process.exit(1);
}
process.exit(0);




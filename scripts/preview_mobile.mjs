// 手机形态的本地预览：内置静态服务器 + Edge headless + CDP，截一张 375×834。
//
// 为什么要有它：site/ 被 tauri 嵌进 Rust 二进制，改一行 CSS 就要重编 + 重打包
// （~2 分钟）。player.html 靠 UA 判 mobile，拿安卓 UA 打开加载的就是真机同一份
// player-mobile.css，所以纯 CSS / 布局改动可以在这里秒级看效果，定稿后再出包。
//
// 必须走 http 而不是 file:// —— player.js 是 ES module，file:// 下被 CORS 拦掉，
// 整页 JS 不跑（只剩空骨架）。所以脚本自带一个只读 site/ 的小服务器。
//
// 用法：
//   node scripts/preview_mobile.mjs "#/settings" D:/tmp/pv-settings.png
//   node scripts/preview_mobile.mjs "#/library"  D:/tmp/pv.png --wait 1500
//   node scripts/preview_mobile.mjs "#/settings" D:/tmp/pv.png --theme midnight
//
// 局限：data/ 与 json/ 在 data 分支，稀疏检出时本地没有节目数据，
// 页面是空态——布局、间距、芯片行、主题卡照样能看，内容不会有。

import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROUTE = process.argv[2] || '#/home';
const OUT = process.argv[3] || 'D:/tmp/preview.png';
const argOf = name => {
  const i = process.argv.indexOf(name);
  return i > -1 ? process.argv[i + 1] : null;
};
const WAIT = Number(argOf('--wait') || 1200);
const THEME = argOf('--theme');
// 截设置页第 N 个分组这类「要先点一下」的界面：--eval 里直接写页面内 JS
const EVAL = argOf('--eval');
const KEEP = process.argv.includes('--keep');
const W = Number(argOf('--width') || 375);
const H = Number(argOf('--height') || 834);
const DPR = Number(argOf('--dpr') || 2);
const SERVE_PORT = 8766;
const CDP_PORT = 9334;

// 安卓 Android 16 / Chrome 157，和真机 WebView 同代，尽量贴住
const UA =
  'Mozilla/5.0 (Linux; Android 16; 2407FRK8EC) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/157.0.0.0 Mobile Safari/537.36';

const CANDIDATES = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
];
const edge = CANDIDATES.find(p => fs.existsSync(p));
if (!edge) {
  console.error('找不到 Edge，改 CANDIDATES 里的路径');
  process.exit(1);
}

const root = path.resolve(import.meta.dirname, '..');
const siteRoot = path.join(root, 'site');
const sleep = ms => new Promise(r => setTimeout(r, ms));

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ico': 'image/x-icon',
};

const server = http.createServer((req, res) => {
  let rel = decodeURIComponent(String(req.url || '/').split('?')[0]);
  if (rel === '/' || rel === '') rel = '/player.html';
  const abs = path.join(siteRoot, rel);
  if (!abs.startsWith(siteRoot)) {
    res.writeHead(403).end();
    return;
  }
  fs.readFile(abs, (err, buf) => {
    if (err) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('404');
      return;
    }
    res.writeHead(200, {
      'content-type': MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream',
      'cache-control': 'no-store',
    });
    res.end(buf);
  });
});
await new Promise(r => server.listen(SERVE_PORT, '127.0.0.1', r));

const hash = ROUTE.startsWith('#') ? ROUTE : '';
const url = /^https?:\/\//i.test(ROUTE)
  ? ROUTE
  : `http://127.0.0.1:${SERVE_PORT}/player.html${hash}`;

// 必须给独立 profile：不给的话 Edge 会用你真实的 User Data，
// headless 实例反复替换 OneAuth/WebView 缓存，旧文件全被丢进回收站
// （实测一轮预览就在 %LOCALAPPDATA%\Microsoft\OneAuth 下留 381 条）。
const profileDir = path.join(os.tmpdir(), 'myt-preview-profile');

// 复用已开的实例就完全不碰 Edge 的启动路径，也就不会再往回收站扔东西。
// 日常用法：第一次 `--keep` 开着，后面都不带参数，直接复用。
async function existingPage() {
  try {
    const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`);
    const list = await res.json();
    return list.find(t => t.type === 'page') || null;
  } catch {
    return null;
  }
}

let exited = false;
let child = null;
let spawned = false;
// 默认先找现成的实例：Edge 每启动一次都会往回收站扔 30 条左右，
// 能复用就别再起。--fresh 强制新开，--keep 让这次起的实例留着给下次复用。
let page = process.argv.includes('--fresh') ? null : await existingPage();

if (page) {
  console.error('复用已开的 Edge');
} else {
  fs.rmSync(profileDir, { recursive: true, force: true });
  child = spawn(
    edge,
    [
      '--headless=new',
      `--user-data-dir=${profileDir}`,
      `--disk-cache-dir=${path.join(profileDir, 'cache')}`,
      '--disable-sync',
      '--no-service-autorun',
      // Edge 启动会刷新 %LOCALAPPDATA%\Microsoft\OneAuth 下的账户元数据，
      // 替换式删除 → 旧文件进回收站（实测每次 29–41 条）。
      // 实测这些 feature 关掉也拦不住，所以真正的解法是少启动：见上面的 --keep。
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-client-side-phishing-detection',
      '--disable-default-apps',
      '--disable-features=msEdgeIdentity,msEdgeSync,msSingleSignOnService,msImplicitSignin,Translate',
      `--remote-debugging-port=${CDP_PORT}`,
      '--disable-gpu',
      '--hide-scrollbars',
      `--window-size=${W},${H}`,
      `--force-device-scale-factor=${DPR}`,
      `--user-agent=${UA}`,
      '--no-first-run',
      '--no-default-browser-check',
      'about:blank',
    ],
    { stdio: 'ignore' }
  );
  child.on('exit', () => { exited = true; });
  spawned = true;
}

async function waitTargets() {
  for (let i = 0; i < 60; i++) {
    if (exited) throw new Error('Edge 启动即退出');
    try {
      const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`);
      const list = await res.json();
      const page = list.find(t => t.type === 'page');
      if (page) return page;
    } catch { /* 端口还没起 */ }
    await sleep(150);
  }
  throw new Error('Edge 调试端口没起来');
}

let ws;
try {
  if (!page) page = await waitTargets();
  ws = new WebSocket(page.webSocketDebuggerUrl);
  let seq = 0;
  const pending = new Map();
  ws.addEventListener('message', e => {
    const msg = JSON.parse(e.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  });
  await new Promise((res, rej) => {
    ws.addEventListener('open', res);
    ws.addEventListener('error', rej);
  });
  const send = (method, params = {}) =>
    new Promise(res => {
      const id = ++seq;
      pending.set(id, res);
      ws.send(JSON.stringify({ id, method, params }));
    });

  const evaluate = async expression => {
    const r = await send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    return r.result?.result?.value;
  };

  await send('Page.enable');
  // Edge 的 --window-size 有最小内容宽度（实测 375 会开出 481 的视口），
  // 不覆盖设备指标的话，「320/375 窄屏」其实是在 480 上看的。
  await send('Emulation.setDeviceMetricsOverride', {
    width: W,
    height: H,
    deviceScaleFactor: 2,
    mobile: true,
  });
  await send('Page.navigate', { url });
  await sleep(WAIT);

  // 同文档里改 hash 不会自动触发路由，补一次赋值 + 事件
  if (hash) {
    await evaluate(`(() => {
      if (location.hash !== ${JSON.stringify(hash)}) {
        location.hash = ${JSON.stringify(hash)};
        window.dispatchEvent(new HashChangeEvent('hashchange'));
      }
      return location.hash;
    })()`);
    await sleep(700);
  }

  if (THEME) {
    // 只改 dataset，主题包自己的 CSS 由 13-theme.js 注入、这里没走它，
    // 所以颜色不会变——留给后面接主题 API 用，目前别指望它换肤。
    await evaluate(`(() => {
      try { localStorage.setItem('myt-theme', ${JSON.stringify(THEME)}); } catch {}
      document.documentElement.dataset.theme = ${JSON.stringify(THEME)};
      window.dispatchEvent(new HashChangeEvent('hashchange'));
      return true;
    })()`);
    await sleep(600);
  }

  if (EVAL) {
    const val = await evaluate(EVAL);
    if (val !== undefined) console.log(`eval: ${typeof val === 'string' ? val : JSON.stringify(val)}`);
    await sleep(700);
  }

  const ui = await evaluate('document.documentElement.dataset.ui');
  const nav = await evaluate("!!document.getElementById('mobileNav')");
  if (ui !== 'mobile') console.error(`警告：data-ui=${ui}，UA 可能没生效`);

  const shot = await send('Page.captureScreenshot', { format: 'png' });
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, Buffer.from(shot.result.data, 'base64'));
  console.log(`ok ${OUT}  ui=${ui}  nav=${nav}  ${hash || '/'}`);
} finally {
  try { ws && ws.close(); } catch {}
  if (spawned && !KEEP) {
    try { child.kill(); } catch {}
  }
  // --keep 时浏览器还挂着 keep-alive 连接，server.close 会一直等它们断；
  // 不管有没有 keep，先把连接全部掐掉，脚本才能退出。
  const closed = new Promise(r => server.close(r));
  server.closeAllConnections?.();
  await closed;
  if (spawned && !KEEP) {
    // 临时 profile 直接删干净，别留在 %TEMP% 里占地
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch {}
  }
}

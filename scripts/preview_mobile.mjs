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
import path from 'node:path';

const ROUTE = process.argv[2] || '#/home';
const OUT = process.argv[3] || 'D:/tmp/preview.png';
const argOf = name => {
  const i = process.argv.indexOf(name);
  return i > -1 ? process.argv[i + 1] : null;
};
const WAIT = Number(argOf('--wait') || 1200);
const THEME = argOf('--theme');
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

const child = spawn(
  edge,
  [
    '--headless=new',
    `--remote-debugging-port=${CDP_PORT}`,
    '--disable-gpu',
    '--hide-scrollbars',
    `--window-size=${W},${H}`,
    `--force-device-scale-factor=${DPR}`,
    `--user-agent=${UA}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=Translate',
    'about:blank',
  ],
  { stdio: 'ignore' }
);

let exited = false;
child.on('exit', () => { exited = true; });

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
  const page = await waitTargets();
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

  const ui = await evaluate('document.documentElement.dataset.ui');
  const nav = await evaluate("!!document.getElementById('mobileNav')");
  if (ui !== 'mobile') console.error(`警告：data-ui=${ui}，UA 可能没生效`);

  const shot = await send('Page.captureScreenshot', { format: 'png' });
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, Buffer.from(shot.result.data, 'base64'));
  console.log(`ok ${OUT}  ui=${ui}  nav=${nav}  ${hash || '/'}`);
} finally {
  try { ws && ws.close(); } catch {}
  try { child.kill(); } catch {}
  await new Promise(r => server.close(r));
}

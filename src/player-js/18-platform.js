// 平台能力表（前端唯一入口）。
//
// 规则：功能支不支持只看这里，不要在页面里另写 `kind === 'tauri'`、UA 或系统名判断。
// 数据来自 Rust `platform_caps`；浏览器（没有 Tauri 宿主）一律按 web 处理，能力全关。
// 未水合完成时 `cap()` 返回 false（失败即关闭），所以任何依赖能力的 UI 都要在
// `await loadPlatformCaps()` 之后渲染。

import { registerLayer } from './00-layers.js';
import { tauriHost } from './00-runtime.js';

const BOOL_KEYS = [
  'nativeAsr', 'localTranscribe', 'clipTranscribe', 'videoAsr', 'systemAudioCapture',
  'floatingCaptions', 'miniWindow', 'tray', 'mediaKeys', 'media', 'offline',
  'assetProtocol', 'llm', 'localFiles',
];

const BASE = Object.freeze({
  platform: 'web',
  nativeAsr: false,
  localTranscribe: false,
  clipTranscribe: false,
  videoAsr: false,
  systemAudioCapture: false,
  floatingCaptions: false,
  miniWindow: false,
  tray: false,
  mediaKeys: false,
  media: false,
  offline: false,
  assetProtocol: false,
  llm: false,
  localFiles: false,
  pluginRoot: 'none',
});

const current = { ...BASE };
let ready = false;
let hydrating = null;

function shellHost() {
  const T = tauriHost();
  return !!(T && T.core && typeof T.core.invoke === 'function');
}

function normalizeCaps(raw) {
  const next = { ...BASE };
  if (!raw || typeof raw !== 'object') return next;
  for (const key of BOOL_KEYS) {
    if (raw[key] === true) next[key] = true;
  }
  if (typeof raw.platform === 'string' && raw.platform) next.platform = raw.platform;
  if (typeof raw.pluginRoot === 'string' && raw.pluginRoot) next.pluginRoot = raw.pluginRoot;
  return next;
}

function publishCaps() {
  try {
    const root = document.documentElement;
    if (root) {
      root.dataset.platform = current.platform;
      root.dataset.platformReady = ready ? '1' : '0';
    }
  } catch (e) {}
}

async function loadPlatformCaps(force = false) {
  if (ready && !force) return capsSnapshot();
  if (hydrating && !force) return hydrating;
  if (!shellHost()) {
    Object.assign(current, BASE);
    ready = true;
    publishCaps();
    return capsSnapshot();
  }
  hydrating = (async () => {
    try {
      const raw = await tauriHost().core.invoke('platform_caps', {});
      Object.assign(current, normalizeCaps(raw));
    } catch (err) {
      // 壳在但能力表取不到：宁可报「未知壳、能力全关」，也不要假设原生可用。
      Object.assign(current, { ...BASE, platform: 'shell', media: true, offline: true, assetProtocol: true });
      console.warn('[platform] 读取 platform_caps 失败：', err && (err.message || err));
    }
    ready = true;
    hydrating = null;
    publishCaps();
    return capsSnapshot();
  })();
  return hydrating;
}

function cap(name) {
  const key = String(name || '');
  if (!Object.prototype.hasOwnProperty.call(current, key)) {
    console.warn('[platform] 未知能力：' + key);
    return false;
  }
  return !!current[key];
}

function platformKind() { return current.platform; }
function platformReady() { return ready; }
function capsSnapshot() { return Object.freeze({ ...current }); }

export { BOOL_KEYS, BASE, cap, capsSnapshot, loadPlatformCaps, platformKind, platformReady };
registerLayer('18-platform', { BOOL_KEYS, BASE, cap, capsSnapshot, loadPlatformCaps, platformKind, platformReady });

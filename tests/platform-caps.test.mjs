// 平台能力表的行为测试：水合前默认关闭、Windows/安卓如实上报、取不到时 fail closed。
// 直接跑：node tests/platform-caps.test.mjs

function assert(condition, message) {
  if (!condition) {
    console.error('FAIL: ' + message);
    process.exit(1);
  }
}

function fakeElement() {
  return {
    dataset: {},
    style: {},
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    append() {}, appendChild() {}, prepend() {}, remove() {},
    setAttribute() {}, removeAttribute() {}, getAttribute() { return null; },
    addEventListener() {}, removeEventListener() {},
    insertAdjacentElement() {}, insertAdjacentHTML() {},
    querySelector() { return null; }, querySelectorAll() { return []; },
    focus() {}, blur() {},
  };
}

globalThis.document = {
  documentElement: { dataset: {} },
  body: { append() {}, prepend() {}, classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } } },
  createElement: () => fakeElement(),
  getElementById: () => null,
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener() {}, removeEventListener() {},
  dispatchEvent() {},
};
globalThis.window = {};
globalThis.location = { search: '', hash: '' };

const platform = await import('../src/player-js/18-platform.js');

// 1. 未水合：能力默认关闭（失败即关闭）
assert(platform.platformReady() === false, '未水合前 ready 应为 false');
assert(platform.cap('nativeAsr') === false, '未水合前不得假设原生识别可用');
assert(platform.cap('nope') === false, '未知能力应返回 false');

// 2. 没有 Tauri 宿主 = 浏览器：能力全关
await platform.loadPlatformCaps(true);
assert(platform.platformKind() === 'web', '浏览器应报 web，实际 ' + platform.platformKind());
assert(platform.cap('nativeAsr') === false && platform.cap('offline') === false, '浏览器能力应全关');

// 3. Windows 壳：如实上报
globalThis.window.__TAURI__ = {
  core: {
    invoke: async (cmd, args) => {
      assert(cmd === 'platform_caps', '应只调用 platform_caps，实际 ' + cmd);
      return {
        platform: 'windows', nativeAsr: true, localTranscribe: true, clipTranscribe: true,
        videoAsr: true, systemAudioCapture: true, floatingCaptions: true, miniWindow: true,
        tray: true, mediaKeys: true, media: true, offline: true, assetProtocol: true,
        llm: true, localFiles: true, pluginRoot: 'programdata',
      };
    },
  },
};
await platform.loadPlatformCaps(true);
assert(platform.platformKind() === 'windows', 'Windows 壳应报 windows');
assert(platform.cap('nativeAsr') === true && platform.cap('miniWindow') === true, 'Windows 能力应可用');
assert(platform.capsSnapshot().pluginRoot === 'programdata', '插件根目录应随能力表返回');
assert(globalThis.document.documentElement.dataset.platform === 'windows', '应把平台写到 dataset 供排查');

// 4. 安卓壳：原生能力必须为假，壳能力仍为真
globalThis.window.__TAURI__.core.invoke = async () => ({
  platform: 'android', nativeAsr: false, localTranscribe: false, clipTranscribe: false,
  videoAsr: false, systemAudioCapture: false, floatingCaptions: false, miniWindow: false,
  tray: false, mediaKeys: false, media: true, offline: true, assetProtocol: true,
  llm: true, localFiles: false, pluginRoot: 'app_data',
});
await platform.loadPlatformCaps(true);
assert(platform.platformKind() === 'android', '应报 android');
assert(platform.cap('nativeAsr') === false, '安卓不得虚报原生识别');
assert(platform.cap('media') === true && platform.cap('offline') === true, '安卓仍应能读媒体与离线文件');
assert(platform.cap('floatingCaptions') === false, '安卓没有悬浮字幕窗');

// 5. 能力表取不到：保守降级，绝不假设原生可用
globalThis.window.__TAURI__.core.invoke = async () => { throw new Error('ipc broken'); };
await platform.loadPlatformCaps(true);
assert(platform.platformKind() === 'shell', '取不到能力表时应报 shell');
assert(platform.cap('nativeAsr') === false && platform.cap('floatingCaptions') === false,
  '取不到能力表时原生能力必须关闭');

// 6. 能力表不可被插件/页面改写
const snap = platform.capsSnapshot();
try { snap.nativeAsr = true; } catch (e) {}
assert(platform.cap('nativeAsr') === false, '快照被改写不应影响真实能力');

console.log('platform caps OK');

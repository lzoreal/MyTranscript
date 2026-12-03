
import { registerLayer } from './00-layers.js';
const $ = id => document.getElementById(id);
const audio = (() => {
  const a = document.createElement('audio');
  a.preload = 'metadata';
  document.body.append(a);
  return a;
})();
const listBox = $('epList'), box = $('transcript');

const state = { shows: [], show: null, feeds: new Map(), episodes: [], current: null,
  cues: [], nodes: [], activeCue: -1, wordIdx: -1,
  vtt: null, sidecar: null, zhVtt: null, base: null, experiment: null,
  mode: 'word', scroll: 'center', offset: 0, userScrollUntil: 0, pendingFollow: false, immersive: false,
  wallpaper: false,
  timeScale: 1, audioSeconds: 0, seekRaw: 0, loadSeq: 0, transcriptSeq: 0,
  aiAdRanges: [], regexAdRanges: [],
  localTranscript: false, skipPlan: null, skipDone: new Set(), skipMuted: new Set(),
  audioToken: 0, audioRetried: 0, audioUsed: new Set(),
  resumeEp: '', resumeAt: 0, audioKey: '', progressSavedAt: 0,
  alignMode: false, alignAt: 0,
  chapters: [], chapterIdx: -1, chapterKey: '', chapterSeq: 0, seekPreview: null,
  lastNowText: '', lastAriaText: '', lastSeekBucket: -1, lastPillAt: 0 };


function setState(key, value) { state[key] = value; return state; }

const LIVE_RATE = 16000;
const LIVE_LEAD_DEFAULT = 60;
const LIVE_FETCH = 10;
const LIVE_BUDGET_MS = 220;
const LIVE_SLICE = LIVE_RATE / 2;
const LIVE_TR_BATCH = LIVE_RATE * 2;
const LIVE = {
  on: false, busy: false,
  engine: null, stream: null, session: 0,
  ctx: null, audioUrl: '', cbr: null, fail: 0, anchorMedia: 0, next: 0, fed: 0, lastTr: 0, pcm: null, pumpTimer: 0, pumpGen: 0, pumping: false, text: '',
  rows: new Map(), order: [], progressText: '', mode: 'idle', activeRow: '', cursor: 0,
  mse: null, bytePos: 0, byteSec: 0, fseq: 0, net: { bytes: 0, reqs: 0 },
  prefetchWin: null, prefetching: false, prefetchQ: [], prefetchFrom: 0,
};

const ASR_MODEL_DEFAULT = 'en-mini';
const OFFLINE_ASR_MODEL_DEFAULT = 'whisper-base-en';
const prefs = { speed: 1, autoNext: false, remember: true, liveLead: LIVE_LEAD_DEFAULT, liveMse: true, volume: 1, volumeCap: 1, muted: false, asrModel: ASR_MODEL_DEFAULT, offlineAsrModel: OFFLINE_ASR_MODEL_DEFAULT, wifiOnlyDownload: true, localDiarize: false, localDiarizeSpeakers: 4, queueOrder: 'sequential', skipAds: false, skipLevel: 2, skipSilence: false, loudness: false, skipChapterAds: false, modules: { discover: true, search: true, local: true, inbox: true, queue: true, history: true, stats: true, favorites: true, bookmarks: true, notes: true, listening: true, video: true, transcript: true, liveAsr: true, translate: true, floatWindow: true, chapters: true, offline: true, exportShare: true, study: true } };
function replacePrefs(next) {
  const source = next && typeof next === 'object' ? next : {};
  for (const key of Object.keys(prefs)) delete prefs[key];
  Object.assign(prefs, source);
  return prefs;
}
// 0 = 自动估人数；2/3/4 等 = 用户显式覆盖。
function localDiarizeSpeakersValue() {
  const n = Number(prefs.localDiarizeSpeakers);
  return n >= 2 && n <= 8 ? Math.trunc(n) : 0;
}

function tauriHost() { return window.__TAURI__ || null; }

const LIVE_HOST = (() => {
  if (window.MyTranscriptHost) return window.MyTranscriptHost;
  const T = tauriHost();
  if (!T || !T.core || typeof T.core.invoke !== 'function') return null;
  const call = (cmd, args) => T.core.invoke(cmd, args || {});
  return {
    kind: 'tauri',
    fetchRange: (url, from, to) => call('read_range', { url, from, to }),
    asrPrepare: (model, wifiOnly) => call('asr_prepare', { model: model || 'en-mini', wifiOnly: wifiOnly !== false }),
    asrModels: () => call('asr_models', {}),
    // 电量/温度/内存/剩余空间：模型页做提示，4 GB 机型用它换默认档。
    deviceStatus: () => call('device_status', {}),
    asrRemove: model => call('asr_remove', { model }),
    asrImport: path => call('asr_import', { path }),
    asrCancel: model => call('asr_cancel', { model }),
    asrOpenDir: model => call('asr_open_dir', { model }),
    asrOpen: (modelDir, threads) => call('asr_open', { modelDir, threads }),
    asrFeed: (id, samples, sampleRate) => call('asr_feed', { id, samples, sampleRate }),
    asrResult: id => call('asr_result', { id }),
    asrReset: id => call('asr_reset', { id }),
    asrClose: id => call('asr_close', { id }),
    videoAsrStart: (url, modelDir, threads) => call('video_asr_start', { url, modelDir, threads }),
    videoAsrPoll: (sid, since) => call('video_asr_poll', { sid, since }),
    videoAsrCancel: sid => call('video_asr_cancel', { sid }),
    videoAsrClose: sid => call('video_asr_close', { sid }),
    httpText: url => call('http_text', { url }),
    offlineSave: (url, key) => call('offline_save', { url, key }),
    offlineTranscriptSave: (url, key) => call('offline_save_transcript', { url, key }),
    offlineTranscriptLoad: key => call('offline_transcript_load', { key }),
    offlineSkipSave: (url, key) => call('offline_save_skip', { url, key }),
    offlineSkipLoad: key => call('offline_skip_load', { key }),
    offlineList: () => call('offline_list', {}),
    offlineRemove: key => call('offline_remove', { key }),
    // 电台「台上在播」：Rust 侧读 ICY 头，浏览器拿不到 icy-metaint。
    radioIcy: url => call('radio_icy_now', { url }),
    // 电台实时字幕：走桌面已有的系统内录（WASAPI loopback）+ 悬浮字幕窗。
    captionsStart: () => call('captions_start', {}),
    captionsStop: () => call('captions_stop', {}),
    captionsActive: () => call('captions_active', {}),
    // 字幕窗的中文翻译开关（overlay 的 zh 参数由它决定）。
    captionsSetZh: on => call('captions_set_zh', { on }),
    captionsZhState: () => call('captions_zh_state', {}),
    // 没有系统内录的端（安卓）：Rust 自己再拉一路直播流解码识别，字幕画在页面里。
    radioCaptionsStart: url => call('radio_captions_start', { url }),
    radioCaptionsStop: () => call('radio_captions_stop', {}),
    pluginList: () => call('plugin_list', {}),
    pluginSetEnabled: (id, enabled) => call('plugin_set_enabled', { id, enabled }),
    pluginOpenDir: () => call('plugin_open_dir', {}),
    pluginImport: path => call('plugin_import', { path }),
    pluginExample: () => call('plugin_example', {}),
    notify: (title, body) => call('notify', { title, body }),
    asset: p => (T.core.convertFileSrc ? T.core.convertFileSrc(p) : p),
  };
})();
function host() { return LIVE_HOST; }

export {
  $, audio, listBox, box, state, setState,
  LIVE_RATE, LIVE_LEAD_DEFAULT, LIVE_FETCH, LIVE_BUDGET_MS, LIVE_SLICE, LIVE_TR_BATCH,
  LIVE, ASR_MODEL_DEFAULT, OFFLINE_ASR_MODEL_DEFAULT, prefs, replacePrefs, localDiarizeSpeakersValue, tauriHost, LIVE_HOST, host,
};
registerLayer('00-runtime', { $, audio, listBox, box, state, setState, LIVE_RATE, LIVE_LEAD_DEFAULT, LIVE_FETCH, LIVE_BUDGET_MS, LIVE_SLICE, LIVE_TR_BATCH, LIVE, ASR_MODEL_DEFAULT, OFFLINE_ASR_MODEL_DEFAULT, prefs, replacePrefs, localDiarizeSpeakersValue, tauriHost, LIVE_HOST, host });

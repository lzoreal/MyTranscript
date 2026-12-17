// HLS（.m3u8）播放适配层。
//
// 为什么单独一层：`<audio src=...>` 在 Windows WebView2 不认识 HLS，安卓也只是
// 部分设备靠系统播放器；hls.js 用 MSE 把清单拆成分片再喂给同一个 <audio>。
// 桌面/安卓壳里 hls.js 的分片请求走 Tauri 的 http_text / read_range，绕开
// 远端不返回 CORS 头和 http 流的混合内容限制；浏览器模式没有壳，退回浏览器
// 自己的 fetch（要求远端允许 CORS）。
import { audio, host } from './00-runtime.js';
import { showToast } from './01-theme-reader-shell.js';

const RADIO_HLS_RE = /(?:\.m3u8(?:[?#]|$)|(?:format|type)=m3u8)/i;
const RADIO_HLS_TEXT_TYPES = new Set(['manifest', 'level', 'audioTrack', 'subtitleTrack', 'subtitle']);

function isHlsUrl(url) {
  return RADIO_HLS_RE.test(String(url || ''));
}

function radioHlsEngine() {
  const H = window.Hls;
  return H && typeof H.isSupported === 'function' ? H : null;
}

function radioHlsSupported() {
  const H = radioHlsEngine();
  if (!H) return false;
  try { return !!H.isSupported(); } catch (e) { return false; }
}

function radioHlsNative() {
  try {
    return !!(audio.canPlayType('application/vnd.apple.mpegurl')
      || audio.canPlayType('audio/mpegurl')
      || audio.canPlayType('application/x-mpegurl'));
  } catch (e) { return false; }
}

function radioHlsCanPlay() { return radioHlsSupported() || radioHlsNative(); }

function radioHlsStats(start) {
  const now = Date.now();
  return {
    aborted: false,
    loaded: 0,
    retry: 0,
    total: 0,
    chunkCount: 0,
    bwEstimate: 0,
    loading: { start, first: 0, end: 0 },
    parsing: { start: 0, end: 0 },
    buffering: { start: 0, first: 0, end: 0 },
    now,
  };
}

async function radioHlsFetchText(url) {
  const h = host();
  if (h && typeof h.httpText === 'function') {
    try { return await h.httpText(url); } catch (e) {}
  }
  const res = await fetch(url, { credentials: 'omit' });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return await res.text();
}

async function radioHlsFetchBytes(url, from, to) {
  const h = host();
  if (h && typeof h.fetchRange === 'function') {
    try {
      const data = await h.fetchRange(url, from, to);
      if (data instanceof ArrayBuffer) return data;
      if (ArrayBuffer.isView(data)) return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
      return data;
    } catch (e) {}
  }
  const res = await fetch(url, { credentials: 'omit' });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return await res.arrayBuffer();
}

// hls.js 的自定义 loader：清单读文本，分片/密钥读字节。
// context.type 在 v1 里是 manifest / level / audioTrack / subtitleTrack / key / fragment。
function radioHlsLoaderClass() {
  const h = host();
  if (!h || typeof h.httpText !== 'function' || typeof h.fetchRange !== 'function') return null;
  return class MytRadioHlsLoader {
    constructor() {
      this.aborted = false;
      // hls.js 在 load() 之前就会读 loader.stats（分片超时/带宽统计、
      // _abandonRulesCheck 都直接取 frag.stats.loading），所以统计对象必须
      // 在构造时就挂上，不能等 load 里临时 new 一个。
      this.stats = radioHlsStats(Date.now());
    }
    destroy() { this.aborted = true; }
    abort() { this.aborted = true; }
    load(context, config, callbacks) {
      const started = Date.now();
      const stats = this.stats;
      stats.loading.start = started;
      const text = RADIO_HLS_TEXT_TYPES.has(String(context && context.type))
        || /\.m3u8(?:[?#]|$)/i.test(String(context.url || ''));
      const finish = (data, bytes) => {
        if (this.aborted) return;
        stats.loaded = bytes;
        stats.total = bytes;
        stats.chunkCount = 1;
        stats.loading.first = stats.loading.end = Date.now();
        callbacks.onSuccess({ url: context.url, data }, stats, context);
      };
      const fail = err => {
        if (this.aborted) return;
        stats.loading.end = Date.now();
        const H = radioHlsEngine();
        callbacks.onError({
          code: H && H.ErrorTypes ? H.ErrorTypes.NETWORK_ERROR : 'networkError',
          text: String((err && err.message) || err || 'HLS 请求失败'),
        }, context, null, stats);
      };
      if (text) {
        radioHlsFetchText(context.url).then(body => finish(body, body.length), fail);
      } else {
        const from = Number(context.rangeStart);
        const to = Number(context.rangeEnd);
        // hls 对普通分片也会给 rangeStart=0 / rangeEnd=0；这种不是
        // byte-range 请求，必须整段拿。只有 to > from 才是真区间。
        const hasRange = Number.isFinite(from) && Number.isFinite(to) && from >= 0 && to > from;
        radioHlsFetchBytes(context.url, hasRange ? from : undefined, hasRange ? to : undefined)
          .then(buf => finish(buf, buf && (buf.byteLength || buf.length) || 0), fail);
      }
      return {
        abort: () => { this.aborted = true; },
        destroy: () => { this.aborted = true; },
      };
    }
  };
}

let hlsInstance = null;
let hlsToken = 0;
let hlsFatalHandled = false;

function radioHlsStop() {
  hlsToken += 1;
  hlsFatalHandled = false;
  if (hlsInstance) {
    try { hlsInstance.destroy(); } catch (e) {}
    hlsInstance = null;
  }
  try { delete audio.dataset.hls; } catch (e) { audio.removeAttribute('data-hls'); }
}

function radioHlsActive() { return !!hlsInstance || audio.dataset.hls === '1'; }

// 返回 true 表示已经交给 hls.js/系统播放器；false 表示这个端连 HLS 都没有。
function radioHlsPlay(station, onFatal) {
  if (!station || !station.url) return false;
  if (!isHlsUrl(station.url)) return false;
  radioHlsStop();
  const H = radioHlsEngine();
  if (!H || !radioHlsSupported()) {
    if (radioHlsNative()) {
      audio.dataset.hls = '1';
      audio.src = station.url;
      try { audio.load(); } catch (e) {}
      audio.play().catch(() => {});
      return true;
    }
    showToast('这个台是 HLS，当前端没有可用的 HLS 播放器。', 6000);
    return false;
  }
  const token = ++hlsToken;
  hlsFatalHandled = false;
  const Loader = radioHlsLoaderClass();
  const config = {
    enableWorker: true,
    lowLatencyMode: false,
    backBufferLength: 30,
    maxBufferLength: 30,
    maxMaxBufferLength: 60,
    manifestLoadingTimeOut: 15000,
    levelLoadingTimeOut: 15000,
    fragLoadingTimeOut: 20000,
    manifestLoadingMaxRetry: 2,
    levelLoadingMaxRetry: 4,
    fragLoadingMaxRetry: 6,
    startLevel: -1,
    debug: false,
  };
  if (Loader) {
    config.loader = Loader;
    config.pLoader = Loader;
    config.fLoader = Loader;
  }
  let hls;
  try { hls = new H({ ...config }); } catch (e) {
    showToast('HLS 播放器初始化失败：' + ((e && e.message) || e), 6000);
    return false;
  }
  hlsInstance = hls;
  audio.dataset.hls = '1';
  try { audio.pause(); audio.removeAttribute('src'); audio.load(); } catch (e) {}
  hls.on(H.Events.MEDIA_ATTACHED, () => {
    if (token !== hlsToken) return;
    try { hls.loadSource(station.url); } catch (e) { onFatal && onFatal(e); }
  });
  hls.on(H.Events.MANIFEST_PARSED, () => {
    if (token !== hlsToken) return;
    audio.play().catch(() => {});
  });
  hls.on(H.Events.ERROR, (event, data) => {
    if (token !== hlsToken || !data || !data.fatal) return;
    if (data.type === (H.ErrorTypes && H.ErrorTypes.MEDIA_ERROR) && !hlsFatalHandled) {
      hlsFatalHandled = true;
      try { hls.recoverMediaError(); return; } catch (e) {}
    }
    const msg = String(data.details || data.reason || data.type || 'HLS 播放失败');
    if (typeof onFatal === 'function') onFatal(new Error(msg));
    else showToast('这个 HLS 台连不上：' + msg, 6000);
  });
  try {
    hls.attachMedia(audio);
  } catch (e) {
    showToast('HLS 挂载失败：' + ((e && e.message) || e), 6000);
    radioHlsStop();
    return false;
  }
  return true;
}

export { isHlsUrl, radioHlsActive, radioHlsCanPlay, radioHlsNative, radioHlsPlay, radioHlsStop, radioHlsSupported };

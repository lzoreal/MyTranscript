import { $, LIVE, LIVE_BUDGET_MS, LIVE_FETCH, LIVE_LEAD_DEFAULT, LIVE_RATE, LIVE_SLICE, LIVE_TR_BATCH, audio, host, prefs, state, tauriHost } from './00-runtime.js';

import { lazyFn, registerLayer } from './00-layers.js';
const liveClearRows = lazyFn('03-native-asr-service-worker', 'liveClearRows');
const liveDisable = lazyFn('03-native-asr-service-worker', 'liveDisable');
const liveNativeLoad = lazyFn('03-native-asr-service-worker', 'liveNativeLoad');
const liveRebuildStream = lazyFn('03-native-asr-service-worker', 'liveRebuildStream');
const liveRenderLine = lazyFn('03-native-asr-service-worker', 'liveRenderLine');



const LIVE_ENGINE = 'https://cdn.jsdelivr.net/npm/@moonshine-ai/moonshine-wasm@0.1.6/dist/index.js';

const TRANSCRIBER_ADAPTERS = new Map();
function registerTranscriber(kind, adapter) {
  if (!kind || !adapter || typeof adapter.load !== 'function') throw new Error('识别适配器需要 kind 和 load()');
  TRANSCRIBER_ADAPTERS.set(String(kind), adapter);
}
function transcriberFor(kind) { return TRANSCRIBER_ADAPTERS.get(String(kind)) || null; }


const CORE_PROVIDER_NAMES = ['catalog', 'playback', 'downloads', 'queue'];
const CORE_PROVIDER_DEFAULTS = new Map();
const CORE_PROVIDER_STACKS = new Map();
function defineCoreProvider(name, impl) {
  const key = String(name);
  if (!CORE_PROVIDER_NAMES.includes(key)) throw new Error('未知核心能力：' + key);
  if (!CORE_PROVIDER_DEFAULTS.has(key)) CORE_PROVIDER_DEFAULTS.set(key, impl);
}

function registerCoreProvider(ownerId, name, impl) {
  const key = String(name);
  if (!CORE_PROVIDER_NAMES.includes(key)) throw new Error('未知核心能力：' + key);
  const shape = CORE_PROVIDER_DEFAULTS.get(key) || {};
  Object.keys(shape).forEach(fn => {
    if (typeof (impl && impl[fn]) !== 'function') {
      throw new Error('核心能力 ' + key + ' 需要实现 ' + fn + '()');
    }
  });
  const stack = CORE_PROVIDER_STACKS.get(key) || [];
  stack.push({ owner: String(ownerId), impl });
  CORE_PROVIDER_STACKS.set(key, stack);
}
function coreProviderLayer(name) {
  const stack = CORE_PROVIDER_STACKS.get(String(name)) || [];
  return stack.length ? stack[stack.length - 1] : null;
}
function coreProvider(name) {
  const key = String(name);
  const fallback = CORE_PROVIDER_DEFAULTS.get(key) || {};
  const hit = coreProviderLayer(key);
  return Object.freeze({ ...(hit ? hit.impl : fallback), owner: hit ? hit.owner : '', fallback });
}
function releaseCoreProviders(ownerId) {
  const key = String(ownerId);
  CORE_PROVIDER_STACKS.forEach((stack, name) => {
    for (let i = stack.length - 1; i >= 0; i -= 1) {
      if (stack[i].owner === key) stack.splice(i, 1);
    }
    if (!stack.length) CORE_PROVIDER_STACKS.delete(name);
  });
}
function coreProviderOwner(name) {
  const hit = coreProviderLayer(name);
  return hit ? hit.owner : '';
}

const LIVE_ARCH = (() => {
  
  
  const raw = new URLSearchParams(location.search).get('arch');
  const v = raw ? Number(raw) : 2;
  return [2, 3, 4, 5].includes(v) ? v : 2;
})();




const LIVE_ENGINE_ARG = new URLSearchParams(location.search).get('engine') || '';
const LIVE_ENGINE_KIND = LIVE_ENGINE_ARG === 'moonshine' ? 'moonshine'
  : LIVE_ENGINE_ARG === 'wasm' ? 'sherpa'
  : (tauriHost() && tauriHost().core ? 'native' : 'sherpa');
const SHERPA_CDN = 'https://cdn.jsdelivr.net/npm/@siteed/sherpa-onnx.rn@1.1.2/wasm/';

const SHERPA_BASE = 'https://huggingface.co/csukuangfj/sherpa-onnx-streaming-zipformer-en-20M-2023-02-17/resolve/main/';
const SHERPA_FILES = {
  encoder: 'encoder-epoch-99-avg-1.int8.onnx',
  decoder: 'decoder-epoch-99-avg-1.int8.onnx',
  joiner: 'joiner-epoch-99-avg-1.int8.onnx',
  tokens: 'tokens.txt',
};


const SHERPA_LAG = 0.4;
const SHERPA_CACHE = 'myt-sherpa-model';

function liveMediaTime() {
  return (audio.currentTime || 0) + (state.timeScale - 1) * state.seekRaw;
}

function liveMediaOf(sec) {
  return LIVE.anchorMedia + Number(sec || 0);
}
let liveBarHideTimer = 0;
function clearLiveBarTimer() {
  if (liveBarHideTimer) { clearTimeout(liveBarHideTimer); liveBarHideTimer = 0; }
}
function liveSetText(text, cls) {
  $('liveText').textContent = text;
  const bar = $('liveBar');
  bar.classList.toggle('err', cls === 'err');
  bar.classList.toggle('busy', cls === 'busy');
  
  
  if (cls === 'on') {
    if (!liveBarHideTimer) {
      liveBarHideTimer = setTimeout(() => {
        liveBarHideTimer = 0;
        if (LIVE.on) bar.hidden = true;
      }, 2500);
    }
    return;
  }
  if (liveBarHideTimer) { clearTimeout(liveBarHideTimer); liveBarHideTimer = 0; }
  bar.hidden = false;
}
function liveProgressText(a, b, c) {
  let pct = null;
  if (typeof b === 'string') { const f = Number(a); if (Number.isFinite(f)) pct = Math.round(f * 100); }
  else if (typeof b === 'number' && b > 0 && Number.isFinite(Number(a))) pct = Math.round(Number(a) / b * 100);
  const file = typeof b === 'string' ? b : (typeof c === 'string' ? c : '');
  const name = file ? String(file).split(/[\\/]/).pop() : '';
  return '下载识别模型' + (pct === null ? '…' : ' ' + Math.max(0, Math.min(100, pct)) + '%') + (name ? '（' + name + '）' : '');
}


function livePlayhead() { return audio.currentTime || 0; }


function liveBufferAhead() {
  try {
    
    const m = LIVE.mse;
    if (m && m.sb) {
      const b = m.sb.buffered, t = audio.currentTime || 0;
      for (let i = 0; i < b.length; i++) if (b.start(i) <= t + 0.5 && t < b.end(i)) return b.end(i) - t;
      return 0;
    }
    const b = audio.buffered, t = audio.currentTime || 0;
    for (let i = 0; i < b.length; i++) if (b.start(i) <= t + 0.5 && t < b.end(i)) return b.end(i) - t;
  } catch (e) {}
  return 0;
}

function liveAudioDuration() {
  return Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : Infinity;
}

function liveLeadSec() {
  const v = Number(prefs.liveLead);
  if (Number.isFinite(v) && v >= 0) return Math.min(600, v);
  return LIVE_LEAD_DEFAULT;
}




function syncLiveLeadSelect() {
  const el = $('setLiveLead');
  if (!el) return;
  const sec = String(liveLeadSec());
  if (Array.prototype.some.call(el.options, o => o.value === sec)) el.value = sec;
  else el.value = String(LIVE_LEAD_DEFAULT);
}















function pluginFrameInStack(stack) {
  const lines = String(stack || '').split('\n');
  
  const caller = lines.find(line => /\bat\b/.test(line) && !/mytIpcGuard/.test(line));
  return Boolean(caller) && /blob:/.test(caller);
}
function mytIpcGuard(original) {
  const guarded = function (cmd, args) {
    if (pluginFrameInStack(new Error().stack)) {
      throw new Error('插件不能直接调用桌面命令：' + cmd);
    }
    return original(cmd, args);
  };
  guarded.__mytGuard = true;
  return guarded;
}
function installIpcGuard(T) {
  if (!T) return;
  if (T.core && typeof T.core.invoke === 'function' && !T.core.invoke.__mytGuard) {
    try { T.core.invoke = mytIpcGuard(T.core.invoke.bind(T.core)); } catch (e) {}
  }
  const internals = window.__TAURI_INTERNALS__;
  if (internals && typeof internals.invoke === 'function' && !internals.invoke.__mytGuard) {
    try { internals.invoke = mytIpcGuard(internals.invoke.bind(internals)); } catch (e) {}
  }
}
installIpcGuard(tauriHost());

function liveHostFetch(url, from, to) {
  if (!host() || typeof host().fetchRange !== 'function') {
    throw new Error('没有原生取字节桥');
  }
  return host().fetchRange(url, from, to).then(buf => new Uint8Array(buf));
}


async function liveGetBytes(url, from, to, timeoutMs) {
  if (host() && typeof host().fetchRange === 'function') {
    const bytes = await liveHostFetch(url, from, to);
    if (!bytes.length) throw new Error('取不到音频数据（空响应）');
    return bytes;
  }
  return liveHttpGet(url, from, to, timeoutMs);
}

function liveHttpGet(url, from, to, timeoutMs) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', url, true);
    xhr.responseType = 'arraybuffer';
    if (from !== null && from !== undefined) xhr.setRequestHeader('Range', 'bytes=' + from + '-' + to);
    let timer = 0, settled = false;
    const done = fn => {
      if (settled) return;
      settled = true;
      if (timer) { clearTimeout(timer); timer = 0; }
      fn();
    };
    xhr.onload = () => done(() => {
      if (xhr.status >= 400) { reject(new Error('音频源返回 HTTP ' + xhr.status)); return; }
      if (!xhr.response) { reject(new Error('取不到音频数据（空响应）')); return; }
      resolve(new Uint8Array(xhr.response));
    });
    xhr.onerror = () => done(() => {
      
      
      const err = new Error('取音频数据失败（网络错误或跨域被拦）');
      err.cors = true;
      reject(err);
    });
    
    
    xhr.onabort = () => done(() => reject(new Error('取音频请求被中断（超时后自动重试）')));
    
    
    if (timeoutMs) {
      timer = setTimeout(() => {
        try { xhr.abort(); } catch (e) {}
        done(() => reject(new Error('取音频超时（' + Math.round(timeoutMs / 1000) + ' 秒没有返回）')));
      }, timeoutMs);
    }
    xhr.send();
  });
}



function liveDecodeAudio(ab, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      reject(new Error('音频解码超时'));
    }, timeoutMs);
    const finish = (fn, v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      fn(v);
    };
    LIVE.ctx.decodeAudioData(
      ab,
      buf => finish(resolve, buf),
      err => finish(reject, err || new Error('音频解码失败')),
    );
  });
}

async function liveFetchRange(from, to, timeoutMs = 15000) {
  const bytes = await liveGetBytes(LIVE.audioUrl, from, to, timeoutMs);
  
  LIVE.net = LIVE.net || { bytes: 0, reqs: 0 };
  LIVE.net.bytes += bytes.length;
  LIVE.net.reqs += 1;
  if (!bytes.length) throw new Error('这个音频源不允许分段读取，取不到音频数据');
  return bytes;
}



async function liveRetry(fn, times, delayMs) {
  let last = null;
  for (let i = 0; i < times; i++) {
    try { return await fn(); } catch (err) {
      last = err;
      
      
      
      if (err && (err.cors || err.fatal)) throw err;
      if (i < times - 1) liveSetText('取音频数据失败，正在重试（第 ' + (i + 2) + ' 次）…', 'busy');
      if (i < times - 1) await new Promise(r => setTimeout(r, delayMs));
    }
  }
  throw last;
}


function liveProbeScan(head) {
  let origin = 0;
  if (head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) {
    
    
    const size = ((head[6] & 0x7f) << 21) | ((head[7] & 0x7f) << 14) | ((head[8] & 0x7f) << 7) | (head[9] & 0x7f);
    origin = Math.min(10 + size, head.length);
  }
  let i = origin;
  while (i + 4 <= head.length) {
    if (head[i] === 0xFF && (head[i + 1] & 0xE0) === 0xE0) {
      const h = liveMp3Frame(head, i);
      
      if (h && i + h.len + 4 <= head.length && liveMp3Frame(head, i + h.len)) break;
    }
    i += 1;
  }
  if (i + 4 > head.length) return null;
  const first = liveMp3Frame(head, i);
  let p = i, frames = 0, br = first.br, sr = first.sr, spf = first.spf, cbr = true;
  while (p + 4 <= head.length && frames < 256) {
    const h = liveMp3Frame(head, p);
    if (!h || p + h.len > head.length) break;
    if (h.br !== br || h.sr !== sr) cbr = false;
    p += h.len;
    frames += 1;
  }
  if (frames < 8) return null;
  if (!cbr) throw new Error('这个音频是可变码率 MP3，暂时不支持提前生成');
  return { offset: i, bps: br / 8, sr, spf };
}






function liveContainerKind(head) {
  if (!head || head.length < 12) return null;
  const at = (i) => String.fromCharCode(head[i], head[i + 1], head[i + 2], head[i + 3]);
  const fourCC = at(4);
  if (fourCC === 'ftyp') {
    const brand = at(8);
    return { kind: 'mp4', label: (brand === 'M4A ' || brand === 'M4B ') ? 'M4A/AAC 音频' : 'MP4 视频（AAC 音轨）' };
  }
  if (['moov', 'mdat', 'free', 'skip', 'wide', 'styp', 'sidx', 'moof'].indexOf(fourCC) !== -1) {
    return { kind: 'mp4', label: 'MP4 容器' };
  }
  const first = at(0);
  if (first === 'RIFF') return { kind: 'wav', label: 'WAV 音频' };
  if (first === 'OggS') return { kind: 'ogg', label: 'Ogg 音频' };
  if (first === 'fLaC') return { kind: 'flac', label: 'FLAC 音频' };
  if (first === 'ADIF') return { kind: 'aac', label: 'AAC（ADIF）音频' };
  return null;
}









function liveU32(u8, i) {
  return ((u8[i] << 24) | (u8[i + 1] << 16) | (u8[i + 2] << 8) | u8[i + 3]) >>> 0;
}

function liveFourCCAt(u8, i) {
  return String.fromCharCode(u8[i], u8[i + 1], u8[i + 2], u8[i + 3]);
}


function liveBoxAt(u8, pos, end) {
  if (pos + 8 > end) return null;
  let size = liveU32(u8, pos);
  const type = liveFourCCAt(u8, pos + 4);
  let hdr = 8;
  if (size === 1) {
    if (pos + 16 > end) return null;
    size = liveU32(u8, pos + 8) * 4294967296 + liveU32(u8, pos + 12);
    hdr = 16;
  } else if (size === 0) {
    size = end - pos;
  }
  if (size < hdr || pos + size > end) {
    
    
    
    if (size >= hdr && type && /^[\x20-\x7e]{4}$/.test(type)) {
      return { type, pos, size, body: pos + hdr, end: pos + size, truncated: true };
    }
    return null;
  }
  return { type, pos, size, body: pos + hdr, end: pos + size };
}


function liveBoxes(u8, start, end) {
  const out = [];
  let pos = start;
  while (pos + 8 <= end) {
    const b = liveBoxAt(u8, pos, end);
    if (!b) break;
    out.push(b);
    if (b.truncated) break;
    pos = b.end;
  }
  return out;
}

function liveBoxChild(u8, box, type) {
  const kids = liveBoxes(u8, box.body, box.end);
  for (const k of kids) if (k.type === type) return k;
  return null;
}



function liveEsdsAsc(u8, box) {
  let asc = null;

  const readSize = (pos, limit) => {
    let size = 0, q = pos;
    for (let i = 0; i < 4 && q < limit; i++) {
      const b = u8[q++];
      size = (size << 7) | (b & 0x7f);
      if (!(b & 0x80)) break;
    }
    return { size, next: q };
  };

  const walk = (pos, limit, depth) => {
    while (pos + 2 <= limit && !asc) {
      const tag = u8[pos];
      const { size, next } = readSize(pos + 1, limit);
      const body = next, bodyEnd = Math.min(limit, next + size);
      if (body > bodyEnd) return;
      if (tag === 0x03) {
        
        const flags = u8[body + 2];
        let p = body + 3;
        if (flags & 0x80) p += 2;
        if (flags & 0x40) p += 1 + u8[p];
        if (flags & 0x20) p += 2;
        if (p < bodyEnd) walk(p, bodyEnd, depth + 1);
      } else if (tag === 0x04) {
        
        walk(body + 13, bodyEnd, depth + 1);
      } else if (tag === 0x05) {
        asc = u8.slice(body, bodyEnd);
        return;
      }
      pos = bodyEnd;
    }
  };

  
  walk(box.body + 4, box.end, 0);
  return asc;
}


function liveMdhdTimescale(u8, box) {
  const v = u8[box.body];
  const at = v === 1 ? box.body + 20 : box.body + 12;
  return liveU32(u8, at) || 0;
}


function liveParseMoov(u8, moov) {
  const fail = (msg) => {
    const err = new Error(msg);
    err.fatal = true;
    throw err;
  };
  const traks = liveBoxes(u8, moov.body, moov.end).filter(b => b.type === 'trak');
  for (const trak of traks) {
    const mdia = liveBoxChild(u8, trak, 'mdia');
    if (!mdia) continue;
    const hdlr = liveBoxChild(u8, mdia, 'hdlr');
    if (!hdlr || liveFourCCAt(u8, hdlr.body + 8) !== 'soun') continue;
    const minf = liveBoxChild(u8, mdia, 'minf');
    if (!minf) continue;
    const stbl = liveBoxChild(u8, minf, 'stbl');
    if (!stbl) continue;
    const mdhd = liveBoxChild(u8, mdia, 'mdhd');
    const timescale = mdhd ? liveMdhdTimescale(u8, mdhd) : 0;
    if (!timescale) fail('这个 MP4 的音轨没有时间刻度（mdhd 缺失）');

    const stsd = liveBoxChild(u8, stbl, 'stsd');
    if (!stsd) fail('这个 MP4 没有样本描述（stsd 缺失）');
    
    const entry = liveBoxAt(u8, stsd.body + 8, stsd.end);
    if (!entry) fail('这个 MP4 的音轨样本描述读不出来');
    const codec = entry.type;
    if (codec !== 'mp4a') fail('这集音轨是 ' + codec + '，实时识别目前只支持 AAC（mp4a）');
    
    const esdsAsc = (() => {
      const kidsStart = entry.body + 28;
      if (kidsStart >= entry.end) return null;
      const esds = liveBoxChild(u8, { body: kidsStart, end: entry.end }, 'esds');
      return esds ? liveEsdsAsc(u8, esds) : null;
    })();
    
    
    let asc = esdsAsc;
    if (!asc || asc.length < 2) {
      const chField = u8[entry.body + 17] | (u8[entry.body + 16] << 8);
      const rateRaw = liveU32(u8, entry.body + 24);
      const srField = Math.round((rateRaw / 65536) * 1000) / 1000;
      const rates = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050,
        16000, 12000, 11025, 8000, 7350];
      const idx = rates.findIndex(r => Math.abs(r - srField) < 1);
      if (idx < 0) fail('这个 AAC 音轨缺 AudioSpecificConfig，sample entry 里的采样率也读不出来');
      const bitsAsc = (2 << 11) | (idx << 7) | ((chField || 2) << 3);
      asc = new Uint8Array([(bitsAsc >> 8) & 0xff, bitsAsc & 0xff]);
    }

    
    const bits = asc[0].toString(2).padStart(8, '0') + asc[1].toString(2).padStart(8, '0');
    const aot = parseInt(bits.slice(0, 5), 2);
    const sfIdx = parseInt(bits.slice(5, 9), 2);
    const chCfg = parseInt(bits.slice(9, 13), 2);
    const rates = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050,
      16000, 12000, 11025, 8000, 7350];
    const sr = rates[sfIdx] || 0;
    const ch = chCfg || 2;
    if (aot !== 2 && aot !== 5 && aot !== 29) {
      fail('这集音轨的 AAC 类型是 ' + aot + '（只支持 AAC-LC / HE-AAC）');
    }
    if (!sr) fail('这个 AAC 音轨的采样率读不出来');
    
    const codecStr = 'mp4a.40.' + aot;

    const stsz = liveBoxChild(u8, stbl, 'stsz');
    if (!stsz) fail('这个 MP4 缺样本大小表（stsz）');
    const stsc = liveBoxChild(u8, stbl, 'stsc');
    if (!stsc) fail('这个 MP4 缺 chunk 表（stsc）');
    const stco = liveBoxChild(u8, stbl, 'stco') || liveBoxChild(u8, stbl, 'co64');
    if (!stco) fail('这个 MP4 缺 chunk 偏移表（stco）');
    const stts = liveBoxChild(u8, stbl, 'stts');
    if (!stts) fail('这个 MP4 缺时间表（stts）');

    
    const fixedSize = liveU32(u8, stsz.body + 4);
    const n = liveU32(u8, stsz.body + 8);
    if (!n) fail('这个 MP4 的音轨里没有音频样本');
    const sizes = new Uint32Array(n);
    if (fixedSize) {
      sizes.fill(fixedSize);
    } else {
      let p = stsz.body + 12;
      for (let i = 0; i < n; i++, p += 4) sizes[i] = liveU32(u8, p);
    }

    
    const stscCount = liveU32(u8, stsc.body + 4);
    const stscRuns = [];
    for (let i = 0, p = stsc.body + 8; i < stscCount; i++, p += 12) {
      stscRuns.push({
        first: liveU32(u8, p),
        spc: liveU32(u8, p + 4),
      });
    }
    const co64 = stco.type === 'co64';
    const chunkCount = liveU32(u8, stco.body + 4);
    const chunkOff = (i) => {
      const p = stco.body + 8 + i * (co64 ? 8 : 4);
      return co64 ? liveU32(u8, p) * 4294967296 + liveU32(u8, p + 4) : liveU32(u8, p);
    };

    
    const offs = new Float64Array(n);
    let sIdx = 0;
    for (let ch = 1; ch <= chunkCount && sIdx < n; ch++) {
      let spc = stscRuns.length ? stscRuns[0].spc : 0;
      for (let r = 0; r < stscRuns.length; r++) {
        if (stscRuns[r].first <= ch) spc = stscRuns[r].spc;
      }
      let off = chunkOff(ch - 1);
      for (let k = 0; k < spc && sIdx < n; k++, sIdx++) {
        offs[sIdx] = off;
        off += sizes[sIdx];
      }
    }
    if (sIdx < n) fail('这个 MP4 的 chunk 表和样本数对不上（' + sIdx + '/' + n + '）');

    
    const sttsCount = liveU32(u8, stts.body + 4);
    const ticks = new Float64Array(n);
    let acc = 0, s = 0;
    for (let i = 0, p = stts.body + 8; i < sttsCount && s < n; i++, p += 8) {
      const cnt = liveU32(u8, p), delta = liveU32(u8, p + 4);
      for (let k = 0; k < cnt && s < n; k++, s++) {
        ticks[s] = acc;
        acc += delta;
      }
    }
    for (; s < n; s++) ticks[s] = acc;
    const times = new Float64Array(n);
    for (let i = 0; i < n; i++) times[i] = ticks[i] / timescale;

    return {
      kind: 'mp4', sr, ch, asc, n, offs, sizes, times, ticks, timescale, codec: codecStr,
      mseType: 'audio/mp4; codecs="' + codecStr + '"',
      durSec: (acc || 0) / timescale,
      label: 'AAC' + (aot === 2 ? '-LC' : aot === 5 ? '（HE-AAC）' : '（HE-AACv2）') + ' ' + (sr / 1000) + ' kHz',
    };
  }
  return fail('这个 MP4 里没有音频轨（soun）');
}



async function liveFindMoov(head) {
  const inHead = liveBoxes(head, 0, head.length).find(b => b.type === 'moov');
  if (inHead) return inHead;
  let pos = 0;
  for (let hop = 0; hop < 64; hop++) {
    const local = liveBoxAt(head, pos, head.length);
    if (local && !local.truncated) {
      if (local.type === 'moov') return local;
      pos = local.end;
      continue;
    }
    
    const hdr = await liveFetchRange(pos, pos + 15);
    if (!hdr || hdr.length < 8) return null;
    let size = liveU32(hdr, 0);
    const type = liveFourCCAt(hdr, 4);
    let hdrLen = 8;
    if (size === 1) {
      if (hdr.length < 16) return null;
      size = liveU32(hdr, 8) * 4294967296 + liveU32(hdr, 12);
      hdrLen = 16;
    } else if (size === 0) {
      return null;   
    }
    if (size < hdrLen) return null;
    if (type === 'moov') return { type, pos, size, body: pos + hdrLen, end: pos + size };
    pos += size;
  }
  return null;
}


async function liveProbeMp4(head) {
  const fail = (msg) => {
    const err = new Error(msg);
    err.fatal = true;
    throw err;
  };
  const moov = await liveFindMoov(head);
  if (!moov) {
    
    fail('这个 MP4 的索引（moov）找不到，没法只读音轨；实时识别暂不支持这一集');
  }
  let u8 = head, box = moov;
  if (moov.end > head.length) {
    u8 = await liveFetchRange(moov.pos, moov.pos + moov.size - 1);
    box = liveBoxAt(u8, 0, u8.length);
    if (!box || box.type !== 'moov') fail('这个 MP4 的索引读不出来（分段返回的长度不对）');
  }
  const desc = liveParseMoov(u8, box);
  
  desc.moovRaw = u8.slice(box.pos, box.end);
  desc.trackId = 1;
  
  
  const audioTrak = liveBoxes(u8, box.body, box.end).find(k => {
    if (k.type !== 'trak') return false;
    const md = liveBoxChild(u8, k, 'mdia');
    const hd = md && liveBoxChild(u8, md, 'hdlr');
    return !!hd && liveFourCCAt(u8, hd.body + 8) === 'soun';
  });
  const tkhd = audioTrak && liveBoxChild(u8, audioTrak, 'tkhd');
  if (tkhd) {
    const p = tkhd.body - box.pos;
    desc.trackId = liveU32(desc.moovRaw, p + (desc.moovRaw[p] === 1 ? 20 : 12)) || 1;
  }
  if (typeof AudioDecoder === 'undefined') {
    fail('这个壳没有 WebCodecs 音频解码（AudioDecoder），AAC 音轨没法识别');
  }
  let support = null;
  try {
    support = await AudioDecoder.isConfigSupported({
      codec: desc.codec, sampleRate: desc.sr, numberOfChannels: desc.ch,
      description: desc.asc,
    });
  } catch (e) { support = null; }
  if (!support || !support.supported) fail('这个浏览器解不了 ' + desc.label + '（WebCodecs 不支持该 AAC 配置）');
  return desc;
}





async function liveProbeAudio() {
  let head = await liveFetchRange(0, 131072 - 1);
  const container = liveContainerKind(head);
  if (container && container.kind === 'mp4') return liveProbeMp4(head);
  if (container) {
    const err = new Error('这集是 ' + container.label + '，实时识别暂不支持这种封装');
    err.fatal = true;
    throw err;
  }
  let last = null;
  for (const size of [131072, 2 * 1024 * 1024, 8 * 1024 * 1024]) {
    if (size > head.length) head = await liveFetchRange(0, size - 1);
    try {
      const r = liveProbeScan(head);
      if (r) return { kind: 'mp3', origin: r.offset, bps: r.bps, sr: r.sr, spf: r.spf };
    } catch (err) {
      
      last = err;
      break;
    }
    last = null;
  }
  if (last) throw last;
  const err = new Error('这集不是 MP3（别的封装），实时识别暂不支持');
  err.fatal = true;
  throw err;
}


function liveSampleAt(times, sec) {
  let lo = 0, hi = times.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid] < sec) lo = mid + 1; else hi = mid;
  }
  return lo;
}



async function liveFetchRuns(runs, par = 4) {
  const out = new Array(runs.length);
  let idx = 0;
  const worker = async () => {
    while (idx < runs.length) {
      const k = idx++;
      const r = runs[k];
      out[k] = await liveFetchRange(r.from, r.to - 1);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(par, runs.length)) }, worker));
  return out;
}



function liveResampleMono(mono, sr, rate) {
  if (sr === rate) return mono;
  const ratio = sr / rate;
  const nOut = Math.floor(mono.length / ratio);
  const out = new Float32Array(nOut);
  if (Number.isInteger(ratio)) {
    const k = ratio;
    for (let i = 0; i < nOut; i++) {
      let s = 0;
      for (let j = 0; j < k; j++) s += mono[i * k + j];
      out[i] = s / k;
    }
    return out;
  }
  for (let i = 0; i < nOut; i++) {
    const x = i * ratio, i0 = Math.floor(x), f = x - i0;
    const a = mono[i0] || 0, b = mono[i0 + 1] === undefined ? a : mono[i0 + 1];
    out[i] = a + (b - a) * f;
  }
  return out;
}



async function liveDecodeMp4Window(desc, flat, marks, i0, i1) {
  if (typeof AudioDecoder === 'undefined') throw new Error('这个浏览器没有 WebCodecs 音频解码');
  const out = [];
  let decErr = null;
  const dec = new AudioDecoder({
    output: ad => { out.push(ad); },
    error: e => { decErr = decErr || e; },
  });
  dec.configure({
    codec: desc.codec, sampleRate: desc.sr, numberOfChannels: desc.ch,
    description: desc.asc,
  });
  const nSamples = i1 - i0;
  for (let j = 0; j < nSamples; j++) {
    const t0 = desc.times[i0 + j];
    const t1 = i0 + j + 1 < desc.n ? desc.times[i0 + j + 1] : t0 + 1024 / desc.sr;
    dec.decode(new EncodedAudioChunk({
      type: 'key',
      timestamp: Math.round(t0 * 1e6),
      duration: Math.max(1, Math.round((t1 - t0) * 1e6)),
      data: flat.subarray(marks[j], marks[j + 1]),
    }));
  }
  try { await dec.flush(); } catch (e) { decErr = decErr || e; }
  try { dec.close(); } catch (e) {}
  if (decErr) throw decErr;
  if (!out.length) return null;

  let frames = 0;
  for (const ad of out) frames += ad.numberOfFrames;
  const mono = new Float32Array(frames);
  let at = 0;
  for (const ad of out) {
    const nf = ad.numberOfFrames;
    const plane = new Float32Array(nf);
    ad.copyTo(plane, { planeIndex: 0, format: 'f32-planar' });
    if (ad.numberOfChannels > 1) {
      const plane2 = new Float32Array(nf);
      ad.copyTo(plane2, { planeIndex: 1, format: 'f32-planar' });
      for (let i = 0; i < nf; i++) plane[i] = (plane[i] + plane2[i]) / 2;
    }
    mono.set(plane, at);
    at += nf;
    ad.close();
  }
  
  let startSec = out[0].timestamp / 1e6;
  if (!Number.isFinite(startSec) || Math.abs(startSec - desc.times[i0]) > 0.05) {
    startSec = desc.times[i0];
  }
  return { pcm: liveResampleMono(mono, desc.sr, LIVE_RATE), start: startSec };
}




async function liveFetchSamplesMp4(startSec, seconds) {
  const d = LIVE.cbr;
  const i0 = Math.min(d.n - 1, liveSampleAt(d.times, Math.max(0, startSec)));
  const i1 = Math.min(d.n, Math.max(i0 + 1, liveSampleAt(d.times, startSec + seconds + 1)));
  const runs = [];
  for (let j = i0; j < i1; j++) {
    const from = d.offs[j], to = d.offs[j] + d.sizes[j];
    const last = runs[runs.length - 1];
    if (last && from === last.to) { last.to = to; last.count += 1; } else runs.push({ from, to, count: 1 });
  }
  const parts = await liveFetchRuns(runs, 4);
  
  
  let total = 0;
  for (let k = 0; k < parts.length; k++) {
    const want = runs[k].to - runs[k].from;
    if (parts[k].length !== want) {
      throw new Error('这个音频源不支持分段读取（返回了 ' + parts[k].length + ' 字节，期望 ' + want + '）');
    }
    total += want;
  }
  const flat = new Uint8Array(total);
  const marks = new Int32Array(i1 - i0 + 1);
  let pos = 0, si = i0;
  for (let k = 0; k < runs.length; k++) {
    flat.set(parts[k], pos);
    marks[si - i0] = pos;
    let q = 0;
    for (let m = 0; m < runs[k].count; m++) {
      q += d.sizes[si + m];
      marks[si + m + 1 - i0] = pos + q;
    }
    pos += parts[k].length;
    si += runs[k].count;
  }
  return { i0, i1, flat, marks };
}

async function liveFetchWindowMp4(startSec, seconds) {
  const s = await liveFetchSamplesMp4(startSec, seconds);
  return liveDecodeMp4Window(LIVE.cbr, s.flat, s.marks, s.i0, s.i1);
}



function liveU8Cat(parts) {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

function liveW32(u8, i, v) {
  u8[i] = (v >>> 24) & 0xff;
  u8[i + 1] = (v >>> 16) & 0xff;
  u8[i + 2] = (v >>> 8) & 0xff;
  u8[i + 3] = v & 0xff;
}

function liveAscii(s) {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
}

function liveZeros(n) {
  return new Uint8Array(n);
}

function liveBoxB(type, ...kids) {
  const body = kids.length ? liveU8Cat(kids) : new Uint8Array(0);
  const out = new Uint8Array(8 + body.length);
  liveW32(out, 0, out.length);
  out.set(liveAscii(type), 4);
  out.set(body, 8);
  return out;
}

function liveFullB(type, ver, flags, ...kids) {
  const head = new Uint8Array(4);
  liveW32(head, 0, ((ver & 0xff) << 24) | (flags & 0xffffff));
  return liveBoxB(type, head, ...kids);
}







function liveAacInitSegment(d) {
  const src = d.moovRaw;
  if (!src || !src.length) throw new Error('原片 moov 没有留在内存里');
  const u8 = src;
  const moov = liveBoxAt(u8, 0, u8.length);
  if (!moov || moov.type !== 'moov') throw new Error('原片 moov 读不出来');
  const raw = (b) => u8.slice(b.pos, b.end);
  let trackId = 1;
  
  const noDur = (b) => {
    const out = raw(b);
    const p = b.body - b.pos;
    const v = out[p];
    const off = b.type === 'tkhd'
      ? (v === 1 ? 28 : 20)
      : (v === 1 ? 24 : 16);
    out.fill(0, p + off, p + off + (v === 1 ? 8 : 4));
    if (b.type === 'tkhd') trackId = liveU32(out, p + (v === 1 ? 20 : 12));
    return out;
  };
  const kids = (b) => liveBoxes(u8, b.body, b.end);
  const stbl = (b) => {
    const stsd = kids(b).filter(k => k.type === 'stsd');
    if (stsd.length !== 1) throw new Error('原片 stsd 结构不对');
    return liveBoxB('stbl', raw(stsd[0]),
      liveFullB('stts', 0, 0, liveZeros(4)),
      liveFullB('stsc', 0, 0, liveZeros(4)),
      liveFullB('stsz', 0, 0, liveZeros(8)),
      liveFullB('stco', 0, 0, liveZeros(4)));
  };
  const minf = (b) => liveBoxB('minf', ...kids(b).map(k =>
    (k.type === 'stbl' ? stbl(k) : raw(k))));
  const mdia = (b) => liveBoxB('mdia', ...kids(b).map(k =>
    (k.type === 'minf' ? minf(k) : k.type === 'mdhd' ? noDur(k) : raw(k))));
  const trak = (b) => {
    const parts = [];
    for (const k of kids(b)) {
      if (k.type === 'edts') continue;                 
      parts.push(k.type === 'mdia' ? mdia(k) : k.type === 'tkhd' ? noDur(k) : raw(k));
    }
    return liveBoxB('trak', ...parts);
  };
  
  
  const isAudioTrak = (b) => {
    const md = liveBoxChild(u8, b, 'mdia');
    const hd = md && liveBoxChild(u8, md, 'hdlr');
    return !!hd && liveFourCCAt(u8, hd.body + 8) === 'soun';
  };
  const moovKids = kids(moov).filter(k => k.type !== 'mvex' && k.type !== 'free').map(k =>
    (k.type === 'trak' ? (isAudioTrak(k) ? trak(k) : null) : k.type === 'mvhd' ? noDur(k) : raw(k))
  ).filter(Boolean);
  const trex = liveFullB('trex', 0, 0, liveU8Cat([
    new Uint8Array([0, 0, (trackId >>> 8) & 0xff, trackId & 0xff]), 
    new Uint8Array([0, 0, 0, 1]),              
    new Uint8Array([0, 0, 0, 0]),              
    new Uint8Array([0, 0, 0, 0]),              
    liveZeros(4),                              
  ]));
  const moovNew = liveBoxB('moov', ...moovKids, liveBoxB('mvex', trex));
  const ftyp = liveBoxB('ftyp', liveAscii('isom'), liveZeros(4),
    liveAscii('isom'), liveAscii('iso2'), liveAscii('mp41'));
  return { ftyp, moov: moovNew, trackId, bytes: liveU8Cat([ftyp, moovNew]) };
}



function liveAacFragment(d, seq, i0, i1, flat, marks) {
  const n = i1 - i0;
  const build = (dataOffset) => {
    const entries = new Uint8Array(n * 8);
    for (let j = 0; j < n; j++) {
      const t0 = d.ticks[i0 + j];
      const t1 = i0 + j + 1 < d.n ? d.ticks[i0 + j + 1] : t0 + (i0 + j > 0 ? d.ticks[i0 + j] - d.ticks[i0 + j - 1] : 1024);
      liveW32(entries, j * 8, Math.max(1, Math.round(t1 - t0)));
      liveW32(entries, j * 8 + 4, marks[j + 1] - marks[j]);
    }
    const trun = liveFullB('trun', 0, 0x000301, liveU8Cat([
      new Uint8Array([0, 0, 0, n]),
      new Uint8Array([(dataOffset >>> 24) & 0xff, (dataOffset >>> 16) & 0xff,
        (dataOffset >>> 8) & 0xff, dataOffset & 0xff]),
      entries,
    ]));
    const base = Math.round(d.ticks[i0]);
    
    
    const tfdt = liveFullB('tfdt', 0, 0,
      new Uint8Array([(base >>> 24) & 0xff, (base >>> 16) & 0xff, (base >>> 8) & 0xff, base & 0xff]));
    
    const tfhd = liveFullB('tfhd', 0, 0x020000,
      new Uint8Array([0, 0, (d.trackId >>> 8) & 0xff, d.trackId & 0xff]));
    const mfhd = liveFullB('mfhd', 0, 0, new Uint8Array([0, 0, 0, seq]));
    return liveBoxB('moof', mfhd, liveBoxB('traf', tfhd, tfdt, trun));
  };
  const moof = build(0);
  const moof2 = build(moof.length + 8);   
  const mdat = liveBoxB('mdat', flat);
  return { bytes: liveU8Cat([moof2, mdat]), start: d.times[i0] };
}





function liveAacSplit(d, s, per) {
  const out = [];
  const step = per || 100;
  for (let a = s.i0; a < s.i1; a += step) {
    const b = Math.min(s.i1, a + step);
    const base = s.marks[a - s.i0];
    const data = s.flat.subarray(base, s.marks[b - s.i0]);
    const marks = new Int32Array(b - a + 1);
    for (let j = 0; j <= b - a; j++) marks[j] = s.marks[a - s.i0 + j] - base;
    out.push(liveAacFragment(d, ++LIVE.fseq, a, b, data, marks));
  }
  return out;
}

function liveSbAppend(sb, bytes) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      sb.removeEventListener('updateend', onEnd);
      sb.removeEventListener('error', onErr);
    };
    const onEnd = () => { if (settled) return; settled = true; cleanup(); resolve(); };
    const onErr = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const e = sb.error || {};
      reject(new Error('MSE append 失败（' + (e.message || e.name || '源数据被拒绝') + '）'));
    };
    sb.addEventListener('updateend', onEnd);
    sb.addEventListener('error', onErr);
    try { sb.appendBuffer(bytes); } catch (e) {
      if (!settled) { settled = true; cleanup(); reject(e); }
    }
  });
}

async function liveAacMseBegin(atSec) {
  const d = LIVE.cbr;
  if (!d || d.kind !== 'mp4') return false;
  if (!(window.MediaSource && MediaSource.isTypeSupported && MediaSource.isTypeSupported(d.mseType))) {
    throw new Error('这个浏览器不支持只播音轨（' + d.mseType + '）');
  }
  const anchor = Math.max(0, Number.isFinite(atSec) ? atSec : liveMseAnchor());
  try { audio.pause(); } catch (e) {}
  try { audio.removeAttribute('src'); audio.load(); } catch (e) {}
  await new Promise(r => setTimeout(r, 250));
  const ms = new MediaSource();
  const m = {
    media: ms, sb: null, url: '', first: false, total: d.durSec,
    seq: 0, pending: [], queuedBytes: 0, base: anchor, playing: false, kind: 'aac',
  };
  LIVE.mse = m;
  m.url = URL.createObjectURL(ms);
  let opened = false;
  for (let attempt = 0; attempt < 5 && !opened; attempt++) {
    try { audio.pause(); } catch (e) {}
    audio.src = m.url;
    try { audio.load(); } catch (e) {}
    opened = await new Promise(resolve => {
      if (ms.readyState === 'open') { resolve(true); return; }
      const on = () => { ms.removeEventListener('sourceopen', on); clearTimeout(timer); resolve(true); };
      ms.addEventListener('sourceopen', on);
      const timer = setTimeout(() => {
        ms.removeEventListener('sourceopen', on);
        resolve(false);
      }, 3000);
    });
  }
  if (!opened) throw new Error('MediaSource 打不开（不支持只播音轨）');
  if (audio.src !== m.url) { audio.src = m.url; try { audio.load(); } catch (e) {} }
  m.sb = ms.addSourceBuffer(d.mseType);
  
  
  m.sb.addEventListener('error', () => {
    const e = m.sb.error || {};
    m.lastErr = 'sb error: ' + (e.message || e.name || '?') + ' @seq=' + (m.seq || 0)
      + ' @ready=' + ms.readyState;
  });
  
  
  m.sb.addEventListener('updateend', () => { if (LIVE.mse === m) liveMseKick(); });
  const init = liveAacInitSegment(d);
  m.init = init.bytes;
  await liveSbAppend(m.sb, init.bytes);
  try { if (d.durSec > 0) ms.duration = d.durSec; } catch (e) {}
  try { audio.currentTime = anchor; } catch (e) {}
  audio.playbackRate = prefs.speed || 1;
  return true;
}


async function liveFetchWindowAacMse(startSec, seconds) {
  const d = LIVE.cbr;
  const m = LIVE.mse;
  const s = await liveFetchSamplesMp4(startSec, seconds);
  if (!m || !m.sb) return liveDecodeMp4Window(d, s.flat, s.marks, s.i0, s.i1);
  
  const parts = liveAacSplit(d, s, 100);
  for (const p of parts) liveMsePush(new Uint8Array(p.bytes), p.start);
  return liveDecodeMp4Window(d, s.flat, s.marks, s.i0, s.i1);
}



async function liveFetchWindow(startSec, seconds) {
  const c = LIVE.cbr;
  if (!c) return null;
  if (c.kind === 'mp4') return liveFetchWindowMp4(startSec, seconds);
  if (!LIVE.ctx) return null;
  const from = Math.max(0, c.origin + Math.floor(startSec * c.bps) - 8192);
  const to = c.origin + Math.ceil((startSec + seconds) * c.bps) + 16384;
  const bytes = await liveFetchRange(from, to);
  let i = 0;
  while (i + 4 <= bytes.length) {
    if (bytes[i] === 0xFF && (bytes[i + 1] & 0xE0) === 0xE0) {
      const h = liveMp3Frame(bytes, i);
      
      if (h && i + h.len + 4 <= bytes.length && liveMp3Frame(bytes, i + h.len)) break;
    }
    i += 1;
  }
  if (i + 4 > bytes.length) return null;
  let p = i, frames = 0;
  while (p + 4 <= bytes.length) {
    const h = liveMp3Frame(bytes, p);
    if (!h || p + h.len > bytes.length) break;
    p += h.len;
    frames += 1;
    if (frames * c.spf / c.sr >= seconds + 2) break;   
  }
  if (p <= i) return null;
  const slice = bytes.slice(i, p);
  const start = Math.max(0, (from + i - c.origin) / c.bps);
  const buf = await liveDecodeAudio(slice.buffer);
  return { pcm: buf.getChannelData(0), start };
}







function liveWaitAudioReady(timeoutMs) {
  return new Promise(resolve => {
    const t0 = Date.now();
    const step = () => {
      if (audio.readyState >= 1 && audio.duration > 0) { resolve(true); return; }
      if (Date.now() - t0 > timeoutMs) { resolve(false); return; }
      setTimeout(step, 300);
    };
    step();
  });
}

function liveMseCapable() {
  try {
    const c = LIVE.cbr;
    const mime = c && c.kind === 'mp4' ? (c.mseType || '') : 'audio/mpeg';
    return !!(window.MediaSource && MediaSource.isTypeSupported && mime
      && MediaSource.isTypeSupported(mime));
  } catch (e) { return false; }
}



function liveMseAnchor() {
  const head = livePlayhead();
  if (head > 1) return head;
  const resume = Number(state.resumeAt);
  return Number.isFinite(resume) && resume > 1 ? resume : head;
}

async function liveMseBegin(atSec) {
  if (!LIVE.cbr) return false;
  
  if (LIVE.cbr.kind === 'mp4') return liveAacMseBegin(atSec);
  if (!liveMseCapable()) return false;
  const c = LIVE.cbr;
  const d0 = liveAudioDuration();
  const total = Number.isFinite(d0) && d0 > 0 ? d0
    : (Number.isFinite(state.audioSeconds) && state.audioSeconds > 0 ? state.audioSeconds : 0);
  
  
  const anchor = Math.max(0, Number.isFinite(atSec) ? atSec : liveMseAnchor());
  
  
  
  
  try { audio.pause(); } catch (e) {}
  try { audio.removeAttribute('src'); audio.load(); } catch (e) {}
  await new Promise(r => setTimeout(r, 250));
  const ms = new MediaSource();
  const m = {
    media: ms, sb: null, url: '', first: true, total, seq: 0, pending: [], queuedBytes: 0,
    base: anchor, playing: false,
  };
  LIVE.mse = m;
  LIVE.byteSec = anchor;
  LIVE.bytePos = c.origin + Math.round(c.bps * anchor);
  m.url = URL.createObjectURL(ms);
  
  
  let opened = false;
  for (let attempt = 0; attempt < 5 && !opened; attempt++) {
    try { audio.pause(); } catch (e) {}
    audio.src = m.url;
    try { audio.load(); } catch (e) {}
    opened = await new Promise(resolve => {
      if (ms.readyState === 'open') { resolve(true); return; }
      const done = ok => { ms.removeEventListener('sourceopen', on); clearTimeout(timer); resolve(ok); };
      const on = () => done(true);
      ms.addEventListener('sourceopen', on);
      const timer = setTimeout(() => done(false), 3000);
    });
  }
  if (!opened) throw new Error('MediaSource 打不开（这个浏览器不支持 MP3 单流播放）');
  if (audio.src !== m.url) { audio.src = m.url; try { audio.load(); } catch (e) {} }
  m.sb = ms.addSourceBuffer('audio/mpeg');
  
  try { if (m.total) ms.duration = m.total; } catch (e) {}
  try { audio.currentTime = anchor; } catch (e) {}
  audio.playbackRate = prefs.speed || 1;
  return true;
}



function liveMsePush(slice, startSec) {
  const m = LIVE.mse;
  if (!m || !m.sb || !slice || !slice.length) return;
  m.pending.push({ slice, start: Math.max(0, startSec) });
  m.queuedBytes += slice.length;
  liveMseKick();
}

function liveMseKick() {
  const m = LIVE.mse;
  if (!m || !m.sb || !m.pending.length) return;
  const sb = m.sb;
  if (sb.updating) return;
  const item = m.pending.shift();
  m.queuedBytes -= item.slice.length;
  try {
    if (m.first) { sb.timestampOffset = item.start; m.first = false; }
    m.seq = (m.seq || 0) + 1;
    sb.appendBuffer(item.slice);
  } catch (e) {
    m.lastErr = (e && e.name ? e.name : String(e)) + ': ' + (e && e.message ? e.message : '')
      + ' @ready=' + (m.media ? m.media.readyState : '?');
  }
}




async function liveMseReanchor(head) {
  const wasPlaying = !audio.paused;
  LIVE.prefetchQ = [];
  LIVE.prefetchFrom = head;
  const old = LIVE.mse;
  if (old) {
    LIVE.mse = null;
    try { if (old.sb) old.sb.abort(); } catch (e) {}
    setTimeout(() => { try { URL.revokeObjectURL(old.url); } catch (e) {} }, 500);
  }
  let ok = false;
  try { ok = await liveMseBegin(head); } catch (e) { ok = false; }
  if (!ok) { liveMseStop(); return false; }
  if (wasPlaying) audio.play().catch(() => {});
  return true;
}


function liveMseTrim(head) {
  const m = LIVE.mse;
  if (!m || !m.sb || m.sb.updating) return;
  const b = m.sb.buffered;
  if (!b.length) return;
  const start = b.start(0);
  if (head - start > 40) { try { m.sb.remove(start, head - 20); } catch (e) {} }
}


function liveMseStop(why) {
  const m = LIVE.mse;
  if (!m) return;
  LIVE.mseWhy = (why || 'call') + ' @' + Math.round(audio.currentTime || 0)
    + ' src=' + String(audio.src).slice(0, 24) + ' err=' + (m.lastErr || '-');
  LIVE.mse = null;
  const pos = audio.currentTime || 0;
  const wasPlaying = !audio.paused;
  const src = LIVE.audioUrl || '';
  try { if (m.sb) m.sb.abort(); } catch (e) {}
  try { audio.pause(); } catch (e) {}
  const restore = () => {
    try { if (pos > 0.5) audio.currentTime = pos; } catch (e) {}
    audio.playbackRate = prefs.speed || 1;
    if (wasPlaying) audio.play().catch(() => {});
  };
  if (src) {
    audio.src = src;
    try { audio.load(); } catch (e) {}
    let done = false;
    const once = () => { if (done) return; done = true; restore(); };
    audio.addEventListener('loadedmetadata', once, { once: true });
    setTimeout(once, 3000);
  }
  setTimeout(() => { try { URL.revokeObjectURL(m.url); } catch (e) {} }, 800);
}

async function liveFetchWindowMse(startSec, seconds) {
  const c = LIVE.cbr;
  if (!c) return null;
  if (c.kind === 'mp4') return liveFetchWindowAacMse(startSec, seconds);
  if (!LIVE.ctx) return null;
  const from = Math.max(0, LIVE.bytePos);
  const to = from + Math.ceil(seconds * c.bps) + 16384;
  const bytes = await liveFetchRange(from, to);
  let i = 0;
  while (i + 4 <= bytes.length) {
    if (bytes[i] === 0xFF && (bytes[i + 1] & 0xE0) === 0xE0) {
      const h = liveMp3Frame(bytes, i);
      if (h && i + h.len + 4 <= bytes.length && liveMp3Frame(bytes, i + h.len)) break;
    }
    i += 1;
  }
  if (i + 4 > bytes.length) return null;
  let p = i, frames = 0;
  while (p + 4 <= bytes.length) {
    const h = liveMp3Frame(bytes, p);
    if (!h || p + h.len > bytes.length) break;
    p += h.len;
    frames += 1;
    if (frames * c.spf / c.sr >= seconds) break;
  }
  if (p <= i) return null;
  const start = Math.max(0, LIVE.byteSec + i / c.bps);
  const slice = bytes.slice(i, p);
  LIVE.bytePos = from + p;
  LIVE.byteSec = start + frames * c.spf / c.sr;
  liveMsePush(slice, start);
  try {
    const buf = await liveDecodeAudio(slice.buffer);
    return { pcm: buf.getChannelData(0), start };
  } catch (e) {
    return null;
  }
}

const MP3_BR_V1L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const MP3_BR_V2L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
const MP3_SR_V1 = [44100, 48000, 32000];
const MP3_SR_V2 = [22050, 24000, 16000];
function liveMp3Frame(u8, i) {
  const b1 = u8[i + 1], b2 = u8[i + 2];
  if ((b1 & 0xE0) !== 0xE0) return null;
  const ver = (b1 >> 3) & 3;        
  const layer = (b1 >> 1) & 3;      
  if (ver === 1 || layer !== 1) return null;
  const brIdx = (b2 >> 4) & 15, srIdx = (b2 >> 2) & 3, pad = (b2 >> 1) & 1;
  if (!brIdx || brIdx === 15 || srIdx === 3) return null;
  const bitrate = (ver === 3 ? MP3_BR_V1L3 : MP3_BR_V2L3)[brIdx] * 1000;
  const sr = (ver === 3 ? MP3_SR_V1 : MP3_SR_V2)[srIdx];
  const spf = ver === 3 ? 1152 : 576;
  const len = Math.floor((ver === 3 ? 144 : 72) * bitrate / sr) + pad;
  return len > 0 ? { len, sr, spf, br: bitrate } : null;
}

function liveUpdateMeter() {
  const lead = liveLeadSec();
  const ahead = LIVE.on ? Math.max(0, LIVE.next - livePlayhead()) : 0;
  $('liveMeter').style.width = (lead > 0
    ? Math.min(100, Math.round(ahead / lead * 100))
    : (LIVE.on ? 100 : 0)) + '%';
  if (!LIVE.on) return;
  if (!LIVE.order.length) {
    
    
    const wait = LIVE.fail
      ? '实时识别中 · 正在重试取音频（失败 ' + LIVE.fail + ' 次）'
      : '实时识别中 · 正在取音频…';
    if (wait !== LIVE.text) { LIVE.text = wait; liveSetText(wait, 'on'); }
    return;
  }
  const text = '实时识别中 · 已识别 ' + LIVE.order.length + ' 句'
    + (lead > 0 ? ' · 已提前 ' + Math.round(ahead) + ' 秒' : '');
  if (text !== LIVE.text) { LIVE.text = text; liveSetText(text, 'on'); }
}




async function livePumpOnce(gen) {
  if (!LIVE.on || !LIVE.stream || !LIVE.cbr) return;
  
  
  
  
  if (LIVE.mse) {
    liveMseKick();
    if (!LIVE.mse.sb) { liveSetText('等待音频加载…', 'busy'); return; }
    
    
    if (audio.src !== LIVE.mse.url) { liveMseStop('detach'); }
    else {
      
      
      
      
      
      
      const m = LIVE.mse, b = m.sb.buffered, head0 = audio.currentTime || 0;
      const inside = b.length && head0 >= b.start(0) - 1 && head0 <= b.end(b.length - 1) + 1;
      const drifted = !inside && head0 > 1
        && (b.length > 0 || m.seq > 0 || Math.abs(head0 - m.base) > 5);
      if (!m.reanchoring && drifted) {
        m.reanchoring = true;
        liveMseReanchor(head0).then(ok => { if (LIVE.on && ok) liveRebuildStream(); });
        return;
      }
    }
  } else if (audio.readyState < 1 || !(audio.duration > 0)) {
    liveSetText('等待音频加载…', 'busy');
    return;
  }
  const head = livePlayhead();
  
  
  
  
  if (head - LIVE.next > 20) {
    if (head - LIVE.next > 120) liveClearRows();
    
    
    if (LIVE.mse) { liveMseReanchor(head).then(ok => { if (LIVE.on && ok) liveRebuildStream(); }); return; }
    liveRebuildStream();
    return;
  }
  const target = Math.min(liveAudioDuration(), head + liveLeadSec());
  const started = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const elapsed = () => (typeof performance !== 'undefined' ? performance.now() : Date.now()) - started;
  let guard = 0;
  while (LIVE.on && gen === LIVE.pumpGen && LIVE.next < target - 1 && guard < 6 && elapsed() < LIVE_BUDGET_MS) {
    guard += 1;
    const p = LIVE.pcm;
    const covered = p && LIVE.next >= p.start - 0.05 && p.start + p.data.length / LIVE_RATE > LIVE.next + 0.05;
    if (!covered) {
      
      
      
      const ahead = liveBufferAhead();
      if (ahead > 0 && ahead < 2.5) { liveSetText('等待播放缓冲…', 'busy'); return; }
      const need = Math.max(4, Math.min(LIVE_FETCH, target - LIVE.next + 1));
      let win = null;
      
      const q = LIVE.prefetchQ;
      if (q.length && Math.abs(q[0].start - LIVE.next) < 2) win = q.shift();
      try {
        if (!win) {
          win = LIVE.mse
            ? await liveFetchWindowMse(LIVE.next, need)   
            : await liveFetchWindow(LIVE.next, need);
        }
      } catch (err) {
        LIVE.fail += 1;
        const msg = '音频片段取不到，正在重试（第 ' + LIVE.fail + ' 次）：'
          + (err && err.message ? err.message : err);
        if (LIVE.fail >= 6) liveSetText(msg, 'err');
        return;
      }
      if (!LIVE.on || !LIVE.stream || gen !== LIVE.pumpGen) return;
      if (!win || !win.pcm || !win.pcm.length) return;
      LIVE.fail = 0;
      
      
      let data = win.pcm, start = win.start;
      
      
      
      if (start > LIVE.next + 0.05) LIVE.next = start;
      if (start < LIVE.next) {
        const skipN = Math.min(data.length, Math.round((LIVE.next - start) * LIVE_RATE));
        if (skipN > 0) { data = data.subarray(skipN); start += skipN / LIVE_RATE; }
      }
      const wantEnd = LIVE.next + need;
      if (start + data.length / LIVE_RATE > wantEnd) {
        data = data.subarray(0, Math.max(1, Math.round((wantEnd - start) * LIVE_RATE)));
      }
      if (!data.length) return;
      LIVE.pcm = { start, data };
      
      
      
      LIVE.prefetchFrom = win.start + win.pcm.length / LIVE_RATE;
      livePrefetchLoop();
    }
    const cur = LIVE.pcm;
    let off = Math.max(0, Math.round((LIVE.next - cur.start) * LIVE_RATE));
    try {
      
      
      
      while (off < cur.data.length && elapsed() < LIVE_BUDGET_MS) {
        const chunk = cur.data.subarray(off, Math.min(cur.data.length, off + LIVE_SLICE));
        LIVE.stream.addAudio(chunk, LIVE_RATE);
        off += chunk.length;
        LIVE.fed += chunk.length;
        LIVE.next = cur.start + off / LIVE_RATE;
        
        
        
        const trBatch = LIVE.engine && LIVE.engine.kind === 'sherpa' ? LIVE_SLICE : LIVE_TR_BATCH;
        if (LIVE.fed - LIVE.lastTr >= trBatch) {
          LIVE.stream.transcribe();
          LIVE.lastTr = LIVE.fed;
          break;   
        }
        await new Promise(r => setTimeout(r, 0));
        if (!LIVE.on || gen !== LIVE.pumpGen) return;
      }
    } catch (err) {
      liveDisable('识别引擎出错，已停止实时识别：' + (err && err.message ? err.message : err));
      return;
    }
    if (off < cur.data.length) break;   
    LIVE.pcm = null;                    
  }
}


function livePrefetchLoop() {
  if (!LIVE.on || !LIVE.cbr || LIVE.prefetching) return;
  
  
  if (LIVE.mse) return;
  const gen = LIVE.pumpGen;
  LIVE.prefetching = true;
  (async () => {
    try {
      while (LIVE.on && gen === LIVE.pumpGen && LIVE.prefetchQ.length < 2) {
        const tail = LIVE.prefetchQ[LIVE.prefetchQ.length - 1];
        const from = tail ? tail.start + tail.pcm.length / LIVE_RATE : LIVE.prefetchFrom;
        const w = LIVE.mse
          ? await liveFetchWindowMse(from, LIVE_FETCH)
          : await liveFetchWindow(from, LIVE_FETCH);
        if (!w) { await new Promise(r => setTimeout(r, 200)); continue; }
        LIVE.prefetchQ.push(w);
      }
    } catch (e) {
      
    } finally {
      LIVE.prefetching = false;
    }
  })();
}

function liveStartPump() {
  
  
  
  if (LIVE.pumpTimer) return;
  const gen = LIVE.pumpGen;
  const tick = () => {
    LIVE.pumpTimer = 0;
    if (!LIVE.on || gen !== LIVE.pumpGen) return;
    LIVE.pumping = true;
    livePumpOnce(gen).catch(() => {}).then(() => {
      LIVE.pumping = false;
      liveUpdateMeter();
      if (LIVE.on && gen === LIVE.pumpGen) LIVE.pumpTimer = setTimeout(tick, 160);
    });
  };
  LIVE.pumpTimer = setTimeout(tick, 0);
}

function liveStopPump() {
  LIVE.pumpGen += 1;          
  if (LIVE.pumpTimer) clearTimeout(LIVE.pumpTimer);
  LIVE.pumpTimer = 0;
}


if (typeof window !== 'undefined') {
  window.__live = {
    LIVE,
    prefs,
    probe: () => liveProbeAudio(),
    win: (a, b) => liveFetchWindow(a, b),
    aidx: (sec) => (LIVE.cbr && LIVE.cbr.kind === 'mp4'
      ? { i: liveSampleAt(LIVE.cbr.times, sec), t: LIVE.cbr.times[liveSampleAt(LIVE.cbr.times, sec)], n: LIVE.cbr.n }
      : null),
    init: () => (LIVE.cbr && LIVE.cbr.kind === 'mp4' ? liveAacInitSegment(LIVE.cbr).bytes : null),
    samples: (a, b) => liveFetchSamplesMp4(a, b),
    frag: (s) => {
      LIVE.fseq = (LIVE.fseq || 0) + 1;
      return liveAacFragment(LIVE.cbr, LIVE.fseq, s.i0, s.i1, s.flat, s.marks).bytes;
    },
    fragParts: (s, per) => liveAacSplit(LIVE.cbr, s, per || 100).map(f => f.bytes),
  };
}


registerTranscriber('native', { load: () => liveNativeLoad() });
registerTranscriber('sherpa', { load: () => liveSherpaLoad() });
registerTranscriber('moonshine', { load: () => liveMoonshineLoad() });

async function liveLoadEngine() {
  if (LIVE.engine) return LIVE.engine;
  const adapter = transcriberFor(LIVE_ENGINE_KIND);
  if (!adapter) throw new Error('未知识别引擎：' + LIVE_ENGINE_KIND);
  const engine = await adapter.load();
  LIVE.engine = engine;
  return engine;
}


async function liveMoonshineLoad() {
  
  
  if (!self.crossOriginIsolated) throw new Error('识别引擎需要跨域隔离（COOP/COEP），请刷新页面后重试');
  const base = LIVE_ENGINE.replace(/index\.js$/, '');
  const [mod, moduleMod] = await Promise.all([import(LIVE_ENGINE), import(base + 'module.js')]);
  if (!mod || typeof mod.Transcriber !== 'function') throw new Error('识别引擎模块加载异常');
  const wasm = await moduleMod.loadMoonshineModule();
  
  
  
  const files = {};
  let baseUrl = '';
  try {
    
    const manifest = JSON.parse(wasm.sttDependencies('en', String(LIVE_ARCH), false));
    (manifest.groups || []).forEach(group => {
      if (!baseUrl && group.base_url) baseUrl = String(group.base_url).replace(/\/$/, '');
      (group.files || []).forEach(f => { if (f && f.name && f.url) files[f.name] = f.url; });
    });
  } catch (err) {
    throw new Error('读不出模型清单：' + (err && err.message ? err.message : err), { cause: err });
  }
  if (!Object.keys(files).length) throw new Error('模型清单为空');
  if (baseUrl) files['decoder_kv_with_attention.ort'] = baseUrl + '/decoder_kv_with_attention.ort';
  
  
  
  const names = Object.keys(files);
  const local = {};
  const stage = 'myt-model-stage';
  let done = 0;
  const fetchOne = async name => {
    const bytes = await liveHttpGet(files[name], null, null);
    const cache = await caches.open(stage);
    
    
    const url = new URL('/__myt_model/a' + LIVE_ARCH + '/' + encodeURIComponent(name), location.href).href;
    await cache.put(new Request(url), new Response(bytes, {
      headers: { 'Content-Type': 'application/octet-stream' },
    }));
    local[name] = url;
    done += 1;
    if (LIVE.busy) liveSetText('下载识别模型…（' + done + '/' + names.length + '）', 'busy');
  };
  const queue = names.slice();
  const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
    while (queue.length) { const name = queue.shift(); await fetchOne(name); }
  });
  try {
    await Promise.all(workers);
    const engine = await mod.Transcriber.loadFromUrls(local, {
      modelArch: LIVE_ARCH,
      module: wasm,
      options: { word_timestamps: 'true' },
      onProgress: (a, b, c) => {
        if (!LIVE.busy) return;
        const text = liveProgressText(a, b, c);
        if (text !== LIVE.progressText) { LIVE.progressText = text; liveSetText(text, 'busy'); }
      },
    });
    return engine;
  } finally {
    
    try { await caches.delete(stage); } catch (e) {}
  }
}


function liveLoadScript(url) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = url;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error('脚本加载失败：' + url));
    document.head.appendChild(s);
  });
}


async function liveSherpaBytes(name, baseUrl) {
  const key = new URL('/__myt_model/sherpa/' + encodeURIComponent(name), location.href).href;
  try {
    const cache = await caches.open(SHERPA_CACHE);
    const hit = await cache.match(new Request(key));
    if (hit) {
      const buf = await hit.arrayBuffer();
      if (buf.byteLength) return new Uint8Array(buf);
    }
  } catch (e) {}
  const bytes = await liveGetBytes(baseUrl + name, null, null, 0);
  try {
    const cache = await caches.open(SHERPA_CACHE);
    await cache.put(new Request(key), new Response(bytes, {
      headers: { 'Content-Type': 'application/octet-stream' },
    }));
  } catch (e) {}
  return new Uint8Array(bytes);
}

async function liveSherpaLoad() {
  if (LIVE.busy) liveSetText('下载识别模型…（wasm）', 'busy');
  const wasm = await liveSherpaBytes('sherpa-onnx-wasm-combined.wasm', SHERPA_CDN);
  
  
  window.Module = {
    locateFile: f => SHERPA_CDN + f,
    wasmBinary: wasm.buffer,
    print: () => {},
    printErr: () => {},
  };
  await liveLoadScript(SHERPA_CDN + 'sherpa-onnx-wasm-combined.js');
  await liveLoadScript(SHERPA_CDN + 'sherpa-onnx-core.js');
  await new Promise((resolve, reject) => {
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const tick = () => {
      if (window.Module && window.Module.calledRun) return resolve();
      if ((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0 > 180000) {
        return reject(new Error('WASM 初始化超时'));
      }
      setTimeout(tick, 100);
    };
    tick();
  });
  await liveLoadScript(SHERPA_CDN + 'sherpa-onnx-asr.js');
  if (!window.SherpaOnnx || !window.SherpaOnnx.ASR || !window.OnlineRecognizer) {
    throw new Error('sherpa-onnx 模块没有挂上（JS 世界不一致？）');
  }
  const FS = window.Module.FS;
  const dir = '/myt-sherpa';
  try { FS.mkdir(dir); } catch (e) {}
  const names = Object.keys(SHERPA_FILES).map(k => SHERPA_FILES[k]);
  let done = 0;
  const fetchOne = async name => {
    const bytes = await liveSherpaBytes(name, SHERPA_BASE);
    FS.writeFile(dir + '/' + name, bytes);
    done += 1;
    if (LIVE.busy) liveSetText('下载识别模型…（' + done + '/' + names.length + '）', 'busy');
  };
  const queue = names.slice();
  await Promise.all(Array.from({ length: Math.min(3, queue.length) }, async () => {
    while (queue.length) await fetchOne(queue.shift());
  }));
  const rec = window.SherpaOnnx.ASR.createOnlineRecognizer({
    modelDir: dir, type: 'transducer',
    actualPaths: {
      encoder: dir + '/' + SHERPA_FILES.encoder,
      decoder: dir + '/' + SHERPA_FILES.decoder,
      joiner: dir + '/' + SHERPA_FILES.joiner,
      tokens: dir + '/' + SHERPA_FILES.tokens,
    },
  }, {
    debug: 0, sampleRate: 16000, enableEndpoint: 0,
    rule1MinTrailingSilence: 2.4, rule2MinTrailingSilence: 1.2, rule3MinUtteranceLength: 20,
  });
  if (!rec || !rec.handle) throw new Error('sherpa 识别器创建失败');
  return { kind: 'sherpa', rec };
}



function liveSherpaWords(tokens, times, fedSec) {
  const words = [];
  let cur = null;
  for (let i = 0; i < tokens.length; i++) {
    const raw = String(tokens[i] == null ? '' : tokens[i]);
    const t = Number(times[i]);
    if (!raw || !Number.isFinite(t)) continue;
    const boundary = raw.charAt(0) === ' ' || raw.charAt(0) === '▁';
    const piece = (boundary ? raw.slice(1) : raw).trim();
    if (!piece) continue;
    if (boundary || !cur) {
      cur = { text: piece, s: t, e: t };
      words.push(cur);
    } else {
      cur.text += piece;
      cur.e = t;
    }
  }
  if (!words.length) return words;
  
  
  for (let i = 0; i < words.length - 1; i++) words[i].e = words[i + 1].s;
  words[words.length - 1].e = Math.min(fedSec, Math.max(words[words.length - 1].s + 0.15, fedSec));
  
  let prev = -1;
  words.forEach(w => {
    w.s = Math.max(0, prev < 0 ? w.s - SHERPA_LAG : Math.max(prev, w.s - SHERPA_LAG));
    w.e = Math.max(w.s + 0.08, w.e - SHERPA_LAG);
    prev = w.s;
  });
  return words;
}





function liveEmitTokens(session, st, tokens, times) {
  const words = liveSherpaWords(tokens || [], times || [], st.fed);
  if (!words.length) return false;
  
  const tail = words.slice(Math.min(st.cursor, words.length));
  if (!tail.length) return false;
  const lineStart = st.segBase + tail[0].s;
  const lineWords = tail.map(w => ({
    text: w.text,
    start: w.s - tail[0].s,
    end: w.e - tail[0].s,
  }));
  const duration = Math.max(0.1, lineWords[lineWords.length - 1].end);
  
  const letters = lineWords.map(w => w.text).join('').replace(/[^A-Za-z]/g, '');
  if (letters.length && letters.replace(/[^A-Z]/g, '').length * 10 >= letters.length * 9) {
    lineWords.forEach(w => { w.text = w.text.toLowerCase(); });
  }
  const sig = st.lineId + '|' + lineWords.length + '|' + lineWords[lineWords.length - 1].text;
  const span = tail[tail.length - 1].e - tail[0].s;
  const needBreak = span > 12 || tail.length > 40;
  if (sig === st.lastSig && !needBreak) return false;
  st.lastSig = sig;
  liveRenderLine(session, {
    id: st.lineId, text: lineWords.map(w => w.text).join(' '),
    startTime: lineStart, duration, words: lineWords, isComplete: needBreak,
  });
  if (!needBreak) return false;
  
  st.cursor = words.length;
  st.lineId += 1;
  st.lastSig = '';
  
  return words.length > 200;
}



function liveSherpaStream(session, anchor) {
  const rec = LIVE.engine.rec;
  const st = rec.createStream();
  const seg = { fed: 0, segBase: 0, lineId: 0, cursor: 0, lastSig: '' };
  let closed = false;
  return {
    addAudio(chunk, rate) {
      if (closed) return;
      st.acceptWaveform(rate, chunk);
      seg.fed += chunk.length / rate;
    },
    transcribe() {
      if (closed || session !== LIVE.session) return;
      let loops = 0;
      while (rec.isReady(st) && loops < 8) { rec.decode(st); loops += 1; }
      const r = rec.getResult(st) || {};
      const needReset = liveEmitTokens(session, seg, r.tokens, r.timestamps);
      if (needReset) {
        
        try { rec.reset(st); } catch (e) {}
        seg.cursor = 0;
        seg.segBase = seg.fed;
      }
    },
    stop() {},
    close() {
      if (closed) return;
      closed = true;
      try { st.free(); } catch (e) {}
    },
  };
}
export { CORE_PROVIDER_DEFAULTS, CORE_PROVIDER_NAMES, CORE_PROVIDER_STACKS, LIVE_ARCH, LIVE_ENGINE, LIVE_ENGINE_ARG, LIVE_ENGINE_KIND, MP3_BR_V1L3, MP3_BR_V2L3, MP3_SR_V1, MP3_SR_V2, SHERPA_BASE, SHERPA_CACHE, SHERPA_CDN, SHERPA_FILES, SHERPA_LAG, TRANSCRIBER_ADAPTERS, clearLiveBarTimer, coreProvider, coreProviderLayer, coreProviderOwner, defineCoreProvider, installIpcGuard, liveAudioDuration, liveBarHideTimer, liveBufferAhead, liveDecodeAudio, liveEmitTokens, liveFetchRange, liveFetchWindow, liveFetchWindowMse, liveGetBytes, liveHostFetch, liveHttpGet, liveLeadSec, liveLoadEngine, liveLoadScript, liveMediaOf, liveMediaTime, liveMoonshineLoad, liveMp3Frame, liveMseAnchor, liveMseBegin, liveMseCapable, liveMseKick, liveMsePush, liveMseReanchor, liveMseStop, liveMseTrim, livePlayhead, livePrefetchLoop, liveProbeAudio, liveProbeScan, liveProgressText, livePumpOnce, liveRetry, liveSetText, liveSherpaBytes, liveSherpaLoad, liveSherpaStream, liveSherpaWords, liveStartPump, liveStopPump, liveUpdateMeter, liveWaitAudioReady, mytIpcGuard, pluginFrameInStack, registerCoreProvider, registerTranscriber, releaseCoreProviders, syncLiveLeadSelect, transcriberFor };
registerLayer('02-live-caption-wasm', { CORE_PROVIDER_DEFAULTS, CORE_PROVIDER_NAMES, CORE_PROVIDER_STACKS, LIVE_ARCH, LIVE_ENGINE, LIVE_ENGINE_ARG, LIVE_ENGINE_KIND, MP3_BR_V1L3, MP3_BR_V2L3, MP3_SR_V1, MP3_SR_V2, SHERPA_BASE, SHERPA_CACHE, SHERPA_CDN, SHERPA_FILES, SHERPA_LAG, TRANSCRIBER_ADAPTERS, clearLiveBarTimer, coreProvider, coreProviderLayer, coreProviderOwner, defineCoreProvider, installIpcGuard, liveAudioDuration, liveBarHideTimer, liveBufferAhead, liveDecodeAudio, liveEmitTokens, liveFetchRange, liveFetchWindow, liveFetchWindowMse, liveGetBytes, liveHostFetch, liveHttpGet, liveLeadSec, liveLoadEngine, liveLoadScript, liveMediaOf, liveMediaTime, liveMoonshineLoad, liveMp3Frame, liveMseAnchor, liveMseBegin, liveMseCapable, liveMseKick, liveMsePush, liveMseReanchor, liveMseStop, liveMseTrim, livePlayhead, livePrefetchLoop, liveProbeAudio, liveProbeScan, liveProgressText, livePumpOnce, liveRetry, liveSetText, liveSherpaBytes, liveSherpaLoad, liveSherpaStream, liveSherpaWords, liveStartPump, liveStopPump, liveUpdateMeter, liveWaitAudioReady, mytIpcGuard, pluginFrameInStack, registerCoreProvider, registerTranscriber, releaseCoreProviders, syncLiveLeadSelect, transcriberFor });

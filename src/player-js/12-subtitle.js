
import { layerObject, layerValue, lazyFn, registerLayer } from './00-layers.js';
import { $, LIVE, audio, box, setState, state } from './00-runtime.js';

let scrollTarget = -1;
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

function stopScroll() { scrollTarget = -1; }

function scrollIntoBox(el, mode) {
  const br = box.getBoundingClientRect(), er = el.getBoundingClientRect();
  let top = null;
  if (mode === 'center') top = box.scrollTop + (er.top - br.top) - (box.clientHeight - er.height)/2;
  else if (er.top < br.top + 80) top = box.scrollTop + (er.top - br.top) - 80;
  else if (er.bottom > br.bottom - 80) top = box.scrollTop + (er.bottom - br.bottom) + 80;
  if (top === null) return;
  const target = Math.max(0, Math.min(top, box.scrollHeight - box.clientHeight));
  if (target === scrollTarget) return;
  scrollTarget = target;
  const far = Math.abs(target - box.scrollTop) > box.clientHeight * 1.2;
  box.scrollTo({ top: target, behavior: reduceMotion || document.hidden || far ? 'auto' : 'smooth' });
}

function canFollow(force) {
  return state.scroll !== 'off'
    && (force || Date.now() >= state.userScrollUntil)
    && (force || !audio.paused);
}

function scrollCue(el, force) {
  if (!canFollow(force)) return;
  const r = el.getBoundingClientRect(), br = box.getBoundingClientRect();
  const edge = r.top < br.top + 90 || r.bottom > br.bottom - 90;
  if (force || state.scroll === 'center' || edge) scrollIntoBox(el, state.scroll === 'center' ? 'center' : 'edge');
}

function scrollWord(el) {
  if (!canFollow(false)) return;
  if (state.scroll === 'center') {
    
    const r = el.getBoundingClientRect(), br = box.getBoundingClientRect();
    const off = Math.abs((r.top + r.height / 2) - (br.top + box.clientHeight / 2));
    if (off > box.clientHeight * 0.18) scrollIntoBox(el, 'center');
    return;
  }
  const r = el.getBoundingClientRect(), br = box.getBoundingClientRect();
  if (r.top < br.top + 60 || r.bottom > br.bottom - 60) scrollIntoBox(el, 'edge');
}




function liveFollow(el) {
  if (!el || state.scroll === 'off') return;
  if (Date.now() < state.userScrollUntil || audio.paused) return;
  const br = box.getBoundingClientRect(), er = el.getBoundingClientRect();
  if (state.scroll === 'center') {
    const off = (er.top + er.height / 2) - (br.top + box.clientHeight / 2);
    if (Math.abs(off) > box.clientHeight * 0.16) scrollIntoBox(el, 'center');
    return;
  }
  if (er.top < br.top + 90 || er.bottom > br.bottom - 90) scrollIntoBox(el, 'edge');
}

function locateCue(t) {
  
  const cues = state.cues;
  const hint = state.activeCue;
  if (hint >= 0 && cues[hint]) {
    const h = cues[hint];
    const hs = h.speechStart + state.offset, he = h.speechEnd + state.offset;
    if (t >= hs - 2 && t <= he + 5) {
      let ans = -1, latestStart = -Infinity;
      const from = Math.max(0, hint - 6), to = Math.min(cues.length, hint + 13);
      for (let i = from; i < to; i++) {
        const c = cues[i];
        const start = c.speechStart + state.offset;
        if (start <= t && start >= latestStart) { latestStart = start; ans = i; }
      }
      const outside = cues[to];
      if (ans >= 0 && (!outside || outside.speechStart + state.offset > t)
        && t <= cues[ans].speechEnd + state.offset + 0.35) return ans;
    }
  }
  let ans = -1;
  let latestStart = -Infinity;
  for (let i = 0; i < cues.length; i++) {
    const c = cues[i];
    const start = c.speechStart + state.offset;
    if (start <= t && start >= latestStart) {
      latestStart = start;
      ans = i;
    }
  }
  if (ans < 0) return -1;
  const c = cues[ans];
  return t <= c.speechEnd + state.offset + 0.35 ? ans : -1;
}

function paintWords(ci, t) {
  const cue = state.cues[ci], n = state.nodes[ci];
  if (!cue || !n || !cue.hasWords || !n.words.length) return;
  let idx = -1;
  for (let i = 0; i < cue.words.length; i++) { if (t >= cue.words[i].s + state.offset) idx = i; else break; }
  const prev = n.lastIdx;
  if (idx === prev) return;
  
  
  const start = prev < 0 ? 0 : Math.max(0, Math.min(prev, idx));
  const end = Math.max(prev, idx);
  for (let i = start; i <= end; i++) {
    const w = n.words[i];
    if (i === idx) { w.classList.remove('pending','past'); w.classList.add('active'); }
    else if (i < idx) { w.classList.remove('pending','active'); w.classList.add('past'); }
    else { w.classList.remove('active','past'); w.classList.add('pending'); }
  }
  n.lastIdx = idx; setState('wordIdx', idx);
  if (idx >= 0 && n.words[idx]) scrollWord(n.words[idx]);
}


const subtitlePluginOn = lazyFn('04-local-audio-plugin-host', 'subtitlePluginOn');
const localAsrAvailable = lazyFn('04-local-audio-plugin-host', 'localAsrAvailable');
const clipListen = lazyFn('04-local-audio-plugin-host', 'clipListen');
const lookupWord = lazyFn('05-transport-transcript-nav', 'lookupWord');
const alignToCue = lazyFn('05-transport-transcript-nav', 'alignToCue');
const whenIdle = lazyFn('05-transport-transcript-nav', 'whenIdle');
const studyApplyWordMarks = lazyFn('08-study-ai', 'studyApplyWordMarks');
const syncMiniCaption = lazyFn('09-player-integration', 'syncMiniCaption');
const fmt = lazyFn('01-theme-reader-shell', 'fmt');
const splitLabel = lazyFn('01-theme-reader-shell', 'splitLabel');
const isBracket = lazyFn('01-theme-reader-shell', 'isBracket');
const seekTo = lazyFn('01-theme-reader-shell', 'seekTo');
const paint = lazyFn('01-theme-reader-shell', 'paint');
const syncJumpPill = lazyFn('01-theme-reader-shell', 'syncJumpPill');
const PluginHost = layerObject('04-local-audio-plugin-host', 'PluginHost');

function readerNow() { return layerValue('01-theme-reader-shell', 'reader'); }

function subtitleKernel() { return PluginHost.kernel('transcript'); }

function subtitleViewHost() {
  return {
    state, box, reader: readerNow(),
    pluginOn: subtitlePluginOn,
    liveOn: () => !!LIVE.on,
    fmt, splitLabel, isBracket,
    localAsrAvailable, clipListen, lookupWord, alignToCue, seekTo,
    whenIdle, studyApplyWordMarks, paint, syncMiniCaption, syncJumpPill,
    resetFind: () => { if (window.mytFindReset) window.mytFindReset(); },
    el: $,
  };
}

function alignZhLines() {
  const kernel = subtitleKernel();
  if (kernel && typeof kernel.alignZhLines === 'function') kernel.alignZhLines(subtitleViewHost());
}

function renderCueWindow(center, force) {
  const kernel = subtitleKernel();
  if (kernel && typeof kernel.renderWindow === 'function') kernel.renderWindow(subtitleViewHost(), center, force);
}

function renderCues() {
  if (!subtitlePluginOn()) {
    
    
    if (box.dataset.nativeAudio !== '1') {
      box.innerHTML = '<div class="empty player-empty"><strong>音频播放模式</strong>' +
        '<p class="pe-title"></p><span class="pe-meta"></span>' +
        '<span class="pe-hint">本集只播放音频，播放、进度和倍速照常可用。</span></div>';
      const peTitle = box.querySelector('.pe-title');
      if (peTitle) peTitle.textContent = (state.current && state.current.title) || '';
      const peMeta = box.querySelector('.pe-meta');
      if (peMeta) peMeta.textContent = ((state.show && state.show.name) || '') + ' · 仅音频';
      box.dataset.nativeAudio = '1';
    }
    syncMiniCaption(); return;
  }
  box.dataset.nativeAudio = '';
  const kernel = subtitleKernel();
  if (!kernel || typeof kernel.renderCues !== 'function') {
    box.innerHTML = '<div class="empty">字幕内核未加载：请启用 subtitles 插件。</div>';
    return;
  }
  kernel.renderCues(subtitleViewHost());
}

function mergeCues(vtt, sidecar, zhVtt) {
  const kernel = subtitleKernel();
  if (!kernel || typeof kernel.merge !== 'function') {
    throw new Error('字幕内核未加载：请启用 subtitles 插件');
  }
  const r = readerNow();
  return kernel.merge(vtt, sidecar, zhVtt, { lang: r.lang, segment: r.segment });
}

export {
  alignZhLines, canFollow, liveFollow, locateCue, mergeCues, paintWords, reduceMotion,
  renderCueWindow, renderCues, scrollCue, scrollIntoBox, scrollTarget, scrollWord, stopScroll,
  subtitleKernel, subtitleViewHost,
};
registerLayer('12-subtitle', {
  alignZhLines, canFollow, liveFollow, locateCue, mergeCues, paintWords, reduceMotion,
  renderCueWindow, renderCues, scrollCue, scrollIntoBox, scrollWord, stopScroll,
  subtitleKernel, subtitleViewHost,
});

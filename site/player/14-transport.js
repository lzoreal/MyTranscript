
import { audio, state } from './00-runtime.js';
import { lazyFn, registerLayer } from './00-layers.js';

const showToast = lazyFn('01-theme-reader-shell', 'showToast');
const status = lazyFn('01-theme-reader-shell', 'status');

function play() {
  if (!state.current) return false;
  if (!audio.getAttribute('src')) {
    status('该集没有音频地址。', 'warn');
    showToast('该集没有音频地址。');
    return false;
  }
  audio.play().catch(e => {
    status('播放失败：' + e.message, 'warn');
    showToast('播放失败：' + e.message);
  });
  return true;
}

function pause() {
  audio.pause();
  return true;
}

function toggle() {
  if (audio.paused) return play();
  pause();
  return false;
}

function rate(value) {
  const before = audio.playbackRate;
  const next = Math.max(0.5, Math.min(3, Number(value) || 1));
  audio.playbackRate = next;
  return next === before ? false : next;
}

function now() {
  return {
    paused: audio.paused,
    time: Number(audio.currentTime) || 0,
    duration: Number.isFinite(audio.duration) ? audio.duration : 0,
    rate: audio.playbackRate || 1,
  };
}

function on(type, fn) { audio.addEventListener(type, fn); }

export { now, on, pause, play, rate, toggle };
registerLayer('14-transport', { play, pause, toggle, rate, now, on });

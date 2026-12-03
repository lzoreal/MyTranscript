// 电台模块：全球直播电台目录 + 直播流播放。
//
// 边界（和 AGENTS.md 的四条对齐）：
// - 数据：目录来自 radio-browser.info 的公开镜像（CORS 放开，双端不需要代理），
//   结果按参数落到本机存储（15-store）缓存，断网时回落到内置公共台。
// - 播放：复用宿主唯一 <audio>，写 state.stream + 一集伪 current（kind:'radio'），
//   这样底栏、药丸、迷你窗、媒体键不用改就跟着走；直播没有时长、不能跳，靠
//   body.live-stream 把进度条和上一集/下一集收起。
// - 页面：自己渲染进 #page-radio（骨架里有容器），路由表只加一个名字，
//   不在 07 里加分支，避免模块间再长一条耦合。
// - 收藏/历史/自建电台只落本机，没有账号也没有云同步。
import { $, audio, host, setState, state, tauriHost } from './00-runtime.js';
import { MYTK } from './00-kernel.js';
import { showToast } from './01-theme-reader-shell.js';
import { app, navigate, readJSON, syncDockSleep, writeJSON } from './05-transport-transcript-nav.js';
import { registerLayer } from './00-layers.js';
import { cap } from './18-platform.js';

const { esc, fmt } = MYTK;

const RADIO_PREFS_KEY = 'myt-radio-prefs';
const RADIO_FAV_KEY = 'myt-radio-fav';
const RADIO_HIST_KEY = 'myt-radio-history';
const RADIO_MINE_KEY = 'myt-radio-mine';
const RADIO_CACHE_KEY = 'myt-radio-cache';
const RADIO_CACHE_TTL = 6 * 3600 * 1000;
const RADIO_PAGE_SIZE = 60;
const RADIO_MIRRORS = ['https://de1.api.radio-browser.info', 'https://de2.api.radio-browser.info'];

// 目录拿不到时的兜底台：都是公开的直播地址，只求「页面不是空的」。
const RADIO_FALLBACK = [
  { name: 'BBC World Service', url: 'https://stream.live.vc.bbcmedia.co.uk/bbc_world_service', country: '英国', code: 'GB', lang: 'english', tags: ['news', 'talk'], bitrate: 96, codec: 'MP3' },
  { name: 'NPR News', url: 'https://npr-ice.streamguys1.com/live.mp3', country: '美国', code: 'US', lang: 'english', tags: ['news'], bitrate: 128, codec: 'MP3' },
  { name: 'Jazz24', url: 'https://live.wostreaming.net/direct/ppm-jazz24mp3-ibc1', country: '美国', code: 'US', lang: 'english', tags: ['jazz'], bitrate: 128, codec: 'MP3' },
  { name: 'Deutschlandfunk', url: 'https://st01.sslstream.dlf.de/dlf/01/128/mp3/stream.mp3', country: '德国', code: 'DE', lang: 'german', tags: ['news', 'culture'], bitrate: 128, codec: 'MP3' },
  { name: 'RFI Monde', url: 'https://rfimonde64k.ice.infomaniak.ch/rfimonde-64.mp3', country: '法国', code: 'FR', lang: 'french', tags: ['news'], bitrate: 64, codec: 'MP3' },
  { name: 'KUSC Classical', url: 'https://playerservices.streamtheworld.com/api/livestream-redirect/KUSCMP128.mp3', country: '美国', code: 'US', lang: 'english', tags: ['classical'], bitrate: 128, codec: 'MP3' },
];

const RADIO_COUNTRIES = [
  ['CN', '中国'], ['HK', '香港'], ['TW', '台湾'], ['SG', '新加坡'], ['JP', '日本'], ['KR', '韩国'],
  ['US', '美国'], ['GB', '英国'], ['DE', '德国'], ['FR', '法国'], ['IT', '意大利'], ['ES', '西班牙'],
  ['NL', '荷兰'], ['SE', '瑞典'], ['RU', '俄罗斯'], ['IN', '印度'], ['AU', '澳大利亚'], ['CA', '加拿大'],
  ['BR', '巴西'], ['MX', '墨西哥'], ['AR', '阿根廷'], ['ZA', '南非'], ['TR', '土耳其'], ['TH', '泰国'],
];

const RADIO_LANGS = [
  ['chinese', '中文'], ['english', '英语'], ['japanese', '日语'], ['korean', '韩语'], ['spanish', '西班牙语'],
  ['french', '法语'], ['german', '德语'], ['russian', '俄语'], ['portuguese', '葡萄牙语'], ['italian', '意大利语'],
  ['hindi', '印地语'], ['arabic', '阿拉伯语'], ['turkish', '土耳其语'], ['thai', '泰语'],
];

const RADIO_TAGS = [
  ['news', '新闻'], ['talk', '谈话'], ['jazz', '爵士'], ['classical', '古典'], ['pop', '流行'],
  ['rock', '摇滚'], ['electronic', '电子'], ['dance', '舞曲'], ['hip hop', '嘻哈'], ['chillout', '轻音乐'],
  ['country', '乡村'], ['blues', '蓝调'], ['oldies', '怀旧'], ['sports', '体育'], ['culture', '文化'],
];

const RADIO_TABS = [
  ['top', '精选'], ['local', '本地'], ['genre', '分类'], ['fav', '收藏'], ['mine', '我的电台'],
];

const radioStore = {
  ready: false,
  bound: false,
  pageNode: null,
  tab: 'top',
  query: '',
  rows: [],
  loading: false,
  error: '',
  seq: 0,
  cache: new Map(),
  prev: null,
  tick: 0,
  watchdog: 0,
  sleepTimer: 0,
  sleepAt: 0,
  // 台上在播（ICY StreamTitle）：song 是文本，songAt 是上次拉取时间，songBusy 防重入。
  song: '',
  songFor: '',
  songAt: 0,
  songBusy: false,
  captions: false,
  captionZhPrev: null,
  // 字幕采集方式：'overlay' = 桌面系统内录 + 悬浮窗；'inline' = 流内解码 + 页面内字幕条。
  capsMode: '',
  capZh: '',
  capZhSent: '',
  capZhSeq: 0,
  capZhTimer: 0,
  capBound: false,
};

function radioPrefs() {
  const raw = readJSON(RADIO_PREFS_KEY, {});
  const source = raw && typeof raw === 'object' ? raw : {};
  return {
    tab: RADIO_TABS.some(([id]) => id === source.tab) ? source.tab : 'top',
    country: RADIO_COUNTRIES.some(([code]) => code === source.country) ? source.country : radioHomeCountry(),
    lang: RADIO_LANGS.some(([id]) => id === source.lang) ? source.lang : 'chinese',
    tag: RADIO_TAGS.some(([id]) => id === source.tag) ? source.tag : 'news',
    sort: source.sort === 'name' || source.sort === 'bitrate' ? source.sort : 'click',
  };
}

function radioSavePrefs(patch) {
  const next = { ...radioPrefs(), ...(patch || {}) };
  writeJSON(RADIO_PREFS_KEY, next);
  return next;
}

// 本地 = 系统语言猜的国家，猜不到就中国（用户最先要到的是中文台）。
function radioHomeCountry() {
  const tag = String(navigator.language || '').toLowerCase();
  if (tag.startsWith('zh-tw') || tag.startsWith('zh-hk')) return 'HK';
  if (tag.startsWith('zh')) return 'CN';
  const byLang = { ja: 'JP', ko: 'KR', de: 'DE', fr: 'FR', es: 'ES', ru: 'RU', it: 'IT', pt: 'BR' };
  const hit = byLang[tag.slice(0, 2)];
  return RADIO_COUNTRIES.some(([code]) => code === hit) ? hit : 'CN';
}

function radioFavs() {
  const list = readJSON(RADIO_FAV_KEY, []);
  return Array.isArray(list) ? list.filter(item => item && item.url) : [];
}

function radioIsFav(id) {
  return radioFavs().some(item => item.id === id);
}

function radioToggleFav(station) {
  if (!station) return false;
  const list = radioFavs();
  const index = list.findIndex(item => item.id === station.id);
  if (index >= 0) list.splice(index, 1);
  else list.unshift(radioTrimStation(station));
  writeJSON(RADIO_FAV_KEY, list.slice(0, 200));
  radioRender();
  return index < 0;
}

function radioMine() {
  const list = readJSON(RADIO_MINE_KEY, []);
  return Array.isArray(list) ? list.filter(item => item && item.url) : [];
}

function radioHistory() {
  const list = readJSON(RADIO_HIST_KEY, []);
  return Array.isArray(list) ? list.filter(item => item && item.url) : [];
}

function radioRemember(station) {
  const list = radioHistory().filter(item => item.id !== station.id);
  list.unshift({ ...radioTrimStation(station), at: Date.now() });
  writeJSON(RADIO_HIST_KEY, list.slice(0, 30));
}

function radioTrimStation(station) {
  return {
    id: String(station.id || station.url),
    name: String(station.name || '').slice(0, 120),
    url: String(station.url || ''),
    logo: String(station.logo || ''),
    country: String(station.country || '').slice(0, 40),
    code: String(station.code || '').slice(0, 4),
    lang: String(station.lang || '').slice(0, 30),
    tags: Array.isArray(station.tags) ? station.tags.slice(0, 4) : [],
    bitrate: Number(station.bitrate) || 0,
    codec: String(station.codec || '').slice(0, 12),
  };
}

function radioNormalize(raw) {
  if (!raw) return null;
  const url = String(raw.url_resolved || raw.url || '').trim();
  if (!/^https?:\/\//i.test(url)) return null;
  const favicon = String(raw.favicon || '').trim();
  const name = String(raw.name || '').replace(/\s+/g, ' ').trim();
  const tags = String(raw.tags || '')
    .split(',')
    .map(tag => tag.trim())
    .filter(tag => tag && tag.length <= 24);
  return radioTrimStation({
    id: raw.stationuuid || url,
    name: name || '未命名电台',
    url,
    logo: /^https?:\/\//i.test(favicon) ? favicon : '',
    country: raw.country || '',
    code: raw.countrycode || '',
    lang: String(raw.language || '').split(',')[0] || '',
    tags,
    bitrate: Number(raw.bitrate) || 0,
    codec: raw.codec || '',
  });
}

function radioDedupe(list) {
  const seen = new Set();
  const out = [];
  (list || []).forEach(item => {
    if (!item || !item.url) return;
    const key = item.url.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    if (seen.has(key)) return;
    seen.add(key);
    out.push(item);
  });
  return out;
}

function radioQueryParams(prefs) {
  const base = {
    limit: String(RADIO_PAGE_SIZE),
    hidebroken: 'true',
    order: prefs.sort === 'name' ? 'name' : prefs.sort === 'bitrate' ? 'bitrate' : 'clickcount',
    reverse: prefs.sort === 'name' ? 'false' : 'true',
  };
  if (radioStore.query) return { ...base, name: radioStore.query };
  if (radioStore.tab === 'local') return { ...base, countrycode: prefs.country };
  if (radioStore.tab === 'genre') return { ...base, tag: prefs.tag, language: prefs.lang };
  return base;
}

function radioCacheGet(key) {
  const hit = radioStore.cache.get(key);
  if (hit && Date.now() - hit.at < RADIO_CACHE_TTL) return hit.rows;
  const stored = readJSON(RADIO_CACHE_KEY, {});
  const rec = stored && stored[key];
  if (rec && Array.isArray(rec.rows) && Date.now() - Number(rec.at || 0) < RADIO_CACHE_TTL) {
    radioStore.cache.set(key, { at: Number(rec.at) || 0, rows: rec.rows });
    return rec.rows;
  }
  return null;
}

function radioCachePut(key, rows) {
  const at = Date.now();
  radioStore.cache.set(key, { at, rows });
  if (radioStore.cache.size > 24) radioStore.cache.delete(radioStore.cache.keys().next().value);
  const stored = readJSON(RADIO_CACHE_KEY, {});
  const next = stored && typeof stored === 'object' ? stored : {};
  next[key] = { at, rows };
  const keys = Object.keys(next).sort((a, b) => Number(next[b].at || 0) - Number(next[a].at || 0));
  keys.slice(12).forEach(old => delete next[old]);
  writeJSON(RADIO_CACHE_KEY, next);
}

async function radioFetchJson(path, params) {
  const query = new URLSearchParams(params).toString();
  let lastErr = null;
  for (const base of RADIO_MIRRORS) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 9000);
    try {
      const res = await fetch(base + path + '?' + query, { signal: ctrl.signal, headers: { Accept: 'application/json' } });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      clearTimeout(timer);
      return Array.isArray(data) ? data : [];
    } catch (err) {
      clearTimeout(timer);
      lastErr = err;
    }
  }
  throw lastErr || new Error('目录不可用');
}

async function radioLoad(force) {
  const prefs = radioPrefs();
  if (radioStore.tab === 'fav') {
    radioStore.rows = radioFavs();
    radioStore.error = '';
    radioRender();
    return;
  }
  if (radioStore.tab === 'mine') {
    radioStore.rows = [...radioMine(), ...radioHistory().filter(item => !radioMine().some(mine => mine.id === item.id))];
    radioStore.error = '';
    radioRender();
    return;
  }
  const key = JSON.stringify(radioQueryParams(prefs));
  const cached = force ? null : radioCacheGet(key);
  if (cached && cached.length) {
    radioStore.rows = cached;
    radioStore.error = '';
    radioRender();
    return;
  }
  const seq = ++radioStore.seq;
  radioStore.loading = true;
  radioStore.error = '';
  radioRender();
  try {
    const raw = await radioFetchJson('/json/stations/search', radioQueryParams(prefs));
    if (seq !== radioStore.seq) return;
    const rows = radioDedupe(raw.map(radioNormalize)).slice(0, RADIO_PAGE_SIZE);
    radioStore.loading = false;
    if (!rows.length) {
      radioStore.rows = RADIO_FALLBACK.map(radioNormalize).filter(Boolean);
      radioStore.error = '这一组没有搜索结果，先放几个公共台。';
    } else {
      radioStore.rows = rows;
      radioCachePut(key, rows);
    }
  } catch (err) {
    if (seq !== radioStore.seq) return;
    radioStore.loading = false;
    radioStore.rows = RADIO_FALLBACK.map(radioNormalize).filter(Boolean);
    radioStore.error = '目录暂时连不上，先放内置公共台：' + (err && err.message ? err.message : '网络错误');
  }
  radioRender();
}

function radioLogoHTML(station) {
  const initial = esc((station.name || '?').trim().slice(0, 1).toUpperCase());
  const img = station.logo
    ? '<img src="' + esc(station.logo) + '" alt="" loading="lazy" referrerpolicy="no-referrer">'
    : '';
  return '<span class="rs-logo" data-initial="' + initial + '">' + img + '</span>';
}

function radioMetaText(station) {
  const bits = [];
  if (station.country || station.code) bits.push(station.country || station.code);
  if (station.bitrate) bits.push(station.bitrate + ' kbps');
  if (station.codec) bits.push(String(station.codec).toUpperCase());
  return bits.join(' · ');
}

function radioCardHTML(station) {
  const playing = state.stream && state.stream.id === station.id;
  const fav = radioIsFav(station.id) ? ' on' : '';
  return '<article class="rs-card' + (playing ? ' playing' : '') + '" data-radio-card="' + esc(station.id) + '">'
    + '<button class="rs-main" type="button" data-radio-play="' + esc(station.id) + '" aria-label="播放 ' + esc(station.name) + '">'
    + radioLogoHTML(station)
    + '<span class="rs-text"><span class="rs-name">' + esc(station.name) + '</span>'
    + '<span class="rs-meta">' + esc(radioMetaText(station) || '直播') + '</span></span>'
    + '<span class="rs-live" aria-hidden="true"><i></i><i></i><i></i></span>'
    + '</button>'
    + '<button class="rs-fav' + fav + '" type="button" data-radio-fav="' + esc(station.id) + '" aria-label="收藏 ' + esc(station.name) + '">★</button>'
    + (/^mine:/.test(String(station.id))
      ? '<button class="rs-del" type="button" data-radio-remove="' + esc(station.id) + '" aria-label="从我的电台删除 ' + esc(station.name) + '">×</button>'
      : '')
    + '</article>';
}

function radioTabHTML() {
  return RADIO_TABS.map(([id, label]) => '<button class="chip' + (radioStore.tab === id ? ' on' : '') + '" type="button" role="tab" aria-selected="' + (radioStore.tab === id) + '" data-radio-tab="' + id + '">' + label + '</button>').join('');
}

function radioSelectHTML(id, label, items, value) {
  return '<label class="rs-field"><span>' + label + '</span><select id="' + id + '" aria-label="' + label + '">'
    + items.map(([key, text]) => '<option value="' + esc(key) + '"' + (key === value ? ' selected' : '') + '>' + esc(text) + '</option>').join('')
    + '</select></label>';
}

function radioRender() {
  const grid = $('radioGrid');
  if (!grid) return;
  const prefs = radioPrefs();
  const tabs = $('radioTabs');
  if (tabs) tabs.innerHTML = radioTabHTML();
  const filter = $('radioFilter');
  if (filter) {
    const showFilter = radioStore.tab === 'local' || radioStore.tab === 'genre' || (radioStore.tab === 'top' && radioStore.query);
    filter.hidden = !showFilter;
    if (showFilter) {
      filter.innerHTML = radioSelectHTML('radioCountry', '国家', RADIO_COUNTRIES, prefs.country)
        + (radioStore.tab === 'genre' ? radioSelectHTML('radioLang', '语言', RADIO_LANGS, prefs.lang) : '')
        + (radioStore.tab === 'genre' ? radioSelectHTML('radioTag', '流派', RADIO_TAGS, prefs.tag) : '')
        + radioSelectHTML('radioSort', '排序', [['click', '按热度'], ['name', '按名称'], ['bitrate', '按码率']], prefs.sort);
    }
  }
  const mine = $('radioMineForm');
  if (mine) mine.hidden = radioStore.tab !== 'mine';
  if (!mine || !mine.hidden) radioSyncMineCount();

  if (radioStore.loading) {
    grid.innerHTML = '<div class="rs-skeleton">'
      + Array.from({ length: 8 }, () => '<span class="rs-skel-card"></span>').join('')
      + '</div>';
  } else if (!radioStore.rows.length) {
    grid.innerHTML = '<div class="empty">还没有可播的电台。换个筛选，或到「我的电台」里贴一个直播地址。'
      + (radioStore.error ? '<div style="margin-top:10px"><button class="btn" type="button" data-radio-retry>重试</button></div>' : '')
      + '</div>';
  } else {
    grid.innerHTML = radioStore.rows.map(radioCardHTML).join('');
    grid.querySelectorAll('img').forEach(img => img.addEventListener('error', () => img.remove(), { once: true }));
  }
  const status = $('radioStatus');
  if (status) {
    status.textContent = radioStore.error
      || (radioStore.tab === 'mine' ? '自建电台只存本机；下面是最近播放的台。' : '')
      || (radioStore.tab === 'fav' ? (radioStore.rows.length ? '' : '还没收藏电台，卡片右上角那颗星就是。') : '');
  }
  radioRenderNow();
}

// 直播条第二行：连接中 / 正在直播 / 已暂停，后面跟上地区和码率。
function radioNowMeta(stream) {  const bits = [];
  if (audio.readyState === 0) bits.push('连接中…');
  else if (audio.paused) bits.push('已暂停');
  else bits.push('正在直播');
  if (stream.country) bits.push(esc(stream.country));
  if (stream.bitrate) bits.push(stream.bitrate + ' kbps');
  return bits.join(' · ');
}

// 字幕采集方式：桌面有系统内录 + 悬浮窗；安卓/网页没有内录，走 Rust 侧「流内解码」，
    // 字幕直接画在电台页里（安卓没有悬浮窗可开）。
function radioCapsMode() {
  if (cap('systemAudioCapture') && cap('floatingCaptions')) return 'overlay';
  if (cap('nativeAsr')) return 'inline';
  return '';
}

function radioRenderNow() {
  const bar = $('radioNow');
  if (!bar) return;
  const stream = state.stream;
  if (!stream) {
    bar.hidden = true;
    bar.innerHTML = '';
    return;
  }
  const station = { id: stream.id, name: stream.name, logo: stream.logo, country: stream.country, bitrate: stream.bitrate, codec: stream.codec };
  bar.hidden = false;
  bar.innerHTML = radioLogoHTML(station)
    + '<span class="rn-text"><span class="rn-name">' + esc(stream.name) + '</span>'
    + '<span class="rn-meta">' + radioNowMeta(stream) + '</span>'
    + '<span class="rn-song"' + (radioStore.song ? '' : ' hidden') + '>' + esc(radioStore.song ? '在播：' + radioStore.song : '') + '</span></span>'
    + '<button class="rn-btn" type="button" data-radio-toggle aria-label="暂停或继续">' + (audio.paused ? '继续' : '暂停') + '</button>'
    + '<button class="rn-btn" type="button" data-radio-fav="' + esc(stream.id) + '" aria-label="收藏">' + (radioIsFav(stream.id) ? '已收藏' : '收藏') + '</button>'
    + '<button class="rn-btn" type="button" data-radio-sleep aria-label="睡眠定时">' + (radioStore.sleepAt ? '定时中' : '定时') + '</button>'
    + (radioCapsMode()
      ? '<button class="rn-btn' + (radioStore.captions ? ' on' : '') + '" type="button" data-radio-captions aria-pressed="' + (radioStore.captions ? 'true' : 'false') + '" aria-label="实时字幕翻译">' + (radioStore.captions ? '字幕中' : '字幕') + '</button>'
      : '')
    + '<button class="rn-btn ghost" type="button" data-radio-stop aria-label="停止电台">停止</button>';
  const img = bar.querySelector('img');
  if (img) img.addEventListener('error', () => img.remove(), { once: true });
}

// 台上在播：把 ICY 的 StreamTitle 画进直播条第三行，顺带写进系统媒体面板。
// 拿不到（没有 ICY、跨域、台不说话）就整行收掉，不影响播放。
function radioPaintSong(text) {
  const bar = $('radioNow');
  const el = bar && !bar.hidden ? bar.querySelector('.rn-song') : null;
  if (!el) return;
  const next = text ? '在播：' + text : '';
  el.hidden = !next;
  if (el.textContent !== next) el.textContent = next;
}

function radioSyncMediaSession(title) {
  try {
    const s = state.stream;
    if (!s || !window.navigator || !navigator.mediaSession || typeof window.MediaMetadata !== 'function') return;
    navigator.mediaSession.metadata = new window.MediaMetadata({
      title: title || s.name,
      artist: title ? s.name : '电台 · 直播',
      album: title ? '电台 · 直播' : (s.country || ''),
    });
  } catch (e) {}
}

function radioPollSong(force) {
  const stream = state.stream;
  if (!stream || radioStore.songBusy) return;
  if (!force && audio.paused) return;
  if (!force && Date.now() - Number(radioStore.songAt || 0) < 25000) return;
  const h = host();
  if (!h || typeof h.radioIcy !== 'function') return;
  const id = stream.id;
  radioStore.songBusy = true;
  radioStore.songAt = Date.now();
  let task = null;
  try { task = h.radioIcy(stream.url); } catch (e) { task = null; }
  if (!task || typeof task.then !== 'function') { radioStore.songBusy = false; return; }
  Promise.resolve(task).then(res => {
    if (!state.stream || state.stream.id !== id) return;
    const title = res && res.ok && res.title ? String(res.title).trim().slice(0, 160) : '';
    radioStore.song = title;
    radioStore.songFor = id;
    radioPaintSong(title);
    if (title) radioSyncMediaSession(title);
  }).catch(() => {}).finally(() => { radioStore.songBusy = false; });
}

function radioPaintDock() {  const stream = state.stream;
  if (!stream) return;
  const title = $('epTitle');
  if (title) title.textContent = stream.name;
  const num = $('epNum');
  if (num) num.textContent = 'RADIO · LIVE';
  const meta = $('epMeta');
  if (meta) {
    const bits = [];
    if (stream.country) bits.push(stream.country);
    if (stream.bitrate) bits.push(stream.bitrate + ' kbps');
    if (stream.codec) bits.push(String(stream.codec).toUpperCase());
    meta.textContent = bits.join(' · ') || '直播';
  }
  const cover = $('cover');
  if (cover) {
    if (stream.logo) {
      cover.src = stream.logo;
      cover.hidden = false;
    } else {
      cover.removeAttribute('src');
      cover.hidden = true;
    }
  }
  const live = $('liveTag');
  if (live) live.hidden = false;
  radioTickTimes();
}

// 直播没有总时长：底栏左边走已收听时间，右边挂 LIVE 徽标（骨架里的 #liveTag）。
function radioTickTimes() {
  if (!state.stream) return;
  const now = $('now');
  const total = $('total');
  const elapsed = Math.max(0, Math.floor((Date.now() - Number(state.stream.startedAt || Date.now())) / 1000));
  if (now) now.textContent = fmt(elapsed);
  // 总时长位在这个态里被 #liveTag 顶替，文本留着给读屏用。
  if (total) total.textContent = 'LIVE';
}

function radioStartTick() {
  if (radioStore.tick) return;
  radioStore.tick = setInterval(() => {
    if (!state.stream) { radioStopTick(); return; }
    // 兜底：current 已经不是这条直播（选单集 / 播本地文件，且没触发 loadstart），
    // 一秒内把直播态摘掉，别让底栏一直挂着 LIVE。
    if (state.current && state.current.kind !== 'radio') { radioDetach(); return; }
    radioTickTimes();
    // 直播条的状态文案跟着缓冲状态走：点下去先「连接中…」，出声了才是「正在直播」。
    const bar = $('radioNow');
    const meta = bar && !bar.hidden ? bar.querySelector('.rn-meta') : null;
    if (meta) {
      const next = radioNowMeta(state.stream);
      if (meta.textContent !== next) meta.textContent = next;
    }
    // 窄窗底栏那句也一起走：连接中 → 直播中 · LIVE → 直播已暂停。
    const mt = $('miniTime');
    if (mt) {
      const next = audio.readyState === 0 ? '连接中…' : (audio.paused ? '直播已暂停' : '直播中 · LIVE');
      if (mt.textContent !== next) mt.textContent = next;
    }
    radioPollSong();
    if (radioStore.sleepAt && Date.now() >= radioStore.sleepAt) {
      radioStore.sleepAt = 0;
      app.sleepUntil = 0;
      syncDockSleep();
      if (!audio.paused) audio.pause();
      showToast('睡眠定时到了，已暂停。');
      radioRenderNow();
    }
  }, 1000);
}

function radioStopTick() {
  if (!radioStore.tick) return;
  clearInterval(radioStore.tick);
  radioStore.tick = 0;
}

function radioById(id) {
  return radioStore.rows.find(item => item.id === id)
    || radioFavs().find(item => item.id === id)
    || radioMine().find(item => item.id === id)
    || radioHistory().find(item => item.id === id)
    || null;
}

function radioPlay(station) {
  if (!station || !station.url) return;
  if (state.stream && state.stream.id === station.id) {
    if (audio.paused) audio.play().catch(() => {});
    else audio.pause();
    return;
  }
  if (!radioStore.prev) {
    radioStore.prev = {
      current: state.current,
      show: state.show,
      audioKey: state.audioKey,
      src: audio.getAttribute('src') || '',
      ep: audio.dataset.ep || '',
      title: $('epTitle') ? $('epTitle').textContent : '',
      num: $('epNum') ? $('epNum').textContent : '',
      meta: $('epMeta') ? $('epMeta').textContent : '',
      cover: $('cover') && !$('cover').hidden ? $('cover').getAttribute('src') || '' : '',
    };
  }
  // 伪 current：底栏/迷你窗/媒体键都认这一份数据，但 kind 标成 radio，
  // 进度、已播标记、跳广告这些按单集写的逻辑都不该碰它。
  const pseudo = { id: 'radio:' + station.id, kind: 'radio', title: station.name, img: station.logo || '', date: '', duration: 0, url: station.url, show: station.country || '' };
  setState('current', pseudo);
  setState('show', { slug: 'radio', name: '电台 · 直播', feed: '' });
  setState('stream', {
    id: station.id,
    name: station.name,
    logo: station.logo || '',
    country: station.country || '',
    bitrate: station.bitrate || 0,
    codec: station.codec || '',
    url: station.url,
    startedAt: Date.now(),
  });
  setState('audioKey', '');
  setState('audioToken', (Number(state.audioToken) || 0) + 1);
  setState('audioRetried', 0);
  setState('cues', []);
  setState('nodes', []);
  setState('activeCue', -1);
  setState('skipPlan', null);
  setState('adRanges', []);
  setState('aiAdRanges', []);
  setState('regexAdRanges', []);
  setState('chapters', []);
  setState('introSkipped', false);
  audio.pause();
  audio.dataset.ep = pseudo.id;
  audio.src = station.url;
  try { audio.load(); } catch (e) {}
  radioStore.song = '';
  radioStore.songFor = '';
  radioStore.songAt = 0;
  audio.play().catch((e) => {
    // AbortError 是我们自己换源/停止弄出来的，不算站坏了。
    if (e && e.name === 'AbortError') return;
    if (!state.stream || state.stream.id !== station.id) return;
    showToast('这个台连不上，换一个试试。', 5000);
  });
  document.body.classList.add('live-stream');
  radioRemember(station);
  radioPaintDock();
  radioStartTick();
  radioArmWatchdog();
  radioRender();
}

// 点了台却一直没声音（死链很多）：还在拉数据（networkState=2）就再等一轮，
// 总共约 30 秒仍然 0 码率才收场；别让底栏一直挂着 LIVE，也别把慢台误杀。
function radioArmWatchdog(round = 1) {
  clearTimeout(radioStore.watchdog);
  radioStore.watchdog = setTimeout(() => {
    if (!state.stream || audio.paused) return;
    if (audio.readyState === 0 && !(audio.currentTime > 0)) {
      if (audio.networkState === 2 && round < 2) { radioArmWatchdog(round + 1); return; }
      showToast('这个台暂时没声音，换一个试试。', 5000);
      radioStop();
    }
  }, 15000);
}

// 电台被别的播放行为顶掉（选了单集、点了本地文件）：只把直播态摘掉，底栏交给新的那一集。
function radioDetach() {
  if (!state.stream) return;
  clearTimeout(radioStore.watchdog);
  radioStore.prev = null;
  setState('stream', null);
  document.body.classList.remove('live-stream');
  const live = $('liveTag');
  if (live) live.hidden = true;
  radioStopTick();
  if (radioStore.captions) radioCaptionsToggle();
  if (radioStore.sleepAt) {
    radioStore.sleepAt = 0;
    app.sleepUntil = 0;
    syncDockSleep();
  }
  radioRenderNow();
}

function radioStop() {
  if (!state.stream) return;
  clearTimeout(radioStore.watchdog);
  const prev = radioStore.prev;
  radioStore.prev = null;
  setState('stream', null);
  document.body.classList.remove('live-stream');
  const live = $('liveTag'); if (live) live.hidden = true;
  audio.pause();
  audio.removeAttribute('src');
  audio.dataset.ep = '';
  radioStopTick();
  if (radioStore.captions) radioCaptionsToggle();
  if (radioStore.sleepAt) {
    radioStore.sleepAt = 0;
    app.sleepUntil = 0;
    syncDockSleep();
  }
  if (prev && prev.src) {
    // 进来之前在听单集：把底栏还原回去，别让「停止」把用户手里那集也弄丢。
    setState('current', prev.current || null);
    setState('show', prev.show || null);
    setState('audioKey', prev.audioKey || '');
    audio.dataset.ep = prev.ep || '';
    audio.src = prev.src;
    const title = $('epTitle'); if (title) title.textContent = prev.title || '';
    const num = $('epNum'); if (num) num.textContent = prev.num || 'EPISODE —';
    const meta = $('epMeta'); if (meta) meta.textContent = prev.meta || '';
    const cover = $('cover');
    if (cover) {
      if (prev.cover) { cover.src = prev.cover; cover.hidden = false; }
      else { cover.removeAttribute('src'); cover.hidden = true; }
    }
    const now = $('now'); if (now) now.textContent = '00:00';
    const totalDirty = $('total'); if (totalDirty) totalDirty.textContent = '00:00';
  } else {
    setState('current', null);
    setState('show', null);
    const title = $('epTitle'); if (title) title.textContent = '从剧集列表选一集';
    const num = $('epNum'); if (num) num.textContent = 'EPISODE —';
    const meta = $('epMeta'); if (meta) meta.textContent = '';
    const cover = $('cover'); if (cover) { cover.removeAttribute('src'); cover.hidden = true; }
    const now = $('now'); if (now) now.textContent = '00:00';
    const total = $('total'); if (total) total.textContent = '00:00';
  }
  radioRender();
}

function radioSleep(minutes) {
  if (!minutes) {
    radioStore.sleepAt = 0;
    app.sleepUntil = 0;
    syncDockSleep();
    showToast('已关闭睡眠定时。');
    radioRenderNow();
    return;
  }
  radioStore.sleepAt = Date.now() + Number(minutes) * 60000;
  app.sleepUntil = radioStore.sleepAt;
  syncDockSleep();
  showToast('已设 ' + minutes + ' 分钟睡眠定时。');
  radioRenderNow();
}

function radioCaptionsToggle() {
  const h = host();
  if (!h) return;
  if (radioStore.captions) {
    radioStore.captions = false;
    radioRenderNow();
    if (radioStore.capsMode === 'inline') {
      radioInlineHide();
      const stop = typeof h.radioCaptionsStop === 'function' ? h.radioCaptionsStop() : null;
      Promise.resolve(stop).catch(() => {});
      radioStore.capsMode = '';
      return;
    }
    // 先还原用户原来的翻译开关再关窗：apply_caption_ui 只更新已存在的窗口，
    // 不会把刚关掉的字幕窗又弹回来。
    const back = typeof h.captionsZhState === 'function' && radioStore.captionZhPrev !== null
      ? h.captionsSetZh(radioStore.captionZhPrev) : null;
    radioStore.captionZhPrev = null;
    Promise.resolve(back).catch(() => {}).then(() => h.captionsStop()).catch(() => {});
    return;
  }
  const mode = radioCapsMode();
  if (!mode) return;
  radioStore.captions = true;
  radioStore.capsMode = mode;
  radioRenderNow();
  if (mode === 'inline') {
    const stream = state.stream;
    if (!stream || !stream.url) {
      radioStore.captions = false;
      radioStore.capsMode = '';
      radioRenderNow();
      return;
    }
    radioInlineShow();
    Promise.resolve(h.radioCaptionsStart ? h.radioCaptionsStart(stream.url) : null)
      .catch(err => {
        radioStore.captions = false;
        radioStore.capsMode = '';
        radioInlineHide();
        radioRenderNow();
        showToast('打开字幕失败：' + ((err && err.message) || err || '未知错误'), 'warn');
      });
    return;
  }
  // 电台字幕默认要「英文原文 + 中文译文」：先记下用户原来的 zh 开关，
  // 再把它打开。任何一步失败都不该挡住字幕本身，所以这里只吞错误。
  Promise.resolve(typeof h.captionsZhState === 'function' ? h.captionsZhState() : null)
    .then(prev => { radioStore.captionZhPrev = typeof prev === 'boolean' ? prev : null; })
    .catch(() => { radioStore.captionZhPrev = null; })
    .then(() => (typeof h.captionsSetZh === 'function' ? h.captionsSetZh(true) : null))
    .catch(() => {})
    .then(() => h.captionsStart())
    .then(() => showToast('字幕窗已打开：台里的声音会实时转写并翻译。'))
    .catch(err => {
      radioStore.captions = false;
      radioStore.captionZhPrev = null;
      radioRenderNow();
      showToast('打开字幕失败：' + ((err && err.message) || err || '未知错误'), 'warn');
    });
}

// —— 页面内字幕条（安卓）：没有悬浮窗，就把原文/译文贴在直播条下面 ——
function radioInlineEnsure() {
  let strip = $('radioCaption');
  if (strip) return strip;
  const bar = $('radioNow');
  if (!bar || !bar.parentNode) return null;
  strip = document.createElement('div');
  strip.id = 'radioCaption';
  strip.className = 'rc-strip';
  strip.hidden = true;
  strip.innerHTML = '<div class="rc-body"><div class="rc-en"></div><div class="rc-zh"></div></div>'
    + '<button class="rc-x" type="button" aria-label="关闭字幕">×</button>';
  strip.querySelector('.rc-x').onclick = () => { if (radioStore.captions) radioCaptionsToggle(); };
  bar.parentNode.insertBefore(strip, bar.nextSibling);
  const t = tauriHost();
  if (radioStore.capBound || !t || !t.event || typeof t.event.listen !== 'function') return strip;
  radioStore.capBound = true;
  t.event.listen('myt://caption', ev => {
    if (radioStore.capsMode !== 'inline') return;
    radioInlinePaint(ev && ev.payload ? ev.payload : {});
  });
  return strip;
}

function radioInlineShow() {
  const strip = radioInlineEnsure();
  if (!strip) return;
  strip.hidden = false;
  radioInlinePaint({ text: '', listening: true, silent: false, active: true, error: '' });
  // 底栏是浮层，字幕条正好插在它下面会被吃掉半行；开字幕时先把它带到视野里。
  try { strip.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (err) { strip.scrollIntoView(); }
}

function radioInlineHide() {
  const strip = $('radioCaption');
  if (strip) {
    strip.hidden = true;
    radioStore.capZh = '';
    radioStore.capZhSent = '';
    clearTimeout(radioStore.capZhTimer);
  }
}

function radioInlinePaint(payload) {
  const strip = $('radioCaption');
  if (!strip || strip.hidden) return;
  const en = strip.querySelector('.rc-en');
  const zh = strip.querySelector('.rc-zh');
  if (!en || !zh) return;
  if (payload.error) {
    en.textContent = String(payload.error);
    en.classList.add('err');
    zh.textContent = '';
    return;
  }
  en.classList.remove('err');
  const text = String(payload.text || '');
  const hint = payload.listening ? '正在听…' : (payload.silent ? '这半句没人说话' : '');
  // 只显示最后一句：手机屏窄，逐字稿是整段累积的，全画出来会堆成一坨。
  // 这和送去翻译的是同一句，原文与译文才对得上。
  const shown = text ? radioLastSentence(text) : '';
  en.textContent = shown || hint;
  en.classList.toggle('dim', !shown);
  if (shown) radioInlineTranslate(shown);
}

// 译文只翻最后一句，节流 900ms；失败就留空，不挡原文。
// 直播里句子换得比翻译回得快：按请求序号落「最新一次」结果，
// 否则结果老是配不上当时的句子被丢掉，中文就永远半透明。
function radioTrConfig() {
  // 「设置 → 翻译」存在 myt-translate，选过引擎就跟着走，没选交给 Rust 兜底。
  const raw = readJSON('myt-translate', null);
  if (!raw || typeof raw !== 'object' || !String(raw.engine || '').trim()) return null;
  return {
    engine: String(raw.engine),
    target: String(raw.target || 'zh-CN'),
    endpoint: String(raw.endpoint || ''),
    key: String(raw.key || ''),
    region: String(raw.region || ''),
    model: String(raw.model || ''),
  };
}

function radioInlineTranslate(text) {
  const t = tauriHost();
  if (!t || !t.core || typeof t.core.invoke !== 'function') return;
  const sentence = radioLastSentence(text);
  if (sentence.length < 6 || sentence === radioStore.capZhSent) return;
  clearTimeout(radioStore.capZhTimer);
  radioStore.capZhTimer = setTimeout(() => {
    radioStore.capZhSent = sentence;
    const seq = ++radioStore.capZhSeq;
    // 新一句还没翻回来时，旧译文压暗，免得和新原文错位。
    const stale = $('radioCaption') && $('radioCaption').querySelector('.rc-zh');
    if (stale) stale.classList.add('dim');
    Promise.resolve(t.core.invoke('captions_translate', { text: sentence, config: radioTrConfig() })).then(z => {
      if (seq !== radioStore.capZhSeq || radioStore.capsMode !== 'inline') return;
      const zh = $('radioCaption') && $('radioCaption').querySelector('.rc-zh');
      if (!zh) return;
      if (z) zh.textContent = z;
      zh.classList.remove('dim');
    }).catch(err => {
      if (seq !== radioStore.capZhSeq) return;
      const zh = $('radioCaption') && $('radioCaption').querySelector('.rc-zh');
      if (!zh) return;
      const msg = String((err && err.message) || err || '');
      zh.textContent = /额度/.test(msg) ? '翻译额度用完了，去设置里换个引擎' : '译文暂不可用';
      zh.classList.remove('dim');
    });
  }, 900);
}

function radioLastSentence(s) {
  const parts = String(s || '').split(/(?<=[.!?])\s+/).filter(Boolean);
  const last = parts.slice(-1)[0] || '';
  if (last.length >= 100) return last.split(/\s+/).slice(-14).join(' ');
  return last;
}

function radioAddMine(name, url) {
  const clean = String(url || '').trim();
  if (!/^https?:\/\//i.test(clean)) {
    showToast('直播地址要以 http:// 或 https:// 开头。');
    return false;
  }
  const list = radioMine();
  const dup = list.some(item => String(item.url || '').replace(/\/+$/, '') === clean.replace(/\/+$/, ''));
  if (dup) {
    showToast('这个台已经在我的电台里了。');
    return false;
  }
  list.unshift(radioTrimStation({ id: 'mine:' + clean, name: String(name || '').trim() || clean.replace(/^https?:\/\//i, ''), url: clean, country: '自建', code: '', tags: [] }));
  // 自建电台不限条数（Premium 那条「无限电台」），只去重、不截断。
  writeJSON(RADIO_MINE_KEY, list);
  radioStore.tab = 'mine';
  radioSavePrefs({ tab: 'mine' });
  radioLoad();
  return true;
}

// 自建电台导入导出：一个 JSON 数组，元素只要 name/url，别的字段能缺。
function radioExportMine() {
  const list = radioMine().map(item => ({ name: item.name, url: item.url }));
  if (!list.length) {
    showToast('还没有自建电台。');
    return;
  }
  try {
    const blob = new Blob([JSON.stringify(list, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'myt-radio-stations.json';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 0);
    showToast('已导出 ' + list.length + ' 个电台。');
  } catch (e) {
    showToast('导出失败：' + (e && e.message ? e.message : e));
  }
}

function radioImportMine(text) {
  let rows = [];
  try {
    const parsed = JSON.parse(String(text || ''));
    rows = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.stations) ? parsed.stations : []);
  } catch (e) {
    showToast('这不是有效的 JSON 文件。');
    return 0;
  }
  const list = radioMine();
  const have = new Set(list.map(item => String(item.url || '').replace(/\/+$/, '')));
  let added = 0;
  rows.forEach(row => {
    const url = String((row && (row.url || row.stream || row.src)) || '').trim();
    if (!/^https?:\/\//i.test(url)) return;
    const key = url.replace(/\/+$/, '');
    if (have.has(key)) return;
    have.add(key);
    list.push(radioTrimStation({ id: 'mine:' + url, name: String(row.name || row.title || '').trim() || url.replace(/^https?:\/\//i, ''), url, country: '自建', code: '', tags: [] }));
    added += 1;
  });
  if (added) writeJSON(RADIO_MINE_KEY, list);
  showToast(added ? '已导入 ' + added + ' 个电台。' : '没有新电台可导入（可能是重复的）。');
  if (added) radioLoad();
  return added;
}

function radioRemoveMine(id) {
  writeJSON(RADIO_MINE_KEY, radioMine().filter(item => item.id !== id));
  radioStore.rows = radioStore.rows.filter(item => item.id !== id);
  radioRender();
}

function radioOpen() {
  const page = $('page-radio');
  if (!page) return;
  radioBind();
  radioStore.tab = radioPrefs().tab;
  if (!radioStore.ready) {
    radioStore.ready = true;
    radioLoad();
    return;
  }
  radioRender();
}

function radioBind() {
  const page = $('page-radio');
  if (!page) return;
  // 页面节点可能被换主题整块换掉；全局监听只挂一次，页面监听跟着节点走。
  if (radioStore.pageNode !== page) {
    radioStore.pageNode = page;
    radioBindPage(page);
  }
  if (radioStore.bound) return;
  radioStore.bound = true;
  radioBindGlobal();
}

function radioBindPage(page) {
  page.addEventListener('click', event => {
    const tab = event.target.closest('[data-radio-tab]');
    if (tab) {
      radioStore.tab = tab.dataset.radioTab;
      radioStore.query = '';
      radioStore.error = '';
      radioStore.rows = [];
      radioSavePrefs({ tab: radioStore.tab });
      const input = $('radioQuery');
      if (input) input.value = '';
      radioLoad();
      return;
    }
    const play = event.target.closest('[data-radio-play]');
    if (play) {
      const station = radioById(play.dataset.radioPlay);
      if (station) radioPlay(station);
      return;
    }
    const fav = event.target.closest('[data-radio-fav]');
    if (fav) {
      const station = radioById(fav.dataset.radioFav);
      if (station) showToast(radioToggleFav(station) ? '已收藏。' : '已取消收藏。');
      return;
    }
    const remove = event.target.closest('[data-radio-remove]');
    if (remove) {
      radioRemoveMine(remove.dataset.radioRemove);
      return;
    }
    if (event.target.closest('[data-radio-toggle]')) {
      if (audio.paused) audio.play().catch(() => {});
      else {
        // 页面内字幕是「再拉一路流」解出来的，暂停时不停它就还在说——先收掉。
        if (radioStore.capsMode === 'inline' && radioStore.captions) radioCaptionsToggle();
        audio.pause();
      }
      return;
    }
    if (event.target.closest('[data-radio-stop]')) {
      radioStop();
      return;
    }
    if (event.target.closest('[data-radio-sleep]')) {
      radioSleep(radioStore.sleepAt ? 0 : 30);
      return;
    }
    if (event.target.closest('[data-radio-captions]')) {
      radioCaptionsToggle();
      return;
    }
    if (event.target.closest('[data-radio-retry]')) {
      radioLoad(true);
    }
  });

  page.addEventListener('change', event => {
    const select = event.target.closest('select');
    if (!select) return;
    if (select.id === 'radioCountry') radioSavePrefs({ country: select.value });
    else if (select.id === 'radioLang') radioSavePrefs({ lang: select.value });
    else if (select.id === 'radioTag') radioSavePrefs({ tag: select.value });
    else if (select.id === 'radioSort') radioSavePrefs({ sort: select.value });
    else return;
    radioLoad();
  });

  const search = $('radioQuery');
  if (search) {
    let timer = 0;
    search.addEventListener('input', () => {
      radioStore.query = search.value.trim();
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (radioStore.query && radioStore.tab !== 'top') {
          radioStore.tab = 'top';
          radioSavePrefs({ tab: 'top' });
        }
        radioLoad();
      }, 420);
    });
  }

  const add = $('radioMineAdd');
  if (add) {
    add.addEventListener('click', () => {
      const name = $('radioMineName');
      const url = $('radioMineUrl');
      if (radioAddMine(name ? name.value : '', url ? url.value : '')) {
        if (name) name.value = '';
        if (url) url.value = '';
        showToast('已加入我的电台。');
      }
    });
  }
  const exportBtn = $('radioMineExport');
  if (exportBtn) exportBtn.addEventListener('click', radioExportMine);
  const importBtn = $('radioMineImport');
  const importFile = $('radioMineFile');
  if (importBtn && importFile) {
    importBtn.addEventListener('click', () => importFile.click());
    importFile.addEventListener('change', () => {
      const file = importFile.files && importFile.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        radioImportMine(String(reader.result || ''));
        radioSyncMineCount();
        importFile.value = '';
      };
      reader.onerror = () => { showToast('读取文件失败。'); importFile.value = ''; };
      reader.readAsText(file);
    });
  }
  radioSyncMineCount();
}

function radioSyncMineCount() {
  const el = $('radioMineCount');
  if (!el) return;
  const n = radioMine().length;
  el.textContent = n ? '已存 ' + n + ' 个' : '还没有自建电台';
}

function radioBindGlobal() {
  // 直播时点底栏那一行不该跳字幕页：它没有字幕。
  const nowText = $('openDetailsText');
  if (nowText) {
    nowText.addEventListener('click', event => {
      if (!state.stream) return;
      event.preventDefault();
      event.stopPropagation();
      navigate('radio');
    }, true);
  }
  const cover = $('cover');
  if (cover) {
    cover.addEventListener('click', event => {
      if (!state.stream) return;
      event.preventDefault();
      event.stopPropagation();
      navigate('radio');
    }, true);
  }

  audio.addEventListener('play', () => { if (state.stream) { radioRenderNow(); radioStartTick(); } });
  audio.addEventListener('pause', () => { if (state.stream) radioRenderNow(); });
  audio.addEventListener('durationchange', () => { if (state.stream) radioTickTimes(); });
  audio.addEventListener('error', () => { if (state.stream) radioRenderNow(); });
  // 换了音源就不是这条直播了（选了单集 / 播本地文件 / 停止时还原）：把直播态摘掉。
  audio.addEventListener('loadstart', () => {
    if (!state.stream) return;
    // 还是这条直播（含断线重连）就留着；dataset.ep 已经不指向它了才算被顶掉。
    if (audio.dataset.ep === 'radio:' + state.stream.id) return;
    radioDetach();
  });

  window.addEventListener('hashchange', () => {
    if (radioRouteActive()) radioOpen();
  });
  if (radioRouteActive()) radioOpen();
}

function radioRouteActive() {
  return String(location.hash || '').replace(/^#\/?/, '').split(/[/?]/)[0] === 'radio';
}

function initRadio() {
  if (!$('page-radio')) return;
  radioBind();
  // 骨架是主题的：换主题会重拼整页，容器被换掉后要重新挂一次。
  document.addEventListener('myt:skeleton-applied', () => { radioStore.bound = true; radioBind(); });
}

registerLayer('20-radio', { initRadio, radioOpen, radioPlay, radioStop });

export { initRadio, radioOpen, radioPlay, radioStop };

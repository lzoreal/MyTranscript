
import { lazyFn, registerLayer } from './00-layers.js';
import { $ } from './00-runtime.js';

const esc = lazyFn('01-theme-reader-shell', 'esc');
const showToast = lazyFn('01-theme-reader-shell', 'showToast');
const setNavCollapsed = lazyFn('09-player-integration', 'setNavCollapsed');
const closeThemePop = lazyFn('10-desktop-bridge-tail', 'closeThemePop');
const whenIdle = lazyFn('05-transport-transcript-nav', 'whenIdle');

const readJSON = lazyFn('15-store', 'readJSON');
const writeJSON = lazyFn('15-store', 'writeJSON');

const CUSTOM_THEME_KEY = 'myt-theme-custom';


function packScopeMatches(scope, theme) {
  const s = scope || 'rail';
  if (s === 'all') return true;
  if (s === 'rail') return ['prototype', 'apple', 'spotify'].includes(theme);
  return s === theme;
}
function packScopeLabel(scope) {
  if (scope === 'all') return '全部档位';
  if (scope === 'rail') return '竖栏档';
  const label = { news: '报纸', plate: '影集', console: '播控台', prototype: '竖栏', apple: '竖栏', spotify: '竖栏' }[scope];
  return label || String(scope || '竖栏');
}

// 只在手机形态生效的主题包：桌面端既不显示卡片，也不接受切换。
function isMobileUI() {
  return document.documentElement.dataset.ui === 'mobile';
}
function isMobileOnlyPack(id) {
  const presets = readCustomTheme().presets;
  const preset = presets.find(item => item.id === id);
  if (preset) return !!preset.mobileOnly;
  const slug = String(id || '').replace(/^ct-pack-/, '');
  const defs = (typeof window !== 'undefined' && window.MYT_THEME_DEFAULTS) || [];
  return defs.some(item => item && item.slug === slug && item.mobileOnly);
}


function normalizeCustomTheme(raw) {
  const base = raw && typeof raw === 'object' ? raw : {};
  const presets = Array.isArray(base.presets) ? base.presets
    .filter(item => item && typeof item.id === 'string' && item.id.trim())
    .map(item => {
      const id = String(item.id);
      return {
        id,
        name: String(item.name || '自定义主题'),
        css: typeof item.css === 'string' ? item.css : '',
        html: typeof item.html === 'string' ? item.html : '',
        // 手机端专用的一层：留空就沿用主 CSS。手机版式是独立骨架，
        // 同一张卡在两边需要的规则往往不同，所以卡片自带第三格。
        cssMobile: typeof item.cssMobile === 'string' ? item.cssMobile : '',
        createdAt: Number(item.createdAt) || 0,
        
        builtin: !!item.builtin || id.startsWith('ct-pack-'),
        
        scope: String(item.scope || 'rail'),
        
        rev: String(item.rev || ''),
        // 只给手机形态用的主题：桌面端连卡片都不出现，避免误选后桌面没样式
        mobileOnly: !!item.mobileOnly,
        // 结构（骨架）：{ id, regions } 或预置变体 id；null 表示跟着 base
        skeleton: normalizePresetSkeleton(item.skeleton),
      };
    }) : [];
  const activeId = presets.some(item => item.id === base.activeId) ? String(base.activeId) : '';
  
  if (base.perTheme && typeof base.perTheme === 'object') {
    Object.entries(base.perTheme).forEach(([theme, value]) => {
      if (!value || typeof value !== 'object') return;
      const css = typeof value.css === 'string' ? value.css : '';
      const html = typeof value.html === 'string' ? value.html : '';
      if (!css.trim() && !html.trim()) return;
      const id = 'ct-draft-' + theme;
      if (presets.some(item => item.id === id)) return;
      presets.push({
        id,
        name: (packScopeLabel(theme) + '自写稿').slice(0, 24),
        css,
        html,
        createdAt: Number(base.updatedAt) || Date.now(),
        builtin: false,
        scope: String(theme),
      });
    });
  }
  
  return {
    css: typeof base.css === 'string' ? base.css : '',
    html: typeof base.html === 'string' ? base.html : '',
    enabled: !!base.enabled,
    updatedAt: Number(base.updatedAt) || 0,
    presets,
    activeId,
  };
}


function activePackForTheme(cfg, theme) {
  const id = String(theme || '');
  if (!id) return null;
  return cfg.presets.find(item => item.id === id) || null;
}

const SKELETON_OF = {
  prototype: 'rail', apple: 'rail', spotify: 'rail',
  console: 'strip', news: 'print', plate: 'grid',
  rail: 'rail', strip: 'strip', print: 'print', grid: 'grid',
};
// 主题可以整块换骨架（docs/adr/0011-theme-owns-skeleton.md）。结构只认这五段，
// 和 src/skeletons/base.html 的 <!--@region:--> 一一对应，别的地方换不了。
const SKELETON_REGIONS = ['shell', 'topbar', 'home', 'reader-top', 'dock'];
const SKELETON_IDS = ['base', 'a', 'b', 'c'];

// 卡上的 skeleton 允许两种写法：'a'（直接用预置变体）或 { id, regions }（区域覆盖）。
function normalizePresetSkeleton(value) {
  if (!value) return null;
  if (typeof value === 'string') {
    const id = String(value).replace(/[^\w-]/g, '').slice(0, 16) || 'base';
    return id === 'base' ? null : { id, regions: {} };
  }
  if (typeof value !== 'object') return null;
  const id = String(value.id || 'base').replace(/[^\w-]/g, '').slice(0, 16) || 'base';
  const regions = {};
  if (value.regions && typeof value.regions === 'object') {
    SKELETON_REGIONS.forEach(name => {
      const html = value.regions[name];
      if (typeof html === 'string' && html.trim()) regions[name] = html.slice(0, 40000);
    });
  }
  if (id === 'base' && !Object.keys(regions).length) return null;
  return { id, regions };
}

function presetSkeletonSignature(value) {
  const spec = normalizePresetSkeleton(value);
  if (!spec) return 'base';
  const keys = Object.keys(spec.regions || {}).sort();
  return String(spec.id) + (keys.length ? '+' + keys.join(',') : '');
}

// 开屏时由 site/player.html 的引导脚本写下的结构标记，用来判断「这次换皮肤要不要重载」。
function currentSkeletonSignature() {
  const ds = document.documentElement.dataset;
  return String(ds.skeleton || 'base') + (ds.skeletonRegions ? '+' + ds.skeletonRegions : '');
}
function themeStyle(cfg, theme) {
  
  const pack = activePackForTheme(cfg, theme);
  if (pack) {
    const skeleton = String(pack.scope || 'rail');
    return {
      css: pack.css || '', html: pack.html || '', name: pack.name, from: pack.id,
      cssMobile: pack.cssMobile || builtinCssMobile(pack),
      mode: 'pack', skeleton: SKELETON_OF[skeleton] || 'rail',
      skeletonSpec: normalizePresetSkeleton(pack.skeleton),
      // 内置主题包（ct-pack-* / builtin:true）与用户自建卡存在同一张表里，
      // 但只有后者才应该受 cfg.enabled 开关控制。
      builtin: !!pack.builtin,
    };
  }
  
  return { css: '', html: '', name: '', from: '', mode: 'none', skeleton: '', cssMobile: '', builtin: false };
}

// 自定义主题卡是用户从内置包复制出来的，卡里只留了桌面 css；
// 手机的 cssMobile 得回内置包按 id/from/name 再取一份，否则手机上会缺掉这套主题的移动规则。
function builtinCssMobile(pack) {
  const defs = (typeof window !== 'undefined' && window.MYT_THEME_DEFAULTS) || [];
  const slugOf = value => String(value || '').replace(/^ct-pack-/, '').replace(/^card-/, '');
  const hit = defs.find(item => item && (
    (pack.from && slugOf(item.slug) === slugOf(pack.from)) ||
    (pack.id && slugOf(item.slug) === slugOf(pack.id)) ||
    (pack.name && item.name === pack.name)
  ));
  return hit ? String(hit.cssMobile || '') : '';
}


function readCustomTheme() {
  try {
    const raw = JSON.parse(localStorage.getItem(CUSTOM_THEME_KEY) || 'null');
    return normalizeCustomTheme(raw);
  } catch (e) { return normalizeCustomTheme(null); }
}
function writeCustomTheme(cfg) {
  try {
    localStorage.setItem(CUSTOM_THEME_KEY, JSON.stringify(normalizeCustomTheme(cfg)));
    return true;
  } catch (e) {
    try { return !!writeJSON(CUSTOM_THEME_KEY, normalizeCustomTheme(cfg)); } catch (err) { return false; }
  }
}

function sanitizeCustomHtml(text) {
  const tpl = document.createElement('template');
  tpl.innerHTML = String(text || '');
  tpl.content.querySelectorAll('script,iframe,object,embed,link,meta,base,form').forEach(node => node.remove());
  [tpl.content, ...tpl.content.querySelectorAll('*')].forEach(node => {
    if (!node.attributes) return;
    [...node.attributes].forEach(attr => {
      const name = attr.name.toLowerCase();
      if (name.startsWith('on') || ((name === 'href' || name === 'src') && /^\s*javascript:/i.test(attr.value))) {
        node.removeAttribute(attr.name);
      }
    });
  });
  return tpl.innerHTML;
}


function customPreviewColor(css, name, fallback) {
  const match = new RegExp('--' + name + '\\s*:\\s*([^;\\n}]+)', 'i').exec(String(css || ''));
  const value = match ? match[1].trim() : '';
  return /^[#a-zA-Z0-9(),.%\s/-]{1,40}$/.test(value) ? value : fallback;
}

function customThemeActiveName(cfg, theme = themeId()) {
  const preset = activePackForTheme(cfg, theme);
  return preset ? preset.name : '';
}

function newCustomPresetId() {
  return 'ct-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}


const themeBtns = () => [...document.querySelectorAll('.swatch[data-theme]')];

const LIGHT_THEMES = new Set(['mist', 'prototype', 'apple', 'news']);

const REMOVED_THEME_FALLBACK = {
  brass: 'spotify', forest: 'spotify', oxblood: 'spotify', midnight: 'spotify',
  celadon: 'news', mist: 'news', paper: 'news', ledger: 'news',
};

const DEFAULT_PACKS_KEY = 'myt-theme-packs-seeded';

function themeId() {
  // data-theme-pack 是「手机专属主题」的叠加层标记：它的排版底座仍然是 data-theme
  const ds = document.documentElement.dataset;
  return ds.themePack || ds.theme || '';
}

function packIsLight(preset) {
  const bg = customPreviewColor(preset && preset.css, 'bg', '');
  if (!bg) return false;
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(bg.trim());
  if (hex) {
    let h = hex[1];
    if (h.length === 3) h = h.split('').map(c => c + c).join('');
    const r = parseInt(h.slice(0, 2), 16), g = parseInt(h.slice(2, 4), 16), b = parseInt(h.slice(4, 6), 16);
    return (0.2126 * r + 0.7152 * g + 0.0722 * b) > 150;
  }
  const rgb = /^rgba?\(([^)]+)\)$/i.exec(bg.trim());
  if (rgb) {
    const parts = rgb[1].split(',').map(x => parseFloat(x));
    return (0.2126 * parts[0] + 0.7152 * parts[1] + 0.0722 * parts[2]) > 150;
  }
  return false;
}
let lastDark = 'spotify', lastLight = 'news', lastBuiltin = 'news';

function rawPackById(id) {
  try {
    const raw = JSON.parse(localStorage.getItem(CUSTOM_THEME_KEY) || 'null');
    const list = (raw && Array.isArray(raw.presets)) ? raw.presets : [];
    const item = list.find(preset => preset && preset.id === id);
    if (!item) return null;
    return {
      id: String(item.id), name: String(item.name || ''),
      css: typeof item.css === 'string' ? item.css : '',
      html: typeof item.html === 'string' ? item.html : '',
      scope: String(item.scope || 'rail'),
      skeleton: normalizePresetSkeleton(item.skeleton),
    };
  } catch (e) { return null; }
}

function themeBase() {
  return document.documentElement.dataset.themeBase || lastBuiltin;
}
function themeIsLight() {
  return document.documentElement.dataset.scheme === 'light';
}
function themeSkeleton() {
  return document.documentElement.dataset.skel || 'rail';
}
function themePacks() {
  const cfg = readCustomTheme();
  const list = Array.isArray(cfg.presets) ? cfg.presets : [];
  const current = themeId();
  return list.map(preset => ({
    id: String(preset.id || ''),
    name: String(preset.name || ''),
    skeleton: SKELETON_OF[String(preset.scope || 'rail')] || 'rail',
    light: packIsLight(preset),
    active: String(preset.id || '') === current,
  }));
}

function setTheme(id, persist = true) {
  id = String(id || '');
  if (isMobileOnlyPack(id) && !isMobileUI()) return;
  const cfg = readCustomTheme();
  const pack = activePackForTheme(cfg, id) || (id.indexOf('ct-pack-') === 0 ? rawPackById(id) : null);
  const light = pack ? packIsLight(pack) : LIGHT_THEMES.has(id);
  // 手机专属主题不走「换整套」：data-theme 留在底座主题上（排版/骨架不散），
  // 只把卡 id 记到 data-theme-pack，颜色与形状由卡 CSS 在 [data-ui=mobile] 下覆盖。
  const mobileOnly = !!(pack && isMobileOnlyPack(id));
  const el = document.documentElement;
  if (mobileOnly) {
    // 底座固定「原型」：手机上它的版式最中性（报头 + 列表 + 网格三段），
    // 内置档的品牌色交给卡的变量归一化接回 M3 角色。
    el.dataset.theme = 'prototype';
    el.dataset.themePack = id;
  } else {
    el.dataset.theme = id;
    delete el.dataset.themePack;
    // 手机端配色只跟系统走（player-mobile.css 自带亮/暗令牌），不写 data-scheme，
    // 否则主题的「亮/暗」判断会把手机定死在某一侧。
    if (!isMobileUI()) el.dataset.scheme = light ? 'light' : 'dark';
    else delete el.dataset.scheme;
  }
  
  if (id === 'ct-pack-folia-poster') {
    if (typeof setNavCollapsed === 'function') setNavCollapsed(false, true);
    else {
      document.body.classList.remove('nav-collapsed');
      const navBtn = $('sidebarToggle');
      if (navBtn) navBtn.setAttribute('aria-expanded', 'true');
      try { localStorage.setItem('myt-nav-collapsed', '0'); } catch (e) {}
    }
  }
  el.dataset.skel = pack
    ? (SKELETON_OF[String(pack.scope || 'rail')] || 'rail')
    : (SKELETON_OF[id] || 'rail');
  if (pack) {
    
    el.dataset.themeBase = lastBuiltin;
    if (!mobileOnly) { if (light) lastLight = lastBuiltin; else lastDark = lastBuiltin; }
  } else {
    lastBuiltin = id;
    el.dataset.themeBase = lastBuiltin;
    if (light) lastLight = id; else lastDark = id;
  }
  themeBtns().forEach(b => b.setAttribute('aria-checked', String(!pack && b.dataset.theme === id)));
  const btn = $('themeBtn');
  if (btn) {
    const label = light ? '切换到深色主题' : '切换到浅色主题';
    btn.setAttribute('aria-label', label);
    btn.title = label;
  }
  const themeLabel = $('themeLabel');
  if (themeLabel) themeLabel.textContent = '外观与主题';
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
    if (bg) meta.setAttribute('content', bg);
  }
  if (persist) {
    try {
      localStorage.setItem('myt-theme', id);
      localStorage.setItem('myt-theme-dark', lastDark);
      localStorage.setItem('myt-theme-light', lastLight);
      localStorage.setItem('myt-theme-base', lastBuiltin);
    } catch (e) {}
    
    // 只有选到「用户自建卡」时才需要顺带打开注入开关；内置包的样式恒注入（见 applyCustomTheme）。
    if (pack && !cfg.enabled && !pack.builtin) writeCustomTheme({ ...cfg, enabled: true });
    // 结构变了就只能重载：骨架必须在 module 之前落地（ADR-0006）。先把开关和 id 写稳再 reload。
    if (presetSkeletonSignature(pack && pack.skeleton) !== currentSkeletonSignature()) {
      showToast('这套主题换了骨架，正在重载…');
      setTimeout(() => { try { location.reload(); } catch (e) {} }, 260);
      return;
    }
    applyCustomTheme();
    renderCustomThemeGrid();
    renderThemePopPacks();
    if (typeof CustomEvent === 'function') {
      document.dispatchEvent(new CustomEvent('myt:theme-change', { detail: { kind: pack ? 'pack' : 'builtin', id } }));
    }
  }
  closeThemePop();
}
document.addEventListener('click', e => { const b = e.target.closest('.swatch[data-theme]'); if (b) setTheme(b.dataset.theme); });
document.addEventListener('click', e => {
  const pack = e.target.closest('#themePop [data-pack]');
  if (!pack) return;
  e.preventDefault();
  setTheme('ct-pack-' + pack.dataset.pack);
});

const themeTopButton = $('themeTopBtn');
if (themeTopButton) {
  themeTopButton.addEventListener('click', () => {
    renderThemePopPacks();
  });
}
$('themeBtn').onclick = () => {
  const light = document.documentElement.dataset.scheme === 'light';
  setTheme(light ? lastDark : lastLight);
};
try {
  lastDark = localStorage.getItem('myt-theme-dark') || lastDark;
  lastLight = localStorage.getItem('myt-theme-light') || lastLight;
  lastBuiltin = localStorage.getItem('myt-theme-base') || lastBuiltin;
  
  const known = id => id && themeBtns().some(b => b.dataset.theme === id) ? id : '';
  lastDark = known(REMOVED_THEME_FALLBACK[lastDark] || lastDark) || 'spotify';
  lastLight = known(REMOVED_THEME_FALLBACK[lastLight] || lastLight) || 'news';
  lastBuiltin = known(REMOVED_THEME_FALLBACK[lastBuiltin] || lastBuiltin) || 'news';
  
  if (lastDark === lastLight) {
    const sameLight = LIGHT_THEMES.has(lastLight);
    const other = themeBtns().find(b => b.dataset.theme !== lastLight
      && LIGHT_THEMES.has(b.dataset.theme) !== sameLight);
    if (other) {
      if (sameLight) lastDark = other.dataset.theme;
      else lastLight = other.dataset.theme;
    }
  }
  localStorage.setItem('myt-theme-dark', lastDark);
  localStorage.setItem('myt-theme-light', lastLight);
  localStorage.setItem('myt-theme-base', lastBuiltin);
  let savedTheme = localStorage.getItem('myt-theme');
  if (savedTheme && REMOVED_THEME_FALLBACK[savedTheme]) {
    savedTheme = REMOVED_THEME_FALLBACK[savedTheme];
    localStorage.setItem('myt-theme', savedTheme);
  }
  
  if (!localStorage.getItem('myt-ui-news') && (!savedTheme || savedTheme === 'prototype')) {
    savedTheme = 'news';
    localStorage.setItem('myt-theme', 'news');
  }
  localStorage.setItem('myt-ui-news', '1');
  
  const savedPacks = (() => {
    try {
      const raw = JSON.parse(localStorage.getItem(CUSTOM_THEME_KEY) || 'null');
      return (raw && Array.isArray(raw.presets)) ? raw.presets : [];
    } catch (e) { return []; }
  })();
  const isBuiltin = id => themeBtns().some(b => b.dataset.theme === id);
  const isPack = id => savedPacks.some(item => item && item.id === id && (isMobileUI() || !item.mobileOnly));
  const start = (savedTheme && (isBuiltin(savedTheme) || isPack(savedTheme))) ? savedTheme : lastBuiltin;
  setTheme(start, false);
} catch (e) { setTheme('news', false); }




function renderThemePopPacks() {
  const pop = $('themePop');
  if (!pop) return;
  pop.querySelectorAll('[data-pack]').forEach(node => node.remove());
  const packs = readCustomTheme().presets.filter(item => item.builtin && (isMobileUI() || !item.mobileOnly));
  if (!packs.length) return;
  packs.forEach(preset => {
    const slug = preset.id.replace(/^ct-pack-/, '');
    const bg = customPreviewColor(preset.css, 'bg', '#1b2430');
    const accent = customPreviewColor(preset.css, 'accent', '#d7a35a');
    const accent2 = customPreviewColor(preset.css, 'accent2', '#8fb3ff');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'swatch sw-pack';
    btn.dataset.pack = slug;
    btn.dataset.scope = preset.scope || 'rail';
    btn.setAttribute('role', 'radio');
    btn.setAttribute('aria-checked', 'false');
    btn.title = preset.name + '（整套主题 · ' + packScopeLabel(preset.scope) + '骨架）';
    btn.setAttribute('aria-label', btn.title);
    btn.style.setProperty('--sw-bg', bg);
    btn.style.setProperty('--sw-accent', accent);
    btn.style.setProperty('--sw-accent2', accent2);
    
    const cap = document.createElement('span');
    cap.className = 'sw-cap';
    const label = document.createElement('span');
    label.className = 'sw-name';
    label.textContent = preset.name;
    btn.append(cap, label);
    pop.append(btn);
  });
  syncThemePopPacks();
}
function syncThemePopPacks(cfg = readCustomTheme()) {
  const current = themeId();
  document.querySelectorAll('#themePop [data-pack]').forEach(btn => {
    btn.setAttribute('aria-checked', String('ct-pack-' + btn.dataset.pack === current));
  });
}

function renderCustomThemeGrid() {
  const grid = $('themeGrid');
  if (!grid) return;
  grid.querySelectorAll('[data-custom-preset],[data-custom-add]').forEach(node => node.remove());
  const cfg = readCustomTheme();
  const theme = themeId();
  cfg.presets.forEach(preset => {
    if (preset.mobileOnly && !isMobileUI()) return;
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'theme-card custom-card';
    card.dataset.customPreset = preset.id;
    card.dataset.customScope = preset.scope;
    card.setAttribute('role', 'radio');
    card.setAttribute('aria-checked', String(preset.id === theme));
    const bg = customPreviewColor(preset.css, 'bg', '#1b2430');
    const accent = customPreviewColor(preset.css, 'accent', '#d7a35a');
    const accent2 = customPreviewColor(preset.css, 'accent2', '#8fb3ff');
    card.innerHTML = '<span class="sw custom-sw" style="background:' + esc(bg) + '">' +
      '<i style="background:' + esc(accent) + '"></i><b style="background:' + esc(accent2) + '"></b></span>' +
      '<span class="custom-card-name">' + esc(preset.name) + '</span>' +
      '<span class="custom-card-scope">' + esc(packScopeLabel(preset.scope)) + '</span>' +
      (preset.builtin
        ? ''
        : '<span class="custom-card-del" data-custom-remove="' + esc(preset.id) + '" role="button" aria-label="删除这套主题" title="删除">✕</span>');
    
    if (preset.builtin) card.dataset.customBuiltin = '1';
    card.title = preset.name + '（整套主题 · ' + packScopeLabel(preset.scope) + '骨架' + (preset.builtin ? ' · 默认主题' : '') + '）';
    grid.append(card);
  });
  const add = document.createElement('button');
  add.type = 'button';
  add.className = 'theme-card custom-card custom-add';
  add.dataset.customAdd = '1';
  add.innerHTML = '<span class="custom-add-plus">＋</span><span>存为自定义主题</span>';
  grid.append(add);
}
function saveCustomThemePreset(name) {
  const cfg = readCustomTheme();
  const current = themeId();
  const css = $('ctCss')?.value || '';
  const html = $('ctHtml')?.value || '';
  const cssMobile = $('ctCssMobile')?.value || '';
  const skel = readSkeletonFields();
  if (skel === undefined) return null;
  if (!css.trim() && !html.trim() && !cssMobile.trim() && !skel) {
    showToast('先写一点 CSS / HTML，或者选一个结构，再存成主题卡。', 'warn');
    return null;
  }
  
  const pack = activePackForTheme(cfg, current);
  const scope = pack ? String(pack.scope || 'rail') : (SKELETON_OF[current] || 'rail');
  const preset = {
    id: newCustomPresetId(),
    name: String(name || '').trim().slice(0, 24) || '自定义 ' + (cfg.presets.length + 1),
    css,
    html,
    cssMobile,
    createdAt: Date.now(),
    scope,
    skeleton: skel,
  };
  writeCustomTheme({ ...cfg, enabled: true, updatedAt: Date.now(), presets: [...cfg.presets, preset] });
  const nameInput = $('ctName');
  if (nameInput) nameInput.value = '';
  
  setTheme(preset.id);
  showToast('已存为「' + preset.name + '」并切了过去。');
  return preset;
}
function applyCustomThemePreset(id) {
  const cfg = readCustomTheme();
  const preset = cfg.presets.find(item => item.id === String(id));
  if (!preset) return false;
  
  setTheme(preset.id);
  if ($('ctCss')) $('ctCss').value = preset.css;
  if ($('ctHtml')) $('ctHtml').value = preset.html;
  if ($('ctCssMobile')) $('ctCssMobile').value = String(preset.cssMobile || '');
  writeSkeletonFields(preset.skeleton);
  showToast('已切换到「' + preset.name + '」。');
  return true;
}
function removeCustomThemePreset(id) {
  const cfg = readCustomTheme();
  const preset = cfg.presets.find(item => item.id === String(id));
  if (!preset) return false;
  if (preset.builtin) {
    showToast('「' + preset.name + '」是默认主题，不能删除。', 'warn');
    return false;
  }
  if (!confirm('删除「' + preset.name + '」这张主题卡？')) return false;
  const next = { ...cfg, presets: cfg.presets.filter(item => item.id !== preset.id) };
  if (next.activeId === preset.id) next.activeId = '';
  writeCustomTheme(next);
  
  if (themeId() === preset.id) setTheme(lastBuiltin);
  else { renderCustomThemeGrid(); renderThemePopPacks(); applyCustomTheme(next); }
  showToast('已删除「' + preset.name + '」。');
  return true;
}
// 手机令牌桥：桌面包/用户 CSS 里的 --bg/--ink/--accent 是桌面词汇，
// M-01 用的是 --surface-*/--on-surface/--primary。这里只做令牌对位（不搬选择器），
// 让一套主题在手机上至少有正确的底色、文字色与强调色；版式永远归 M-01。
function packVar(css, name) {
  const hit = new RegExp('--' + name + ':\\s*([^;{}]+)').exec(String(css || ''));
  // 包里常写 !important，搬进令牌会被当成值的一部分，这里剥掉。
  return hit ? hit[1].replace(/!important/gi, '').trim() : '';
}
function mobileTokenBridge(css) {
  const source = String(css || '');
  const bg = packVar(source, 'bg');
  const ink = packVar(source, 'ink');
  const muted = packVar(source, 'muted') || packVar(source, 'meta');
  const accent = packVar(source, 'accent');
  const line = packVar(source, 'line');
  if (!bg && !ink && !accent) return '';
  const base = bg || '#101014';
  // 混色必须在 JS 里算成不透明 rgb()：Android WebView 没有 color-mix()，
  // 那条声明会整条作废，于是 --surface-1/2/3 变成"没有背景"，手机端所有
  // 浮层（更多面板、modal、卡片、开关轨道）都会透明穿底、文字互相叠。
  const rgbOf = value => {
    const s = String(value || '').trim();
    let m = /^#([0-9a-f]{3,8})$/i.exec(s);
    if (m) {
      let hex = m[1];
      if (hex.length === 3 || hex.length === 4) hex = hex.slice(0, 3).split('').map(c => c + c).join('');
      if (hex.length < 6) return null;
      return [
        parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16),
        hex.length >= 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1,
      ];
    }
    m = /^rgba?\(([^)]+)\)$/i.exec(s);
    if (m) {
      const parts = m[1].split(/[,\s/]+/).filter(Boolean).map(Number);
      if (parts.length >= 3 && parts.slice(0, 3).every(n => Number.isFinite(n))) {
        return [parts[0], parts[1], parts[2], parts.length > 3 && Number.isFinite(parts[3]) ? parts[3] : 1];
      }
    }
    return null;
  };
  const mix = (color, pct) => {
    const fg = rgbOf(color);
    const back = rgbOf(base);
    if (!fg || !back) return 'color-mix(in srgb, ' + color + ' ' + pct + '%, ' + base + ')';
    // 前景自带 alpha（rgba 强调色很常见）先按底色压平，避免混出半透明结果
    const flat = fg[3] >= 1 ? fg : [
      fg[0] * fg[3] + back[0] * (1 - fg[3]),
      fg[1] * fg[3] + back[1] * (1 - fg[3]),
      fg[2] * fg[3] + back[2] * (1 - fg[3]),
      1,
    ];
    const t = Math.max(0, Math.min(100, pct)) / 100;
    const ch = i => Math.round(flat[i] * t + back[i] * (1 - t));
    return 'rgb(' + ch(0) + ', ' + ch(1) + ', ' + ch(2) + ')';
  };
  const rows = [];
  if (bg) rows.push('--bg:' + bg);
  if (ink) {
    rows.push('--on-surface:' + ink);
    rows.push('--primary:' + ink);
    rows.push('--surface-1:' + mix(ink, 4));
    rows.push('--surface-2:' + mix(ink, 8));
    rows.push('--surface-3:' + mix(ink, 12));
    rows.push('--line-strong:' + mix(ink, 22));
  }
  if (bg) rows.push('--on-primary:' + bg);
  if (muted) rows.push('--on-surface-variant:' + muted);
  if (line) rows.push('--line:' + line);
  if (accent) {
    rows.push('--accent:' + accent);
    rows.push('--accent-ink:' + accent);
    rows.push('--accent-container:' + mix(accent, 16));
  }
  // :where() 把属性选择器的权重清零，桥只和 :root 打平（同为 0 权重），
  // 于是同一份注入里排在后面的用户 CSS 能压过去。
  return rows.length ? ':root:where([data-ui="mobile"]){' + rows.join(';') + '}' : '';
}
// 手机端的注入源。桌面包的整包 CSS 是按桌面骨架写的（侧栏、悬浮舱、六行栅格），
// 原样搬到手机上会把 M-01 打散，所以内置包只吃它自己的手机层：
// - mobileOnly 包（celadon）本来就是为手机写的，吃它的 css；
// - 其余内置包吃 cssMobile（包作者手写的手机覆写）；
// - 用户自建卡吃自己的手机 CSS（留空则沿用来源包的手机层），不拿桌面 CSS 顶。
// 三层顺序：令牌桥 → 包/卡的手机层 →（用户卡）自写手机 CSS，后者覆盖前者。
function mobileThemeCss(picked, mobileOnly) {
  if (!picked || picked.mode !== 'pack') return '';
  const parts = [mobileTokenBridge(picked.css)];
  if (picked.builtin) parts.push(String((mobileOnly ? picked.css : picked.cssMobile) || ''));
  else parts.push(String(picked.cssMobile || ''));
  return parts.filter(part => String(part || '').trim()).join('\n');
}
function applyCustomTheme(cfg = readCustomTheme()) {
  cfg = normalizeCustomTheme(cfg);
  const current = themeId();
  
  const skipped = !!window.__MYT_SKIP_CUSTOM_THEME;
  const mobileUI = document.documentElement.dataset.ui === 'mobile';
  const picked = themeStyle(cfg, current);
  // enabled 只管「用户自建的主题卡」；内置主题包的 CSS 必须始终注入，
  // 否则选中内置包时整页样式会落空（此前用「选包就强制 enabled=true」绕过，反而把自定义层带了进来）。
  const builtinCard = !!(picked.mode === 'pack' && picked.builtin);
  const enabled = builtinCard || !!cfg.enabled;
  const mobileCss = mobileUI ? mobileThemeCss(picked, isMobileOnlyPack(picked.from || picked.id)) : '';
  const mobileHtml = mobileUI && !builtinCard ? String(picked.html || '').trim() : '';
  const live = !skipped && enabled && (mobileUI ? !!(mobileCss || mobileHtml) : !!(picked.css || picked.html));
  const style = (() => {
    let node = $('ctStyle');
    if (!node) {
      node = document.createElement('style');
      node.id = 'ctStyle';
      document.head.append(node);
    }
    return node;
  })();
  // 手机端桌面样式表本来就被禁用，这里也不许留一份桌面 CSS —— 注入的样式不受 <link> 开关约束，
  // 留着它就会和 M-01 抢同一个页面。
  style.textContent = !mobileUI && live ? picked.css : '';
  const mobStyle = (() => {
    let node = $('ctMobileStyle');
    if (!node) {
      node = document.createElement('style');
      node.id = 'ctMobileStyle';
      document.head.appendChild(node);
    }
    return node;
  })();
  mobStyle.textContent = mobileUI && live ? mobileCss : '';
  if (live && typeof CustomEvent === 'function') {
    document.dispatchEvent(new CustomEvent('myt:theme-change', { detail: { kind: 'custom', id: picked.from || '' } }));
  }
  const mount = $('customHomeMount');
  if (mount) {
    const html = live ? (mobileUI ? mobileHtml : String(picked.html || '').trim()) : '';
    mount.innerHTML = html ? sanitizeCustomHtml(html) : '';
    mount.hidden = !html;
  }
  document.body.classList.toggle('custom-theme-on', live && !builtinCard);
  document.querySelectorAll('[data-custom-preset]').forEach(card => {
    card.setAttribute('aria-checked', String(live && card.dataset.customPreset === picked.from));
  });
  syncThemePopPacks(cfg);
  
  if (picked.mode === 'pack') {
    document.querySelectorAll('.swatch[data-theme]').forEach(btn => btn.setAttribute('aria-checked', 'false'));
  }
  const ctState = $('ctState');
  if (ctState) {
    ctState.textContent = !enabled
      ? '未启用'
      : live
        ? '已切换到「' + (picked.name || '未命名主题') + '」' + (mobileUI ? ' · 手机端' : '') + (cfg.updatedAt ? ' · ' + new Date(cfg.updatedAt).toLocaleString('zh-CN', { hour12: false }) : '')
        : mobileUI ? '这套主题没有手机样式' : '当前是内置主题';
  }
}
function syncCustomThemeEditor() {
  const cfg = readCustomTheme();
  const theme = themeId();
  const picked = themeStyle(cfg, theme);
  const own = cfg.presets.find(item => item.id === theme) || null;
  const css = $('ctCss'), html = $('ctHtml'), mob = $('ctCssMobile');
  if (css) css.value = picked.css || (css.value || '');
  if (html) html.value = picked.html || '';
  // 手机那格只放这张卡自己存的，不回填「从来源包继承」的那份，
  // 否则一保存就把继承层固化进卡片。
  if (mob) mob.value = own ? String(own.cssMobile || '') : '';
  writeSkeletonFields(own ? own.skeleton : null);
  applyCustomTheme(cfg);
  renderCustomThemeGrid();
}

function importCustomTheme(text, filename) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  let data = null;
  try { data = JSON.parse(raw); } catch (e) { data = null; }
  let css = '';
  let html = '';
  let cssMobile = '';
  let name = '';
  let skeleton = null;
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    if (typeof data.css === 'string') css = data.css;
    if (typeof data.html === 'string') html = data.html;
    if (typeof data.cssMobile === 'string') cssMobile = data.cssMobile;
    if (typeof data.name === 'string') name = data.name;
    skeleton = normalizePresetSkeleton(data.skeleton);
  } else {
    css = raw;
  }
  if (!css.trim() && !html.trim() && !cssMobile.trim() && !skeleton) {
    showToast('这个文件里没有 CSS 或 HTML。', 'warn');
    return null;
  }
  const cfg = readCustomTheme();
  const current = themeId();
  const pack = activePackForTheme(cfg, current);
  const fallback = String(filename || '').replace(/\.(json|css)$/i, '') || '导入 ' + (cfg.presets.length + 1);
  const preset = {
    id: newCustomPresetId(),
    name: (name || fallback).trim().slice(0, 24) || '导入 ' + (cfg.presets.length + 1),
    css,
    html,
    cssMobile,
    createdAt: Date.now(),
    scope: pack ? String(pack.scope || 'rail') : (SKELETON_OF[current] || 'rail'),
    skeleton,
  };
  writeCustomTheme({ ...cfg, enabled: true, updatedAt: Date.now(), presets: [...cfg.presets, preset] });
  writeSkeletonFields(skeleton);
  if ($('ctCss')) $('ctCss').value = css;
  if ($('ctHtml')) $('ctHtml').value = html;
  if ($('ctCssMobile')) $('ctCssMobile').value = cssMobile;
  if ($('ctName')) $('ctName').value = '';
  setTheme(preset.id);
  showToast('已导入「' + preset.name + '」并切了过去。');
  return preset;
}

function seedDefaultThemePacks() {
  const packs = Array.isArray(window.MYT_THEME_DEFAULTS) ? window.MYT_THEME_DEFAULTS : [];
  if (!packs.length) return 0;
  const cfg = readCustomTheme();
  const known = new Set(cfg.presets.map(item => item.id));
  const added = [];
  const bySlug = new Map();
  packs.forEach(pack => {
    const slug = String(pack && pack.slug || '').trim();
    const css = String(pack && pack.css || '');
    if (!slug || !css.trim()) return;
    bySlug.set(slug, pack);
    if (known.has('ct-pack-' + slug)) return;
    added.push({
      id: 'ct-pack-' + slug,
      name: String(pack.name || slug).trim().slice(0, 24),
      css,
      html: String(pack.html || ''),
      cssMobile: String(pack.cssMobile || ''),
      createdAt: Date.now(),
      builtin: true,
      
      scope: String(pack.scope || 'rail'),
      rev: String(pack.rev || ''),
      mobileOnly: !!pack.mobileOnly,
      skeleton: normalizePresetSkeleton(pack.skeleton),
    });
  });
  
  let refreshed = 0;
  cfg.presets.forEach(preset => {
    if (!preset.builtin) return;
    const pack = bySlug.get(preset.id.replace(/^ct-pack-/, ''));
    if (!pack) return;
    const css = String(pack.css || '');
    
    const scope = String(pack.scope || 'rail');
    const rev = String(pack.rev || '');
    let changed = false;
    if (scope !== preset.scope) { preset.scope = scope; changed = true; }
    if (!!pack.mobileOnly !== !!preset.mobileOnly) { preset.mobileOnly = !!pack.mobileOnly; changed = true; }
    
    if (css.trim() && (css !== preset.css || rev !== preset.rev)) {
      preset.css = css;
      preset.html = String(pack.html || '');
      preset.name = String(pack.name || preset.name).trim().slice(0, 24) || preset.name;
      preset.rev = rev;
      changed = true;
    }
    // 手机层也随包存在本地：预热脚本在 themes-defaults.js 之前跑，
    // 拿不到包里那份 cssMobile，只能读卡片上存好的副本。
    const packMobile = String(pack.cssMobile || '');
    if (packMobile !== String(preset.cssMobile || '')) {
      preset.cssMobile = packMobile;
      changed = true;
    }
    if (changed) refreshed += 1;
  });
  
  const liveIds = new Set(packs.map(pack => 'ct-pack-' + String(pack.slug || '').trim()));
  const dropped = cfg.presets.filter(preset => preset.builtin && !liveIds.has(preset.id)).map(preset => preset.id);
  const keptPresets = cfg.presets.filter(preset => preset.builtin ? liveIds.has(preset.id) : true);
  
  if (dropped.includes(themeId())) setTheme(lastBuiltin, true);
  
  const orderIdx = new Map(packs.map((pack, i) => ['ct-pack-' + String(pack.slug || '').trim(), i]));
  const rank = preset => (orderIdx.has(preset.id) ? orderIdx.get(preset.id) : Infinity);
  const merged = [...keptPresets, ...added];
  const ordered = merged.filter(p => p.builtin).sort((a, b) => rank(a) - rank(b))
    .concat(merged.filter(p => !p.builtin));
  const orderChanged = ordered.some((p, i) => p !== cfg.presets[i]) || ordered.length !== cfg.presets.length;
  if (!added.length && !refreshed && !dropped.length && !orderChanged) {
    try { localStorage.setItem(DEFAULT_PACKS_KEY, '1'); } catch (e) {}
    return 0;
  }
  const next = {
    ...cfg,
    presets: ordered,
    enabled: cfg.enabled,
    updatedAt: Date.now(),
  };
  writeCustomTheme(next);
  try { localStorage.setItem(DEFAULT_PACKS_KEY, '1'); } catch (e) {}
  renderCustomThemeGrid();
  return added.length + refreshed;
}
// 「结构」区：一个骨架 id + 一段区域覆盖 JSON。返回 null 表示不改结构，
// 返回 undefined 表示输入坏了（已经弹过提示，调用方直接放弃保存）。
function readSkeletonFields() {
  const id = String(($('ctSkel') && $('ctSkel').value) || 'base');
  const raw = String(($('ctRegions') && $('ctRegions').value) || '').trim();
  const regions = {};
  if (raw) {
    try {
      const obj = JSON.parse(raw);
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('应该是 {\"区域\": \"HTML\"} 这样的对象');
      const unknown = Object.keys(obj).filter(key => SKELETON_REGIONS.indexOf(key) < 0);
      if (unknown.length) throw new Error('没有这个区域：' + unknown.join('、'));
      SKELETON_REGIONS.forEach(name => {
        if (typeof obj[name] === 'string' && obj[name].trim()) regions[name] = obj[name];
      });
    } catch (e) {
      showToast('结构覆盖写错了：' + (e && e.message ? e.message : e), 'warn');
      return undefined;
    }
  }
  return normalizePresetSkeleton({ id, regions }) || null;
}
function writeSkeletonFields(spec) {
  const norm = normalizePresetSkeleton(spec);
  if ($('ctSkel')) $('ctSkel').value = norm ? norm.id : 'base';
  if ($('ctRegions')) {
    $('ctRegions').value = norm && Object.keys(norm.regions).length ? JSON.stringify(norm.regions, null, 2) : '';
  }
  // 局部变量别叫 state：和模块状态同名会被 check_layers 当成直写模块状态（state.x = …）。
  const stateEl = $('ctSkelState');
  if (stateEl) {
    const id = norm ? norm.id : 'base';
    const labels = { base: '默认结构 base', a: '变体 a', b: '变体 b', c: '变体 c' };
    const count = norm ? Object.keys(norm.regions).length : 0;
    stateEl.textContent = (labels[id] || id) + (count ? ' · ' + count + ' 个区域' : '');
  }
  // 卡里带了非默认结构时直接摊开，否则用户会以为结构没存进去。
  const fold = $('ctSkelFold');
  if (fold && norm && (norm.id !== 'base' || Object.keys(norm.regions).length)) fold.open = true;
}
function bindCustomThemeEditor() {
  const apply = enable => {
    const cfg = readCustomTheme();
    const current = themeId();
    const css = $('ctCss')?.value || '';
    const html = $('ctHtml')?.value || '';
    const cssMobile = $('ctCssMobile')?.value || '';
    const skel = readSkeletonFields();
    if (skel === undefined) return;
    const preset = activePackForTheme(cfg, current);
    
    if (preset) {
      if (enable) {
        const presets = cfg.presets.map(item => item.id === preset.id
          ? { ...item, css, html, cssMobile, skeleton: skel } : item);
        writeCustomTheme({ ...cfg, enabled: true, presets, updatedAt: Date.now() });
        setTheme(preset.id);
        showToast('已更新「' + preset.name + '」。');
      } else {
        setTheme(lastBuiltin);
        showToast('已回到' + packScopeLabel(lastBuiltin) + '。');
      }
      renderCustomThemeGrid();
      return;
    }
    if (!enable) {
      
      if ($('ctCss')) $('ctCss').value = '';
      if ($('ctHtml')) $('ctHtml').value = '';
      if ($('ctCssMobile')) $('ctCssMobile').value = '';
      applyCustomTheme();
      showToast('当前是' + packScopeLabel(current) + '，没有自定义样式。');
      return;
    }
    if (!css.trim() && !html.trim() && !cssMobile.trim() && !skel) {
      showToast('先写点 CSS / HTML，或者选一个结构，再保存。', 'warn');
      return;
    }
    const name = (($('ctName')?.value || '').trim() || (packScopeLabel(current) + '自写稿')).slice(0, 24);
    const card = {
      id: newCustomPresetId(), name, css, html, cssMobile,
      createdAt: Date.now(), builtin: false, scope: String(current), skeleton: skel,
    };
    writeCustomTheme({ ...cfg, enabled: true, presets: [...cfg.presets, card], updatedAt: Date.now() });
    if ($('ctName')) $('ctName').value = '';
    setTheme(card.id);
    renderCustomThemeGrid();
    showToast('已存成「' + card.name + '」并切了过去。');
  };
  if ($('ctApply')) $('ctApply').onclick = () => apply(true);
  if ($('ctDisable')) $('ctDisable').onclick = () => apply(false);
  const grid = $('themeGrid');
  if (grid) {
    grid.addEventListener('click', event => {
      const remove = event.target.closest('[data-custom-remove]');
      if (remove) {
        event.preventDefault();
        event.stopPropagation();
        removeCustomThemePreset(remove.dataset.customRemove);
        return;
      }
      const add = event.target.closest('[data-custom-add]');
      if (add) {
        event.preventDefault();
        saveCustomThemePreset($('ctName')?.value || '');
        return;
      }
      const card = event.target.closest('[data-custom-preset]');
      if (card) {
        event.preventDefault();
        applyCustomThemePreset(card.dataset.customPreset);
      }
    });
  }
  if ($('ctTemplate')) $('ctTemplate').onclick = () => {
    if ($('ctCss')) $('ctCss').value = ':root{\n  --accent:#d7a35a;\n  --accent2:#8fb3ff;\n  --bg:#0b1018;\n  --panel:#111927;\n  --panel2:#0f1724;\n}\n\n/* 首页横幅 */\n.my-banner{\n  padding:18px 22px;border:1px solid var(--line);border-radius:12px;\n  background:var(--panel);color:var(--ink);font:600 14px/1.7 var(--sans);\n}';
    if ($('ctHtml')) $('ctHtml').value = '<div class="my-banner">今天想听点什么？<span style="color:var(--muted)">在下面挑一集，或从上次停下的地方继续。</span></div>';
    showToast('模板已填入，点「保存并应用」生效。');
  };
  if ($('ctCopy')) $('ctCopy').onclick = () => {
    const cfg = readCustomTheme();
    const picked = themeStyle(cfg, themeId());
    navigator.clipboard.writeText(JSON.stringify({ css: picked.css, html: picked.html, skeleton: picked.skeletonSpec || null }, null, 2))
      .then(() => showToast('本档配置已复制，可存成 .json 或发给别人。'))
      .catch(() => showToast('复制失败。', 'warn'));
  };
  if ($('ctImport')) $('ctImport').onclick = () => $('ctImportFile')?.click();
  if ($('ctImportFile')) $('ctImportFile').onchange = () => {
    const input = $('ctImportFile');
    const file = input?.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      importCustomTheme(String(reader.result || ''), file.name);
      input.value = '';
    };
    reader.onerror = () => showToast('读文件失败。', 'warn');
    reader.readAsText(file);
  };
  if ($('ctReset')) $('ctReset').onclick = () => {
    if (!confirm('恢复默认会清空这段自定义 CSS 和 HTML，以及你自己存的主题卡（默认主题保留），继续？')) return;
    
    const keep = readCustomTheme().presets.filter(item => item.builtin);
    const next = { css: '', html: '', enabled: false, updatedAt: Date.now(), presets: keep, activeId: '' };
    writeCustomTheme(next);
    if ($('ctCss')) $('ctCss').value = '';
    if ($('ctHtml')) $('ctHtml').value = '';
    if ($('ctName')) $('ctName').value = '';
    writeSkeletonFields(null);
    applyCustomTheme(next);
    renderCustomThemeGrid();
    showToast('已恢复默认主题（七套随包主题保留）。');
  };
}

function bootCustomTheme() {
  
  try { seedDefaultThemePacks(); } catch (e) { console.warn('seed theme packs failed', e); }
  try { renderThemePopPacks(); } catch (e) { console.warn('render theme packs failed', e); }
  
  try {
    const saved = String(localStorage.getItem('myt-theme') || '');
    if (saved.indexOf('ct-pack-') === 0 && themeId() !== saved) {
      const cfg = readCustomTheme();
      if (cfg.presets.some(item => item.id === saved && item.css)) setTheme(saved, false);
    }
  } catch (e) { console.warn('restore theme pack failed', e); }
  try { applyCustomTheme(); } catch (e) { console.warn('apply custom theme failed', e); }
  
  whenIdle(() => { try { applyCustomTheme(); } catch (e) {} });
}
if (typeof queueMicrotask === 'function') queueMicrotask(bootCustomTheme);
else setTimeout(bootCustomTheme, 0);

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bootCustomTheme, { once: true });
window.addEventListener('load', bootCustomTheme, { once: true });
setTimeout(bootCustomTheme, 1000);
bindCustomThemeEditor();
function isDegraded() { return document.hidden || !document.hasFocus(); }


function settleAnimations() {
  if (typeof document.getAnimations !== 'function') return;
  document.getAnimations().forEach((a) => {
    try {
      const timing = a.effect && a.effect.getComputedTiming && a.effect.getComputedTiming();
      if (!timing || timing.iterations === Infinity || !isFinite(timing.iterations)) return;
      if (a.playState === 'finished' || a.playState === 'idle') return;
      a.finish();
    } catch (e) {}
  });
}

function sync() {
  const idle = isDegraded();
  const wasIdle = document.documentElement.classList.contains('decor-idle');
  document.documentElement.classList.toggle('decor-idle', idle);
  if (idle && !wasIdle) settleAnimations();
}

document.addEventListener('visibilitychange', sync);
window.addEventListener('blur', sync);
window.addEventListener('focus', sync);
sync();


(function motionIntro() {
  const root = document.documentElement;
  root.classList.add('motion-intro');
  setTimeout(() => root.classList.remove('motion-intro'), 1200);
})();


(function bindFoliaQuietChrome() {
  
  const IDLE = 10000;
  let timer = 0;
  let navHover = false;
  let searchHover = false;
  let seenFolia = false;
  const isFolia = () => document.documentElement.dataset.theme === 'ct-pack-folia-poster';
  const sideEl = () => document.querySelector('.sidebar');
  const searchEl = () => document.querySelector('#page-home .ledger-search');
  const inside = (el, e, px, py) => {
    if (!el || !e) return false;
    const r = el.getBoundingClientRect();
    return e.clientX >= r.left - px && e.clientX <= r.right + px
      && e.clientY >= r.top - py && e.clientY <= r.bottom + py;
  };
  const searchFocused = () => {
    const el = searchEl();
    const active = document.activeElement;
    return !!(el && active && el.contains(active) && active.matches(':focus-visible'));
  };
  
  const navFocused = () => {
    const el = sideEl();
    const active = document.activeElement;
    return !!(el && active && el.contains(active) && active.matches(':focus-visible'));
  };
  const railHintEl = () => {
    let el = document.querySelector('.rail-hint');
    if (!el) {
      el = document.createElement('div');
      el.className = 'rail-hint';
      el.setAttribute('aria-hidden', 'true');
      document.body.appendChild(el);
    }
    return el;
  };
  const setRailHint = (on) => {
    const el = railHintEl();
    if (el.classList.contains('is-on') === !!on) return;
    el.classList.toggle('is-on', !!on);
  };
  // 静置态只落在侧栏和搜索条自己身上。以前挂 body，鼠标每碰一次底栏都要把整棵树
  // （含 144 张海报卡）的样式重算一遍，展开/收起固定要付 100ms 的 long task。
  const navIdle = () => !!sideEl()?.classList.contains('is-idle');
  const showNav = () => { sideEl()?.classList.remove('is-idle'); setRailHint(false); };
  const showSearch = () => searchEl()?.classList.remove('is-idle');
  const clearIdle = () => { showNav(); showSearch(); };
  const arm = () => {
    if (timer) clearTimeout(timer);
    timer = 0;
    if (!isFolia()) {
      clearIdle();
      navHover = false;
      searchHover = false;
      return;
    }
    timer = setTimeout(() => {
      timer = 0;
      if (!isFolia()) return;
      const collapsed = document.body.classList.contains('nav-collapsed');
      const navQuiet = !navHover && !navFocused() && !collapsed;
      if (navQuiet) sideEl()?.classList.add('is-idle');
      setRailHint(navQuiet && document.body.classList.contains('on-home'));
      if (!searchHover && !searchFocused()) searchEl()?.classList.add('is-idle');
    }, IDLE);
  };
  const onMove = (e) => {
    if (!isFolia()) return;
    
    arm();
    const side = sideEl();
    const search = searchEl();
    const edgeRail = e.clientX <= 8;
    const onSide = inside(side, e, 8, 8);
    const onSearch = inside(search, e, 18, 18);
    const onHome = document.body.classList.contains('on-home');
    const railShown = !navIdle();
    
    const wantRail = edgeRail || (onSide && (!onHome || railShown));
    if (!document.body.classList.contains('nav-collapsed') && wantRail) {
      showNav();
      navHover = true;
      arm();
    } else {
      navHover = false;
    }
    if (onSearch) {
      showSearch();
      searchHover = true;
      arm();
    } else {
      searchHover = false;
    }
  };
  document.addEventListener('pointermove', onMove, { passive: true });
  document.addEventListener('pointerdown', (e) => {
    if (!isFolia()) return;
    const onHome = document.body.classList.contains('on-home');
    const railHit = e.clientX <= 8 || (inside(sideEl(), e, 8, 8) && (!onHome || !navIdle()));
    
    if (!document.body.classList.contains('nav-collapsed') && railHit) { showNav(); navHover = true; arm(); }
    if (inside(searchEl(), e, 18, 18)) { showSearch(); searchHover = true; arm(); }
  }, true);
  document.addEventListener('focusin', (e) => {
    if (!isFolia()) return;
    if (sideEl()?.contains(e.target)) { showNav(); arm(); }
    if (searchEl()?.contains(e.target)) { showSearch(); arm(); }
  }, true);
  document.addEventListener('keydown', () => {
    if (!isFolia()) return;
    showNav();
    showSearch();
    arm();
  }, true);
  
  const syncTheme = () => {
    if (isFolia()) {
      if (!seenFolia) { seenFolia = true; arm(); }
    } else if (seenFolia) {
      seenFolia = false;
      if (timer) clearTimeout(timer);
      timer = 0;
      navHover = false;
      searchHover = false;
      clearIdle();
    }
  };
  new MutationObserver(syncTheme).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  syncTheme();
})();

export {
  CUSTOM_THEME_KEY, LIGHT_THEMES, REMOVED_THEME_FALLBACK, applyCustomTheme, applyCustomThemePreset,
  bindCustomThemeEditor, customPreviewColor, customThemeActiveName, importCustomTheme, isDegraded,
  lastDark, lastLight, newCustomPresetId, normalizeCustomTheme, readCustomTheme,
  renderCustomThemeGrid, sanitizeCustomHtml, saveCustomThemePreset, seedDefaultThemePacks,
  setTheme, sync, syncCustomThemeEditor, themeBase, themeBtns, themeId, themeIsLight, themePacks,
  themeSkeleton, writeCustomTheme,
  SKELETON_REGIONS, SKELETON_IDS, normalizePresetSkeleton, presetSkeletonSignature, currentSkeletonSignature,
};
registerLayer('13-theme', {
  sync, isDegraded, CUSTOM_THEME_KEY, LIGHT_THEMES, REMOVED_THEME_FALLBACK,
  normalizeCustomTheme, readCustomTheme, writeCustomTheme, sanitizeCustomHtml,
  customPreviewColor, customThemeActiveName, newCustomPresetId,
  setTheme, applyCustomTheme, applyCustomThemePreset, renderCustomThemeGrid,
  syncCustomThemeEditor, bindCustomThemeEditor, seedDefaultThemePacks,
  importCustomTheme, saveCustomThemePreset, themeBtns,
  themeId, themeBase, themeIsLight, themeSkeleton, themePacks,
  SKELETON_REGIONS, SKELETON_IDS, normalizePresetSkeleton, presetSkeletonSignature, currentSkeletonSignature,
});




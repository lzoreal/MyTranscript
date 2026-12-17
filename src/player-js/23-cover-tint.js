// 封面染色（cover-tint）· 手机主题运行层
//
// 原型：prototypes/cover-tint-2026（契约 CONTRACT.md / 版式 screens.css）。
// 这一层只做「CSS 改不出来的结构」——主题能换颜色和版式，换不出 DOM：
//   1. 三段底栏（圆钮 + 播客胶囊 + 圆钮 / 展开三段）：宿主是固定五项 #mobileNav；
//   2. 底栏长按二级菜单（#mtCtMenu）：原型专属交互，行只放「当前屏还没有的入口」；
//   3. 播客库三形态 wall / grid / list 的持久化与默认值：回封面墙只走长按菜单；
//   4. 设置页返回「来的地方」，不再一律回「我的」。
// 主题激活判定只看 data-theme-pack（手机专属包，13-theme 写的），不猜 data-theme。
import { $, audio, state } from './00-runtime.js';
import { app, navigate, routeHash, showByKey, episodesOf, readAllProgress, isFavorite, toggleFavorite, inboxCount } from './05-transport-transcript-nav.js';
import { esc, showToast } from './01-theme-reader-shell.js';
import { lazyFn, registerLayer } from './00-layers.js';
import { readJSON, writeJSON } from './15-store.js';
import { paintHomeHead, paintHomeMobile, paintLibraryMobile, paintRadioMobile, radioHue, radioTagLine, mtRecentSearches, mtClearRecentSearches, ctStationOpen, ctLiveOpen } from './21-mobile-shell.js';

const PACK = 'ct-pack-cover-tint';
const VIEW_KEY = 'myt-lib-view';

const coverHTML = lazyFn('06-catalog-feeds-search', 'coverHTML');
const mtPcAction = lazyFn('21-mobile-shell', 'mtPcAction');
const mtUnread = lazyFn('21-mobile-shell', 'mtUnread');
const mtSetReaderMode = lazyFn('21-mobile-shell', 'mtSetReaderMode');
const mtChartSheetOpen = lazyFn('21-mobile-shell', 'mtChartSheetOpen');
const addToQueue = lazyFn('07-routes-pages', 'addToQueue');

function ctIsMobile() {
  return document.documentElement.dataset.ui === 'mobile';
}
function ctPackOn() {
  return ctIsMobile() && document.documentElement.dataset.themePack === PACK;
}
function routeName() {
  const raw = String(location.hash || '').replace(/^#\/?/, '').split('?')[0];
  return raw.split('/').filter(Boolean)[0] || 'home';
}
function chev() {
  return '<span class="mp-ic" aria-hidden="true"><svg viewBox="0 0 24 24"><use href="#i-chev-r"/></svg></span>';
}
function ico(name, cls) {
  return '<span class="' + (cls || 'mp-ic') + '" aria-hidden="true"><svg viewBox="0 0 24 24"><use href="#' + name + '"/></svg></span>';
}

/* ---------- 视图形态：wall / grid / list（落盘，底栏任何点击都不改） ---------- */
let libView = 'wall';

function readLibView() {
  const raw = readJSON(VIEW_KEY, null);
  const value = typeof raw === 'string' ? raw : (raw && raw.view);
  return ['wall', 'grid', 'list'].includes(value) ? value : 'wall';
}
function setLibView(next, opts = {}) {
  const value = ['wall', 'grid', 'list'].includes(next) ? next : 'wall';
  if (value === libView && !opts.force) return;
  libView = value;
  syncLibViewFlag();
  writeJSON(VIEW_KEY, value);
  paintLibraryMobile();
  paintHomeHead('library');
  syncDock();
}
function libViewOf() {
  return libView;
}
/* 形态反射到 <html>：21 层首帧早于本模块执行，layerObject 那时还拿不到 libViewOf，
   所以它读这个 data-* 当第一来源（比跨层调用稳定，也不引入循环依赖）。 */
function syncLibViewFlag() {
  /* 只有主题包在身才把形态写进 <html>：换成别的主题时这个 data-* 必须撤掉，
     否则 21 的 ctView() 会把 wall 带进普通主题（播客库 chip 会整排消失）。 */
  if (ctPackOn()) document.documentElement.dataset.mtLibView = libView;
  else delete document.documentElement.dataset.mtLibView;
}

/* ---------- 三段底栏 ---------- */
let dockEl = null;
let pillHome = null;      // #dockPill 原来的父节点 + 下一位，切回普通主题时放回去
let navHome = null;
let dockBound = false;
let holdTimer = 0;
let holdStart = null;
let holdKey = '';
let swallowClickUntil = 0;

/* 正在听的直播台（原型 isLive）：胶囊菜单在直播态换一组行、标题改「正在直播」。 */
function liveStation() {
  const stream = state.stream;
  return stream && stream.id ? stream : null;
}

function dockMenuRows(key) {
  const goes = (route, label, icon, note) => ({ act: 'route', route, label, icon, note });
  const view = (id, label, icon) => ({ act: 'view', view: id, label, icon, on: libView === id });
  if (key === 'library') {
    return [
      view('wall', '封面墙', 'i-grid'),
      view('grid', '网格视图', 'i-grid'),
      view('list', '列表视图', 'i-list'),
      goes('discover', '发现', 'i-spark'),
      { act: 'chart', label: '排行榜', icon: 'i-chart' },
      goes('stats', '本周收听', 'i-chart'),
    ];
  }
  if (key === 'pill') {
    /* 原型 dockMenuHTML：正在听直播时这一组换成「正在直播」——睡眠定时 / 倍速 / 收藏
       这些是单集播放页的动作，直播里没有意义（收藏的是伪 current 那一集）。
       换成 电台详情 / 排行榜 / 分享，标题也跟着改。 */
    const stream = liveStation();
    if (stream) {
      return [
        { act: 'station', label: '电台详情', icon: 'i-radio' },
        { act: 'chart', label: '排行榜', icon: 'i-chart' },
        { act: 'share', label: '分享', icon: 'i-share' },
      ];
    }
    /* 原型 dockMenuHTML 的「正在播放」一组：右边带当前值（睡眠多久 / 几倍速），
       收藏那行按状态写「取消收藏这一集」。只写死标签的话，用户看不出现在的档位，
       已经收藏过的还会再点一次「收藏」——点了没变化，像是坏键。 */
    const cur = currentEpisode();
    const fav = !!(cur && isFavorite(cur.show.slug || cur.show.key, cur.ep.id));
    return [
      { act: 'pcs', pcs: 'sleep', label: '睡眠定时', icon: 'i-sleep', note: sleepMenuValue() },
      { act: 'pcs', pcs: 'rate', label: '播放速度', icon: 'i-speed', note: rateMenuValue() },
      { act: 'fav', label: fav ? '取消收藏这一集' : '收藏这一集', icon: 'i-star' },
      { act: 'queue', label: '加入队列', icon: 'i-queue' },
      { act: 'reader', label: '看文字稿', icon: 'i-book' },
      { act: 'share', label: '分享', icon: 'i-share' },
    ];
  }
  if (key === 'radio') {
    return [
      goes('discover', '发现', 'i-spark'),
      { act: 'chart', label: '排行榜', icon: 'i-chart' },
      goes('library', '播客库', 'i-library'),
      goes('stats', '本周收听', 'i-chart'),
      goes('downloads', '下载管理', 'i-download'),
    ];
  }
  /* 搜索组：原型给最近搜索与收件箱都带条数（0 就不写）。 */
  const recent = (() => { try { return mtRecentSearches().length; } catch (err) { return 0; } })();
  const inbox = (() => { try { return inboxCount(); } catch (err) { return 0; } })();
  return [
    { act: 'searchclear', label: '清空最近搜索', icon: 'i-refresh', note: recent ? String(recent) : '' },
    goes('discover', '发现', 'i-spark'),
    { act: 'chart', label: '排行榜', icon: 'i-chart' },
    goes('inbox', '收件箱', 'i-inbox', inbox ? String(inbox) : ''),
    goes('downloads', '下载管理', 'i-download'),
  ];
}

/* 胶囊菜单右侧的当前值，口径与播放页「⋯ → 更多」那张浮层一致。 */
function sleepMenuValue() {
  try {
    if (app.sleepEnd) return '本集结束';
    const until = Number(app.sleepUntil) || 0;
    if (until > Date.now()) return Math.max(1, Math.ceil((until - Date.now()) / 60000)) + ' 分钟';
  } catch (err) {}
  return '关闭';
}

function rateMenuValue() {
  let rate = 1;
  try { rate = Number(audio && audio.playbackRate) || 1; } catch (err) {}
  if (rate === 1) {
    try {
      const prefs = readJSON('myt-prefs', {}) || {};
      rate = Number(prefs.speed || prefs.rate || 1) || 1;
    } catch (err) {}
  }
  return (rate === 1 ? '1' : String(Math.round(rate * 10) / 10)) + '×';
}

/* 标题照原型：播客组的菜单叫「浏览」（组里是封面墙 / 网格 / 列表三种浏览方式）；
   胶囊组在听直播时叫「正在直播」（原型 dockMenuHTML 的 isLive 分支）。 */
function dockMenuTitle(key) {
  if (key === 'library') return '浏览';
  if (key === 'pill') return liveStation() ? '正在直播' : '正在播放';
  return key === 'radio' ? '电台' : '搜索';
}

function menuHTML(key) {
  const rows = dockMenuRows(key).map((row, i) => {
    const cur = row.on ? '<i>当前</i>' : (row.note ? '<i>' + esc(row.note) + '</i>' : '');
    return '<button type="button" class="dm-row" role="menuitem" data-dm-act="' + row.act + '"' +
      (row.view ? ' data-dm-view="' + row.view + '"' : '') +
      (row.route ? ' data-dm-route="' + row.route + '"' : '') +
      (row.pcs ? ' data-dm-pcs="' + row.pcs + '"' : '') +
      ' style="--i:' + i + '">' + ico(row.icon) + '<span>' + esc(row.label) + '</span>' + cur + '</button>';
  }).join('');
  /* 标题照原型：播客组的菜单叫「浏览」（组里是封面墙 / 网格 / 列表三种浏览方式）；
     胶囊组在听直播时叫「正在直播」（原型 dockMenuHTML 的 isLive 分支）。 */
  const title = dockMenuTitle(key);
  return '<div class="dm-h"><span>' + title +
    '</span><button type="button" class="dm-x" data-dockmenu-close aria-label="关闭">✕</button></div>' + rows;
}

function dockMenuOpen() {
  const menu = $('mtCtMenu');
  return !!(menu && !menu.hidden);
}

/* 原型 dock() 给每颗可长按的底栏件都写 aria-expanded：菜单开在哪颗上，
   哪颗就是 true。读屏用户长按后能知道「菜单已经开在你按住的这颗上」。 */
function setDockMenuAria(key) {
  document.querySelectorAll('#mtCtDock [data-dockkey]').forEach(el => {
    el.setAttribute('aria-expanded', String(!!key && el.dataset.dockkey === key));
  });
}

function closeDockMenu() {
  const menu = $('mtCtMenu');
  if (menu) menu.hidden = true;
  if (dockEl) dockEl.removeAttribute('data-menu-open');
  setDockMenuAria('');
  /* 关掉菜单后重新开始闲置计时：从菜单回到三格仍算「还在用底栏」。 */
  armDockIdle();
}

function openDockMenu(key) {
  const menu = $('mtCtMenu');
  if (!menu || !dockEl) return;
  clearDockIdle();
  menu.dataset.menu = key;
  /* 读屏：容器是 role=menu，标题同步到 aria-label（行是 role=menuitem）。 */
  menu.setAttribute('aria-label', dockMenuTitle(key));
  menu.innerHTML = menuHTML(key);
  menu.hidden = false;
  setDockMenuAria(key);
  // 重新触发入场动画：先把动画名摘掉再放回，否则第二次长按不动。
  menu.style.animation = 'none';
  void menu.offsetWidth;
  menu.style.animation = '';
  dockEl.setAttribute('data-menu-open', key);
}

function dockHTML() {
  return '<button type="button" class="mt-ib" data-mtct-dock="library" data-dockkey="library" aria-label="播客" aria-haspopup="menu" aria-expanded="false">' +
      '<span class="mp-ic mint" aria-hidden="true"><svg viewBox="0 0 24 24"><use href="#i-library"/></svg></span></button>' +
    '<div class="mt-ct-pillhost" id="mtCtPillHost"></div>' +
    '<button type="button" class="mt-ib" data-mtct-dock="search" data-dockkey="search" aria-label="搜索" aria-haspopup="menu" aria-expanded="false">' +
      '<span class="mp-ic" aria-hidden="true"><svg viewBox="0 0 24 24"><use href="#i-search"/></svg></span></button>' +
    /* 原型 TABS 只有三格：播客（wall）/ 电台 / 搜索；首页、发现、我的在原型里是二级入口，
       不走底栏。宿主 #mobileNav 是固定五项，展开态整条收起，换成这一条。 */
    '<nav class="mobile-bottom mt-ct-tabs" id="mtCtTabs" hidden></nav>' +
    '<div class="dockmenu" id="mtCtMenu" role="menu" aria-label="底栏菜单" hidden></div>';
}

function ctTabsHTML() {
  /* 三格各自带 data-dockkey（原型 app.js 652/656 的 keyOf）：长按「播客」弹 library
     菜单、长按「电台」弹 radio、长按「搜索」弹 search。少了它，展开态三格只能点、
     不能长按——用户原话「长按展开的底栏三项都没菜单，选项是有的」。 */
  const rows = [
    ['wall', '播客', 'i-library', 'library'],
    ['radio', '电台', 'i-radio', 'radio'],
    ['search', '搜索', 'i-search', 'search'],
  ];
  return rows.map(([key, name, icon, menu]) =>
    '<button type="button" data-mtct-tab="' + key + '" data-dockkey="' + menu + '"' +
      ' aria-haspopup="menu" aria-label="' + name + '">' +
      '<span class="mp-ic" aria-hidden="true"><svg viewBox="0 0 24 24"><use href="#' + icon + '"/></svg></span>' +
      '<em>' + name + '</em>' +
    '</button>').join('');
}

function ensureDock() {
  if (!ctPackOn()) { teardownDock(); return; }
  const appEl = $('app');
  const nav = $('mobileNav');
  const pill = $('dockPill');
  if (!appEl || !nav) return;
  if (!dockEl) {
    dockEl = document.createElement('footer');
    dockEl.className = 'dock';
    dockEl.id = 'mtCtDock';
    dockEl.setAttribute('data-anchor', 'dock');
    dockEl.setAttribute('data-mtct', '1');
    dockEl.setAttribute('data-dock', 'compact');
    appEl.appendChild(dockEl);
    dockEl.innerHTML = dockHTML();
    if (pill) {
      pillHome = { parent: pill.parentNode, next: pill.nextSibling };
      /* 宿主骨架里的 #dockPill 没有 data-dockkey（原型有）：长按判定靠
         closest('[data-dockkey]')，缺了它「按住胶囊弹菜单」整条路是死的，
         而展开态两枚圆钮又是藏起来的——等于展开后没有任何可长按的目标。 */
      pill.setAttribute('data-dockkey', 'pill');
      pill.setAttribute('aria-haspopup', 'menu');
      $('mtCtPillHost').appendChild(pill);
    }
    if (nav) {
      navHome = { parent: nav.parentNode, next: nav.nextSibling };
      dockEl.appendChild(nav);
    }
    if (!dockBound) { dockBound = true; bindDock(); }
  }
  syncDock();
}

function teardownDock() {
  if (!dockEl) return;
  clearDockIdle();
  delete document.documentElement.dataset.ctDock;
  const pill = $('dockPill');
  if (pill && pillHome && pillHome.parent) pillHome.parent.insertBefore(pill, pillHome.next || null);
  const nav = $('mobileNav');
  if (nav && navHome && navHome.parent) navHome.parent.insertBefore(nav, navHome.next || null);
  dockEl.remove();
  dockEl = null;
  pillHome = null;
  navHome = null;
}

/* 展开态闲置多久自动收回：用户要求「不要下箭头按钮，过一段时间没操作自动收回」。
   取 5 秒——够看清楚三格、又不至于把底栏一直撑在屏幕上；任何点在底栏上的动作、
   导航、菜单关闭都会重新计时。 */
const DOCK_AUTOCOLLAPSE_MS = 5000;
let dockIdleTimer = 0;

function clearDockIdle() {
  if (dockIdleTimer) { clearTimeout(dockIdleTimer); dockIdleTimer = 0; }
}

function armDockIdle() {
  clearDockIdle();
  if (!dockEl || dockEl.dataset.dock !== 'tabs') return;
  dockIdleTimer = setTimeout(() => {
    dockIdleTimer = 0;
    if (!dockEl || dockEl.dataset.dock !== 'tabs') return;
    /* 二级菜单开着时不动它：菜单本身就是「正在操作」的证据。 */
    const menu = $('mtCtMenu');
    if (menu && !menu.hidden) return;
    dockEl.dataset.dock = 'compact';
    syncDock();
  }, DOCK_AUTOCOLLAPSE_MS);
}

function syncDock() {
  if (!dockEl) return;
  const mode = dockEl.dataset.dock || 'compact';
  const nav = $('mobileNav');
  if (nav) nav.setAttribute('data-dockmode', mode);
  /* 提示条（toast）是 #shellMount 的直属子节点、和 #app 平级，够不到底栏的兄弟关系；
     展开态底栏比收起态高 58px（实测 743–812 → 677–812），主题 CSS 只有知道这个状态
     才能把 toast 抬到胶囊上沿之上。 */
  document.documentElement.dataset.ctDock = mode;
  /* 展开态两枚圆钮都收起（原型形态）：收回只靠「过一段时间没操作自动收回」，
     不再把左圆钮变成下箭头。收起态恢复「展开底栏」。 */
  const left = dockEl.querySelector('[data-mtct-dock="library"]');
  if (left) {
    left.setAttribute('aria-label', '展开底栏');
    left.classList.toggle('active', mode !== 'tabs' && routeName() === 'library');
  }

  /* 原型展开态的三格标签（播客 / 电台 / 搜索）。宿主五项底栏在展开态整条收起，
     这几格是我们自己画的；收起态它不存在。 */
  const tabs = $('mtCtTabs');
  if (tabs) {
    if (!tabs.dataset.built) { tabs.innerHTML = ctTabsHTML(); tabs.dataset.built = '1'; }
    tabs.hidden = mode !== 'tabs';
    /* 原型 tabOf()：电台/台站/直播 → 电台，搜索 → 搜索，其余一律算「播客」
       （首页、单集、我的也都点亮播客那一格，不是「没有选中」）。 */
    const key = routeName() === 'radio' || routeName() === 'station' || routeName() === 'live' ? 'radio'
      : routeName() === 'search' ? 'search' : 'wall';
    [...tabs.querySelectorAll('[data-mtct-tab]')].forEach(btn => {
      btn.classList.toggle('active', !!key && btn.dataset.mtctTab === key);
    });
  }

  if (mode === 'tabs') {
    // 原型 app.js 555：展开态的胶囊在播放键右侧多一颗「下一集」，收起态没有。
    const row = dockEl.querySelector('#dockPill .pillrow');
    if (row && !row.querySelector('[data-mtct-next]')) {
      const next = document.createElement('span');
      next.className = 'mt-ct-next';
      next.setAttribute('data-mtct-next', '1');
      next.setAttribute('role', 'button');
      next.setAttribute('aria-label', '下一集');
      /* 「下一集」用双三角（⏭ 无竖条），比单三角 + 细竖条在小尺寸下更认得出；
         主题把 stroke 清空，细竖条只剩 1px 会被看成噪点。 */
      next.innerHTML = '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true">' +
        '<path d="M4.4 6.4l7 5.6-7 5.6z" fill="currentColor"/>' +
        '<path d="M12.6 6.4l7 5.6-7 5.6z" fill="currentColor"/></svg>';
      row.appendChild(next);
    }
  } else {
    const stale = dockEl.querySelector('[data-mtct-next]');
    if (stale) stale.remove();
  }

  syncDockPlay();
  if (mode === 'tabs') armDockIdle();
  else clearDockIdle();
}

/* 胶囊里的播放键：宿主只给了一颗写死的三角（.playbtn 的 svg 被 .dock 规则藏掉，
   用伪元素画直角三角形），播放中也不会变暂停——原型是 44pt 圆钮里的实心 ⏸/▶。
   这里自己画一颗，按 audio.paused 换图标；点它只暂停/继续，不展开播放器。 */
const MT_CT_PLAY_SVG = '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true">' +
  '<path d="M8.4 5.2c0-.9 1-1.4 1.7-.9l9.1 6.1c.7.5.7 1.5 0 2l-9.1 6.1c-.7.5-1.7 0-1.7-.9V5.2z" fill="currentColor"/></svg>';
const MT_CT_PAUSE_SVG = '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true">' +
  '<rect x="6.6" y="4.6" width="3.9" height="14.8" rx="1.4" fill="currentColor"/>' +
  '<rect x="13.5" y="4.6" width="3.9" height="14.8" rx="1.4" fill="currentColor"/></svg>';

function syncDockPlay() {
  if (!dockEl) return;
  const row = dockEl.querySelector('#dockPill .pillrow');
  if (!row) return;
  let play = row.querySelector('[data-mtct-play]');
  if (!play) {
    play = document.createElement('span');
    play.className = 'mt-ct-play';
    play.setAttribute('data-mtct-play', '1');
    play.setAttribute('role', 'button');
    const anchor = row.querySelector('[data-mtct-next]') || row.querySelector('.playbtn');
    row.insertBefore(play, anchor || null);
  }
  const paused = typeof audio === 'undefined' || !audio || audio.paused;
  play.innerHTML = paused ? MT_CT_PLAY_SVG : MT_CT_PAUSE_SVG;
  play.setAttribute('aria-label', paused ? '播放' : '暂停');
  play.dataset.playing = paused ? '0' : '1';
}

function toggleDockForm() {
  if (!dockEl) return;
  const next = dockEl.dataset.dock === 'tabs' ? 'compact' : 'tabs';
  dockEl.dataset.dock = next;
  closeDockMenu();
  syncDock();
}

/* 长按 460ms（原型 §2.1）：移动 > 8px 取消；触发后 600ms 内的 click 被吞掉。 */
function bindDock() {
  /* 胶囊里的播放键在捕获阶段就截住：宿主给 #dockPill 的 click 会展开播放器，
     同层冒泡拦不住它，必须抢在它之前 stopPropagation。 */
  document.addEventListener('click', event => {
    const hit = event.target && event.target.closest && event.target.closest('[data-mtct-play]');
    if (!hit) return;
    event.preventDefault();
    event.stopPropagation();
    try {
      if (typeof audio === 'undefined' || !audio) return;
      if (audio.paused) audio.play();
      else audio.pause();
    } catch (err) {}
  }, true);
  /* 播放/暂停事件不冒泡，用捕获监听；播放状态一变就换图标。 */
  document.addEventListener('play', () => syncDockPlay(), true);
  document.addEventListener('pause', () => syncDockPlay(), true);
  document.addEventListener('ended', () => syncDockPlay(), true);

  const pressStart = (event) => {
    const keyed = event.target.closest('[data-dockkey]');
    if (!keyed || !dockEl) return;
    /* 点在底栏任何一颗粒上都是「还在操作」，闲置计时顺延。 */
    armDockIdle();
    /* 菜单已经开着时不再换一张：原型 dmOpen 前的 pointerdown 直接 return，
       否则长按另一格会把手上的菜单顶掉，看起来像误触。 */
    if (dockMenuOpen()) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    holdKey = keyed.dataset.dockkey || '';
    holdStart = { x: event.clientX, y: event.clientY };
    clearTimeout(holdTimer);
    holdTimer = setTimeout(() => {
      holdTimer = 0;
      if (!holdKey) return;
      openDockMenu(holdKey);
      swallowClickUntil = Date.now() + 600;
      if (navigator.vibrate) { try { navigator.vibrate(8); } catch (err) {} }
    }, 460);
  };
  const pressMove = (event) => {
    if (!holdStart || !holdTimer) return;
    if (Math.abs(event.clientX - holdStart.x) > 8 || Math.abs(event.clientY - holdStart.y) > 8) {
      clearTimeout(holdTimer); holdTimer = 0; holdKey = ''; holdStart = null;
    }
  };
  const pressEnd = () => {
    if (holdTimer) { clearTimeout(holdTimer); holdTimer = 0; }
    holdStart = null; holdKey = '';
  };
  document.addEventListener('pointerdown', pressStart, true);
  document.addEventListener('pointermove', pressMove, { capture: true, passive: true });
  document.addEventListener('pointerup', pressEnd, true);
  document.addEventListener('pointercancel', pressEnd, true);
  /* 安卓 WebView 长按到 500ms 会先发 contextmenu，部分机型随后再补一个 pointercancel；
     光靠 460ms 计时器在真机上是「有时弹、有时不弹」。contextmenu 这条路与原型一致，
     顺便挡掉长按弹出的「复制/全选」系统菜单。 */
  document.addEventListener('contextmenu', event => {
    const keyed = event.target && event.target.closest && event.target.closest('[data-dockkey]');
    if (!keyed || !dockEl) return;
    event.preventDefault();
    if (holdTimer) { clearTimeout(holdTimer); holdTimer = 0; }
    holdStart = null;
    holdKey = '';
    openDockMenu(keyed.dataset.dockkey || '');
    swallowClickUntil = Date.now() + 600;
  }, true);

  document.addEventListener('click', event => {
    const el = event.target;
    if (!el || !el.closest) return;
    if (Date.now() < swallowClickUntil) {
      // 菜单内的行例外：长按松手后立刻点行必须生效（原型同规则）。
      if (!el.closest('#mtCtMenu')) { event.stopPropagation(); event.preventDefault(); return; }
    }
    if (el.closest('[data-dockmenu-close]')) { closeDockMenu(); event.stopPropagation(); return; }
    const row = el.closest('#mtCtMenu [data-dm-act]');
    if (row) {
      event.preventDefault(); event.stopPropagation();
      runMenuRow(row);
      return;
    }
    if (el.closest('#mtCtMenu')) return;
    /* 菜单开着：菜单外的任何一次点击只做一件事——收起菜单，并吞掉这次点击。
       这是原型 app.js 2545-2550 的硬规则（也和系统 popover 一致）：点页面卡片不该
       顺手跳页，点底栏三格不该顺手切页或收起（否则菜单还悬在收起后的底栏上方）。 */
    if (dockMenuOpen()) {
      closeDockMenu();
      event.preventDefault();
      /* 菜单外的点击必须连「同一节点上的其他 document 级委托」一起停掉：
         21 / 23 自己都挂着 click 委托（视图切换、分段条、卡片跳页），
         stopPropagation 只挡别的节点，同节点的监听器照样会跑。 */
      event.stopImmediatePropagation();
      event.stopPropagation();
      return;
    }
    /* 胶囊本体（不是播放 / 下一集两颗键）：原型 data-act="openPlayer"。
       以前点它只把焦点丢给宿主的 #play（手机上不可见），看起来完全没反应——
       用户收起播放页以后，底栏这颗胶囊就是唯一的「回到正在播放」入口。 */
    if (el.closest('#dockPill') && !el.closest('[data-mtct-play]') && !el.closest('[data-mtct-next]')) {
      event.preventDefault(); event.stopPropagation();
      /* 原型 openPlayer：在听直播就进直播页，否则进这一集的播放页。 */
      const stream = liveStation();
      if (stream) { ctLiveOpen(stream.id); return; }
      const cur = currentEpisode();
      if (cur) navigate('player', [cur.show.slug || cur.show.key || cur.show.id, cur.ep.id]);
      else showToast('还没有正在播放的单集', 1600);
      return;
    }
    if (el.closest('[data-mtct-next]')) {
      event.preventDefault(); event.stopPropagation();
      if (typeof playNextAuto === 'function') playNextAuto(false);
      return;
    }
    const left = el.closest('[data-mtct-dock="library"]');
    if (left) { event.preventDefault(); toggleDockForm(); return; }
    const search = el.closest('[data-mtct-dock="search"]');
    if (search) {
      /* 原型这颗就是 data-route="search"：点它只负责去搜索页。
         以前「停在网格/列表时先把 libView 弹回封面墙」是自作聪明——底栏任何点击
         都不该改形态（原型 app.js 2034 的注释），而且第一下还留在播客库，
         用户看到的是「点了搜索却只把视图换了」。回封面墙走长按「播客」菜单。 */
      event.preventDefault();
      navigate('search');
      return;
    }
    /* 展开态三格：同一个目的地再点一次 = 收起（原型 app.js 1917）；换目的地就导航。 */
    const ctTab = el.closest('#mtCtTabs [data-mtct-tab]');
    if (ctTab) {
      event.preventDefault(); event.stopPropagation();
      const key = ctTab.dataset.mtctTab;
      const here = routeName() === 'library' ? 'wall' : routeName();
      if (key === here) { dockEl.dataset.dock = 'compact'; syncDock(); return; }
      if (key === 'wall') navigate('library');
      else navigate(key);
    }
  }, true);
}

function runMenuRow(row) {
  closeDockMenu();
  const act = row.dataset.dmAct;
  if (act === 'view') { setLibView(row.dataset.dmView, { force: true }); if (routeName() !== 'library') navigate('library'); return; }
  if (act === 'route') { navigate(row.dataset.dmRoute || 'home'); return; }
  if (act === 'chart') { if (typeof mtChartSheetOpen === 'function') mtChartSheetOpen(true); return; }
  if (act === 'station') {
    /* 直播态胶囊菜单的「电台详情」（原型 dockMenuAct 的 station 行）。 */
    const stream = liveStation();
    if (!stream) { showToast('现在没有在听的电台', 1600); return; }
    ctStationOpen(stream.id);
    return;
  }
  if (act === 'pcs') { if (typeof mtPcAction === 'function') mtPcAction(row.dataset.dmPcs); return; }
  if (act === 'reader') { if (typeof mtSetReaderMode === 'function') mtSetReaderMode(true); return; }
  if (act === 'queue') {
    const cur = currentEpisode();
    if (!cur) { showToast('还没有正在播放的单集', 1600); return; }
    if (typeof addToQueue === 'function') addToQueue(cur.show, cur.ep);
    return;
  }
  if (act === 'fav') {
    const cur = currentEpisode();
    if (!cur) { showToast('还没有正在播放的单集', 1600); return; }
    /* 原型 dockMenuAct：直接从菜单翻转收藏。以前这里是去点播放页那颗 ☆，
       没打开播放页时就只剩一句「收藏入口要先打开播放页」——用户点的是收藏，
       不该被要求先换一页。 */
    const on = toggleFavorite(cur.show.slug || cur.show.key, cur.ep.id);
    showToast(on ? '已收藏这一集' : '已取消收藏', 1600);
    return;
  }
  if (act === 'share') {
    /* 原型「分享」开四行抽屉（链接 / 带当前时间 / 系统分享 / 分享卡），
       原来只把 location.href 塞进剪贴板——在首页长按分享，复制的还是首页地址。 */
    if (typeof mtPcAction === 'function') { mtPcAction('share'); return; }
    const href = location.href;
    const copy = lazyFn('05-transport-transcript-nav', 'copyPlain');
    if (typeof copy === 'function') { copy(href); return; }
    try { navigator.clipboard.writeText(href); showToast('链接已复制'); } catch (err) { showToast('复制失败', 1600); }
    return;
  }
  if (act === 'searchclear') {
    /* 真正的键是 myt-search-recent（21 层 mtRecentSearches 读它）；原来写
       myt-recent-search，清了个不存在的列表还弹「已清空」——假成功。 */
    if (typeof mtClearRecentSearches === 'function') { mtClearRecentSearches(); showToast('最近搜索已清空'); return; }
    showToast('最近搜索已清空');
  }
}

function currentEpisode() {
  const show = state.show || null;
  const ep = state.current || null;
  if (!show || !ep) return null;
  return { show, ep };
}

/* ---------- 封面墙（二维无限 + 六档镜头） ----------
   算法照原型 app.js：逻辑网格固定 4 栏拼贴（ROWS 里是 1 / 2 格宽的排法），
   镜头只改格子边长、缝恒 3pt；偏移 x/y 由这里自己管（可正可负，所以不用滚动条）；
   内容 = (行 r, 列块 b, 行内第 k 格) 的纯函数，拖多远回来都还是同一张。 */
const WALL_ROWS = [[1, 1, 1, 1], [2, 1, 1], [1, 2, 1], [1, 1, 2], [1, 1, 1, 1], [2, 2], [1, 1, 2], [1, 2, 1], [1, 1, 1, 1], [2, 1, 1]];
const WALL_GAP = 3;
const WALL_COLS = 4;
const WALL_ZOOMS = [2, 3, 4, 5, 6, 8];       // 屏幕可见栏数（镜头六档）
const HERO_R = 2, HERO_K = 1;
const WALL_TITLE_TOP = 176;                 // 首页 hero 停在视口顶往下 176pt（原型 wallPark）
/* 墙从视口顶（负 190）起铺，而不是从顶栏下沿（y=24）起：主题 CSS 的
   `.mp-wall { top: -190px; height: calc(100% + 190px) }` 就是这条。
   内联只补高度，位置交给 CSS（内联 top:0 会把它顶掉，实测是第一排封面被裁 44px）。 */
const WALL_RISE = 190;

const wall = { root: null, cells: null, kind: 'shows', pool: [], x: 0, y: 0, z: 1, w: 0, h: 0, px: 0, py: 0, drag: null, pinch: null, raf: 0 };

function wallMod(n, m) { return ((n % m) + m) % m; }
function wallStep(n) {
  return [3, 5, 7, 1].find(step => {
    const gcd = (a, b) => (b ? gcd(b, a % b) : a);
    return gcd(step, n) === 1;
  }) || 1;
}
function wallGeo() {
  const cellBase = (wall.w - WALL_GAP * (WALL_COLS - 1)) / WALL_COLS;
  const cell = cellBase * wall.z;
  return { cell, pitch: cell + WALL_GAP, base: cellBase };
}
function wallDensity(cell) { return cell <= 74 ? 'tiny' : cell >= 118 ? 'big' : 'mid'; }
function wallContentAt(r, b, k, rowLen) {
  const n = wall.pool.length;
  if (!n) return null;
  const idx = wallMod(r * 5 + wallStep(n) * (b * rowLen + k), n);
  return wall.pool[idx];
}
/* 墙上的「继续收听」：原型墙也就是首页，hero 不是一个区块而是第 3 行的 2 栏格。
   有正在播的用正在播，没有就取最近一条 progress；连进度都没有就取第一档订阅，
   这一格仍然要出现在首屏——否则首页顶部永远是一堆无主封面。 */
function wallHeroInfo() {
  try {
    const all = readAllProgress() || {};
    let key = state.audioKey || '';
    let ep = state.current || null;
    let show = state.show || null;
    if (!key && ep && show) key = show.slug + ':' + ep.id;
    if (!key) {
      const pick = Object.entries(all).sort((a, b) => Number(b[1]?.at || 0) - Number(a[1]?.at || 0))[0];
      if (pick) key = pick[0];
    }
    let rec = all[key] || {};
    if ((!ep || !show) && key) {
      const idx = key.indexOf(':');
      const slug = idx > 0 ? key.slice(0, idx) : key;
      const epId = idx > 0 ? key.slice(idx + 1) : '';
      show = showByKey(slug) || show;
      ep = (episodesOf(show) || []).find(item => item.id === epId) || ep;
    }
    if (!ep && show) ep = (episodesOf(show) || [])[0];
    if (!ep || !show) return null;
    const t = Number(rec.t) || 0;
    const d = Number(rec.d) || Number(ep.duration) || 0;
    const pct = d > 0 ? Math.max(2, Math.min(100, Math.round(t / d * 100))) : 0;
    const left = d > 0 ? Math.max(0, Math.round((d - t) / 60)) : 0;
    return {
      show, ep, key: show.slug || '', id: ep.id, title: rec.title || ep.title || '',
      showName: rec.show || show.name || '', pct, left, t: Math.round(t),
    };
  } catch (err) { return null; }
}
function wallHeroHTML(hero, x, y, w, h) {
  const style = 'transform:translate(' + x.toFixed(1) + 'px,' + y.toFixed(1) + 'px);width:' + w.toFixed(1) + 'px;height:' + h.toFixed(1) + 'px';
  const artPx = Math.min(1200, Math.max(96, Math.round(w * 3)));
  return '<div class="mp-pcell mp-herocell" data-wall="1" role="button" tabindex="0" data-play-episode' +
    ' data-key="' + esc(hero.key) + '" data-ep="' + esc(hero.id) + '" data-t="' + Number(hero.t) + '" style="' + style + '">' +
    '<div class="mp-cell-wrap">' + wallArt(hero.show, artPx) +
    '<div class="mp-herocell-body">' +
      '<span class="mp-herocell-top"><span class="mp-herocell-kicker">继续收听</span>' +
        '<button type="button" class="mp-herocell-more" data-hero-more="1">全部' + chev() + '</button></span>' +
      '<span class="mp-herocell-title">' + esc(hero.title) + '</span>' +
      '<span class="mp-herocell-show">' + esc(hero.showName) + '</span>' +
      '<span class="mp-herocell-meta"><span class="mp-herocell-prog"><i style="width:' + hero.pct + '%"></i></span>' +
        '<em>' + (hero.left ? '剩 ' + hero.left + ' 分钟' : '已听完') + '</em></span>' +
    '</div>' +
    '<span class="mp-herocell-play" aria-hidden="true">' + ico('i-play') + '</span>' +
    '</div></div>';
}
function wallArt(item, size) {
  try {
    const base = item.__art || item;
    /* 有的节目只有单集带封面（show.artwork 空），墙上会退回首字母大色块；
       原型每个格子都是真封面，这里按「节目 → 最新一集带图」补一次。 */
    let art = item.__art ? (item.img || base.artwork || '') : (base.artwork || '');
    if (!art) {
      const eps = (typeof episodesOf === 'function' ? episodesOf(base) : []) || [];
      const ep = eps.find(e => e && e.img);
      if (ep) art = ep.img;
    }
    const target = Object.assign({}, base, { artwork: art || base.artwork || '' });
    return coverHTML(target, 'mp-cell-art', size);
  } catch (err) { return ''; }
}
/* 电台格：与播客格同一套版式（满铺频道卡 + 左下角圆形徽标 + 台名 + 当前在播），
   但满铺的不是站外 favicon——台标很多 403/404、还有白底透明图，整格铺上去就成了
   「一屏 favicon 墙」。这里画品牌色块 + 声波纹理 + 大序号，台名压在左下角，
   正在听的那一格才有薄荷环与频谱。 */
function wallRadioArt(station) {
  const raw = String(station.name || '?');
  const letters = (raw.match(/[A-Za-z]/g) || []).slice(0, 3).join('').toUpperCase();
  const seq = letters || raw.trim().slice(0, 1) || '?';
  const hue = typeof radioHue === 'function' ? radioHue(station) : 210;
  return '<span class="mp-cell-art mp-cell-art-gen mp-rchan" data-hue="' + hue + '" style="--rh:' + hue + '"><b>' + esc(seq) + '</b><i class="mp-rwave" aria-hidden="true"></i></span>';
}
/* 台标失败就摘掉叠层：底下的首字母台花本来就在，不需要再造一个。 */
function wallFixBrokenArt() {
  if (!wall.cells) return;
  wall.cells.querySelectorAll('img.mp-cell-logo').forEach(img => {
    const drop = () => { if (img.parentNode) img.remove(); };
    img.addEventListener('error', drop, { once: true });
    if (img.complete && img.naturalWidth === 0) drop();
  });
}
function wallRadioCellHTML(station, x, y, w, h, sp) {
  const style = 'transform:translate(' + x.toFixed(1) + 'px,' + y.toFixed(1) + 'px);width:' + w.toFixed(1) + 'px;height:' + h.toFixed(1) + 'px';
  const playing = !!(state.stream && state.stream.id === station.id);
  return '<button type="button" class="mp-rrow' + (playing ? ' on' : '') + '" data-wall="1" data-sp="' + sp + '" data-radio-row="' + esc(station.id) + '" style="' + style + '">' +
    '<div class="mp-cell-wrap">' + wallRadioArt(station) +
    '<span class="mp-rlogo" aria-hidden="true">' +
    '<svg viewBox="0 0 24 24"><rect x="2.6" y="7.4" width="18.8" height="13" rx="3.2"/><path d="M4.4 7.2 16 2.8"/><circle cx="9.6" cy="14.4" r="2.9"/><path d="M14.4 12.2h4.2v2.6h-4.2z"/></svg>' +
    '</span>' +
    '<span class="mp-rtext"><span class="mp-rname">' + esc(station.name || '') + '</span>' +
    '<span class="mp-rnow">' + esc(typeof radioTagLine === 'function' ? radioTagLine(station) : '') + '</span></span>' +
    '</div>' + (playing ? '<i class="mp-eq" aria-hidden="true"><s></s><s></s><s></s></i>' : '') + '</button>';
}
function wallCellHTML(item, x, y, w, h, sp) {
  if (wall.kind === 'radio') return wallRadioCellHTML(item, x, y, w, h, sp);
  const style = 'transform:translate(' + x.toFixed(1) + 'px,' + y.toFixed(1) + 'px);width:' + w.toFixed(1) + 'px;height:' + h.toFixed(1) + 'px';
  const slug = item.slug || item.key || '';
  /* 封面墙格子按「格子实际像素 × 3」要图：以前 2×2 大格只按 9px 取图，CDN 缩略图被
     拉伸成整格，真机上一片糊。小格也至少 96px，避免任何一档镜头下出现马赛克。
     大格不设 420 这种上限：1080p 真机上 390pt 宽的大格需要 ~1170px 才不发虚。 */
  const artPx = Math.min(1200, Math.max(96, Math.round(w * 3)));
  /* 整面墙一律铺封面（2026-12-11 停用编辑卡）：以前每 5 格按格子坐标取模插一张
     纯品牌色文字卡（分类/节目名/最新一集/时长），同一档节目的卡和封面格紧挨着排，
     看上去就是「同样的节目有的有封面、有的没封面」。用户要求全铺封面，编辑卡下线；
     原型那条 `mod(r·3+b·7+k·11,5)===0` 的节奏规则一并删除。
     墙只画「节目」段：单集 / 主播 / 新 N 是 21 层画的行列表（原型 wallScreen），
     所以这里不再有「给单集铺所属节目封面 + 底部标题」那套兜底。 */
  const unread = typeof mtUnread === 'function' ? mtUnread(item) : 0;
  return '<button type="button" class="mp-pcell" data-wall="1" data-open-podcast="' + esc(slug) + '" data-sp="' + sp + '" style="' + style + '">' +
    '<div class="mp-cell-wrap">' + wallArt(item, artPx) +
    (unread ? '<span class="mp-cell-badge">' + (unread > 99 ? '99+' : unread) + '</span>' : '') +
    '</div></button>';
}

/* 墙的移动只改容器 transform，不重画格子。
   原来 touchmove 每帧调 wallPaint：整面 innerHTML 重写、每张封面重新建 <img>，
   真机拖动直接掉到个位数帧率。现在格子相对 wall.px/py 定位，手指移动只平移这层；
   只有跑出预铺缓冲（约 0.6 屏宽 / 0.3 屏高）才在最靠近当前位移的位置重铺一次，
   松手也不再每帧重建。 */
function wallOffset(scale, originX, originY) {
  if (!wall.cells) return;
  const dx = wall.px - wall.x;
  const dy = wall.py - wall.y;
  let t = 'translate3d(' + dx.toFixed(2) + 'px,' + dy.toFixed(2) + 'px,0)';
  if (scale && scale !== 1) t += ' scale(' + scale.toFixed(4) + ')';
  wall.cells.style.transformOrigin = scale && scale !== 1
    ? originX.toFixed(2) + 'px ' + originY.toFixed(2) + 'px'
    : '0 0';
  wall.cells.style.transform = t;
}

function wallCenterKey() {
  const g = wallGeo();
  return String((wallContentAt(Math.floor((wall.h / 2 + wall.y) / g.pitch), 0, 0, WALL_COLS) || {}).slug || '');
}
function wallSyncCenter() {
  if (!wall.cells) return;
  wall.cells.dataset.center = wallCenterKey();
}
/* hero 不在视口里时，底栏上方浮一颗「↩ 继续收听」。判定只按几何，
   不依赖滚动事件——墙是 transform 平移，不是滚动容器。 */
function wallSyncRecenter() {
  const btn = wall.root && wall.root.querySelector('.wall-recenter');
  if (!btn) return;
  const g = wallGeo();
  const rootTop = wall.root ? wall.root.getBoundingClientRect().top : 0;
  const top = rootTop + HERO_R * g.pitch - wall.y;
  btn.hidden = !!(top > -g.cell * 0.35 && top < wall.h - g.cell * 0.5);
}
function wallPark() {
  const g = wallGeo();
  const rootTop = wall.root ? wall.root.getBoundingClientRect().top : 0;
  wall.x = 0;
  wall.y = HERO_R * g.pitch + rootTop - WALL_TITLE_TOP;
  wallSchedule();
}
function wallEnsureRecenter() {
  if (!wall.root || wall.root.querySelector('.wall-recenter')) return;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'wall-recenter';
  btn.dataset.wallRecenter = '1';
  btn.innerHTML = '<svg class="mp-ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M9.2 5.6 3.6 12l5.6 6.4"/><path d="M3.8 12H15"/></svg><span>继续收听</span>';
  btn.hidden = true;
  wall.root.appendChild(btn);
}

function wallPaint() {
  wall.raf = 0;
  if (!wall.root || !wall.cells) return;  const g = wallGeo();
  // 上下各多铺 5 行、左右各多铺 2 个四格块：一次滑动在半屏内都能只靠 transform 走完，
  // 不会滑到一半就在手指底下重铺 innerHTML。
  const rows = Array.from({ length: Math.ceil(wall.h / g.pitch) + 10 }, (_, i) => Math.floor(wall.y / g.pitch) - 5 + i);
  const b0 = Math.floor(wall.x / (g.pitch * WALL_COLS)) - 2;
  const b1 = Math.floor((wall.x + wall.w) / (g.pitch * WALL_COLS)) + 2;
  const density = wallDensity(g.cell);
  const hero = wall.kind === 'radio' ? null : wallHeroInfo();
  let html = '';
  for (const r of rows) {
    const def = WALL_ROWS[wallMod(r, WALL_ROWS.length)];
    let off = 0;
    for (let k = 0; k < def.length; k++) {
      const sp = def[k];
      const o = off;
      off += sp;
      for (let b = b0; b <= b1; b++) {
        if (hero && r === HERO_R && b === 0 && k === HERO_K) {
          html += wallHeroHTML(hero,
            (b * WALL_COLS + o) * g.pitch - wall.x,
            r * g.pitch - wall.y,
            sp * g.cell + (sp - 1) * WALL_GAP,
            g.cell);
          continue;
        }
        const content = wallContentAt(r, b, k, def.length);
        if (!content) continue;
        html += wallCellHTML(content,
          (b * WALL_COLS + o) * g.pitch - wall.x,
          r * g.pitch - wall.y,
          sp * g.cell + (sp - 1) * WALL_GAP,
          g.cell, sp);
      }
    }
  }
  wall.cells.innerHTML = html;
  wall.px = wall.x;
  wall.py = wall.y;
  wall.cells.style.transformOrigin = '0 0';
  wall.cells.style.transform = 'translate3d(0,0,0)';
  wallFixBrokenArt();
  wall.cells.dataset.density = density;
  wall.cells.dataset.center = wallCenterKey();
  wall.cells.style.setProperty('--wz', String(wall.z));
  wallSyncRecenter();
}

function wallNeedsReflow() {
  return Math.abs(wall.x - wall.px) > wall.w * 1.3 || Math.abs(wall.y - wall.py) > wall.h * 0.5;
}

function sum(list) { return list.reduce((all, n) => all + n, 0); }

function wallSchedule() {
  if (wall.raf) return;
  wall.raf = requestAnimationFrame(wallPaint);
}

function wallZoomTo(nextZ, ax, ay) {
  const g = wallGeo();
  const pitchNow = g.pitch;
  const cellBase = g.base;
  const pitchNext = cellBase * nextZ + WALL_GAP;
  const k = pitchNext / pitchNow;
  wall.x = (ax + wall.x) * k - ax;
  wall.y = (ay + wall.y) * k - ay;
  wall.z = nextZ;
  wallSchedule();
}

function wallBind() {
  const root = wall.root;
  if (!root || root.dataset.bound) return;
  root.dataset.bound = '1';

  /* 双指捏合：竖向拖动会先发 pointercancel（WebView 把横向判成滚动），
     所以触摸手势必须自己 preventDefault，用 touchstart/touchmove 收尾。 */
  root.addEventListener('touchstart', event => {
    if (event.touches.length === 2) {
      const [a, b] = event.touches;
      const rect = root.getBoundingClientRect();
      wall.pinch = {
        d: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY),
        z: wall.z,
        scale: 1,
        cx: (a.clientX + b.clientX) / 2,
        cy: (a.clientY + b.clientY) / 2,
        ox: (a.clientX + b.clientX) / 2 - rect.left,
        oy: (a.clientY + b.clientY) / 2 - rect.top,
      };
      wall.drag = null;
      event.preventDefault();
    } else if (event.touches.length === 1 && !wall.pinch) {
      wall.drag = { x: event.touches[0].clientX, y: event.touches[0].clientY, ox: wall.x, oy: wall.y, moved: false };
    }
  }, { passive: false });

  root.addEventListener('touchmove', event => {
    if (wall.pinch && event.touches.length === 2) {
      const [a, b] = event.touches;
      const d = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
      const ratio = wall.pinch.d ? d / wall.pinch.d : 1;
      const next = Math.max(0.45, Math.min(2.2, wall.pinch.z * ratio));
      /* 捏合期间也只缩放已铺好的格子；松手吸附到档位时再按新镜头重铺。 */
      wall.pinch.scale = next / wall.pinch.z;
      wallOffset(wall.pinch.scale, wall.pinch.ox, wall.pinch.oy);
      event.preventDefault();
      return;
    }
    if (wall.drag && event.touches.length === 1) {
      const t = event.touches[0];
      const dx = t.clientX - wall.drag.x;
      const dy = t.clientY - wall.drag.y;
      if (Math.abs(dx) + Math.abs(dy) > 6) wall.drag.moved = true;
      wall.x = wall.drag.ox - dx;
      wall.y = wall.drag.oy - dy;
      // 绝大多数拖动只在预铺范围内平移；跑出去才在当前位置重铺一次。
      if (wallNeedsReflow()) wallPaint();
      else wallOffset();
      event.preventDefault();
    }
  }, { passive: false });

  const end = () => {
    if (wall.pinch) {
      // 松手吸附到最近一档（按对数距离）：镜头只在 2/3/4/5/6/8 栏六档间跳。
      const visible = 4 / (wall.pinch.z * wall.pinch.scale);
      let best = WALL_ZOOMS[0];
      let bestD = Infinity;
      WALL_ZOOMS.forEach(cols => {
        const d = Math.abs(Math.log(cols) - Math.log(visible));
        if (d < bestD) { bestD = d; best = cols; }
      });
      const targetZ = 4 / best;
      wallZoomTo(targetZ, wall.pinch.cx, wall.pinch.cy);
      if (Math.abs(targetZ - wall.pinch.z) < 0.0001) wallOffset();
      wall.pinch = null;
    }
    if (wall.drag) {
      wall.drag = null;
      wallSyncCenter();
      // 位移很小就保持这层 transform，不为了「收拾现场」再重建一整面墙。
      if (Math.abs(wall.x - wall.px) > wall.w * 0.9 || Math.abs(wall.y - wall.py) > wall.h * 0.45) wallPaint();
    }
  };
  root.addEventListener('touchend', end);
  root.addEventListener('touchcancel', end);

  // 桌面/触控板：Ctrl+滚轮一次一档（调试与评审用）。
  root.addEventListener('wheel', event => {
    if (!event.ctrlKey) return;
    event.preventDefault();
    const visible = 4 / wall.z;
    const idx = WALL_ZOOMS.indexOf(WALL_ZOOMS.reduce((a, b) => Math.abs(b - visible) < Math.abs(a - visible) ? b : a));
    const next = WALL_ZOOMS[Math.max(0, Math.min(WALL_ZOOMS.length - 1, idx + (event.deltaY > 0 ? 1 : -1)))];
    wallZoomTo(4 / next, event.clientX, event.clientY);
  }, { passive: false });
}

function wallResize() {
  if (!wall.root) return;
  const page = wall.root.closest('.page');
  const host = wall.root.parentElement;
  const top = (page || host || wall.root).getBoundingClientRect().top;
  const h = Math.max(320, window.innerHeight - Math.max(0, top));
  wall.h = h;
  wall.w = (page || host || wall.root).clientWidth || window.innerWidth || 390;
  /* 宿主页面在墙态没有流内高度（搜索与芯片浮在墙上），墙自己把这一屏撑到视口底 */
  if (page) page.style.minHeight = h + 'px';
  if (host) host.style.minHeight = h + 'px';
  /* 位置（position / top / left）全部交给主题 CSS：它把墙 top 设成 -WALL_RISE 铺到视口顶。
     这里只写高度，并且多留 WALL_RISE 那一段，否则底部会被截掉 190px。
     （以前写过 top:0，内联压过 CSS，第一排封面被裁掉 44px。） */
  wall.root.style.height = (h + WALL_RISE) + 'px';
  wall.root.style.width = '100%';
}

/* 镜头档位持久化：双指捏合、Ctrl+滚轮、设置页「封面墙镜头档位」三处共用一条偏好
   （值为屏幕可见栏数 2/3/4/5/6/8，wall.z 是它的倒数）。原型把这一行放在「外观」分组里。 */
const ZOOM_KEY = 'myt-wall-zoom';
function wallCols() {
  const saved = Number(readJSON(ZOOM_KEY, 0)) || 0;
  return WALL_ZOOMS.includes(saved) ? saved : WALL_COLS;
}
function setWallCols(cols) {
  const n = Number(cols) || 0;
  if (!WALL_ZOOMS.includes(n)) return false;
  writeJSON(ZOOM_KEY, n);
  if (wall.root) {
    wall.z = WALL_COLS / n;
    wallSchedule();
  }
  try { document.dispatchEvent(new CustomEvent('myt:wall-zoom', { detail: n })); } catch (err) {}
  return true;
}
function wallColsOf() { return wall.root ? Math.round(WALL_COLS / wall.z) : wallCols(); }

/* 从墙切回列表段时把墙撑出来的高度收掉。
   wallResize() 会给 .page 与宿主写行内 min-height（墙态要撑满一屏），
   而列表段要靠 flex 把 body 压进剩余高度；那一行 844px 的行内样式压着，
   flex 分配不到，顶栏会跟着整页一起滚（实测 page/body 都是 844）。 */
function releaseWall() {
  const page = wall.pageEl;
  const host = wall.hostEl;
  if (page) page.style.minHeight = '';
  if (host) host.style.minHeight = '';
  wall.pageEl = null;
  wall.hostEl = null;
  wall.root = null;
  wall.cells = null;
  wall.pool = [];
}

function mountWall(root, kind, pool) {
  if (!root) return;
  wall.pageEl = root.closest('.page');
  wall.hostEl = root.parentElement;
  wall.root = root;
  wall.cells = root.querySelector('.wall-cells');
  wall.kind = kind || 'shows';
  wall.pool = Array.isArray(pool) ? pool.slice() : [];
  /* 重新挂墙时把镜头恢复到上次选的档位（原来每次重建都退回 4 栏） */
  wall.z = WALL_COLS / wallCols();
  wallResize();
  wallEnsureRecenter();
  /* 首次/换段挂墙都把 hero 停到首屏（原型 wallPark：hero 顶落在 176pt）。
     墙容器被 CSS 上移 190pt，根坐标要加上这段偏移，hero 才会落在屏幕上的 176。 */
  const g = wallGeo();
  const rootTop = wall.root.getBoundingClientRect().top;
  wall.x = 0;
  wall.y = HERO_R * g.pitch + rootTop - WALL_TITLE_TOP;
  wallSchedule();
  wallBind();
  if (!wall.resizeBound) {
    wall.resizeBound = true;
    window.addEventListener('resize', () => { wallResize(); wallSchedule(); });
  }
}

/* ---------- 设置页返回「来的地方」 ---------- */
let settingsFrom = '';
function trackSettingsFrom() {
  /* 必须记「进设置之前那一整个 hash」：hashchange 触发时 location.hash 已经是新值，
     拿它当来源会记成 #/settings 自己（实测点返回原地不动）。 */
  let lastHash = location.hash || '#/home';
  const routeOf = hash => (String(hash || '').replace(/^#\/?/, '').split('?')[0].split('/').filter(Boolean)[0]) || 'home';
  window.addEventListener('hashchange', () => {
    const nowHash = location.hash || '#/home';
    const prevRoute = routeOf(lastHash);
    const nowRoute = routeOf(nowHash);
    if (prevRoute !== 'settings' && nowRoute === 'settings') settingsFrom = lastHash;
    if (prevRoute === 'settings' && nowRoute !== 'settings') settingsFrom = '';
    lastHash = nowHash;
  });
  document.addEventListener('click', event => {
    const back = event.target.closest && event.target.closest('#mtBack, [data-settings-back]');
    if (!back || routeName() !== 'settings' || !settingsFrom) return;
    /* 设置页有两颗返回：顶栏 #mtBack 与列表页顶部的 .settings-backbar。
       用户在二级面板里（.settings-pane.active 有值）时那颗是「回设置列表」，
       不能抢——抢了就没法逐层退。只有列表态才回「来的地方」。 */
    const page = document.getElementById('page-settings');
    /* 分组态只认 page.dataset.mtPane：设置列表里 .settings-pane.active 也是一直挂着的
       （默认 pane-play），拿它当「已在分组」会让列表态点返回时只调一次
       setSettingsMode(page, '')（空键 = 什么都不变），返回键在列表页当场变死键。 */
    const inPane = page && page.dataset.mtPane;
    if (inPane) {
      /* 二级面板里顶栏那颗圆键是「回设置列表」，不是「回上一页」：
         以前 capture 到这里直接放行，全局 goBack 把用户带离设置页，
         列表等于再也回不去。列表条（[data-settings-back]）自己会切，
         只拦 #mtBack。 */
      if (back.matches('[data-settings-back]')) return;
      event.preventDefault(); event.stopPropagation();
      try {
        const page = document.getElementById('page-settings');
        lazyFn('17-mobile-nav', 'setSettingsMode')(page, '');
      } catch (err) {}
      return;
    }
    event.preventDefault(); event.stopPropagation();
    const target = settingsFrom;
    settingsFrom = '';
    try { location.hash = target; } catch (err) {}
  }, true);
}

/* ---------- 启动 / 主题切换 ---------- */
function initCoverTint() {
  libView = readLibView();
  trackSettingsFrom();
  const boot = () => {
    if (ctPackOn()) {
      syncLibViewFlag();
      ensureDock();
      /* 21 的首次渲染发生在 23 模块执行之前（import 顺序），那一次 ctView() 拿不到
         本层的 wall 默认值，会画成网格。这里补一次重画，视图形态与落盘值对齐。 */
      if (routeName() === 'library') paintLibraryMobile();
      /* 换到封面染色时如果人正停在首页/电台，标题条与墙不会自己重画：
         21 的首次渲染早于本层，切主题后也没有人再调 paintHomeHead，结果墙画出来了、
         顶栏还停在旧主题的「首页 / 日期」且没有 data-ct-wall（玻璃、新 N 都不出现）。 */
      else if (routeName() === 'home') { paintHomeMobile(); paintHomeHead('home'); }
      else if (routeName() === 'radio') { paintRadioMobile(); paintHomeHead('radio'); }
    } else {
      teardownDock();
      delete document.documentElement.dataset.mtLibView;
    }
  };
  boot();
  document.addEventListener('myt:theme-change', () => setTimeout(boot, 0));
  window.addEventListener('hashchange', () => { if (dockEl) { closeDockMenu(); syncDock(); } });
  // 底栏由 17 重画（innerHTML），重画后深色块要重新落位。
  const nav = $('mobileNav');
  if (nav && typeof MutationObserver === 'function') {
    new MutationObserver(() => syncDock()).observe(nav, { childList: true });
  }
  document.addEventListener('click', event => {
    const more = event.target.closest && event.target.closest('[data-hero-more]');
    if (more && ctPackOn()) {
      event.preventDefault(); event.stopPropagation();
      try { navigate('history'); } catch (err) {}
      return;
    }
    const recenter = event.target.closest && event.target.closest('[data-wall-recenter]');
    if (recenter && ctPackOn()) {
      event.preventDefault(); event.stopPropagation();
      wallPark();
      return;
    }
    const viewBtn = event.target.closest && event.target.closest('[data-libview]');
    if (!viewBtn || !ctPackOn()) return;
    // 主题下两档按钮只切网格↔列表；封面墙只走左圆钮的长按菜单。
    event.preventDefault(); event.stopPropagation();
    setLibView(viewBtn.dataset.libview === 'list' ? 'list' : 'grid');
  }, true);
  /* 墙态三段（节目 / 单集 / 主播）：**只有「节目」段画墙**，单集 / 主播 / 新 N
     由 21 画成同一顶栏下的纵向行列表（原型 wallScreen 的 epRows / showRows）。
     这里重画页面即可，墙的几何与镜头由 mountWall 自己重建。 */
  document.addEventListener('click', event => {
    const seg = event.target.closest && event.target.closest('[data-libseg]');
    if (!seg || !ctPackOn()) return;
    event.preventDefault(); event.stopPropagation();
    if (document.documentElement.dataset.ctSeg === seg.dataset.libseg) return;
    document.documentElement.dataset.ctSeg = seg.dataset.libseg;
    if (routeName() === 'home') { paintHomeMobile(); paintHomeHead('home'); }
    else paintLibraryMobile();
  }, true);
}

export { initCoverTint, ctPackOn as ctOn, libViewOf, setLibView, mountWall, releaseWall, wallCols, setWallCols, wallColsOf };
registerLayer('23-cover-tint', { initCoverTint, ctOn: ctPackOn, libViewOf, setLibView, mountWall, releaseWall, wallCols, setWallCols, wallColsOf });
/* 页面验收 / 门禁要能把形态钉到某一档再截图（真机走长按菜单，这里只给脚本用）。 */
window.__mtCoverTint = { setLibView, libViewOf, ctOn: ctPackOn, openDockMenu, closeDockMenu, settingsFromOf: () => settingsFrom, wallCols, setWallCols };

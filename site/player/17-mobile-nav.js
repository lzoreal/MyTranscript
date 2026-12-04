// 导航组件层：底栏（可配置 4 槽 + 固定「更多」）、底部 sheet、设置页的底栏配置。
//
// 为什么单开一层：原来导航散在三处——底栏是骨架里的静态 5 个 button、次级目的地藏在
// 桌面侧栏 aside 里、手机靠 body.mobile-more 把一个 320px 宽的抽屉从左滑出来。
// 那套在手机上等于把桌面导航硬塞进窄屏，分组也读不出来（20 项一样紧）。
// 现在收敛成一份 NAV_DESTS 描述，底栏和 sheet 都由它渲染，顺序/可见性只由配置决定。
import { $ } from './00-runtime.js';
import { esc } from './01-theme-reader-shell.js';
import { layerObject, lazyFn, registerLayer } from './00-layers.js';
import { cssDurationMs, dragClosesSheet, fingerVelocity, motionSpringStop, motionTranslateSpring } from './19-motion-physics.js';

const BOTTOM_KEY = 'myt-bottom-nav';
const BOTTOM_SLOTS = 4;
const BOTTOM_DEFAULT = ['home', 'library', 'discover', 'search'];

const moduleOn = lazyFn('05-transport-transcript-nav', 'moduleOn');
const moduleRoutes = layerObject('05-transport-transcript-nav', 'MODULE_ROUTES');

// 目的地描述：id 必须同时是 route 名（data-route 由 10 的全局委派处理）。
const NAV_DESTS = [
  { id: 'home', label: '首页', icon: 'i-home' },
  { id: 'library', label: '播客', icon: 'i-library' },
  { id: 'discover', label: '发现', icon: 'i-spark' },
  { id: 'radio', label: '电台', icon: 'i-radio' },
  { id: 'search', label: '搜索', icon: 'i-search' },
  { id: 'inbox', label: '收件箱', icon: 'i-inbox' },
  { id: 'queue', label: '队列', icon: 'i-queue' },
  { id: 'history', label: '历史', icon: 'i-history' },
  { id: 'favorites', label: '收藏', icon: 'i-star' },
  { id: 'bookmarks', label: '书签', icon: 'i-bookmark' },
  { id: 'notes', label: '笔记', icon: 'i-note' },
  { id: 'stats', label: '统计', icon: 'i-chart' },
  { id: 'local', label: '本地文件', icon: 'i-folder' },
  { id: 'downloads', label: '下载', icon: 'i-download' },
  { id: 'listening', label: '收听模式', icon: 'i-headphones' },
  { id: 'settings', label: '设置', icon: 'i-settings' },
];

// sheet 里除插件外的分组
const SHEET_GROUPS = [
  { title: '收听', ids: ['inbox', 'queue', 'history', 'favorites', 'bookmarks', 'notes', 'stats'] },
  { title: '资料与工具', ids: ['radio', 'local', 'downloads', 'listening', 'settings'] },
];

function navDest(id) {
  for (const dest of NAV_DESTS) if (dest.id === id) return dest;
  return null;
}

function destAllowed(id) {
  const moduleKey = moduleRoutes[id];
  if (!moduleKey) return true;
  try { return moduleOn(moduleKey) !== false; } catch (err) { return true; }
}

function navIcon(dest) {
  return '<span aria-hidden="true"><svg viewBox="0 0 24 24"><use href="#' + dest.icon + '"/></svg></span>';
}

/* ---------- 底栏配置 ---------- */

function bottomSlotIds() {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(BOTTOM_KEY) || 'null'); } catch (err) { saved = null; }
  const ids = [];
  if (Array.isArray(saved)) {
    saved.forEach(id => {
      if (ids.length < BOTTOM_SLOTS && navDest(id) && ids.indexOf(id) < 0) ids.push(id);
    });
  }
  BOTTOM_DEFAULT.forEach(id => { if (ids.length < BOTTOM_SLOTS && ids.indexOf(id) < 0) ids.push(id); });
  return ids;
}

function saveBottomSlots(ids) {
  const clean = ids.slice(0, BOTTOM_SLOTS).filter(id => navDest(id));
  try { localStorage.setItem(BOTTOM_KEY, JSON.stringify(clean)); } catch (err) {}
}

function resetBottomSlots() {
  try { localStorage.removeItem(BOTTOM_KEY); } catch (err) {}
  renderBottomNav();
  renderNavSlots();
}

function renderBottomNav() {
  const nav = $('mobileNav');
  if (!nav) return;
  const ids = bottomSlotIds().filter(destAllowed);
  const html = ids.map(id => {
    const dest = navDest(id);
    return '<button data-route="' + dest.id + '">' + navIcon(dest) + esc(dest.label) + '</button>';
  }).join('');
  nav.innerHTML = html +
    '<button data-mobile-more="1" id="mobileMoreBtn" aria-haspopup="dialog" aria-expanded="false">' +
    '<span aria-hidden="true"><svg viewBox="0 0 24 24"><use href="#i-more"/></svg></span>更多</button>';
  const more = nav.querySelector('[data-mobile-more]');
  if (more) more.onclick = openMoreSheet;
  syncMoreActive();
}

/* 「更多」是一级页：收件箱、统计、设置这些二级页现在没有自己的底栏项，
   不高亮「更多」的话整条底栏全是灰的，看不出自己在哪里。 */
function currentRouteName() {
  return String(location.hash || '').replace(/^#\/?/, '').split('/')[0] || 'home';
}

function syncMoreActive() {
  const nav = $('mobileNav');
  if (!nav) return;
  const page = currentRouteName();
  const slots = bottomSlotIds();
  const more = nav.querySelector('[data-mobile-more]');
  if (more) {
    const on = !slots.includes(page);
    more.classList.toggle('active', on);
    if (on) more.setAttribute('aria-current', 'page');
    else more.removeAttribute('aria-current');
  }
  nav.querySelectorAll('button[data-route]').forEach(btn => {
    const on = btn.dataset.route === page;
    btn.classList.toggle('active', on);
    if (on) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  });
}

/* ---------- 底部 sheet ---------- */

function sheetRow(dest) {
  return '<button data-route="' + dest.id + '">' +
    '<svg class="nav-ico" viewBox="0 0 24 24" aria-hidden="true"><use href="#' + dest.icon + '"/></svg>' +
    esc(dest.label) + '</button>';
}

function sheetHTML() {
  /* 高频设置（速度 / 主题 / 下载）在「更多」面板顶部给一排直达：
     原来改一次要「顶栏设置 → 设置页 → 芯片 → 开关」四步，现在两步。
     不把它们塞进底栏槽位——底栏是目的地，不是设置开关。 */
  const quick =
    '<div class="msheet-quick">' +
      '<button type="button" data-quick="speed">播放速度</button>' +
      '<button type="button" data-quick="theme">主题</button>' +
      '<button type="button" data-quick="downloads">下载</button>' +
    '</div>';
  const groups = SHEET_GROUPS.map(group => {
    const rows = group.ids.map(navDest).filter(dest => dest && destAllowed(dest.id)).map(sheetRow).join('');
    if (!rows) return '';
    return '<div class="msheet-group"><div class="msheet-gtitle">' + esc(group.title) + '</div>' +
      '<nav class="nav">' + rows + '</nav></div>';
  }).join('');
  const pluginNav = $('pluginNav');
  const pluginRows = pluginNav && pluginNav.children.length
    ? Array.from(pluginNav.children).map(node => node.outerHTML).join('')
    : '';
  return quick + groups +
    (pluginRows
      ? '<div class="msheet-group"><div class="msheet-gtitle">插件</div><nav class="nav">' + pluginRows + '</nav></div>'
      : '') +
    '<div class="msheet-group"><button class="msheet-add" type="button" data-action="add-feed">＋ 添加 RSS</button></div>';
}

function ensureSheet() {
  let el = $('msheet');
  if (el) return el;
  el = document.createElement('div');
  el.id = 'msheet';
  el.className = 'msheet';
  el.hidden = true;
  el.innerHTML =
    '<div class="msheet-scrim" data-msheet-close></div>' +
    '<div class="msheet-panel" role="dialog" aria-modal="true" aria-labelledby="msheetTitle">' +
      '<div class="msheet-handle" aria-hidden="true"></div>' +
      '<div class="msheet-head"><h2 id="msheetTitle">全部功能</h2>' +
      '<button class="msheet-close" type="button" data-msheet-close aria-label="关闭">✕</button></div>' +
      '<div class="msheet-body" id="msheetBody"></div>' +
    '</div>';
  document.body.appendChild(el);
  const panel = el.querySelector('.msheet-panel');
  el.addEventListener('click', event => {
    if (event.target.closest('[data-msheet-close]')) { closeMoreSheet(); return; }
    const quick = event.target.closest('[data-quick]');
    if (quick) { openQuickSetting(quick.dataset.quick); closeMoreSheet(); return; }
    if (event.target.closest('[data-route],[data-action],[data-plugin-page]')) closeMoreSheet();
  });
  bindSheetDrag(panel, el.querySelector('.msheet-handle'));
  return el;
}

// 只有顶部抓手可拖：面板正文要能正常上下滚动。
// 位移走 CSS 的 translate（样式表只过渡 transform），松手交给 19-motion-physics 的弹簧，
// 这样距离不够但甩得快的也能关，且中途再抓一次能续上而不是硬切回终点。
function bindSheetDrag(panel, handle) {
  let startY = 0;
  let dy = 0;
  let active = false;
  let samples = [];
  const track = event => {
    samples.push({ y: event.clientY, t: event.timeStamp || Date.now() });
    if (samples.length > 12) samples.shift();
  };
  handle.addEventListener('pointerdown', event => {
    active = true;
    startY = event.clientY;
    dy = 0;
    samples = [];
    track(event);
    motionSpringStop(panel);
    panel.classList.add('dragging');
    if (handle.setPointerCapture) handle.setPointerCapture(event.pointerId);
  });
  handle.addEventListener('pointermove', event => {
    if (!active) return;
    dy = Math.max(0, event.clientY - startY);
    track(event);
    panel.style.translate = '0 ' + dy + 'px';
  });
  const settle = () => {
    if (!active) return;
    active = false;
    const velocity = fingerVelocity(samples);
    const closeIt = dragClosesSheet({ distance: dy, velocity });
    panel.classList.remove('dragging');
    panel.style.transform = '';
    if (closeIt) {
      // 关闭仍走原来那条路径（transform 回 102%），translate 留着一起滑出去，
      // hidden 之后再清，避免面板在收起途中被弹回一截。
      closeMoreSheet();
      return;
    }
    motionTranslateSpring(panel, { from: dy, to: 0, velocity });
  };
  handle.addEventListener('pointerup', settle);
  handle.addEventListener('pointercancel', () => {
    if (!active) return;
    active = false;
    panel.classList.remove('dragging');
    panel.style.transform = '';
    motionTranslateSpring(panel, { from: dy, to: 0 });
  });
}

function openMoreSheet() {
  const el = ensureSheet();
  const body = el.querySelector('#msheetBody');
  if (body) body.innerHTML = sheetHTML();
  el.hidden = false;
  // 面板本身不滚，滚的是里面的 body；上次停在插件组的话再打开会从中间开始，先归零。
  const panel = el.querySelector('.msheet-panel');
  if (panel) {
    panel.scrollTop = 0;
    motionSpringStop(panel);
    // 上次是甩下去的，translate 还留在旧位移上；不清就会一打开就是半开状态。
    panel.style.translate = '';
  }
  if (body) body.scrollTop = 0;
  requestAnimationFrame(() => {
    document.body.classList.add('msheet-open');
    el.querySelector('[data-mobile-more]')?.setAttribute('aria-expanded', 'true');
    const more = $('mobileMoreBtn');
    if (more) more.setAttribute('aria-expanded', 'true');
  });
}

function closeMoreSheet() {
  const el = $('msheet');
  if (!el || el.hidden) return;
  document.body.classList.remove('msheet-open');
  const more = $('mobileMoreBtn');
  if (more) more.setAttribute('aria-expanded', 'false');
  const panel = el.querySelector('.msheet-panel');
  if (!panel) { el.hidden = true; return; }
  let closed = false;
  const finish = () => {
    if (closed) return;
    closed = true;
    panel.removeEventListener('transitionend', onEnd);
    clearTimeout(timer);
    if (document.body.classList.contains('msheet-open')) return;
    el.hidden = true;
    motionSpringStop(panel);
    panel.style.translate = '';
  };
  // 收起靠 .msheet-panel 的 transform 过渡，事件到了就收尾；拿不到事件按 --dur-2 兜底，
  // 不再写死 320 —— 那个数字只是以前拍的 300 + 20，token 一改就失配。
  const onEnd = event => {
    if (event.target === panel && event.propertyName === 'transform') finish();
  };
  panel.addEventListener('transitionend', onEnd);
  const timer = setTimeout(finish, cssDurationMs('--dur-2', 300, panel) + 80);
}

/* ---------- 设置页：底栏槽位配置 ---------- */

function renderNavSlots() {
  const box = $('navSlotList');
  if (!box) return;
  const ids = bottomSlotIds();
  box.innerHTML = ids.map((id, index) => {
    const options = NAV_DESTS.map(dest =>
      '<option value="' + dest.id + '"' + (dest.id === id ? ' selected' : '') + '>' + esc(dest.label) + '</option>').join('');
    return '<label class="nav-slot"><span>第 ' + (index + 1) + ' 个</span>' +
      '<select data-nav-slot="' + index + '">' + options + '</select></label>';
  }).join('');
}

function bindNavSlots() {
  const box = $('navSlotList');
  if (box) {
    box.onchange = event => {
      const select = event.target.closest('[data-nav-slot]');
      if (!select) return;
      const index = Number(select.dataset.navSlot);
      const ids = bottomSlotIds();
      const taken = ids.indexOf(select.value);
      if (taken >= 0 && taken !== index) ids[taken] = ids[index];
      ids[index] = select.value;
      saveBottomSlots(ids);
      renderBottomNav();
      renderNavSlots();
    };
  }
  const reset = $('navSlotsReset');
  if (reset) reset.onclick = () => resetBottomSlots();
}

/* ---------- 设置页：手机一次只显示一组（顶部芯片就是切换器） ----------
   12 个分组全摊在一页里要滚很久；芯片因此从"锚点跳转"升级成真正的标签页，
   同一时刻只有 .settings-pane.active 可见，其余由 CSS 隐藏。
   切换沿用桌面那套 openSettingsPane：点隐藏的 #settingsMenu 按钮即可，
   连插件里「字幕与阅读设置」这种深链也会被同一条路径激活。 */

const SETTINGS_PANE_NAMES = {
  play: '播放设置', modules: '模块开关', nav: '底栏', sidebar: '侧边栏', study: 'AI 接口',
  models: '模型管理', plugins: '插件', reader: '文字稿与字幕', theme: '外观与主题',
  auto: '订阅自动化', rss: 'RSS 与订阅', data: '数据管理', about: '关于',
};

let settingsPaneObserver = null;

function paneKeyOf(pane) {
  return String(pane && pane.id || '').replace(/^pane-/, '');
}

function syncSettingsChips(page, key) {
  if (!page) return;
  const active = key || paneKeyOf(page.querySelector('.settings-pane.active'));
  page.querySelectorAll('[data-settings-anchor]').forEach(chip => {
    const on = chip.dataset.settingsAnchor === active;
    chip.classList.toggle('active', on);
    chip.setAttribute('aria-selected', on ? 'true' : 'false');
  });
}

function ensureActivePane(page) {
  if (page.querySelector('.settings-pane.active')) return;
  const first = page.querySelector('.settings-pane');
  if (!first) return;
  first.classList.add('active');
  const menu = $('settingsMenu');
  const key = paneKeyOf(first);
  if (menu) menu.querySelectorAll('[data-pane]').forEach(btn => btn.classList.toggle('active', btn.dataset.pane === key));
}

/* 「更多」面板顶部的快捷入口：下载直接路由，速度/主题落到对应设置分组。
   设置页可能是刚切过去、还没渲染完，所以最多重试几次等 #page-settings 出现，
   而不是写死一个 100ms 的等待。 */
function openQuickSetting(kind) {
  if (kind === 'downloads') { location.hash = '#/downloads'; return; }
  const key = kind === 'theme' ? 'theme' : 'play';
  const apply = attempt => {
    const page = $('page-settings');
    if (page) { switchSettingsPane(page, key); return; }
    if (attempt < 6) setTimeout(() => apply(attempt + 1), 80);
  };
  if (location.hash !== '#/settings') location.hash = '#/settings';
  apply(0);
}

function switchSettingsPane(page, key) {  /* 先把芯片状态摆好再切组：openSettingsPane 里会挂插件设置面板，插件没就位时它可能抛错，
     抛在这一步之后芯片就停在上一组了。分组名本身还写在面板顶部（.settings-gtitle），
     芯片条横向可滑，所以不强行把它滚到中间（WebView2 上横向赋值会被切组重排冲掉）。 */
  syncSettingsChips(page, key);
  const menu = $('settingsMenu');
  const btn = menu && menu.querySelector('[data-pane="' + key + '"]');
  if (btn) {
    try { btn.click(); } catch (err) {
      page.querySelectorAll('.settings-pane').forEach(pane => pane.classList.toggle('active', pane.id === 'pane-' + key));
    }
  } else {
    page.querySelectorAll('.settings-pane').forEach(pane => pane.classList.toggle('active', pane.id === 'pane-' + key));
  }
  syncSettingsChips(page);
  centerActiveChip(page, key);
  /* 只把页面自身的滚动容器顶到开头。早先这里用 page.scrollIntoView({block:'start'})，
     它会把所有能滚的祖先都滚一遍：挂载容器（.app 的父元素）overflow:hidden 但程序化可滚，
     底栏药丸在流里把它撑到 2114px，于是 scrollIntoView 把挂载容器滚了 80px —— 正好是一个顶栏的高度，
     整个外壳被顶上去，切完分组顶栏消失（模拟器实测 .app rect.top 从 0 变 -80）。
     真机同主题没复现是因为那边挂载容器没内容溢出、滚不动，但这属于「碰巧安全」，这里一并压掉。
     instant 是关键：smooth 会在复位之后继续跑动画，又把挂载容器滚回去。 */
  if (page.scrollIntoView) {
    try { page.scrollIntoView({ block: 'start', behavior: 'instant' }); }
    catch (err) { page.scrollIntoView({ block: 'start' }); }
    const mount = document.querySelector('.app') && document.querySelector('.app').parentElement;
    if (mount && mount.scrollTop) mount.scrollTop = 0;
    try { window.scrollTo({ top: 0, left: 0, behavior: 'instant' }); }
    catch (err) { window.scrollTo(0, 0); }
  }
}

/* 芯片条横向滚动：切组会重排面板，切完那一拍设 scrollLeft 会被布局改写回 0，
   所以在下一帧和稍后再各摆一次（幂等，不带动画）。 */
function centerActiveChip(page, key) {
  const place = () => {
    const anchors = page.querySelector('.settings-anchors');
    const chip = page.querySelector('[data-settings-anchor="' + key + '"]');
    if (!anchors || !chip) return;
    const scrollable = anchors.scrollWidth > anchors.clientWidth + 1;
    anchors.classList.toggle('is-scroll', scrollable);
    if (!scrollable) return;
    anchors.scrollLeft = Math.max(0, chip.offsetLeft - (anchors.clientWidth - chip.offsetWidth) / 2);
  };
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(place);
  setTimeout(place, 260);
}

function observeSettingsPanes(page) {
  const menu = $('settingsMenu');
  if (!menu || settingsPaneObserver) return;
  if (typeof MutationObserver !== 'function') return;
  settingsPaneObserver = new MutationObserver(() => syncSettingsChips(page));
  settingsPaneObserver.observe(menu, { subtree: true, attributes: true, attributeFilter: ['class'] });
}

function paintSettingsMobile() {
  const page = $('page-settings');
  if (!page) return;
  const panes = Array.from(page.querySelectorAll('.settings-pane'));
  if (!panes.length) return;
  panes.forEach(pane => {
    if (pane.querySelector(':scope > .settings-gtitle')) return;
    const key = pane.id.replace(/^pane-/, '');
    const name = SETTINGS_PANE_NAMES[key];
    if (!name) return;
    if (pane.querySelector(':scope > .section-title')) return;
    const title = document.createElement('div');
    title.className = 'settings-gtitle';
    title.textContent = name;
    pane.prepend(title);
  });
  let anchors = page.querySelector('.settings-anchors');
  if (!anchors) {
    anchors = document.createElement('div');
    anchors.className = 'settings-anchors';
    anchors.setAttribute('role', 'tablist');
    anchors.innerHTML = panes.map(pane => {
      const key = paneKeyOf(pane);
      return '<button type="button" role="tab" aria-selected="false" data-settings-anchor="' + key + '">' +
        esc(SETTINGS_PANE_NAMES[key] || key) + '</button>';
    }).join('');
    const layout = page.querySelector('.settings-layout');
    if (layout) layout.parentNode.insertBefore(anchors, layout);
    else page.appendChild(anchors);
    anchors.onclick = event => {
      const chip = event.target.closest('[data-settings-anchor]');
      if (!chip) return;
      switchSettingsPane(page, chip.dataset.settingsAnchor);
    };
  }
  ensureActivePane(page);
  syncSettingsChips(page);
  observeSettingsPanes(page);
}

/* ---------- 安卓系统返回键 ---------- */

/* Kotlin 侧（MainActivity.onBackPressedDispatcher）把按键交给 window.__mtAndroidBack()，
   只有页面返回 false 才真的退出应用。所以这里必须把「一层一层的后退」自己走完。

   顺序按用户预期排：先收弹层（sheet / 抽屉 / 详情 / 词卡 / 查找条 / 主题弹层 / 更多面板），
   再是播放页退回来源页，最后是普通路由后退；栈空了才让 Kotlin 退应用。
   以前按返回在任何页面都是直接杀进程，播客库→节目→单集进三层后按返回等于清空浏览位置。 */
const OVERLAY_IDS = ['dockSheet', 'drawer', 'details', 'typeSheet', 'chapterSheet', 'studySheet',
  'wordPanel', 'findBar', 'selTools', 'themePop', 'coverStage', 'clipNowPop'];
/* 阅读页的剧集栏 / 笔记栏不是独立元素，靠 body 上的 reader-*-open 开合（09 setRailOpen），
   不在这里收掉的话，按返回会带着整条侧栏退页，回来还在。 */
const RAIL_NAMES = ['series', 'notes'];

function openRails() {
  return RAIL_NAMES.filter(name => document.body.classList.contains('reader-' + name + '-open'));
}

function overlayOpen() {
  const ids = OVERLAY_IDS.filter(id => {
    const el = $(id);
    if (!el) return false;
    if (el.tagName === 'DIALOG') return !!el.open;
    if (el.hidden) return false;
    return el.classList.contains('on') || el.classList.contains('active');
  });
  if ($('msheet') && !$('msheet').hidden) ids.push('msheet');
  return ids;
}

function closeTopOverlay() {
  const ids = overlayOpen();
  if (!ids.length) {
    const rails = openRails();
    if (!rails.length) return false;
    lazySetRailOpen(rails[0], false);
    return true;
  }
  // 一次只收一层：用户连按返回时才逐层退，不会一次清光。
  const id = ids[ids.length - 1];
  try {
    if (id === 'msheet') { closeMoreSheet(); return true; }
    if (id === 'themePop') { lazyCloseThemePop(); return true; }
    if (id === 'chapterSheet') { lazyToggleChapterSheet(false); return true; }
    if (id === 'studySheet') { lazyCloseStudySheet(); return true; }
    if (id === 'wordPanel') { lazyCloseWordPanel(); return true; }
    if (id === 'findBar') { lazyCloseFind(); return true; }
    if (id === 'selTools') { lazyHideSelTools(); return true; }
    if (id === 'coverStage') { const stage = $('coverStage'); if (stage && stage.open) stage.close(); return true; }
    if (id === 'clipNowPop') { lazyMotionLeave($('clipNowPop')); return true; }
    // dockSheet / drawer / details / typeSheet 有一组现成的关门函数
    if (id === 'typeSheet') { lazyCloseTypeSheet(false); return true; }
    lazyCloseOverlays(false);
    return true;
  } catch (err) { return false; }
}

/* 路由后退：自己记一层栈，不靠 history.length。
   仓库是 hash 路由，history.back() 在 Tauri 首帧可能退到 about:blank；而且「有没有上一页」
   history.length 在应用内不可靠。这里只记「页面级」跳转，设置页切分组不算。 */
const backStack = [];
let backSeenHash = location.hash || '#/home';
let backSuppress = 0;
function recordBackEntry() {
  const now = location.hash || '#/home';
  if (now === backSeenHash) return;
  if (backSuppress > 0) { backSuppress -= 1; backSeenHash = now; return; }
  const prev = backSeenHash;
  backSeenHash = now;
  if (!prev || prev === now) return;
  if (backStack[backStack.length - 1] !== prev) backStack.push(prev);
  if (backStack.length > 24) backStack.shift();
}
function goBackRoute() {
  const prev = backStack.pop();
  if (!prev || prev === location.hash) return false;
  backSuppress += 1;
  backSeenHash = location.hash;
  location.hash = prev;
  return true;
}

/** 返回键总入口：返回 true 表示「页面处理了」，false 才让系统退应用。 */
function handleAndroidBack() {
  try {
    if (closeTopOverlay()) return true;
    // 播放页（body.player-open）先退出到上一页，音频继续在底栏走。
    if (document.body.classList.contains('player-open')) {
      if (!goBackRoute()) location.hash = '#/home';
      return true;
    }
    return goBackRoute();
  } catch (err) {
    // 这里的异常不能传出去：Kotlin 只认 "true"，false 会直接退应用。
    // 宁可这次返回键被吞掉，也不能因为页面脚本的问题把进程杀掉。
    try { console.warn('[back] 返回键处理异常', err); } catch (e) {}
    return true;
  }
}

// 弹层关闭函数都住在别的层，走 lazyFn 取，避免 17 反向 import 05/10。
const lazyCloseOverlays = lazyFn('01-theme-reader-shell', 'closeOverlays');
const lazyCloseTypeSheet = lazyFn('01-theme-reader-shell', 'closeTypeSheet');
const lazyToggleChapterSheet = lazyFn('05-transport-transcript-nav', 'toggleChapterSheet');
const lazyCloseStudySheet = lazyFn('08-study-ai', 'closeStudySheet');
const lazyCloseWordPanel = lazyFn('05-transport-transcript-nav', 'closeWordPanel');
const lazyCloseFind = lazyFn('05-transport-transcript-nav', 'closeFind');
const lazyHideSelTools = lazyFn('05-transport-transcript-nav', 'hideSelTools');
const lazyCloseThemePop = lazyFn('10-desktop-bridge-tail', 'closeThemePop');
const lazyMotionLeave = lazyFn('11-motion', 'motionLeave');
const lazySetRailOpen = lazyFn('09-player-integration', 'setRailOpen');

/* ---------- 挂载 ---------- */

/* 外壳挂载容器一次都不该滚。它是 overflow:hidden 的「假视口」，可程序的 scrollIntoView /
   scrollTo 在 overflow:hidden 上照样生效：主题包把底栏药丸摆成流内元素后内容溢出到 2114px，
   任意一处 scrollIntoView（切设置分组、电台条居中……）都能把它顶掉一个顶栏的高度，
   表现就是顶栏连同标题一起消失（模拟器实测 .app rect.top 0 → -80）。
   这里钉死：谁滚就立刻归零，代价只有一次赋值。 */
function lockShellScroll() {
  const mount = $('shellMount');
  if (!mount) return;
  const clamp = () => {
    if (mount.scrollTop) mount.scrollTop = 0;
    if (mount.scrollLeft) mount.scrollLeft = 0;
  };
  clamp();
  mount.addEventListener('scroll', clamp, { passive: true });
  window.addEventListener('resize', clamp);
}

function initMobileNav() {
  const boot = () => {
    lockShellScroll();
    renderBottomNav();
    renderNavSlots();
    bindNavSlots();
    paintSettingsMobile();
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
  window.addEventListener('load', boot, { once: true });
  document.addEventListener('myt:settings', () => { renderNavSlots(); bindNavSlots(); paintSettingsMobile(); });
  document.addEventListener('myt:open-sheet', () => openMoreSheet());
  document.addEventListener('keydown', event => { if (event.key === 'Escape') closeMoreSheet(); });
  // applyRoute 先跑、这里补一刀：让「更多」在二级页亮起来。
  window.addEventListener('hashchange', () => setTimeout(syncMoreActive, 0));
  // 返回键：Kotlin 侧 evaluateJavascript 调 window.__mtAndroidBack()，
  // 只有它返回 false（没有可退的层了）系统才真的退应用。
  window.__mtAndroidBack = handleAndroidBack;
  // hashchange 只在 window 上派发、不冒泡到 document，这里必须挂 window。
  window.addEventListener('hashchange', recordBackEntry);
  // 手机顶栏那颗「侧栏」图标原来拉开桌面抽屉，现在同样开 sheet。
  const railBtn = $('sidebarToggle');
  if (railBtn) railBtn.onclick = () => openMoreSheet();
}

registerLayer('17-mobile-nav', {
  NAV_DESTS, BOTTOM_KEY, bottomSlotIds, closeMoreSheet, handleAndroidBack, initMobileNav, navDest,
  openMoreSheet, recordBackEntry, renderBottomNav, renderNavSlots, resetBottomSlots,
});
export {
  NAV_DESTS, BOTTOM_KEY, bottomSlotIds, closeMoreSheet, handleAndroidBack, initMobileNav, navDest,
  openMoreSheet, recordBackEntry, renderBottomNav, renderNavSlots, resetBottomSlots,
};

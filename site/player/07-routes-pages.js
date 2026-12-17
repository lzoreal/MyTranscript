import { $, ASR_MODEL_DEFAULT, audio, box, host, prefs, setState, state, tauriHost } from './00-runtime.js';
import { closeOverlays, closeTypeSheet, emptyLine, esc, fmt, isBracket, isJsonTranscript, loaderHTML, pluginPageKey, reader, seekTo, setImmersive, setWallpaper, showToast, splitLabel, statHTML, syncCustomThemeEditor } from './01-theme-reader-shell.js';
import { syncLiveLeadSelect } from './02-live-caption-wasm.js';
import { selectEpisode } from './03-native-asr-service-worker.js';
import { PLUGIN_PAGES, applySlotMounts, backfillWallArt, coverFallbackAllowed, coverSrc, destroyV2Page, emitPlugin, loadShow, pluginPlayerState, pluginReportError, refreshPluginSettings, renderPluginPage, renderV2Page, smallArtwork, subtitlePluginOn } from './04-local-audio-plugin-host.js';
import { BACK_PAGES, LOCAL_KEY, PAGE_NAMES, QUEUE_KEY, THEME_NAMES, absoluteFeed, app, catalogLatest, epStatusBadges, episodeFilterMatch, episodesOf, firstShowKey, fmtBytes, fmtDuration, formatDate, hash32, hostOf, idxGetAll, inboxCount, isFavorite, isPlayed, isSubscribed, moduleOn, navigate, notifyPlayTargetFailure, offlineKeyFor, parseRoute, plainText, playTarget, playTargetLabel, readAllProgress, readJSON, refreshShows, renderAfterStateChange, refreshOffline, renderDownloads, renderOfflineList, renderPlaylists, returnToCue, routeHash, routeModuleAllows, showByKey, showPrefFor, syncDockBadge, syncDockSleep, syncIndexCount, syncRateSeg, writeJSON, localBatchText, transcribeLocalBatch } from './05-transport-transcript-nav.js';
import { coverHTML, ensureShowFeed, episodeCover, hasFreshFeed, memoryFeed, renderChartPanel, renderOnlineResults } from './06-catalog-feeds-search.js';
import { motionFlip, motionReduced } from './11-motion.js';
import { mtNotePlayerOrigin, mtRouteDirection } from './22-mobile-motion.js';
import { motionFlipEnter } from './19-motion-physics.js';
import { cap } from './18-platform.js';



import { lazyFn, registerLayer } from './00-layers.js';
const syncStudySettings = lazyFn('08-study-ai', 'syncStudySettings');
const syncThemeSwatches = lazyFn('08-study-ai', 'syncThemeSwatches');
const asrModelName = lazyFn('05-transport-transcript-nav', 'asrModelName');
const syncBookmarkBtn = lazyFn('09-player-integration', 'syncBookmarkBtn');
const syncMini = lazyFn('09-player-integration', 'syncMini');
const setRailOpen = lazyFn('09-player-integration', 'setRailOpen');
const syncMobileShell = lazyFn('21-mobile-shell', 'syncMobileShell');
const syncMiniCaption = lazyFn('09-player-integration', 'syncMiniCaption');
const syncReaderTop = lazyFn('09-player-integration', 'syncReaderTop');
const closeThemePop = lazyFn('10-desktop-bridge-tail', 'closeThemePop');
const syncAutoNextSwitch = lazyFn('10-desktop-bridge-tail', 'syncAutoNextSwitch');


function updateDocumentTitle() {
  const route = app.route || parseRoute();
  let label = PAGE_NAMES[route.page] || 'MyTranscript';
  if (route.page === 'podcast') {
    label = showByKey(route.args[0])?.name || label;
  } else if (route.page === 'episode') {
    const show = showByKey(route.args[0]);
    const ep = show ? episodesOf(show).find(item => item.id === route.args[1]) : null;
    label = ep?.title || show?.name || label;
  } else if (route.page === 'player') {
    label = state.current?.title || showByKey(route.args[0])?.name || label;
  } else if (route.page === 'plugin') {
    label = PLUGIN_PAGES.get(pluginPageKey(route.args[0] || '', route.args[1] || ''))?.title || label;
  }
  document.title = label ? label + ' · MyTranscript' : 'MyTranscript';
}
let pageExitTimer = 0;
let pageExitToken = 0;
/* 上一跳落地时的 hash：进播放器要记住「脚下那页」，收起时回它（见 22 的 mtNotePlayerOrigin） */
let mtLastRouteHash = '';
function applyRoute() {
  const route = parseRoute();
  if (route.page === 'echo') { navigate('stats'); return; }
  pageExitToken += 1;
  const token = pageExitToken;
  clearTimeout(pageExitTimer);
  document.querySelectorAll('.page.anim-page-leave').forEach(el => el.classList.remove('anim-page-leave'));
  const current = document.querySelector('.page.active');
  const nextId = 'page-' + route.page;
  
  /* 手机端退场与原型对齐：旧页 200ms 加速淡出 + 位移，新页 120ms 后进场（见 22-mobile-motion）。
     方向必须在这里先定：底栏 tab 是平级目的地，旧页不淡出、新页不进场，只留胶囊滑动。 */
  const curName = current ? String(current.id || '').replace(/^page-/, '') : '';
  const prevHash = mtLastRouteHash;
  mtLastRouteHash = location.hash;
  const mobileDir = document.documentElement.dataset.ui === 'mobile'
    ? mtRouteDirection(curName, route.page) : '';
  if (document.documentElement.dataset.ui === 'mobile') mtNotePlayerOrigin(curName, route.page, prevHash);
  const exitMs = document.documentElement.dataset.ui === 'mobile' ? 200 : 130;
  if (current && current.id !== nextId && mobileDir !== 'tab' && !motionReduced() && !document.hidden) {
    current.classList.add('anim-page-leave');
    pageExitTimer = setTimeout(() => {
      if (token !== pageExitToken) return;
      current.classList.remove('anim-page-leave');
      applyRouteNow(route);
    }, exitMs);
    return;
  }
  applyRouteNow(route);
}
function applyRouteNow(route) {
  app.route = route;
  
  const currentPage = app.routePage || '';
  
  if (route.page === 'echo') { navigate('stats'); return; }
  if (!PAGE_NAMES[route.page]) { navigate('home'); return; }
  
  if ($('coverStage')?.open) closeCoverStage();
  
  const sc = document.querySelector('.main');
  const jumpTop = top => {
    if (!sc) return;
    try { sc.scrollTo({ top, behavior: 'instant' }); }
    catch (e) { sc.scrollTop = top; }
  };
  if (sc && currentPage) {
    if (currentPage === 'home') {
      app.homeScroll = sc.scrollTop;
      app.homeScrollX = sc.scrollLeft;
      app.homeWallCount = document.getElementById('homeRecommended')?.querySelectorAll('.pod-card').length || 0;
      
      const cur = document.querySelector('#homeRecommended .pod-card.is-cursor');
      app.homeCursorSlug = cur ? tileSlugOf(cur) : '';
    }
    if (route.page !== 'home') jumpTop(0);
  }
  
  if (currentPage === 'video' && route.page !== 'video') leaveVideoPage();
  
  if (currentPage === 'player' && route.page !== 'player') {
    if (state.wallpaper) setWallpaper(false).catch(() => {});
    if (state.immersive) setImmersive(false);
    closeOverlays(false);
    closeTypeSheet(false);
    if (typeof setRailOpen === 'function') {
      setRailOpen('series', false, false);
      setRailOpen('notes', false, false);
    }
  }
  app.routePage = route.page;
  if (currentPage && currentPage !== route.page) app.lastPage = currentPage;
  
  if (BACK_PAGES.includes(route.page)) {
    const trail = app.pageTrail = Array.isArray(app.pageTrail) ? app.pageTrail : [];
    if (trail[trail.length - 1] !== route.page) {
      trail.push(route.page);
      if (trail.length > 8) trail.shift();
    }
  }
  const isPlayer = route.page === 'player';
  document.body.classList.toggle('player-open', isPlayer);
  
  document.body.classList.toggle('on-home', route.page === 'home');
  document.querySelectorAll('.page').forEach(el => el.classList.toggle('active', el.id === 'page-' + route.page));
  document.querySelectorAll('[data-route]').forEach(el => {
    const active = el.dataset.route === route.page;
    el.classList.toggle('active', active);
    if (active) el.setAttribute('aria-current', 'page');
    else el.removeAttribute('aria-current');
  });
  const pluginKey = route.page === 'plugin' ? pluginPageKey(route.args[0] || '', route.args[1] || '') : '';
  if (app.pluginPageActive && route.page !== 'plugin') {
    try { app.pluginPageActive.destroy?.(); } catch (err) { pluginReportError(app.pluginPageActive.pluginId, err); }
    app.pluginPageActive = null;
  }
  document.querySelectorAll('[data-plugin-page]').forEach(el => {
    const active = !!pluginKey && el.dataset.pluginPage === pluginKey;
    el.classList.toggle('active', active);
    if (active) el.setAttribute('aria-current', 'page');
    else el.removeAttribute('aria-current');
  });
  const crumb = $('crumbName');
  if (crumb) crumb.textContent = PAGE_NAMES[route.page] || '首页';
  syncMobileShell(route.page);
  updateDocumentTitle();
  closeThemePop();
  if (isPlayer) { destroyV2Page(); openPlayerRoute(route); return; }
  renderPage(route.page, route);  emitPlugin('route:change', { page: route.page, args: route.args });
  /* 顶栏面包屑：详情页显示节目名，比「节目详情 / 单集详情」更有用。
     手机端照原型：单集页写「单集」，播客页不写标题（封面自己就是标题）。 */
  if (route.page === 'podcast' || route.page === 'episode') {
    const crumbEl = $('crumbName');
    const show = showByKey(route.args[0]);
    if (crumbEl) {
      if (document.documentElement.dataset.ui === 'mobile') {
        crumbEl.textContent = route.page === 'episode' ? '单集' : '';
      } else if (show && show.name) {
        crumbEl.textContent = show.name;
      }
    }
  }
  
  if (route.page !== 'home' && sc) {
    const zero = () => {
      if (app.routePage !== route.page) return;
      sc.scrollTop = 0;
      sc.scrollLeft = 0;
    };
    requestAnimationFrame(zero);
    setTimeout(zero, 90);
  }
  if (route.page === 'home' && currentPage && currentPage !== 'home') {
    const top = app.homeScroll || 0;
    const plane = foliaPlane();
    const left = app.homeScrollX != null ? app.homeScrollX : Number(plane?.dataset.blockW || 0);
    if (sc) {
      
      const playing = state.current ? (() => {
        syncPlayingTiles();
        return document.querySelector('#homeRecommended .pod-card.is-playing-tile');
      })() : null;
      if (playing) {
        requestAnimationFrame(() => {
          if (app.routePage !== 'home') return;
          const r = playing.getBoundingClientRect();
          const offX = Math.abs((r.left + r.width / 2) - sc.clientWidth / 2);
          const offY = Math.abs((r.top + r.height / 2) - sc.clientHeight / 2);
          if (r.width < 1 || offX > 40 || offY > 40) centerTileAnywhere(playing);
        });
        if (!audio.paused) startTileLyricLoop();
        updateDocumentTitle();
        syncMini();
        return;
      }
      
      let tries = 0;
      const restore = () => {
        if (app.routePage !== 'home') return;
        jumpTop(top);
        if (left) {
          const prev = sc.style.scrollBehavior;
          sc.style.scrollBehavior = 'auto';
          sc.scrollLeft = left;
          sc.style.scrollBehavior = prev;
        }
        const slug = app.homeCursorSlug;
        if (slug) {
          const card = [...document.querySelectorAll('#homeRecommended .pod-card')].find(c => tileSlugOf(c) === slug);
          if (card) {
            setWallCursor(card, { pan: false });
            const r = card.getBoundingClientRect();
            const offX = Math.abs((r.left + r.width / 2) - sc.clientWidth / 2);
            const offY = Math.abs((r.top + r.height / 2) - sc.clientHeight / 2);
            if (r.width < 1 || offX > 80 || offY > 80) centerTileAnywhere(card);
          }
        }
        
        if ((Math.abs(sc.scrollTop - top) > 4 || sc.scrollHeight < top + sc.clientHeight) && tries++ < 8) setTimeout(restore, 150);
      };
      requestAnimationFrame(restore);
    }
  }
  if (route.page === 'home' && !audio.paused) startTileLyricLoop();
  updateDocumentTitle();
  syncMini();
}
async function openPlayerRoute(route) {
  const key = route.args[0] || state.current?.showKey || app.lastShowKey || firstShowKey();
  const ep = route.args[1] || '';
  const t = Number(route.params.get('t')) || 0;
  app.pendingSeek = t > 0 ? t : 0;
  app.pendingSeekEp = t > 0 ? ep : '';
  if (!key) { showToast('先选择一集再开始收听。', 5000); box.innerHTML = '<div class="empty">先选择一集开始收听。</div>'; return; }
  const show = showByKey(key);
  if (!show) {
    notifyPlayTargetFailure(playTarget(key, ep || 'x'));
    navigate('home');
    return;
  }
  if (ep) {
    const target = playTarget(key, ep);
    if (!target.ok) {
      notifyPlayTargetFailure(target);
      navigate(show.local ? 'local' : 'podcast', show.local ? [] : [show.slug]);
      return;
    }
  }
  setState('pendingFollow', true);
  if (state.show?.slug !== show.slug || (ep && state.current?.id !== ep)) {
    const loaded = await loadShow(show.slug, ep || undefined, { strict: !!ep });
    if (!loaded && ep) {
      app.pendingSeek = 0; app.pendingSeekEp = '';
      showToast(show.local ? '这个本地文件已经不在列表里了。' : '这一集打不开，节目源可能暂时不可用。', 7000);
      navigate(show.local ? 'local' : 'podcast', show.local ? [] : [show.slug]);
      return;
    }
  } else if (!state.current) {
    const episodes = state.episodes.length ? state.episodes : episodesOf(show);
    if (episodes.length) selectEpisode(episodes[0], true);
  } else if (subtitlePluginOn() && box && box.dataset.nativeAudio === '1') {
    
    selectEpisode(state.current, true);
  }
  if (t > 0 && state.current?.id === ep && state.show?.slug === show.slug) {
    setState('resumeAt', 0);
    seekTo(t);
  }
  syncReaderTop(); syncMini(); syncBookmarkBtn();
  
  
  
  if (state.cues.length) {
    returnToCue();
    setState('pendingFollow', false);
  }
  emitPlugin('player:open', pluginPlayerState());
}
function renderPage(page, route) {
  if (!routeModuleAllows(page)) {
    if (page !== 'home') navigate('home');
    return;
  }
  if (page === 'downloads') {
    
    refreshOffline();
  }
  if (renderV2Page(page)) {
    enhanceClickableRows();
    applySlotMounts(document);
    
    if (page === 'home') {
      
      
      renderHomeContinue();
      appendHomeVideoCard();
      renderHomeOnboard();
      setTimeout(() => { renderHomeContinue(); appendHomeVideoCard(); renderHomeOnboard(); }, 0);
    }
    return;
  }
  if (page === 'home') renderHome();
  else if (page === 'library') renderLibrary();
  else if (page === 'local') renderLocal();
  else if (page === 'downloads') renderDownloads();
  else if (page === 'video') renderVideo();
  else if (page === 'discover') renderDiscover();
  else if (page === 'search') renderSearch(route.args[0] || '');
  else if (page === 'podcast') {
    
    const showKey = route.args[0] || '';
    if (!showKey) { navigate('home'); return; }
    renderPodcast(showKey); afterPodcastRender();
  }
  else if (page === 'episode') renderEpisode(route.args[0] || '', route.args[1] || '');
  else if (page === 'inbox') renderInbox();
  else if (page === 'queue') renderQueue();
  else if (page === 'history') renderHistory();
  else if (page === 'stats') renderStats();
  else if (page === 'favorites') renderFavorites();
  else if (page === 'bookmarks') {
    
    /* 字幕插件关着时桌面会直接跳到「收藏」——手机端照做就是「点书签看到收藏」，
       用户只会以为自己点错了（和发现页排行榜点出搜索页同一类）。手机留在书签页，
       空态里写清楚为什么空、给一颗直达「模块开关」的按钮。 */
    if (!subtitlePluginOn() && document.documentElement.dataset.ui !== 'mobile') { navigate('favorites'); return; }
    renderBookmarks();
  }
  else if (page === 'notes') renderNotes();
  else if (page === 'listening') renderListening();
  else if (page === 'me') { /* 我的：静态骨架 + 21-mobile-shell 填计数 */ }
  else if (page === 'settings') renderSettings();
  else if (page === 'plugin') renderPluginPage(route.args[0] || '', route.args[1] || '');
  enhanceClickableRows();
  applySlotMounts(document);
}


function enhanceClickableRows() {
  document.querySelectorAll('[data-open-episode],[data-open-podcast],[data-resume],[data-play-episode]').forEach(el => {
    if (el.matches('button, a, input, select, textarea') || el.closest('button, a')) return;
    if (!el.hasAttribute('role')) el.setAttribute('role', 'link');
    if (!el.hasAttribute('tabindex')) el.tabIndex = 0;
  });
}
const CATEGORY_LABELS = {
  'Arts': '艺术', 'Design': '设计', 'Performing Arts': '表演艺术', 'Visual Arts': '视觉艺术',
  'Technology': '科技', 'Tech News': '科技新闻', 'True Crime': '真实犯罪',
  'Science': '科学', 'Social Sciences': '社会科学', 'Life Sciences': '生命科学',
  'TV & Film': '影视', 'TV Reviews': '影视评论', 'Comedy': '喜剧',
  'Education': '教育', 'How To': '方法', 'News': '新闻', 'Daily News': '每日新闻',
  'Health & Fitness': '健康', 'Mental Health': '心理健康', 'Fitness': '健身',
  'Alternative Health': '替代疗法', 'Self-Improvement': '自我提升',
  'History': '历史', 'Society & Culture': '社会与文化', 'Documentary': '纪实',
  'Relationships': '关系', 'Business': '商业', 'Sports': '体育', 'Fiction': '虚构',
};
function categoryLabel(value) {
  const text = String(value || '').trim();
  return CATEGORY_LABELS[text] || text;
}
function showCategories(show) {
  return (show && Array.isArray(show.categories) ? show.categories : []).filter(Boolean);
}
function showCategoryText(show, limit = 2) {
  const labels = [];
  for (const value of showCategories(show)) {
    const label = categoryLabel(value);
    if (label && !labels.includes(label)) labels.push(label);
    if (labels.length >= limit) break;
  }
  return labels.join(' · ');
}
function showLanguageLabel(show) {
  const lang = String(show?.language || '').toLowerCase();
  if (lang.startsWith('en')) return '英语';
  if (lang.startsWith('zh')) return '中文';
  return lang ? lang.toUpperCase() : '';
}
function transcriptCoverage(show) {
  const total = Number(show?.episode_count) || 0;
  const done = Number(show?.transcript_count) || 0;
  return total > 0 && done > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
}

function subtitleCapability() {
  try { if (subtitlePluginOn()) return 'on'; } catch (e) {}
  return host() ? 'desktop-off' : 'web';
}
function subtitleCardBadge(show) {
  const cap = subtitleCapability();
  if (cap === 'on') return show?.transcript_count ? '双语词级文字稿' : '增强文字稿';
  
  return cap === 'web' ? '网页版仅音频' : '';
}
function subtitleShowSuffix(show) {
  const cap = subtitleCapability();
  if (cap === 'on') return show?.builtin ? ' · 双语词级文字稿' : ' · 站外节目仅音频';
  if (cap === 'web') return show?.builtin ? ' · 网页版仅音频（桌面版支持字幕）' : ' · 站外节目仅音频';
  return '';
}
function subtitleKvLabel(show) {
  const cap = subtitleCapability();
  if (cap === 'on') return show?.builtin ? '双语词级' : '无';
  
  return cap === 'web' ? '网页版仅音频' : '';
}
function subtitleEpisodeLabel(show, ep) {
  const cap = subtitleCapability();
  if (cap === 'web') return '网页版仅音频';
  if (cap === 'desktop-off') return '';
  if (ep?.transcript) return '含双语文字稿';
  return show?.builtin ? '无字幕' : '仅音频';
}
function coverageHTML(show) {
  const total = Number(show?.episode_count) || 0;
  const done = Number(show?.transcript_count) || 0;
  if (!show?.builtin || !total || !done) return '';
  
  if (subtitleCapability() !== 'on') return '';
  return '<span class="pill">文字稿 ' + done + '/' + total + ' 集 · ' + transcriptCoverage(show) + '%</span>';
}
function podCardHTML(show) {
  const count = show.episode_count || catalogLatest(show).length || 0;
  const meta = [showCategoryText(show), showLanguageLabel(show)].filter(Boolean).join(' · ');
  const desc = plainText(show.description || '');
  const latest = catalogLatest(show)[0] || null;
  const badgeLabel = show.builtin ? subtitleCardBadge(show) : '站外 · 仅音频';
  const badge = badgeLabel
    ? '<span class="pill' + (show.builtin && subtitleCapability() === 'on' ? '' : ' dim') + '">' + badgeLabel + '</span>'
    : '';
  
  const subscribed = isSubscribed(show.slug);
  const actionLabel = show.builtin ? (subscribed ? '管理中' : '订阅') : '打开';
  const action = show.builtin
    ? (subscribed
      ? '<button class="btn small ghost" data-open-podcast="' + esc(show.slug) + '" data-quick="manage" title="管理中" aria-label="管理中">管理中</button>'
      : '<button class="btn small primary" data-sub-toggle="' + esc(show.slug) + '" data-quick="add" title="订阅" aria-label="订阅">订阅</button>')
    : '<button class="btn small ghost" data-open-podcast="' + esc(show.slug) + '" data-quick="open" title="打开节目" aria-label="打开节目">打开</button>';
  const latestLine = latest
    ? '<span class="pod-latest">最新：' + esc(latest.title || '(无标题)') +
      (latest.date ? ' · ' + formatDate(latest.date) : '') + '</span>'
    : '';
  return '<div class="pod-card"><a class="pod-card-main" href="' + esc(routeHash('podcast', [show.slug])) +
    '" data-open-podcast="' + esc(show.slug) + '">' + coverHTML(show, null, 640) +
    '<strong>' + esc(show.name || show.slug) + '</strong>' +
    (meta ? '<span class="pod-meta">' + esc(meta) + '</span>' : '') +
    (desc ? '<span class="pod-desc">' + esc(desc) + '</span>' : '') +
    '<div class="pod-badges">' + badge + coverageHTML(show) +
    '<span class="pill dim">' + (count ? count + ' 集' : '—') + '</span></div>' + latestLine +
    '</a><div class="pod-actions">' + action + '</div></div>';
}

let coverFeFrom = null;
document.addEventListener('pointerdown', (e) => {
  const card = e.target && e.target.closest ? e.target.closest('.pod-card') : null;
  if (!card) return;
  const r = card.getBoundingClientRect();
  if (!r.width || !r.height) return;
  coverFeFrom = { x: r.left, y: r.top, w: r.width, h: r.height, at: Date.now() };
}, true);

function afterPodcastRender() {
  bindPlayingRowSync();
  applyCoverFe();
  syncPlayingRows();
}


function applyCoverFe() {
  const hero = document.querySelector('#page-podcast .show-hero');
  const from = coverFeFrom;
  coverFeFrom = null;
  if (!hero || !from || Date.now() - from.at > 1200 || motionReduced()) return;
  const r = hero.getBoundingClientRect();
  if (!r.width || !r.height) return;
  const top = Math.max(0, Math.round(from.y - r.top));
  const left = Math.max(0, Math.round(from.x - r.left));
  const right = Math.max(0, Math.round(r.right - (from.x + from.w)));
  const bottom = Math.max(0, Math.round(r.bottom - (from.y + from.h)));
  hero.style.setProperty('--fe-inset', top + 'px ' + right + 'px ' + bottom + 'px ' + left + 'px');
  hero.style.setProperty('--fe-radius', Math.max(2, Math.min(14, Math.round(from.w * 0.03))) + 'px');
  hero.classList.add('is-fe');
  const clear = () => {
    hero.classList.add('is-fe-done');
    hero.classList.remove('is-fe');
    hero.style.removeProperty('--fe-inset');
    hero.style.removeProperty('--fe-radius');
  };
  hero.addEventListener('animationend', clear, { once: true });
  setTimeout(clear, 900);
}

function syncPlayingRows() {
  const cur = state.current;
  const key = (cur && cur.showKey) || '';
  const id = (cur && cur.id) || '';
  const el = document.querySelector('audio');
  const live = el ? !el.paused : false;
  document.querySelectorAll('.ep-row').forEach(row => {
    const on = !!key && row.dataset.key === key && row.dataset.ep === id;
    row.classList.toggle('is-playing', on);
    if (on) row.classList.toggle('is-playing-live', live);
    else row.classList.remove('is-playing-live');
  });
}

function bindPlayingRowSync() {
  const el = document.querySelector('audio');
  if (!el || el.dataset.mytPlayingSync) return;
  el.dataset.mytPlayingSync = '1';
  el.addEventListener('play', () => { syncPlayingRows(); syncPlayingTiles(); startTileLyricLoop(); });
  el.addEventListener('pause', () => { syncPlayingRows(); syncPlayingTiles(); stopTileLyricLoop(); });
  let lyricQueued = 0;
  el.addEventListener('timeupdate', () => {
    if (lyricQueued) return;
    lyricQueued = requestAnimationFrame(() => { lyricQueued = 0; updateTileLyric(); });
  });
  el.addEventListener('seeked', () => tileWordPaint());
}

function syncPlayingTiles() {
  const folia = document.documentElement.dataset.theme === FOLIA_THEME_ID;
  const key = (state.current && state.current.showKey) || '';
  const el = document.querySelector('audio');
  const live = el ? !el.paused : false;
  const cards = [...document.querySelectorAll('#homeRecommended .pod-card')];
  const marked = cards.filter(c => c.classList.contains('is-playing-tile'));
  
  if (folia && marked.length && document.documentElement.classList.contains('wall-scrolling')) return;
  let target = folia && key ? (marked.find(c => tileSlugOf(c) === key) || null) : null;
  if (folia && key && !target) {
    
    const sc = document.querySelector('.main');
    const sr = (sc || document.documentElement).getBoundingClientRect();
    const score = (card) => {
      const r = card.getBoundingClientRect();
      const ix = Math.max(0, Math.min(r.right, sr.right) - Math.max(r.left, sr.left));
      const iy = Math.max(0, Math.min(r.bottom, sr.bottom) - Math.max(r.top, sr.top));
      const area = (ix * iy) / Math.max(1, r.width * r.height);
      const dx = r.left + r.width / 2 - (sr.left + sr.width / 2);
      const dy = r.top + r.height / 2 - (sr.top + sr.height / 2);
      return { area, d: Math.hypot(dx, dy) };
    };
    target = cards.filter(c => tileSlugOf(c) === key).sort((a, b) => {
      const sa = score(a), sb = score(b);
      if ((sa.area > 0) !== (sb.area > 0)) return sa.area > 0 ? -1 : 1;
      return sa.d - sb.d;
    })[0] || null;
  }
  
  if (target && marked.length === 1 && marked[0] === target) {
    target.classList.toggle('is-playing-tile-live', live);
    updateLocateBtn();
    warmTileLyric();
    return;
  }
  let grew = false;
  cards.forEach(card => {
    const on = card === target;
    const was = card.classList.contains('is-playing-tile');
    const changed = on !== was;
    
    if (!changed && !on && !card.classList.contains('has-tile-lyric') &&
        !card.querySelector('.tile-full, .tile-live-lyric, .pod-art.has-ep-art')) return;
    const apply = () => {
      card.classList.toggle('is-playing-tile', on);
      card.classList.toggle('is-playing-tile-live', on && live);
      if (on) {
        
        if (changed && !card.classList.contains('is-peek')) applyBlockLayout(card.closest('#homeRecommended'));
        ensureTileLyric(card);
      } else {
        paintTileArt(card, false);
        const full = card.querySelector('.tile-full');
        if (full) full.remove();
        const lyric = card.querySelector('.tile-live-lyric');
        if (lyric) lyric.remove();
        card.classList.remove('has-tile-lyric');
        if (!folia) clearTileSpan(card);
        else if (changed && foliaPlane()) {
          
          applyBlockLayout(card.closest('#homeRecommended'));
        } else if (!card.classList.contains('is-peek')) {
          restoreTileSpan(card);
        }
      }
    };
    
    if (changed) { flipTile(card, apply); if (on) grew = true; } else apply();
  });
  
  if (grew) setTimeout(() => { const w = foliaWall(); if (w && homeActive() && !foliaPlane()) extendWall(w); }, 520);
  updateLocateBtn();
  if (target) warmTileLyric();
}

let bootRestoreOn = false;
async function restoreLastProgress() {
  if (bootRestoreOn) return;
  bootRestoreOn = true;
  try {
    if (state.current) return;
    const entries = Object.entries(readAllProgress())
      .filter(([, rec]) => Number(rec.t) > 5)
      .map(([progressId, rec]) => {
        const key = rec.key || progressId.split(':')[0];
        const epId = progressId.slice(key.length + 1).replace(/^:/, '');
        return { rec, key, epId, target: playTarget(key, epId) };
      })
      .filter(({ rec, target }) => target.ok && (!rec.d || rec.t < rec.d - 30))
      .sort((a, b) => (b.rec.at || 0) - (a.rec.at || 0));
    const best = entries[0];
    if (!best || !best.target.show) return;
    if (app.route && app.route.page !== 'home') return;
    const show = best.target.show;
    let ep = best.target.ep || null;
    if (!ep) {
      const feed = await ensureShowFeed(show).catch(() => null);
      if (!feed) return;
      ep = feed.episodes.find(item => item.id === best.epId) || null;
    }
    if (!ep) return;
    
    if (state.current || (app.route && app.route.page !== 'home')) return;
    app.autoplay = false;                       
    const loaded = await loadShow(show.slug, ep.id, { strict: true });
    if (!loaded || state.current?.id !== ep.id) return;
    syncPlayingTiles();                          
  } catch (e) {  }
}
document.addEventListener('myt:boot-home', restoreLastProgress);

let tileLyricWarm = 0;
function warmTileLyric() {
  if (tileLyricWarm) return;
  let tries = 0;
  tileLyricWarm = setInterval(() => {
    tries += 1;
    updateTileLyric();
    const box = document.querySelector('#homeRecommended .pod-card.is-playing-tile .tile-live-lyric');
    if ((box && box.innerHTML) || tries >= 40) { clearInterval(tileLyricWarm); tileLyricWarm = 0; }
  }, 400);
}

let playingSyncTimer = 0;
function schedulePlayingSync() {
  if (playingSyncTimer) return;
  playingSyncTimer = setTimeout(() => {
    playingSyncTimer = 0;
    if (document.querySelector('#homeRecommended .pod-card.is-peek')) return;
    if (homeActive() && state.current) syncPlayingTiles();
  }, 160);
}


function updateLocateBtn() {
  let btn = document.querySelector('.folia-locate');
  if (!btn) {
    btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'folia-locate';
    btn.setAttribute('aria-label', '定位到正在播放');
    btn.innerHTML = '<span class="folia-locate-bars"><i></i><i></i><i></i></span>' +
      '<span class="folia-locate-label">正在播放</span>';
    btn.addEventListener('click', () => {
      
      
      if (!document.querySelector('#homeRecommended .pod-card.is-playing-tile')) syncPlayingTiles();
      const key = (state.current && state.current.showKey) || '';
      const cards = [...document.querySelectorAll('#homeRecommended .pod-card')];
      const sc = document.querySelector('.main');
      const cx = sc ? sc.getBoundingClientRect().left + sc.clientWidth / 2 : 0;
      const cy = sc ? sc.getBoundingClientRect().top + sc.clientHeight / 2 : 0;
      const dist = c => { const r = c.getBoundingClientRect(); return (r.left + r.width / 2 - cx) ** 2 + (r.top + r.height / 2 - cy) ** 2; };
      
      const card = cards.filter(c => c.classList.contains('is-playing-tile')).sort((a, b) => dist(a) - dist(b))[0] ||
        cards.find(c => tileSlugOf(c) === key);
      if (!card) return;
      // 必须是 centerTileAnywhere：centerTile 只会滚到边界就停，卡在左右两端的播放卡
      // 永远贴边（实测偏了 295px），看着就是“点了没居中”。Anywhere 会先换一列再落镜头，
      // 跟 Folia「取离视口最近的那份副本、把镜头移过去」是同一件事。
      centerTileAnywhere(card);
      
      const flash = () => {
        card.classList.remove('locate-flash');
        void card.offsetWidth;
        card.classList.add('locate-flash');
        setTimeout(() => card.classList.remove('locate-flash'), 900);
      };
      const scroller = sc && sc.closest('.main');
      if (scroller && typeof scroller.addEventListener === 'function') {
        let fired = false;
        const once = () => {
          if (fired) return;
          fired = true;
          scroller.removeEventListener('scrollend', once);
          flash();
        };
        scroller.addEventListener('scrollend', once);
        setTimeout(once, 620);
      } else {
        flash();
      }
    });
    document.body.appendChild(btn);
  }
  const playing = !!(state.current && state.current.showKey);
  const onHome = location.hash.indexOf('#/home') === 0 || location.hash === '' || location.hash === '#/';
  btn.classList.toggle('on', playing && onHome && document.documentElement.dataset.theme === FOLIA_THEME_ID);
}
// hashchange 只在 window 上派发；挂在 document 上永远收不到，
// 结果「定位到正在播放」离开首页也不消失，压在别的页面卡片标题上。
window.addEventListener('hashchange', () => updateLocateBtn());

document.addEventListener('myt:theme-change', () => updateLocateBtn());

function watchHomeTiles() {
  const host = document.getElementById('homeRecommended');
  if (!host || host.dataset.mytTileSync) return;
  host.dataset.mytTileSync = '1';
  new MutationObserver(() => { syncPlayingTiles(); ensureWallDepth(); syncFoliaPlane(); }).observe(host, { childList: true });
  syncPlayingTiles();
}
document.addEventListener('DOMContentLoaded', () => { bindPlayingRowSync(); watchHomeTiles(); bindCoverStage(); });


const FOLIA_THEME_ID = 'ct-pack-folia-poster';
const foliaWall = () => (document.documentElement.dataset.theme === FOLIA_THEME_ID
  ? document.getElementById('homeRecommended') : null);
const homeActive = () => !!$('page-home')?.classList.contains('active');
const TILE_SET_SIZE = 12;   
const TILE_MAX = 120;       

const FOLIA_COL_CAP = 48;
const FOLIA_COLUMNS = 3;    

// 只有真正的手机宽度才退回单列平墙。桌面窄窗（800–900px 很常见）继续走三列胶片带，
// 否则放大块只能在原地摊开：没有横向滚动就居不了中，竖向也只能沿用原来的行跨度。
const foliaNarrow = () => !!(window.matchMedia && window.matchMedia('(max-width: 720px)').matches);

function tileSlugOf(card) {
  const link = card && card.querySelector('[data-open-podcast]');
  return link ? link.getAttribute('data-open-podcast') : '';
}

function ensureTilePeek(card) {
  let peek = card.querySelector('.tile-peek');
  if (peek) return peek;
  const slug = tileSlugOf(card);
  if (!slug) return null;
  const count = card.querySelector('.pod-badges .pill.dim');
  peek = document.createElement('div');
  peek.className = 'tile-peek';
  peek.innerHTML = '<span class="tile-peek-kicker">' + esc((count ? count.textContent : '').trim() || '节目') +
    '</span><div class="tile-peek-actions"><a class="tile-peek-btn primary" href="' +
    esc(routeHash('podcast', [slug])) + '" data-open-podcast="' + esc(slug) + '">进入节目页</a>' +
    '<button type="button" class="tile-peek-btn" data-tile-full>全屏</button>' +
    '<button type="button" class="tile-peek-btn" data-tile-collapse>收起</button></div>';
  card.appendChild(peek);
  return peek;
}

function collapseTiles() {
  const card = document.querySelector('#homeRecommended .pod-card.is-peek');
  if (!card) return;
  flipTile(card, () => {
    resetWallCameraShift();
    card.classList.remove('is-peek');
    restoreTileSpan(card);
  });
  setTimeout(schedulePlayingSync, 320);
}
function dismissTilePeekInstant(card) {
  if (!card) return;
  wallFlight?.finish();
  resetWallCameraShift();
  card.classList.remove('is-peek', 'is-tile-ready');
  restoreTileSpan(card);
  schedulePlayingSync();
}


let coverLyricRaf = 0;
let coverLoadToken = 0;
function updateCoverLyric() {
  const layer = $('coverStage');
  const box = $('csLyric');
  if (!layer || !layer.open || !box || !layer.classList.contains('lyric-on')) return;
  const html = tileLyricHTML();
  if (box.dataset.signature !== html) {
    box.innerHTML = html;
    box.dataset.signature = html;
    fitLyricBox(box, 34);
    refreshLyricPalette(box, null);
  }
  paintCueWordEl(box.querySelector('.tl-cur'));
}
function startCoverLyricLoop() {
  const layer = $('coverStage');
  if (!layer || !layer.open || !layer.classList.contains('lyric-on') || coverLyricRaf) return;
  const step = () => {
    if (!layer.open || !layer.classList.contains('on')) {
      coverLyricRaf = 0;
      return;
    }
    updateCoverLyric();
    coverLyricRaf = requestAnimationFrame(step);
  };
  coverLyricRaf = requestAnimationFrame(step);
}
function stopCoverLyricLoop() {
  if (coverLyricRaf) cancelAnimationFrame(coverLyricRaf);
  coverLyricRaf = 0;
}

let coverMorph = null;
let coverSourceCard = null;
let coverMorphReverse = false;
function ensureCoverMorph() {
  if (coverMorph) return coverMorph;
  const wrap = document.createElement('div');
  wrap.id = 'coverMorph';
  wrap.setAttribute('aria-hidden', 'true');
  wrap.style.cssText = 'position:fixed;inset:0;z-index:120;display:none;pointer-events:none;';
  const scrim = document.createElement('div');
  scrim.style.cssText = 'position:absolute;inset:0;background:#040406;opacity:0;transition:opacity .26s linear;';
  const im = document.createElement('img');
  im.alt = '';
  im.style.cssText = 'position:absolute;object-fit:cover;object-position:center;border:0;border-radius:0;box-shadow:none;margin:0;max-width:none;max-height:none;opacity:1;will-change:left,top,width,height;';
  wrap.append(scrim, im);
  document.body.appendChild(wrap);
  coverMorph = { wrap: wrap, scrim: scrim, img: im };
  return coverMorph;
}
function abortCoverMorph() {
  if (!coverMorph) return;
  coverMorph.wrap.style.display = 'none';
  coverMorph.wrap.style.pointerEvents = 'none';
  coverMorph.img.removeAttribute('src');
}
function startCoverMorph(src, rect, done, reverse) {
  const m = ensureCoverMorph();
  const wrap = m.wrap, scrim = m.scrim, im = m.img;
  im.src = src;
  im.style.transition = 'none';
  if (reverse) {
    im.style.left = '0px';
    im.style.top = '0px';
    im.style.width = window.innerWidth + 'px';
    im.style.height = window.innerHeight + 'px';
    scrim.style.opacity = '1';
  } else {
    im.style.left = rect.left + 'px';
    im.style.top = rect.top + 'px';
    im.style.width = rect.width + 'px';
    im.style.height = rect.height + 'px';
    scrim.style.opacity = '0';
  }
  wrap.style.display = 'block';
  wrap.style.pointerEvents = 'auto';
  void im.offsetWidth;
  requestAnimationFrame(() => {
    const ease = 'cubic-bezier(.22,.9,.2,1)';
    im.style.transition = 'left .46s ' + ease + ', top .46s ' + ease + ', width .46s ' + ease + ', height .46s ' + ease;
    if (reverse) {
      im.style.left = rect.left + 'px';
      im.style.top = rect.top + 'px';
      im.style.width = rect.width + 'px';
      im.style.height = rect.height + 'px';
      scrim.style.opacity = '0';
    } else {
      im.style.left = '0px';
      im.style.top = '0px';
      im.style.width = window.innerWidth + 'px';
      im.style.height = window.innerHeight + 'px';
      scrim.style.opacity = '1';
    }
  });
  setTimeout(done, 470);
}
function closeCoverStage() {
  const layer = $('coverStage');
  if (!layer || !layer.open || layer.dataset.closing === '1') return;
  layer.dataset.closing = '1';
  coverLoadToken++;
  stopCoverLyricLoop();
  const card = coverSourceCard;
  const box = card && card.isConnected ? (card.querySelector('.pod-art') || card) : null;
  const r = box ? box.getBoundingClientRect() : null;
  const canReverse = !motionReduced() && r && r.width > 40 && r.height > 40
    && r.bottom > 0 && r.top < window.innerHeight && r.right > 0 && r.left < window.innerWidth
    && /folia-poster/.test(document.documentElement.getAttribute('data-theme') || '');
  const im = $('csImg');
  if (canReverse) {
    
    coverMorphReverse = true;
    startCoverMorph(im && im.src ? im.src : '', r, () => {
      coverMorphReverse = false;
      abortCoverMorph();
    }, true);
    requestAnimationFrame(() => { if (layer.open) layer.close(); });
    return;
  }
  layer.classList.remove('on', 'lyric-on');
  setTimeout(() => { if (layer.open) layer.close(); }, motionReduced() ? 0 : 440);
}
function openCoverStage(card) {
  const layer = $('coverStage');
  if (!layer || !card || layer.open) return;
  coverSourceCard = card;
  const playing = card.classList.contains('is-playing-tile');
  const artImg = card.querySelector('.pod-art img');
  const epImg = playing && state.current && state.current.img ? state.current.img : '';
  const show = showByKey(tileSlugOf(card));
  const showArt = show && show.artwork ? show.artwork : '';
  
  const candidates = [...new Set([epImg, showArt, artImg ? artImg.getAttribute('src') : '']
    .filter(Boolean)
    .filter(src => !/^http:\/\/mytmedia\.localhost/i.test(src)))];
  if (!candidates.length) { showToast('这张封面还没有图。', 'warn'); return; }
  const titleEl = card.querySelector('.pod-card-main > strong');
  const title = (playing && state.current && state.current.title) ? state.current.title : (titleEl ? titleEl.textContent.trim() : '');
  const showName = (playing && state.show && state.show.name) ? state.show.name : (card.querySelector('.pod-meta') ? card.querySelector('.pod-meta').textContent.trim() : '');
  const img = $('csImg'), bg = $('csBg');
  const token = ++coverLoadToken;
  
  const artBox = artImg || card.querySelector('.pod-art');
  const srcRect = artBox ? artBox.getBoundingClientRect() : card.getBoundingClientRect();
  const clipFromRect = /folia-poster/.test(document.documentElement.getAttribute('data-theme') || '')
    && !!(img && srcRect && srcRect.width > 40 && srcRect.height > 40);
  layer.classList.add('cover-empty');
  const paintCover = (src) => {
    if (token !== coverLoadToken) return;
    
    const real = coverSrc(src);
    if (img) { img.src = real; img.alt = title || '节目封面'; }
    if (bg) bg.style.backgroundImage = 'url(' + JSON.stringify(real) + ')';
    if (img && img.complete && img.naturalWidth) layer.classList.remove('cover-empty');
  };
  const coverLoaded = () => {
    if (token !== coverLoadToken) return;
    layer.classList.remove('cover-empty');
  };
  const coverFailed = () => {
    if (token !== coverLoadToken) return;
    const src = candidates.shift();
    if (src) paintCover(src);
    else {
      if (bg) bg.style.backgroundImage = 'none';
      layer.classList.add('cover-empty');
    }
  };
  if (img) {
    img.onload = coverLoaded;
    img.onerror = coverFailed;
  }
  const first = candidates.shift();
  paintCover(first);
  const startStage = (instant) => {
    if (token !== coverLoadToken) return;
    const k = $('csKicker'), t = $('csTitle'), s = $('csSub');
    if (k) k.textContent = playing ? '正在播放' : '节目封面';
    if (t) t.textContent = title || '未命名节目';
    if (s) s.textContent = showName || '';
    const hasLyric = !!(playing && state.cues && state.cues.length);
    delete layer.dataset.closing;
    layer.classList.toggle('lyric-on', hasLyric);
    if (instant) {
      
      layer.style.transition = 'none';
      if (img) {
        img.style.transition = 'none';
        img.style.opacity = '1';
        img.style.transform = 'none';
        img.style.inset = '0';
        img.style.left = '';
        img.style.top = '';
        img.style.width = '';
        img.style.height = '';
      }
    } else if (clipFromRect) {
      img.style.transition = 'none';
      img.style.opacity = '1';
      img.style.transform = 'none';
      img.style.inset = 'auto';
      img.style.left = srcRect.left + 'px';
      img.style.top = srcRect.top + 'px';
      img.style.width = srcRect.width + 'px';
      img.style.height = srcRect.height + 'px';
      void img.offsetWidth;   
    }
    layer.showModal();
    if (hasLyric) updateCoverLyric();
    const lyricBox = $('csLyric');
    if (lyricBox && !hasLyric) { lyricBox.replaceChildren(); lyricBox.dataset.signature = ''; }
    if (instant) {
      layer.classList.add('on');
      requestAnimationFrame(() => requestAnimationFrame(() => {
        abortCoverMorph();
        layer.style.transition = '';
      }));
    } else {
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (layer.open && layer.dataset.closing !== '1') {
          layer.classList.add('on');
          if (clipFromRect) {
            const ease = 'cubic-bezier(.22,.9,.2,1)';
            img.style.transition = 'left .46s ' + ease + ', top .46s ' + ease + ', width .46s ' + ease + ', height .46s ' + ease;
            img.style.left = '0px';
            img.style.top = '0px';
            img.style.width = window.innerWidth + 'px';
            img.style.height = window.innerHeight + 'px';
          }
        }
      }));
    }
    if (hasLyric) startCoverLyricLoop();
  };
  
  const ready = (img && first && img.decode)
    ? Promise.race([img.decode().catch(() => {}), new Promise(r => setTimeout(r, 140))])
    : Promise.resolve();
  ready.then(() => {
    if (!clipFromRect || !img || motionReduced()) { startStage(false); return; }
    
    startCoverMorph(img.src, srcRect, () => startStage(true));
  });
}
function bindCoverStage() {
  const layer = $('coverStage');
  if (!layer || layer.dataset.bound) return;
  layer.dataset.bound = '1';
  const close = $('csClose');
  if (close) close.addEventListener('click', closeCoverStage);
  const backdrop = $('csBackdrop');
  if (backdrop) backdrop.addEventListener('click', closeCoverStage);
  
  window.addEventListener('resize', () => {
    const stage = $('coverStage');
    if (!stage || !stage.open) return;
    const im = $('csImg');
    if (!im || !im.style.width) return;
    im.style.transition = 'none';
    im.style.width = window.innerWidth + 'px';
    im.style.height = window.innerHeight + 'px';
  });
  layer.addEventListener('cancel', (e) => {
    e.preventDefault();
    closeCoverStage();
  });
  layer.addEventListener('close', () => {
    stopCoverLyricLoop();
    layer.classList.remove('on', 'lyric-on');
    const ci = $('csImg');
    if (ci) {
      ci.style.transition = ''; ci.style.clipPath = ''; ci.style.opacity = ''; ci.style.transform = '';
      ci.style.inset = ''; ci.style.left = ''; ci.style.top = ''; ci.style.width = ''; ci.style.height = '';
    }
    const box = $('csLyric');
    if (box) { box.replaceChildren(); box.dataset.signature = ''; }
    if (!coverMorphReverse) abortCoverMorph();
    delete layer.dataset.closing;
  });
  document.addEventListener('play', () => {
    if (layer.open && layer.classList.contains('lyric-on')) startCoverLyricLoop();
  }, true);
  document.addEventListener('pause', stopCoverLyricLoop, true);
  document.addEventListener('timeupdate', () => {
    if (layer.open) updateCoverLyric();
  }, true);
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bindCoverStage);
else bindCoverStage();


// 入场只在建墙时播放一次。无限墙首屏在中列第二块，DOM 序号不代表可见位置。
// 先批量读布局，再让海报从视口中央向外依次就位；画面比纸边晚一点停下。
function revealFoliaWall(plane, sc) {
  if (!homeActive() || motionReduced() || document.hidden || !plane.animate ||
      document.documentElement.dataset.ui === 'mobile') return;
  const view = sc.getBoundingClientRect();
  const tiles = [];
  for (const card of plane.querySelectorAll('.pod-card')) {
    const r = card.getBoundingClientRect();
    if (r.right <= view.left || r.left >= view.right || r.bottom <= view.top || r.top >= view.bottom ||
        !r.width || card.classList.contains('is-tile-flight')) continue;
    const x = (r.left + r.width / 2 - view.left) / view.width - 0.5;
    const y = (r.top + r.height / 2 - view.top) / view.height - 0.5;
    tiles.push({ card, distance: Math.hypot(x, y) });
  }
  if (!tiles.length) return;
  const first = Math.min(...tiles.map(t => t.distance));
  for (const { card, distance } of tiles) {
    const delay = Math.min(175, Math.round((distance - first) * 360));
    // backwards 只在等待期保持首帧。forwards 会盖住后续 FLIP 写进 style 的 transform。
    const timing = { id: 'folia-enter', delay, fill: 'backwards', easing: 'cubic-bezier(.18,.78,.2,1)' };
    card.animate([
      { opacity: 0.18, transform: 'translateY(9px) scale(.93)' },
      { opacity: 1, transform: 'none' },
    ], { ...timing, duration: 410 });
    card.querySelector('.pod-art')?.animate([
      { transform: 'scale(1.12)' }, { transform: 'none' },
    ], { ...timing, duration: 560 });
  }
}

// 接近临界阻尼，先快速让出空间，最后减速贴合 2px 格缝。
const WALL_FLIGHT = { stiffness: 300, damping: 34, mass: 1, restDelta: 0.5, restSpeed: 2 };
const WALL_FLIGHT_MS = { min: 260, max: 560, step: 4 };

function wallSpringTrack(distance) {
  const span = Math.max(1, Math.abs(distance));
  const h = 1 / 240;
  let x = 0, v = 0, t = 0;
  const points = [0];
  let nextAt = WALL_FLIGHT_MS.step / 1000;
  // 弹簧拉的是「离目标的剩余距离」：从静止起步时 e = span，力最大；越过目标会减速，阻尼比 ≈0.98 不回弹。
  while (t < 3) {
    const e = span - x;
    const a = (WALL_FLIGHT.stiffness * e - WALL_FLIGHT.damping * v) / WALL_FLIGHT.mass;
    v += a * h;
    x += v * h;
    t += h;
    while (t >= nextAt) {
      points.push(Math.max(0, Math.min(1, x / span)));
      nextAt += WALL_FLIGHT_MS.step / 1000;
    }
    if (t > 0.08 && Math.abs(span - x) <= WALL_FLIGHT.restDelta && Math.abs(v) <= WALL_FLIGHT.restSpeed) break;
  }
  const durationMs = Math.max(WALL_FLIGHT_MS.min, Math.min(WALL_FLIGHT_MS.max, Math.round(t * 1000)));
  const ease = (elapsedMs) => {
    if (elapsedMs >= durationMs) return 1;
    const at = Math.max(0, Math.min(points.length - 1, elapsedMs / WALL_FLIGHT_MS.step));
    const i = Math.floor(at);
    const f = at - i;
    const a = points[i];
    const b = points[Math.min(i + 1, points.length - 1)];
    return a + (b - a) * f;
  };
  return { durationMs, ease };
}

// 只暂存发生换位的旧封面。旧网格与新网格在移动的主卡下交接，
// 相邻格从横幅变竖幅也不必拉伸图片、挤压文字，或互相穿过。
// 只克隆图层，不能复制带 data-open-podcast 的链接、按钮或播放状态。
function wallCoverPrint(card, rect, origin) {
  const art = card.querySelector('.pod-art');
  if (!art) return null;
  const print = art.cloneNode(true);
  // 快照只用已解码的封面，避免换位时把屏外懒加载图片又请求一遍。
  if (!art.querySelector('img')?.naturalWidth) print.querySelector('img')?.remove();
  print.classList.add('folia-print');
  Object.assign(print.style, {
    left: (rect.left - origin.left) + 'px', top: (rect.top - origin.top) + 'px',
    width: rect.width + 'px', height: rect.height + 'px',
  });
  return print;
}

let wallFlight = null;

function flipTile(card, mutate, opts) {
  if (!card || !card.isConnected) return null;
  const plane = foliaPlane();
  const animate = plane && document.documentElement.dataset.ui !== 'mobile' &&
    !motionReduced() && !document.hidden && homeActive();
  // 先记住眼前这一帧，再撤旧动画。反向点击不能先闪到上一次的终点。
  const origin = animate && plane.getBoundingClientRect();
  if (origin && wallFlight) {
    origin.x += wallFlight.x;
    origin.y += wallFlight.y;
  }
  const colBefore = card.closest('#homeRecommended');
  const colX0 = colBefore ? (Number(colBefore.dataset.foliaX) || 0) : 0;
  const world0 = foliaWorldSeq;
  const before = new Map();
  if (animate) {
    for (const c of plane.querySelectorAll('.pod-card')) {
      const r = c.getBoundingClientRect();
      if (c === card || (r.right > 0 && r.left < innerWidth && r.bottom > 0 && r.top < innerHeight)) {
        before.set(c, r);
      }
    }
  }
  wallFlight?.finish();
  plane?.getAnimations({ subtree: true }).forEach(a => {
    if (a.id === 'folia-enter') a.cancel();
  });
  mutate();
  // 减少动态效果也要拿到相同的最终取景。
  if (opts?.recenter) centerTileAnywhere(card, card.getBoundingClientRect(), { instant: true });
  const end = card.getBoundingClientRect();
  const start = before.get(card);
  if (!start?.width || !end.width) return end;

  // 取景到了墙的左右边缘时，centerTileAnywhere 会把整面墙换一列（rotateWallWorld）：
  // 列平移和 scrollLeft 同步走，画面其实没动，只是几何坐标系整体挪了一格。
  // 把这份平移从镜头位移里扣掉，主卡照样从点击位置飞向中心，不再退化成「一帧跳过去」。
  const colNow = card.closest('#homeRecommended');
  const rotX = foliaWorldSeq !== world0 && colNow ? (Number(colNow.dataset.foliaX) || 0) - colX0 : 0;
  if (Math.abs(rotX) > (Number(plane.dataset.blockW) || innerWidth) * 1.5) return end;
  const seq = foliaWorldSeq;

  // 主卡从当前矩形飞到最终矩形。其余海报只跟镜头平移，不改变长宽比。
  const dest = plane.getBoundingClientRect();
  const panX = origin.left - dest.left - rotX, panY = origin.top - dest.top;
  const dx = start.left - end.left, dy = start.top - end.top;
  const dw = start.width - end.width, dh = start.height - end.height;
  const reach = Math.max(Math.hypot(dx, dy), Math.hypot(panX, panY), Math.abs(dw), Math.abs(dh));
  if (reach < 0.5) return end;

  const outgoing = document.createElement('div');
  outgoing.className = 'folia-outgoing';
  outgoing.inert = true;
  const neighbors = [];
  const pan = [];
  for (const c of plane.querySelectorAll('.pod-card')) {
    if (c === card) continue;
    const to = c.getBoundingClientRect();
    // 不把 3 列 × 4 块的整面墙提升为一张巨型纹理，冷启动第一次平移会卡住。
    if ((panX || panY) && to.right + Math.max(0, panX) > 0 && to.left + Math.min(0, panX) < innerWidth &&
        to.bottom + Math.max(0, panY) > 0 && to.top + Math.min(0, panY) < innerHeight) pan.push(c);
    const from = before.get(c);
    if (!from) continue;
    const jumpX = from.left - to.left - panX, jumpY = from.top - to.top - panY;
    if (Math.abs(jumpX) < 0.5 && Math.abs(jumpY) < 0.5 &&
        Math.abs(from.width - to.width) < 0.5 && Math.abs(from.height - to.height) < 0.5) continue;
    // 换列时被搬到另一侧的整列会横跨两三个屏宽，属于世界轮转瞬移，不参与邻卡交叉淡化。
    if (Math.abs(jumpX) > innerWidth * 1.2 || Math.abs(jumpY) > innerHeight * 1.2) continue;
    const print = wallCoverPrint(c, from, origin);
    if (print) outgoing.appendChild(print);
    neighbors.push(c);
  }

  if (outgoing.childElementCount) {
    plane.appendChild(outgoing);
    pan.push(outgoing);
  }
  for (const c of neighbors) c.classList.add('is-tile-swap');
  card.classList.add('is-tile-flight');
  const track = wallSpringTrack(reach);
  let last = performance.now(), elapsed = 0;
  let raf = 0, revealed = false;
  const finish = () => {
    if (raf) cancelAnimationFrame(raf);
    outgoing.remove();
    for (const c of pan) c.style.removeProperty('transform');
    for (const c of neighbors) c.classList.remove('is-tile-swap');
    card.classList.remove('is-tile-flight', 'is-tile-ready');
    for (const prop of ['width', 'height', 'transform', 'z-index']) card.style.removeProperty(prop);
    wallFlight = null;
  };
  wallFlight = { finish, x: 0, y: 0 };
  card.style.zIndex = '8';
  const tick = now => {
    // 限制单帧步长，避免偶发长帧跨过整段展开。
    elapsed += Math.max(0, Math.min(34, now - last));
    last = now;
    const p = track.ease(elapsed);
    if (p >= 1 || !card.isConnected || seq !== foliaWorldSeq || document.hidden || motionReduced()) {
      finish();
      syncPlayingTiles();
      return;
    }
    const k = 1 - p;
    wallFlight.x = panX * k;
    wallFlight.y = panY * k;
    const shift = 'translate3d(' + wallFlight.x + 'px,' + wallFlight.y + 'px,0)';
    for (const c of pan) c.style.transform = shift;
    // 只有主卡插值真宽高，网格轨道由 cqw 固定，封面始终按当前比例裁切。
    card.style.width = (end.width + dw * k) + 'px';
    card.style.height = (end.height + dh * k) + 'px';
    card.style.transform = 'translate(' + (dx * k) + 'px,' + (dy * k) + 'px)';
    outgoing.style.opacity = String(1 - p * p);
    // 让标题和操作的淡入与最后一段减速重叠。
    if (!revealed && p >= 0.86) {
      revealed = true;
      card.classList.add('is-tile-ready');
      for (const c of neighbors) c.classList.remove('is-tile-swap');
    }
    raf = requestAnimationFrame(tick);
  };
  tick(last);
  return end;
}

function bindTilePeek() {
  
  document.addEventListener('click', (e) => {
    
    const wall = foliaPlane() || foliaWall();
    if (!wall) return;
    
    if (e.target.closest('.dock, .mini-player, #dockSheet, dialog, .anim-sheet, .drawer, .details')) return;
    const collapse = e.target.closest('[data-tile-collapse]');
    if (collapse) { e.preventDefault(); e.stopPropagation(); collapseTiles(); return; }
    const full = e.target.closest('[data-tile-full]');
    if (full) {
      e.preventDefault();
      e.stopPropagation();
      openCoverStage(full.closest('.pod-card'));
      return;
    }
    const card = e.target.closest('.pod-card');
    if (!card || !wall.contains(card)) { collapseTiles(); clearWallCursor(); return; }
    if (e.target.closest('.tile-peek-actions a, .pod-actions')) return;   
    const main = e.target.closest('.pod-card-main');
    if (!main) return;
    // 手机是单层导航：点卡片直接进节目页，不再走桌面那套「点开预览 → 再进节目页」。
    if (document.documentElement.dataset.ui === 'mobile') {
      const slug = main.getAttribute('data-open-podcast');
      e.preventDefault();
      e.stopPropagation();
      if (slug) navigate('podcast', [slug]);
      return;
    }
    
    
    e.preventDefault();
    e.stopPropagation();
    setWallCursor(card, { pan: false });
    if (card.classList.contains('is-peek')) {
      collapseTiles();
      return;
    }
    // 居中交给 flipTile 在处理函数里、飞行开始之前做完（见 opts.recenter）：
    // 相机一滚，全部布局坐标整体位移，飞行必须按滚后的坐标算，卡片才不会中途弹一下。
    flipTile(card, () => {
      const previous = wall.querySelector('.pod-card.is-peek');
      if (previous) {
        previous.classList.remove('is-peek');
        if (wallColumnOf(previous) !== wallColumnOf(card)) restoreTileSpan(previous);
      }
      card.classList.add('is-peek');
      applyBlockLayout(card.closest('#homeRecommended'));
      ensureTilePeek(card);
    }, { recenter: true });

    
    
    if (!foliaPlane() && !card.classList.contains('is-playing-tile')) {
      setTimeout(() => { const w = foliaWall(); if (w && homeActive()) extendWall(w); }, 520);
    }
  }, true);
  document.addEventListener('keydown', (e) => {
    const arrow = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key);
    if (arrow) {
      if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
      if (!homeActive() || !foliaWall()) return;
      const target = e.target;
      if (target.closest('input, select, textarea, [contenteditable="true"], .dock, .docksheet.on')) return;
      if (document.querySelector('dialog[open], .details.on, .drawer.on, .typesheet.on')) return;
      if ($('modal')?.open) return;
      e.preventDefault();
      e.stopPropagation();
      if (document.querySelectorAll('#homeRecommended .pod-card.is-peek').length) collapseTiles();
      moveWallCursor({ ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' }[e.key]);
      return;
    }
    if (e.key !== 'Escape') return;
    
    if (document.querySelector('dialog[open], .details.on, .drawer.on, .docksheet.on, .typesheet.on')) return;
    const open = document.querySelectorAll('#homeRecommended .pod-card.is-peek');
    if (!open.length) {
      if (wallCursorCard()) {
        e.preventDefault();
        clearWallCursor();
        const active = document.activeElement;
        if (active && active.closest && active.closest('.pod-card-main')) active.blur();
      }
      return;
    }
    e.preventDefault();
    collapseTiles();
    clearWallCursor();
  }, true);
}


let tileCueHold = -1;
let tileCueTag = '';
function tileLyricLines() {
  const cues = state.cues || [];
  if (!cues.length) return [];
  const tag = [state.current && state.current.id, cues.length, cues[0] && cues[0].start].join('|');
  if (tag !== tileCueTag) { tileCueTag = tag; tileCueHold = -1; }
  let i = state.activeCue;
  if (i >= 0 && cues[i]) tileCueHold = i;
  else if (tileCueHold >= 0 && cues[tileCueHold]) i = tileCueHold;
  if (i < 0 || !cues[i]) return [];
  
  const now = (Number(audio.currentTime) || 0) + (Number(state.offset) || 0);
  if ((Number(cues[i].start) || 0) > now + 0.25) return [];
  const out = [];
  for (const rel of [-1, 0, 1]) {
    const cue = cues[i + rel];
    const text = cue ? String(cue.text || '').trim() : '';
    if (text) out.push({ rel, text, cue });
  }
  return out;
}

function tileCueMarkup(cue, text) {
  if (!cue || !cue.hasWords || !Array.isArray(cue.words) || !cue.words.length) return esc(text);
  const parts = splitLabel(text, cue.words);
  if (parts.mismatch) return esc(text);
  const label = parts.label ? '<span class="tl-label">' + esc(parts.label) + ' </span>' : '';
  return label + parts.words.map(w =>
    '<span class="tl-word" data-s="' + (Number(w.s) || 0) + '">' + esc(w.t) + '</span>').join(' ');
}
function tileLyricHTML() {
  return tileLyricLines().map(l => '<span class="tl-line tl-' +
    (l.rel < 0 ? 'prev' : l.rel > 0 ? 'next' : 'cur') + '">' +
    (l.rel === 0 ? tileCueMarkup(l.cue, l.text) : esc(l.text)) + '</span>').join('');
}

const LYRIC_LUMA = new Map();
function lyricLumaMap(src) {
  if (!src) return null;
  const hit = LYRIC_LUMA.get(src);
  if (hit) return hit;
  const entry = { ready: false, failed: false, N: 32, grid: null, waiters: [] };
  LYRIC_LUMA.set(src, entry);
  const flush = () => entry.waiters.splice(0).forEach(fn => { try { fn(); } catch (e) {} });
  const im = new Image();
  im.crossOrigin = 'anonymous';
  im.onload = () => {
    try {
      const N = entry.N;
      const cv = document.createElement('canvas');
      cv.width = N; cv.height = N;
      const cx = cv.getContext('2d', { willReadFrequently: true });
      cx.drawImage(im, 0, 0, N, N);
      const px = cx.getImageData(0, 0, N, N).data;
      const grid = new Float32Array(N * N);
      for (let i = 0, j = 0; i < px.length; i += 4, j++) {
        grid[j] = (0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2]) / 255;
      }
      entry.grid = grid; entry.ready = true;
    } catch (e) { entry.failed = true; }
    flush();
  };
  im.onerror = () => { entry.failed = true; flush(); };
  im.src = src;
  return entry;
}
function lyricLumaAt(entry, nx, ny) {
  if (!entry || !entry.ready) return -1;
  const N = entry.N, g = entry.grid;
  const cx = Math.min(N - 1, Math.max(0, Math.floor(nx * N)));
  const cy = Math.min(N - 1, Math.max(0, Math.floor(ny * N)));
  let sum = 0, n = 0;
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const x = cx + dx, y = cy + dy;
      if (x < 0 || y < 0 || x >= N || y >= N) continue;
      sum += g[y * N + x]; n++;
    }
  }
  return n ? sum / n : -1;
}

function lyricBandPeak(entry, br, hr) {
  let peak = -1;
  for (let iy = 0; iy < 3; iy++) {
    for (let ix = 0; ix < 3; ix++) {
      const nx = (br.left + br.width * (0.12 + 0.38 * ix) - hr.left) / hr.width;
      const ny = (br.top + br.height * (0.12 + 0.38 * iy) - hr.top) / hr.height;
      peak = Math.max(peak, lyricLumaAt(entry, nx, ny));
    }
  }
  return peak;
}

function lyricHostOf(box) {
  return box ? (box.closest('.cover-stage') || box.closest('.pod-card')) : null;
}
function lyricCoverSrcOf(box) {
  const host = lyricHostOf(box);
  if (!host) return '';
  const img = host.querySelector('.cs-img, .pod-art img');
  return img ? (img.currentSrc || img.src || '') : '';
}

const LYRIC_SOLID = new Map();
function lyricSolid(host, varName) {
  const raw = getComputedStyle(host).getPropertyValue(varName).trim();
  if (!raw) return '';
  if (LYRIC_SOLID.has(raw)) return LYRIC_SOLID.get(raw);
  const probe = document.createElement('span');
  probe.style.color = raw;
  probe.style.position = 'absolute';
  probe.style.opacity = '0';
  probe.style.pointerEvents = 'none';
  document.body.appendChild(probe);
  const rgb = getComputedStyle(probe).color;
  probe.remove();
  const solid = /^rgb\(/.test(rgb) ? rgb : '';
  LYRIC_SOLID.set(raw, solid);
  return solid;
}
function refreshLyricPalette(box, wordEl) {
  if (!box) return;
  const host = lyricHostOf(box);
  if (!host) return;
  const entry = lyricLumaMap(lyricCoverSrcOf(box));
  if (!entry || entry.failed) return;
  if (!entry.ready) {
    if (!box.dataset.lumaWait) {
      box.dataset.lumaWait = '1';
      entry.waiters.push(() => {
        delete box.dataset.lumaWait;
        refreshLyricPalette(box, box.querySelector('.tl-cur .tl-word.on'));
      });
    }
    return;
  }
  const hr = host.getBoundingClientRect();
  const br = box.getBoundingClientRect();
  if (hr.width < 8 || hr.height < 8 || br.width < 8) return;
  
  if (!wordEl) return;
  const wr = wordEl.getBoundingClientRect();
  if (wr.width < 1) return;
  const wordLuma = lyricLumaAt(entry, (wr.left + wr.width / 2 - hr.left) / hr.width,
    (wr.top + wr.height / 2 - hr.top) / hr.height);
  if (wordLuma < 0) return;
  
  const key = 'hl-accent';
  if (box.dataset.hlKey === key) return;
  box.dataset.hlKey = key;
  box.style.setProperty('--tl-hl-bg', lyricSolid(host, '--accent') || 'var(--accent)');
  box.style.setProperty('--tl-hl-ink', '#0a0a0b');
  box.style.setProperty('--tl-hl-ring', 'transparent');
  box.style.setProperty('--tl-hl-glow', '0 0 18px color-mix(in srgb, var(--accent) 55%, transparent)');
}


const LYRIC_FS_CACHE = new Map();
function lyricBudgetPx(avail, maxPx) {
  const cap = Number(maxPx) || 26;
  const key = Math.round(avail) + ':' + cap;
  const hit = LYRIC_FS_CACHE.get(key);
  if (hit) return hit;
  
  const px = Math.max(13, Math.min(cap, Math.floor(avail / 6.2)));
  LYRIC_FS_CACHE.set(key, px);
  return px;
}
function fitLyricBox(box, maxPx) {
  if (!box) return;
  const host = lyricHostOf(box);
  if (!host) return;
  const h = host.getBoundingClientRect().height;
  if (!h) return;
  const avail = host.classList.contains('cover-stage') ? h * 0.44 : h * 0.62;
  box.style.setProperty('--tl-fs', lyricBudgetPx(avail, maxPx) + 'px');
  
  const cur = box.querySelector('.tl-cur');
  const overflow = box.scrollHeight - avail;
  const shift = overflow > 3 && cur
    ? Math.max(0, Math.min(overflow, cur.getBoundingClientRect().bottom - box.getBoundingClientRect().top - avail))
    : 0;
  box.style.setProperty('--tl-shift', Math.round(shift) + 'px');
}

function paintCueWordEl(el) {
  if (!el) return;
  const words = el.querySelectorAll('.tl-word');
  if (!words.length) return;
  const t = (Number(audio.currentTime) || 0) + (Number(state.offset) || 0);
  let idx = -1;
  for (let i = 0; i < words.length; i++) {
    if (t >= (Number(words[i].dataset.s) || 0)) idx = i;
    else break;
  }
  for (let i = 0; i < words.length; i++) {
    words[i].classList.toggle('on', i === idx);
    words[i].classList.toggle('past', i >= 0 && i < idx);
  }
  
  refreshLyricPalette(el.closest('.tile-live-lyric, .cs-lyric'), idx >= 0 ? words[idx] : null);
}
function tileWordPaint() {
  document.querySelectorAll('#homeRecommended .pod-card.is-playing-tile .tile-live-lyric .tl-cur')
    .forEach(el => paintCueWordEl(el));
}
let tileLyricRaf = 0;
function startTileLyricLoop() {
  const el = document.querySelector('audio');
  if (!el || el.paused || tileLyricRaf) return;
  if (!homeActive() || !foliaWall()) return;
  const step = () => {
    if (!el || el.paused || !homeActive() || !foliaWall()) { tileLyricRaf = 0; return; }
    
    if (!document.documentElement.classList.contains('wall-scrolling')) tileWordPaint();
    tileLyricRaf = requestAnimationFrame(step);
  };
  tileLyricRaf = requestAnimationFrame(step);
  document.documentElement.classList.remove('wall-scrolling');
}
function stopTileLyricLoop() {
  if (tileLyricRaf) cancelAnimationFrame(tileLyricRaf);
  tileLyricRaf = 0;
}
function updateTileLyric() {
  document.querySelectorAll('#homeRecommended .pod-card.is-playing-tile').forEach(syncTileLyric);
  tileWordPaint();
}

function paintTileArt(card, on) {
  const art = card && card.querySelector('.pod-art');
  if (!art) return;
  if (!card.dataset.baseArtHtml) card.dataset.baseArtHtml = art.innerHTML;
  const ep = on ? state.current : null;
  const epRaw = ep && ep.img ? (smallArtwork(ep.img) || ep.img) : '';
  if (epRaw) {
    let img = art.querySelector('img[data-ep-art]');
    if (!img) {
      img = document.createElement('img');
      img.alt = '';
      img.loading = 'lazy';
      img.decoding = 'async';
      img.referrerPolicy = 'no-referrer';
      img.dataset.epArt = '1';
      img.onerror = () => {
        if (img.dataset.raw && img.getAttribute('src') !== img.dataset.raw && coverFallbackAllowed(img)) {
          img.setAttribute('src', img.dataset.raw);
          return;
        }
        img.remove();
      };
      art.insertBefore(img, art.firstChild);
    }
    const small = smallArtwork(ep.img);
    img.dataset.raw = epRaw;
    img.dataset.px = '640';
    img.dataset.small = small ? '1' : '0';
    img.dataset.art = coverSrc(ep.img, 640);
    if (img.getAttribute('src') !== img.dataset.art) img.setAttribute('src', img.dataset.art);
    delete img.dataset.lazyOff;
    art.classList.add('has-ep-art');
  } else if (card.dataset.baseArtHtml) {
    art.innerHTML = card.dataset.baseArtHtml;
    art.classList.remove('has-ep-art');
  }
}

function syncTileLyric(card) {
  const html = tileLyricHTML();
  let el = card.querySelector('.tile-live-lyric');
  if (!html) {
    if (el) { el.remove(); el = null; }
    card.classList.remove('has-tile-lyric');
    return null;
  }
  if (!el) {
    el = document.createElement('span');
    el.className = 'tile-live-lyric';
    card.appendChild(el);
  }
  card.classList.add('has-tile-lyric');
  if (el.dataset.signature !== html) {
    el.innerHTML = html;
    el.dataset.signature = html;
    fitLyricBox(el, 26);
    refreshLyricPalette(el, null);
  }
  return el;
}
function ensureTileLyric(card) {
  let full = card.querySelector('.tile-full');
  if (!full) {
    full = document.createElement('button');
    full.type = 'button';
    full.className = 'tile-full';
    full.setAttribute('data-tile-full', '');
    full.setAttribute('aria-label', '全屏显示封面');
    full.title = '全屏显示封面';
    full.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5"/></svg>';
    card.appendChild(full);
  }
  paintTileArt(card, true);
  const el = syncTileLyric(card);
  tileWordPaint();
  return el;
}


const BLOCK_COLS = 12;
const BLOCK_ROWS = 8;
const BLOCK_SLOTS = 12;

const BLOCK_TEMPLATES = [
  [[0, 0, 6, 4], [6, 0, 3, 2], [9, 0, 3, 2], [6, 2, 3, 2], [9, 2, 3, 2], [0, 4, 3, 2], [3, 4, 3, 2], [6, 4, 3, 4], [9, 4, 3, 2], [9, 6, 3, 2], [0, 6, 4, 2], [4, 6, 2, 2]],
  [[0, 0, 3, 2], [3, 0, 3, 2], [6, 0, 6, 4], [0, 2, 3, 2], [3, 2, 3, 2], [0, 4, 3, 2], [3, 4, 3, 2], [0, 6, 2, 2], [2, 6, 2, 2], [4, 6, 2, 2], [6, 4, 6, 2], [6, 6, 6, 2]],
  [[0, 0, 6, 2], [6, 0, 3, 4], [9, 0, 3, 4], [0, 2, 3, 2], [3, 2, 3, 2], [0, 4, 6, 4], [6, 4, 2, 2], [8, 4, 2, 2], [10, 4, 2, 2], [6, 6, 2, 2], [8, 6, 2, 2], [10, 6, 2, 2]],
  [[0, 0, 4, 4], [4, 0, 4, 4], [8, 0, 2, 2], [10, 0, 2, 2], [8, 2, 2, 2], [10, 2, 2, 2], [0, 4, 6, 2], [6, 4, 6, 2], [0, 6, 3, 2], [3, 6, 3, 2], [6, 6, 3, 2], [9, 6, 3, 2]]
];
function shuffle(list) {
  const a = list.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const t = a[i]; a[i] = a[j]; a[j] = t;
  }
  return a;
}

function blockTemplateOf(col, block) {
  // 模板必须跟着「块相位」走，不能只认块序号：竖轴换行时整块卡片会整体上移一格，
  // 若模板仍按 0/1/2/3 取，同样的卡换个块序号就换一套尺寸，屏幕看起来像整墙重排。
  // 让 slot = phase + 块序号，换行时 phase 同步 ±1，屏幕上每一块的形状就不会变。
  const slots = BLOCK_TEMPLATES.length;
  const phase = Number(col.dataset.blockPhase || 0);
  const slot = ((block + phase) % slots + slots) % slots;
  const seed = ((Number(col.dataset.wallVariant || 0) * 2654435761) + slot * 40503) >>> 0;
  let h = (seed ^ (seed >>> 15)) * 2246822519; h >>>= 0;
  h = (h ^ (h >>> 13)) * 3266489917; h >>>= 0;
  const tpl = BLOCK_TEMPLATES[h % BLOCK_TEMPLATES.length];
  const mirror = (h & 16) !== 0;
  return tpl.map(([x, y, w, hh]) => ({ x: mirror ? BLOCK_COLS - x - w : x, y, w, h: hh }));
}

function partitionRect(x, y, w, h, k, out) {
  if (k === 1) { out.push({ x, y, w, h }); return true; }
  if (w < 2 || h < 2 || w * h < 4 * k) return false;
  const cuts = [];
  for (let cut = 2; cut <= w - 2; cut++) {
    const a1 = cut * h, a2 = (w - cut) * h;
    for (let k1 = 1; k1 < k; k1++) {
      if (a1 >= 4 * k1 && a2 >= 4 * (k - k1)) cuts.push({ axis: 0, cut, k1, skew: Math.abs(a1 / k1 - a2 / (k - k1)) });
    }
  }
  for (let cut = 2; cut <= h - 2; cut++) {
    const a1 = w * cut, a2 = w * (h - cut);
    for (let k1 = 1; k1 < k; k1++) {
      if (a1 >= 4 * k1 && a2 >= 4 * (k - k1)) cuts.push({ axis: 1, cut, k1, skew: Math.abs(a1 / k1 - a2 / (k - k1)) });
    }
  }
  cuts.sort((a, b) => a.skew - b.skew);
  for (const c of cuts) {
    const mark = out.length;
    const ok = c.axis === 0
      ? partitionRect(x, y, c.cut, h, c.k1, out) && partitionRect(x + c.cut, y, w - c.cut, h, k - c.k1, out)
      : partitionRect(x, y, w, c.cut, c.k1, out) && partitionRect(x, y + c.cut, w, h - c.cut, k - c.k1, out);
    if (ok) return true;
    out.length = mark;
  }
  return false;
}

function reflowBlockRects(ax, ay) {
  const free = [];
  if (ay > 0) free.push({ x: 0, y: 0, w: BLOCK_COLS, h: ay });
  if (ay + 6 < BLOCK_ROWS) free.push({ x: 0, y: ay + 6, w: BLOCK_COLS, h: BLOCK_ROWS - ay - 6 });
  if (ax > 0) free.push({ x: 0, y: ay, w: ax, h: 6 });
  if (ax + 6 < BLOCK_COLS) free.push({ x: ax + 6, y: ay, w: BLOCK_COLS - ax - 6, h: 6 });
  const K = BLOCK_SLOTS - 1;
  const counts = free.map(() => 1);
  let assigned = free.length;
  while (assigned < K) {
    let pick = -1, best = -1;
    free.forEach((r, i) => {
      if (counts[i] >= Math.floor((r.w * r.h) / 4)) return;
      const per = (r.w * r.h) / counts[i];
      if (per > best) { best = per; pick = i; }
    });
    if (pick < 0) break;
    counts[pick] += 1;
    assigned += 1;
  }
  const out = [];
  const ok = free.every((r, i) => partitionRect(r.x, r.y, r.w, r.h, counts[i], out));
  if (!ok || out.length !== K) return null;
  return [{ x: ax, y: ay, w: 6, h: 6 }].concat(out);
}
function placeCardSlot(card, x, y, w, h, rowOffset) {
  card.dataset.span = w + '/' + h;
  card.dataset.tile = (w >= 4 || w * h >= 12) ? 'big' : 'small';
  card.style.gridColumn = (x + 1) + ' / span ' + w;
  card.style.gridRow = (rowOffset + y + 1) + ' / span ' + h;
}

function applyBlockLayout(col) {
  if (!col || !foliaPlane()) return;   
  const cards = [...col.querySelectorAll('.pod-card')];
  if (!cards.length) return;
  for (let b = 0; b * BLOCK_SLOTS < cards.length; b++) {
    const from = b * BLOCK_SLOTS;
    const block = cards.slice(from, from + BLOCK_SLOTS);
    const tpl = blockTemplateOf(col, b);
    const off = b * BLOCK_ROWS;
    tpl.forEach((s, i) => {
      const card = block[i];
      if (!card) return;
      card.dataset.baseX = String(s.x);
      card.dataset.baseY = String(s.y);
    });
    // 放大态优先于在播态：否则同一 12 格里只要有正在播放的块，
    // 点别的封面只会拿到 is-peek 而锚点被在播块占走，格子不会变成 6×6。
    const ex = block.find(c => c.classList.contains('is-peek')) ||
      block.find(c => c.classList.contains('is-playing-tile'));
    if (!ex || block.length < BLOCK_SLOTS) {
      block.forEach((card, i) => {
        const s = tpl[i % tpl.length];
        placeCardSlot(card, s.x, s.y, s.w, s.h, off);
      });
      continue;
    }
    const bx = Number(ex.dataset.baseX || 0), by = Number(ex.dataset.baseY || 0);
    
    const ax = Math.max(0, Math.min(BLOCK_COLS - 6, bx === 1 ? 2 : (bx === 5 ? 4 : bx)));
    const ay = by <= 1 ? 0 : 2;
    const rects = reflowBlockRects(ax, ay) || [{ x: ax, y: ay, w: 6, h: 6 }].concat(
      tpl.filter((s, i) => block[i] !== ex).map(s => ({ x: s.x, y: s.y, w: s.w, h: s.h })));
    
    const pool = rects.slice(1).map(r => ({ r, cx: r.x + r.w / 2, cy: r.y + r.h / 2 }));
    block.filter(card => card !== ex).forEach(card => {
      const ox = Number(card.dataset.baseX || 0) + 0.5, oy = Number(card.dataset.baseY || 0) + 0.5;
      let pick = 0, best = Infinity;
      pool.forEach((p, i) => {
        const d = (p.cx - ox) * (p.cx - ox) + (p.cy - oy) * (p.cy - oy);
        if (d < best) { best = d; pick = i; }
      });
      const item = pool.splice(pick, 1)[0];
      placeCardSlot(card, item.r.x, item.r.y, item.r.w, item.r.h, off);
    });
    placeCardSlot(ex, ax, ay, 6, 6, off);
    ex.dataset.expX = String(ax);
    ex.dataset.expY = String(ay);
  }
  if (foliaPlane()) layoutFoliaPlane();
}

function clearTileSpan(card) {
  card.style.removeProperty('grid-column');
  card.style.removeProperty('grid-row');
}
function restoreTileSpan(card) {
  const col = card && card.closest('#homeRecommended');
  if (col && foliaPlane()) { applyBlockLayout(col); return; }
  const span = (card.dataset.span || '').split('/');
  if (span.length === 2 && span[0]) {
    card.style.gridColumn = 'span ' + span[0];
    card.style.gridRow = 'span ' + span[1];
  }
}

function extendWallOne(wall, exclude) {
  const cards = [...wall.querySelectorAll('.pod-card')];
  const plane = wall.closest('.folia-wall-plane');
  const cap = plane ? FOLIA_COL_CAP : TILE_MAX;
  if (cards.length >= cap) return;
  
  const need = Math.min(TILE_SET_SIZE - (cards.length % TILE_SET_SIZE), cap - cards.length);
  if (need <= 0) return;
  const pool = [];
  {
    const srcs = cards.filter(c => !c.dataset.wallClone);
    
    const all = srcs.length ? srcs : cards;
    if (!all.length) return;
    const fresh = exclude && exclude.size ? all.filter(c => !exclude.has(tileSlugOf(c))) : all;
    const pick = fresh.length >= need ? fresh : all;
    while (pool.length < need) pool.push(...shuffle(pick.slice()));
  }
  const clones = pool.slice(0, need).map((src, index) => {
    const clone = src.cloneNode(true);
    clone.removeAttribute('id');
    clone.classList.remove('is-peek', 'is-playing-tile', 'is-playing-tile-live');
    clone.dataset.wallClone = '1';
    clone.dataset.wallFresh = '1';
    clone.style.setProperty('--i', String(index));   
    clone.querySelectorAll('.tile-peek, .tile-live-lyric').forEach(n => n.remove());
    return clone;
  });
  const frag = document.createDocumentFragment();
  clones.forEach(c => frag.appendChild(c));
  wall.appendChild(frag);
  
  const grown = [...wall.querySelectorAll('.pod-card')];
  if (grown.length > cap) grown.slice(cap).forEach(c => c.remove());
  applyBlockLayout(wall);
}

function extendWall(wall) {
  const cols = wall && wall.closest('.folia-wall-plane') ? wallColumns() : [wall];
  
  const exclude = new Set();
  cols.forEach(col => {
    [...col.querySelectorAll('.pod-card')].slice(-TILE_SET_SIZE * 2)
      .forEach(card => { const slug = tileSlugOf(card); if (slug) exclude.add(slug); });
  });
  cols.forEach(col => extendWallOne(col, exclude));
  layoutFoliaPlane();
  syncPlayingTiles();
}
function ensureWallDepth() {
  const wall = foliaWall();
  if (!wall) return;
  if (!wall.querySelectorAll('.pod-card').length) return;
  if (!wall.dataset.wallVariant) wall.dataset.wallVariant = String(Math.floor(Math.random() * BLOCK_TEMPLATES.length));
  applyBlockLayout(wall);
  
  const target = foliaPlane() ? TILE_SET_SIZE * 4 : TILE_SET_SIZE * 2;
  let guard = 0;
  while (wall.querySelectorAll('.pod-card').length < target && guard++ < 8) extendWall(wall);
}

function resetWallForTheme() {
  const wall = document.getElementById('homeRecommended');
  if (!wall) return;
  wall.querySelectorAll('.pod-card[data-wall-clone]').forEach(card => card.remove());
  wall.querySelectorAll('.pod-card').forEach(card => {
    card.classList.remove('is-peek', 'is-playing-tile', 'is-playing-tile-live');
    card.querySelectorAll('.tile-full, .tile-peek, .tile-live-lyric').forEach(node => node.remove());
    card.removeAttribute('data-span');
    card.removeAttribute('data-tile');
    clearTileSpan(card);
  });
}

const foliaPlane = () => document.querySelector('.folia-wall-plane');
function wallColumns() {
  const plane = foliaPlane();
  return plane ? [...plane.querySelectorAll(':scope > #homeRecommended')] : [];
}
function wallColumnOf(card) {
  return card && card.closest ? card.closest('#homeRecommended') : null;
}

function layoutFoliaPlane() {
  const plane = foliaPlane();
  if (!plane) return;
  const cols = wallColumns();
  if (!cols.length) return;
  const W = Math.round(plane.parentElement ? plane.parentElement.clientWidth : 0) || Number(plane.dataset.blockW);
  if (!W) return;
  plane.dataset.blockW = String(W);
  plane.style.setProperty('--folia-block-w', W + 'px');
  let height = 0;
  cols.forEach((col, index) => {
    if (col.dataset.foliaX == null) col.dataset.foliaX = String(index * W);
    col.style.width = W + 'px';
    col.style.left = Number(col.dataset.foliaX) + 'px';
    height = Math.max(height, col.offsetHeight);
  });
  plane.style.width = (cols.length * W) + 'px';
  plane.style.height = height + 'px';
}

function resizeFoliaPlane() {
  if (foliaNarrow()) { teardownFoliaPlane(); return; }
  const plane = foliaPlane();
  const sc = wallScroller(foliaWall());
  if (!plane || !sc) return;
  const oldW = Number(plane.dataset.blockW);
  const newW = Math.round(sc.clientWidth || (plane.parentElement && plane.parentElement.clientWidth) || 0);
  const focus = plane.querySelector('.pod-card.is-peek');
  if (!newW || (!focus && Math.abs(newW - oldW) < 2)) return;
  wallFlight?.finish();
  const cols = wallColumns().slice().sort((a, b) => Number(a.dataset.foliaX) - Number(b.dataset.foliaX));
  const prevBehavior = sc.style.scrollBehavior;
  const prevLeft = sc.scrollLeft;
  sc.style.scrollBehavior = 'auto';
  plane.dataset.blockW = String(newW);
  plane.style.setProperty('--folia-block-w', newW + 'px');
  cols.forEach((col, i) => {
    col.dataset.foliaX = String(i * newW);
    col.style.width = newW + 'px';
    col.style.left = (i * newW) + 'px';
  });
  layoutFoliaPlane();
  const maxLeft = Math.max(0, sc.scrollWidth - sc.clientWidth);
  sc.scrollLeft = Math.min(maxLeft, Math.max(0, Math.round(prevLeft * (oldW ? newW / oldW : 1))));
  
  if (focus) {
    centerTileAnywhere(focus, null, { instant: true });
    // 后续两次 restoreWallAnchor 不能再把展开前或半途采到的位置写回来。
    captureWallAnchor();
  }
  sc.style.scrollBehavior = prevBehavior;
  syncPlayingTiles();
}
function rebuildFoliaSides() {
  const plane = foliaPlane();
  const host = document.getElementById('homeRecommended');
  if (!plane || !host) return;
  const W = Number(plane.dataset.blockW) || Math.round(plane.parentElement.clientWidth);
  if (!W) return;
  wallColumns().forEach(col => { if (col !== host) col.remove(); });
  host.dataset.foliaCol = '0';
  host.dataset.foliaX = '0';
  
  for (let i = 1; i < FOLIA_COLUMNS; i++) {
    const col = host.cloneNode(true);
    col.dataset.foliaCol = String(i);
    col.dataset.foliaX = String(i * W);
    col.style.width = W + 'px';
    col.style.left = (i * W) + 'px';
    col.removeAttribute('data-myt-tile-sync');
    plane.appendChild(col);
  }
  plane.dataset.render = host.dataset.foliaRender || '';
  arrangeWallCycle(host);
  syncPlayingTiles();
}

function arrangeWallCycle(host) {
  if (!foliaWall()) return;
  const cols = wallColumns();
  if (!cols.length) return;
  const all = [...host.querySelectorAll('.pod-card')];
  if (!all.length) return;
  const slugs = [...new Set(all.map(tileSlugOf).filter(Boolean))];
  if (slugs.length < 2) return;
  const S = shuffle(slugs.slice());
  const N = S.length;
  const stride = Math.max(1, Math.floor(N / cols.length));
  
  const depth = Math.max(all.length, TILE_SET_SIZE * 4);
  
  const proto = new Map();
  all.forEach(card => { const slug = tileSlugOf(card); if (slug && !proto.has(slug)) proto.set(slug, card); });
  
  const permOf = (cycle) => {
    if (!cycle) return S;
    const arr = S.slice();
    let seed = (0x9e3779b1 ^ (cycle * 0x85ebca6b)) >>> 0;
    const rnd = () => { seed ^= seed << 13; seed >>>= 0; seed ^= seed >>> 17; seed ^= seed << 5; seed >>>= 0; return seed / 4294967296; };
    for (let i = arr.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [arr[i], arr[j]] = [arr[j], arr[i]]; }
    return arr;
  };
  const perms = new Map();
  cols.forEach((col, k) => {
    const offset = k * stride;
    [...col.querySelectorAll('.pod-card')].forEach(card => card.remove());
    let localPerm = null, localCycle = -1;
    
    const recent = [];
    for (let i = 0; i < depth; i++) {
      const cycle = Math.floor(i / N);
      if (cycle !== localCycle) {
        localCycle = cycle;
        let perm = perms.get(cycle);
        if (!perm) { perm = permOf(cycle); perms.set(cycle, perm); }
        localPerm = perm.slice();   
      }
      let at = (i % N + offset) % N;
      if (recent.indexOf(localPerm[at]) >= 0) {
        
        for (let j = 0; j < N; j++) {
          if (recent.indexOf(localPerm[j]) < 0) {
            [localPerm[at], localPerm[j]] = [localPerm[j], localPerm[at]];
            break;
          }
        }
      }
      const slug = localPerm[at];
      recent.push(slug);
      if (recent.length > 11) recent.shift();
      const src = proto.get(slug);
      if (!src) continue;
      const node = src.cloneNode(true);
      node.removeAttribute('id');
      node.classList.remove('is-cursor', 'is-peek', 'is-playing-tile', 'is-playing-tile-live');
      node.querySelectorAll('.tile-peek, .tile-live-lyric').forEach(n => n.remove());
      if (k > 0) node.dataset.wallClone = '1';   
      col.appendChild(node);
    }
    applyBlockLayout(col);
  });
  syncPlayingTiles();
}
// 只给可见海报预留合成层。开屏时已有入场动效，保留这些层可避免第一次
// 点击又整批上传贴图；滚走就释放。暗幕也随预览卡离开视口而淡出。
let wallVisibility = null;
function observeWallTiles(plane) {
  if (document.documentElement.dataset.ui === 'mobile') return;
  if (!wallVisibility) {
    wallVisibility = new IntersectionObserver(entries => {
      // 仅贴边、可见面积为零时 isIntersecting 也可能为真。
      for (const entry of entries) entry.target.classList.toggle('is-wall-visible', entry.intersectionRatio >= 0.001);
    }, { threshold: 0.001 });
  }
  for (const card of plane.querySelectorAll('.pod-card')) wallVisibility.observe(card);
}

function setupFoliaPlane() {
  if (!foliaWall()) return;
  
  if (foliaNarrow()) { teardownFoliaPlane(); return; }
  const host = document.getElementById('homeRecommended');
  if (!host || !host.querySelectorAll('.pod-card').length) return;
  let plane = foliaPlane();
  const entering = !plane;
  wallFlight?.finish();  // 重建侧列前先清理临时样式，防止被 cloneNode 带到下一轮。
  if (!plane) {
    plane = document.createElement('div');
    plane.className = 'folia-wall-plane';
    host.parentNode.insertBefore(plane, host);
    plane.appendChild(host);
  }
  const W = Math.round(plane.parentElement ? plane.parentElement.clientWidth : host.getBoundingClientRect().width);
  if (!W) return;
  plane.dataset.blockW = String(W);
  plane.style.setProperty('--folia-block-w', W + 'px');
  rebuildFoliaSides();
  applyBlockLayout(host);
  layoutFoliaPlane();
  const sc = wallScroller(host);
  if (sc) {
    // 整段墙面生命周期都保持「即时写入」：基础样式里 .main 是 scroll-behavior:smooth，
    // 而滚轮缓动由 JS 自己积分（bindFoliaCamera 的 pending 帧循环）——两边都缓就会打架：
    // 每帧写 scrollTop 只是「起一段动画」，紧接着读回来还在半路，待走量被多扣掉，
    // 一格 120px 实际只走十几像素、永远到不了上下边界，rotateWallRows 不触发，
    // 纵向无限换行就表现为「滚到底就死住」。teardownFoliaPlane 里再还原。
    sc.style.scrollBehavior = 'auto';
    sc.scrollLeft = W;
    // 竖轴也错开一格：让上下两侧都留着一块内容，开屏就看不到墙的顶边，
    // 往下滚也有东西可回，不用等第一次换行才「接上」。
    const bh0 = blockHeightOf(host);
    if (bh0 && sc.scrollTop < bh0 * 0.5 && sc.scrollHeight > sc.clientHeight + bh0) sc.scrollTop = bh0;
    sc.dataset.foliaCamera = '1';
    bindFoliaCamera(sc);
    bindWallDragPan(sc);
    bindWallCameraAnchor(sc);
    observeWallTiles(plane);
    if (entering) requestAnimationFrame(() => {
      if (plane.isConnected && !wallFlight) revealFoliaWall(plane, sc);
    });
  }
  if (!setupFoliaPlane.boundResize) {
    setupFoliaPlane.boundResize = true;
    let timer = 0;
    window.addEventListener('resize', () => {
      clearTimeout(timer);
      
      timer = setTimeout(() => { if (foliaPlane()) resizeFoliaPlane(); else setupFoliaPlane(); }, 140);
    });
  }
}
function syncFoliaPlane() {
  if (!foliaWall()) return;
  if (foliaNarrow()) { teardownFoliaPlane(); return; }
  const plane = foliaPlane();
  if (!plane) { setupFoliaPlane(); return; }
  const cols = wallColumns();
  if (cols.length !== FOLIA_COLUMNS) { setupFoliaPlane(); return; }
  const host = document.getElementById('homeRecommended');
  if (!host) return;
  const n = host.querySelectorAll('.pod-card').length;
  if (!n) return;
  const counts = cols.map(col => col.querySelectorAll('.pod-card').length);
  
  const target = Math.max(TILE_SET_SIZE * 4,
    Math.ceil(Math.max(n, ...counts, Number(app.homeWallCount) || 0) / TILE_SET_SIZE) * TILE_SET_SIZE);
  
  if (Math.min(...counts) < target) {
    let guard = 0;
    while (Math.min(...cols.map(col => col.querySelectorAll('.pod-card').length)) < target && guard++ < 8) {
      cols.forEach(col => {
        if (col.querySelectorAll('.pod-card').length < target) extendWallOne(col);
      });
    }
  }
  layoutFoliaPlane();
  observeWallTiles(plane);
}

let foliaWorldSeq = 0;   // 每次换列/换行 +1：坐标体系变了，正在飞的 FLIP 就得作废
function rotateWallWorld(dir) {
  const plane = foliaPlane();
  const sc = wallScroller(foliaWall());
  if (!plane || !sc) return false;
  const W = Number(plane.dataset.blockW);
  const cols = wallColumns();
  if (!W || cols.length !== FOLIA_COLUMNS) return false;
  const sorted = cols.slice().sort((a, b) => Number(a.dataset.foliaX) - Number(b.dataset.foliaX));
  const prevBehavior = sc.style.scrollBehavior;
  sc.style.scrollBehavior = 'auto';
  if (dir === 'right') {
    sorted.forEach(col => { col.dataset.foliaX = String(Number(col.dataset.foliaX) - W); });
    sorted[0].dataset.foliaX = String((FOLIA_COLUMNS - 1) * W);
    sc.scrollLeft -= W;
  } else if (dir === 'left') {
    sorted.forEach(col => { col.dataset.foliaX = String(Number(col.dataset.foliaX) + W); });
    sorted[FOLIA_COLUMNS - 1].dataset.foliaX = '0';
    sc.scrollLeft += W;
  } else {
    sc.style.scrollBehavior = prevBehavior;
    return false;
  }
  sorted.forEach(col => { col.style.left = Number(col.dataset.foliaX) + 'px'; });
  sc.style.scrollBehavior = prevBehavior;
  foliaWorldSeq += 1;
  return true;
}

function blockHeightOf(col) {
  if (!col) return 0;
  // 用整列实测高度均摊到块数，别再拿 gridAutoRows 推算：
  // 后者算 788px，实测列高 3278/4≈820px，每次换行都会错位三十多像素。
  // 但列高里含栅格底部的 128px 留白，那 128px 是给最后一次换行留的跑道，
  // 摊到每块会多算 32px —— 换行补偿多走 32px，滚到第四次就漂满一屏黑边。
  const n = col.querySelectorAll('.pod-card').length;
  const blocks = Math.max(1, Math.ceil(n / BLOCK_SLOTS));
  if (col.offsetHeight) {
    const cs = getComputedStyle(col);
    const padT = parseFloat(cs.paddingTop) || 0;
    const padB = parseFloat(cs.paddingBottom) || 0;
    return Math.round((col.offsetHeight - padT - padB) / blocks);
  }
  const cs = getComputedStyle(col);
  const row = parseFloat(cs.gridAutoRows);
  const gap = parseFloat(cs.rowGap) || 0;
  if (!row || !Number.isFinite(row)) return 0;
  return Math.round((row + gap) * BLOCK_ROWS - gap);
}
function rotateWallRows(dir) {
  const sc = wallScroller(foliaWall());
  if (!sc || !homeActive()) return false;
  const cols = wallColumns();
  if (!cols.length) return false;
  
  // 有放大块时先把放大块就地收回（不做飞行，免得和滚动抢帧），再照常换行：
  // 以前这里直接 return false，用户点开一张卡再滚到底，上下无限就悄悄「没了」。
  const openPeek = (foliaPlane() || sc).querySelector('.pod-card.is-peek');
  if (openPeek) dismissTilePeekInstant(openPeek);
  const bh = blockHeightOf(cols[0]);
  if (!bh) return false;
  const cards = [...cols[0].querySelectorAll('.pod-card')];
  if (cards.length <= TILE_SET_SIZE * 2) return false;
  const prevBehavior = sc.style.scrollBehavior;
  sc.style.scrollBehavior = 'auto';
  if (dir === 'down') {
    cols.forEach(col => {
      [...col.querySelectorAll('.pod-card')].slice(0, TILE_SET_SIZE)
        .forEach(card => col.appendChild(card));
    });
  } else if (dir === 'up') {
    cols.forEach(col => {
      const anchor = col.firstElementChild;
      [...col.querySelectorAll('.pod-card')].slice(-TILE_SET_SIZE)
        .forEach(card => col.insertBefore(card, anchor));
    });
  } else {
    sc.style.scrollBehavior = prevBehavior;
    return false;
  }
  // 块相位跟着移动方向走一格：下移后原来的第 2 块成为第 1 块，
  // 让它的形状模板跟着过来，屏幕上就不会出现整墙重排。
  cols.forEach(col => {
    const phase = Number(col.dataset.blockPhase || 0) + (dir === 'down' ? 1 : -1);
    col.dataset.blockPhase = String(((phase % 4) + 4) % 4);
  });
  cols.forEach(col => applyBlockLayout(col));
  const before = sc.scrollTop;
  sc.scrollTop = Math.max(0, before + (dir === 'down' ? -bh : bh));
  // 拖拽平移用的是 pointerdown 时的锚点，换行补偿后必须同步挪锚点，
  // 否则下一次 pointermove 会按旧锚点把内容拽回来，底部来回抖、永远推不到头。
  if (wallDragNudge) wallDragNudge(sc.scrollTop - before);
  sc.style.scrollBehavior = prevBehavior;
  foliaWorldSeq += 1;
  foliaRecycleLock = Date.now() + 300;
  return true;
}
function teardownFoliaPlane() {
  const plane = foliaPlane();
  if (!plane) return;
  wallVisibility?.disconnect();
  wallVisibility = null;
  wallFlight?.finish();
  const host = document.getElementById('homeRecommended');
  wallColumns().forEach(col => { if (col !== host) col.remove(); });
  if (host && plane.parentNode) plane.parentNode.insertBefore(host, plane);
  if (host) {
    host.removeAttribute('data-folia-col');
    host.removeAttribute('data-folia-x');
    host.style.left = '';
    host.style.width = '';
    
    host.querySelectorAll('.pod-card').forEach(card => {
      card.classList.remove('is-wall-visible');
      clearTileSpan(card);
    });
  }
  plane.remove();
  const sc = document.querySelector('.main');
  if (sc) {
    sc.style.scrollBehavior = 'auto';
    sc.scrollLeft = 0;
    sc.style.scrollBehavior = '';
    delete sc.dataset.foliaCamera;
  }
}

function syncWallTheme() {
  if (!document.body) return;
  if (foliaWall()) {
    setupFoliaPlane();
    ensureWallDepth();
    syncPlayingTiles();
    if (!audio.paused) startTileLyricLoop();
  } else {
    teardownFoliaPlane();
    resetWallForTheme();
    syncPlayingTiles();
  }
}
new MutationObserver(syncWallTheme).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
function wallScroller(wall) {
  if (!wall) return null;   
  let el = wall.parentElement;
  while (el && el !== document.documentElement) {
    const cs = getComputedStyle(el);
    if (cs.overflowY === 'auto' || cs.overflowY === 'scroll') return el;
    el = el.parentElement;
  }
  return null;
}


function settleCenter(card) {
  if (!card || !card.isConnected || !card.classList.contains('is-peek')) return;
  const sc = wallScroller(card.closest('#homeRecommended'));
  if (!sc) return;
  nudgeCenter(card, sc);
}

function nudgeCenter(card, sc, tol = 24) {
  if (!sc) sc = wallScroller(card.closest('#homeRecommended'));
  if (!sc) return false;
  resetWallCameraShift();
  const r = card.getBoundingClientRect(), sr = sc.getBoundingClientRect();
  const dx = (r.left + r.width / 2) - (sr.left + sc.clientWidth / 2);
  const dy = (r.top + r.height / 2) - (sr.top + sc.clientHeight / 2);
  if (Math.abs(dx) <= tol && Math.abs(dy) <= tol) return false;
  const maxLeft = Math.max(0, sc.scrollWidth - sc.clientWidth);
  const maxTop = Math.max(0, sc.scrollHeight - sc.clientHeight);
  const wantLeft = sc.scrollLeft + dx;
  const wantTop = sc.scrollTop + dy;
  const left = Math.min(maxLeft, Math.max(0, wantLeft));
  const top = Math.min(maxTop, Math.max(0, wantTop));
  wallCameraShift(top - wantTop);
  foliaRecycleLock = Date.now() + 900;
  sc.scrollTo({ left, top, behavior: 'smooth' });
  return true;
}
function scheduleSettle(card) {
  if (!card) return;
  const t0 = performance.now();
  let corrections = 0;
  const tick = () => {
    if (!card.isConnected || !card.classList.contains('is-peek')) return;
    if (performance.now() - t0 > 1400 || corrections >= 2) return;
    const sc = wallScroller(card.closest('#homeRecommended'));
    if (sc && nudgeCenter(card, sc)) corrections += 1;
    setTimeout(tick, 140);
  };
  setTimeout(tick, 520);
}
function centerTile(card, rect) {
  if (!card || !card.isConnected) return;
  if (!homeActive()) return;
  const sc = wallScroller(foliaWall() || card.closest('#homeRecommended'));
  if (!sc) return;
  const reduced = typeof motionReduced === 'function' && motionReduced();
  const r = rect || card.getBoundingClientRect();
  const sr = sc.getBoundingClientRect();
  const top = sc.scrollTop + (r.top - sr.top) - Math.max(0, (sc.clientHeight - r.height) / 2);
  
  const left = sc.scrollLeft + (r.left - sr.left) - Math.max(0, (sc.clientWidth - r.width) / 2);
  const maxLeft = Math.max(0, sc.scrollWidth - sc.clientWidth);
  foliaRecycleLock = Date.now() + 900;
  sc.scrollTo({
    top,
    left: Math.min(maxLeft, Math.max(0, left)),
    behavior: reduced ? 'instant' : 'smooth'
  });
}

function wallCameraShift(dy) {
  const plane = foliaPlane();
  if (!plane) return;
  if (!dy) { resetWallCameraShift(); return; }
  plane.dataset.camShift = String(dy);
  plane.style.transform = 'translate3d(0,' + dy + 'px,0)';
}
function resetWallCameraShift() {
  const plane = foliaPlane();
  if (!plane) return;
  delete plane.dataset.camShift;
  plane.style.removeProperty('transform');
}
function centerTileAnywhere(card, rect, opts) {
  if (!card || !card.isConnected || !homeActive()) return;
  const sc = wallScroller(foliaWall() || card.closest('#homeRecommended'));
  if (!sc) { centerTile(card, rect); return; }
  const instant = !!(opts && opts.instant);
  const reduced = instant || (typeof motionReduced === 'function' && motionReduced());
  // 相机可能正带着上一次的纵向补偿，先归零再量位置，避免越量越偏。
  const hadShift = !!foliaPlane()?.dataset.camShift;
  resetWallCameraShift();
  foliaRecycleLock = Date.now() + 900;
  let r = (!hadShift && rect) ? rect : card.getBoundingClientRect();
  const maxTop = () => Math.max(0, sc.scrollHeight - sc.clientHeight);
  const settleTop = (wantTop) => {
    const top = Math.min(maxTop(), Math.max(0, wantTop));
    // 首/末块贴在墙的两端时滚不到正中：把整面墙临时平移补足，
    // 放大块收起时再归零，平时墙上不会留空白。
    wallCameraShift(top - wantTop);
    return top;
  };
  for (let pass = 0; pass < 4; pass++) {
    const sr = sc.getBoundingClientRect();
    const maxLeft = Math.max(0, sc.scrollWidth - sc.clientWidth);
    const wantLeft = sc.scrollLeft + (r.left - sr.left) - Math.max(0, (sc.clientWidth - r.width) / 2);
    const wantTop = sc.scrollTop + (r.top - sr.top) - Math.max(0, (sc.clientHeight - r.height) / 2);
    if (wantLeft >= -1 && wantLeft <= maxLeft + 1) {
      foliaRecycleLock = Date.now() + 900;
      sc.scrollTo({
        top: settleTop(wantTop),
        left: Math.min(maxLeft, Math.max(0, wantLeft)),
        behavior: reduced ? 'instant' : 'smooth'
      });
      return;
    }
    // 目标列在墙的左右两端，滚不过去：把整面墙换一列再来一次，
    // 而不是像旧版那样退化成“只保证离边 24px”。
    if (!rotateWallWorld(wantLeft < 0 ? 'left' : 'right')) break;
    r = card.getBoundingClientRect();
  }
  const sr = sc.getBoundingClientRect();
  const maxLeft = Math.max(0, sc.scrollWidth - sc.clientWidth);
  const wantTop = sc.scrollTop + (r.top - sr.top) - Math.max(0, (sc.clientHeight - r.height) / 2);
  const wantLeft = sc.scrollLeft + (r.left - sr.left) - Math.max(0, (sc.clientWidth - r.width) / 2);
  foliaRecycleLock = Date.now() + 900;
  sc.scrollTo({
    top: settleTop(wantTop),
    left: Math.min(maxLeft, Math.max(0, wantLeft)),
    behavior: reduced ? 'instant' : 'smooth'
  });
}

let foliaRecycleLock = 0;
let wallDragNudge = null;   // 换行补偿后同步拖拽锚点，见 rotateWallRows
let wallWheelStop = null;   // 滚轮缓动的停止钩子（拖拽/程序化定位时要打断）
let wallWheelBusy = () => false;
function bindFoliaCamera(sc) {
  if (!sc || sc.dataset.foliaRecycle === '1') return;
  sc.dataset.foliaRecycle = '1';
  let raf = 0;
  let idle = 0;
  sc.addEventListener('scroll', () => {
    
    document.documentElement.classList.add('wall-scrolling');
    if (idle) clearTimeout(idle);
    idle = setTimeout(() => {
      idle = 0;
      document.documentElement.classList.remove('wall-scrolling');
      
      schedulePlayingSync();
    }, 180);
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      const plane = foliaPlane();
      if (!plane || !homeActive()) return;
      schedulePlayingSync();
      if (Date.now() < foliaRecycleLock) return;
      const W = Number(plane.dataset.blockW);
      if (!W) return;
      
      const bh = blockHeightOf(sc.querySelector('#homeRecommended'));
      if (bh && sc.scrollHeight > sc.clientHeight + bh * 0.9) {
        const maxTop = sc.scrollHeight - sc.clientHeight;
        if (sc.scrollTop > maxTop - bh * 0.72) {
          foliaRecycleLock = Date.now() + 320;
          rotateWallRows('down');
          return;
        }
        // 上边界只在「真的快到顶」时补行：0.5 块以内。
        // 原来是 0.72 块，等于从顶端滑 380px 就判到顶，一上手就被 +820 往前跳一格。
        if (sc.scrollTop < bh * 0.5) {
          foliaRecycleLock = Date.now() + 320;
          rotateWallRows('up');
          return;
        }
      }
      const max = sc.scrollWidth - sc.clientWidth;
      if (sc.scrollLeft < W * 0.55) { foliaRecycleLock = Date.now() + 300; rotateWallWorld('left'); }
      else if (sc.scrollLeft > max - W * 0.55) { foliaRecycleLock = Date.now() + 300; rotateWallWorld('right'); }
    });
  });
  // 滚轮手感：鼠标滚轮一格是离散大增量（Chromium 实测 120px），原生滚动一帧到位，看着是「跳」；
  // 触控板本身就是连续小增量 + 系统惯性，再平滑一次只会发飘、拖后。所以先判别来源：
  // 滚轮走 80ms 时间常数的指数曲线（对齐 folia 的 WALL_WHEEL_SMOOTHING），触控板原样交给浏览器。
  // 位移记「待走量」而不是绝对目标——换行时 rotateWallRows 会补偿 scrollTop，绝对目标会打架。
  if (!window.__foliaWheelBound) {
    window.__foliaWheelBound = true;
    const TAU = 80, MIN_NOTCH = 50, GESTURE_GAP = 120, MAX_PENDING = 720;
    let lastTs = -1e9, gesture = null;
    let pending = 0, raf = 0, lastFrame = 0;

    const stop = () => { pending = 0; if (raf) cancelAnimationFrame(raf); raf = 0; };
    wallWheelStop = stop;
    wallWheelBusy = () => !!raf;

    const frame = (now) => {
      const sc = document.querySelector('.main');
      if (!sc || !pending || !homeActive()) { raf = 0; pending = 0; return; }
      const dt = Math.min(50, Math.max(1, now - lastFrame));
      lastFrame = now;
      const max = Math.max(0, sc.scrollHeight - sc.clientHeight);
      let step = pending * (1 - Math.exp(-dt / TAU));
      if (Math.abs(step) > 260) step = Math.sign(step) * 260;
      const from = sc.scrollTop;
      const want = Math.max(0, Math.min(max, from + step));
      if (want !== from) sc.scrollTop = want;
      pending -= want - from;
      // 撞到边界还有富余：换一行接着走；换行后 scrollTop 已被补偿回视觉原位，pending 保持。
      if (Math.abs(pending) > 0.5 && (want <= 0.5 || want >= max - 0.5)) {
        if (Date.now() >= foliaRecycleLock && rotateWallRows(pending > 0 ? 'down' : 'up')) {
          // 换行成功，下一帧继续推剩余的位移
        } else {
          pending = 0;
        }
      }
      if (Math.abs(pending) < 0.5) { pending = 0; raf = 0; return; }
      raf = requestAnimationFrame(frame);
    };

    window.addEventListener('wheel', (e) => {
      if (!homeActive() || foliaNarrow()) return;
      const sc = document.querySelector('.main');
      if (!sc) return;
      const r = sc.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) return;

      // 来源判别：按行/页上报的一定是滚轮；两轴同时有量、或单轴但步长很小的是触控板；
      // 同一次手势里一旦出现过触控板式事件，整次都按触控板算（快速划动时峰值也会很大）。
      const sameGesture = e.timeStamp - lastTs <= GESTURE_GAP;
      lastTs = e.timeStamp;
      if (!sameGesture) gesture = null;
      const ax = Math.abs(e.deltaX), ay = Math.abs(e.deltaY);
      const singleAxis = (ax === 0) !== (ay === 0);
      let source;
      if (e.deltaMode !== 0) source = 'wheel';
      else if (!singleAxis || Math.max(ax, ay) < MIN_NOTCH || gesture === 'trackpad') source = 'trackpad';
      else source = 'wheel';
      gesture = source;
      if (source !== 'wheel') return;

      const scale = e.deltaMode === 1 ? 16 : (e.deltaMode === 2 ? sc.clientHeight : 1);
      const dy = e.deltaY * scale;
      if (!dy) return;
      e.preventDefault();
      pending = Math.max(-MAX_PENDING, Math.min(MAX_PENDING, pending + dy));
      if (!raf) { lastFrame = performance.now(); raf = requestAnimationFrame(frame); }
    }, { passive: false, capture: true });
  }
}

let wallDragSuppressUntil = 0;
let wallDragClickBound = false;
function bindWallDragPan(sc) {
  if (!sc || sc.dataset.wallDrag === '1') return;
  sc.dataset.wallDrag = '1';
  if (!wallDragClickBound) {
    wallDragClickBound = true;
    
    document.addEventListener('click', (e) => {
      if (Date.now() > wallDragSuppressUntil) return;
      wallDragSuppressUntil = 0;
      e.preventDefault();
      e.stopPropagation();
    }, true);
  }
  let drag = null, inertia = 0, vx = 0, vy = 0;
  wallDragNudge = (delta) => { if (drag && delta) drag.top += delta; };
  let savedBehavior = null;   
  const restoreBehavior = () => {
    if (savedBehavior === null) return;
    sc.style.scrollBehavior = savedBehavior;
    savedBehavior = null;
  };
  const stopInertia = () => { if (inertia) cancelAnimationFrame(inertia); inertia = 0; restoreBehavior(); };
  sc.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !e.isPrimary) return;
    if (!(e.target instanceof Element)) return;
    if (e.target.closest('button, input, select, textarea, [role="slider"], .tile-peek-actions')) return;
    if (wallWheelStop) wallWheelStop();
    stopInertia();
    vx = vy = 0;
    
    
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, left: sc.scrollLeft, top: sc.scrollTop,
      lastX: e.clientX, lastY: e.clientY, lastT: e.timeStamp, moved: false };
    savedBehavior = sc.style.scrollBehavior || '';
    sc.style.scrollBehavior = 'auto';
  });
  sc.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < 7) return;
    if (!drag.moved) {
      drag.moved = true;
      sc.setPointerCapture(e.pointerId);
      sc.classList.add('is-panning');
    }
    const dt = Math.max(1, e.timeStamp - drag.lastT);
    vx = (e.clientX - drag.lastX) / dt * 1000;
    vy = (e.clientY - drag.lastY) / dt * 1000;
    drag.lastX = e.clientX; drag.lastY = e.clientY; drag.lastT = e.timeStamp;
    sc.scrollLeft = drag.left - dx;
    sc.scrollTop = drag.top - dy;
    e.preventDefault();
  });
  const end = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const moved = drag.moved;
    const stale = e.timeStamp - drag.lastT;
    drag = null;
    sc.classList.remove('is-panning');
    if (sc.hasPointerCapture && sc.hasPointerCapture(e.pointerId)) sc.releasePointerCapture(e.pointerId);
    if (!moved) { restoreBehavior(); return; }
    wallDragSuppressUntil = Date.now() + 400;
    if (stale > 100) { restoreBehavior(); return; }   
    if (Math.hypot(vx, vy) < 60) { restoreBehavior(); return; }  
    let px = vx, py = vy, last = performance.now();
    const step = (now) => {
      const dt = Math.min(50, now - last);
      last = now;
      // 内容跟着手指走：手指往左上，滚动量往右下加。指针速度的符号和滚动方向相反，
      // 直接 += 会让惯性倒着跑——每次甩手都被弹回原处，这就是竖轴「推不到底」的直接原因。
      sc.scrollLeft -= px * dt / 1000;
      sc.scrollTop -= py * dt / 1000;
      px *= 0.94; py *= 0.94;
      if (Math.hypot(px, py) < 40) { inertia = 0; restoreBehavior(); return; }
      inertia = requestAnimationFrame(step);
    };
    inertia = requestAnimationFrame(step);
  };
  sc.addEventListener('pointerup', end);
  sc.addEventListener('pointercancel', end);
  
  sc.addEventListener('dragstart', (e) => {
    if (e.target instanceof Element && e.target.closest('.pod-card')) e.preventDefault();
  });
}
// 相机锚点：窗口尺寸一变（分屏、最大化、Android 旋转），scroll 偏移不动，画面里的卡就漂走了
// （实测：居中卡 dy=-120 → 缩窗后 -390 → 复原 -254，越变越偏）。这里记住「视口中心最近的卡 +
// 它相对中心的偏移」，resize 安定之后按同一偏移把卷动位置补回来，用户原本的取景不动。
let wallCamAnchor = null;
function captureWallAnchor() {
  const sc = document.querySelector('.main');
  const wall = foliaPlane() || foliaWall();
  if (!sc || !wall || !homeActive()) return;
  const s = sc.getBoundingClientRect();
  const cx = s.left + sc.clientWidth / 2;
  const cy = s.top + sc.clientHeight / 2;
  let best = null, bestD = Infinity;
  for (const card of wall.querySelectorAll('.pod-card')) {
    const r = card.getBoundingClientRect();
    if (r.width <= 1 || r.height <= 1) continue;
    const ox = r.left + r.width / 2 - cx;
    const oy = r.top + r.height / 2 - cy;
    const d = Math.hypot(ox, oy);
    if (d < bestD) { bestD = d; best = { el: card, ox, oy }; }
  }
  if (best) wallCamAnchor = best;
}
function restoreWallAnchor() {
  const sc = document.querySelector('.main');
  const a = wallCamAnchor;
  if (!sc || !a || !a.el || !a.el.isConnected || !homeActive()) return false;
  const r = a.el.getBoundingClientRect();
  if (r.width <= 1 || r.height <= 1) return false;
  const s = sc.getBoundingClientRect();
  const dx = (r.left + r.width / 2 - (s.left + sc.clientWidth / 2)) - a.ox;
  const dy = (r.top + r.height / 2 - (s.top + sc.clientHeight / 2)) - a.oy;
  if (Math.abs(dx) < 1 && Math.abs(dy) < 1) return true;
  const prev = sc.style.scrollBehavior;
  sc.style.scrollBehavior = 'auto';
  sc.scrollLeft += dx;
  sc.scrollTop += dy;
  sc.style.scrollBehavior = prev;
  return true;
}
function bindWallCameraAnchor(sc) {
  if (!sc || sc.dataset.wallAnchor === '1') return;
  sc.dataset.wallAnchor = '1';
  let idle = 0;
  sc.addEventListener('scroll', () => {
    if (idle) clearTimeout(idle);
    idle = setTimeout(() => {
      idle = 0;
      if (wallWheelBusy()) return;   // 缓动还在跑，等它停
      captureWallAnchor();
    }, 220);
  }, { passive: true });
  window.addEventListener('resize', () => {
    // 平面自己会在 140ms 后重建/重排，锚点必须等它之后再补；两次以覆盖惯性布局
    setTimeout(() => { restoreWallAnchor(); requestAnimationFrame(restoreWallAnchor); }, 210);
    setTimeout(restoreWallAnchor, 560);
  });
  captureWallAnchor();
}
function nearWallBottom(wall) {
  const sc = wallScroller(wall);
  if (!sc) return window.scrollY + window.innerHeight + 1000 >= document.documentElement.scrollHeight;
  return sc.scrollTop + sc.clientHeight + 320 >= sc.scrollHeight;
}

const WALL_AXIS = {
  right: { along: 'left', cross: 'top', alongSize: 'width', crossSize: 'height', sign: 1 },
  left: { along: 'left', cross: 'top', alongSize: 'width', crossSize: 'height', sign: -1 },
  down: { along: 'top', cross: 'left', alongSize: 'height', crossSize: 'width', sign: 1 },
  up: { along: 'top', cross: 'left', alongSize: 'height', crossSize: 'width', sign: -1 },
};
function pickWallNeighbor(dir, cur, items) {
  const axis = WALL_AXIS[dir];
  if (!axis || !cur || !items || !items.length) return null;
  const sizes = items.map(item => Math.min(item.rect.width, item.rect.height)).filter(n => n > 1);
  const cell = (sizes.length ? Math.min(...sizes) : 96) / 2;
  let best = null;
  let bestCost = Infinity;
  let bestCross = Infinity;
  items.forEach(item => {
    const box = item.rect;
    if (!box || box.width < 1 || box.height < 1) return;
    const gap = axis.sign === 1
      ? box[axis.along] - (cur[axis.along] + cur[axis.alongSize])
      : cur[axis.along] - (box[axis.along] + box[axis.alongSize]);
    if (gap < -0.5) return;   
    const overlap = Math.min(cur[axis.cross] + cur[axis.crossSize], box[axis.cross] + box[axis.crossSize]) -
      Math.max(cur[axis.cross], box[axis.cross]);
    const crossGap = Math.abs(
      (box[axis.cross] + box[axis.crossSize] / 2) - (cur[axis.cross] + cur[axis.crossSize] / 2)
    );
    const cost = gap + (overlap > 0 ? 0 : -overlap * 2 + cell) + crossGap * 1.6;
    if (cost < bestCost - 0.01 || (Math.abs(cost - bestCost) <= 0.01 && crossGap < bestCross)) {
      best = item.value;
      bestCost = cost;
      bestCross = crossGap;
    }
  });
  return best;
}

function nearestWallCard(wall, cards) {
  const sc = wallScroller(wall);
  const sr = sc ? sc.getBoundingClientRect() : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
  const cx = sr.left + sr.width / 2;
  const cy = sr.top + sr.height / 2;
  const near = cards.filter(card => {
    const r = card.getBoundingClientRect();
    return r.bottom > sr.top - 500 && r.top < sr.bottom + 500;
  });
  let best = null;
  let bestD = Infinity;
  (near.length ? near : cards).forEach(card => {
    const r = card.getBoundingClientRect();
    const dx = r.left + r.width / 2 - cx;
    const dy = r.top + r.height / 2 - cy;
    const d = dx * dx + dy * dy;
    if (d < bestD) { bestD = d; best = card; }
  });
  return best;
}
function wallCursorCard() {
  return document.querySelector('#homeRecommended .pod-card.is-cursor');
}
function clearWallCursor() {
  document.querySelectorAll('#homeRecommended .pod-card.is-cursor')
    .forEach(card => card.classList.remove('is-cursor'));
}
function setWallCursor(card, opts) {
  if (!card) return;
  clearWallCursor();
  card.classList.add('is-cursor');
  const main = card.querySelector('.pod-card-main');
  if (main && typeof main.focus === 'function') main.focus({ preventScroll: true });
  
  if (!opts || opts.pan !== false) centerTileAnywhere(card);
}
function moveWallCursor(dir) {
  const wall = foliaWall();
  if (!wall) return false;
  const plane = foliaPlane();
  const collect = () => (plane || wall).querySelectorAll('.pod-card');
  let cards = [...collect()].filter(card => {
    const r = card.getBoundingClientRect();
    return r.width > 1 && r.height > 1;
  });
  if (!cards.length) return false;
  const cur = wallCursorCard();
  if (!cur || !cards.includes(cur)) {
    
    const first = nearestWallCard(wall, cards);
    setWallCursor(first);
    return true;
  }
  if (plane) {
    
    const cols = wallColumns().slice().sort((a, b) => Number(a.dataset.foliaX) - Number(b.dataset.foliaX));
    const index = cols.indexOf(wallColumnOf(cur));
    if (dir === 'right' && index === FOLIA_COLUMNS - 1) {
      if (!rotateWallWorld('right')) return false;
      cards = [...collect()].filter(card => {
        const r = card.getBoundingClientRect();
        return r.width > 1 && r.height > 1;
      });
    } else if (dir === 'left' && index === 0) {
      if (!rotateWallWorld('left')) return false;
      cards = [...collect()].filter(card => {
        const r = card.getBoundingClientRect();
        return r.width > 1 && r.height > 1;
      });
    }
  }
  const a = cur.getBoundingClientRect();
  const best = pickWallNeighbor(dir, a, cards
    .filter(card => card !== cur)
    .map(card => ({ value: card, rect: card.getBoundingClientRect() })));
  if (!best) return false;
  setWallCursor(best);
  return true;
}

function bindInfiniteWall() {
  let queued = 0;
  let lastAt = 0;
  const onScroll = () => {
    if (queued) return;
    queued = requestAnimationFrame(() => {
      queued = 0;
      const wall = foliaWall();
      if (!wall) return;
      if (!homeActive()) return;
      if (foliaPlane()) return;   
      if (Date.now() - lastAt < 900) return;   
      if (nearWallBottom(wall)) { lastAt = Date.now(); extendWall(wall); }
    });
  };
  window.addEventListener('scroll', onScroll, { passive: true, capture: true });
  const wall = foliaWall();
  const sc = wall ? wallScroller(wall) : null;
  if (sc) sc.addEventListener('scroll', onScroll, { passive: true });
  ensureWallDepth();
}


function labelSidebarNav() {
  document.querySelectorAll('.sidebar .nav button, .sidebar .nav a').forEach(el => {
    const text = (el.textContent || '').trim();
    if (text && text.length <= 12) el.setAttribute('data-label', text);
  });
}

document.addEventListener('DOMContentLoaded', () => { bindTilePeek(); bindInfiniteWall(); labelSidebarNav(); });
window.addEventListener('hashchange', clearWallCursor);
document.addEventListener('myt:theme-change', clearWallCursor);


function episodeRowHTML(ep, show, actions) {
  const key = show?.slug || ep.showKey || '';
  const acts = actions === false ? '' :
    '<div class="ep-actions"><button class="mini-btn" data-play-episode data-key="' + esc(key) + '" data-ep="' +
      esc(ep.id) + '" title="播放">▶</button><button class="mini-btn" data-queue-episode data-key="' +
      esc(key) + '" data-ep="' + esc(ep.id) + '" title="加入队列">＋</button></div>';
  return '<div class="ep-row" data-open-episode data-key="' + esc(key) + '" data-ep="' + esc(ep.id) + '">' +
    episodeCover(ep, show) + '<div class="ep-body"><span class="ep-title">' + esc(ep.title || '(无标题)') +
    epStatusBadges(key, ep) + '</span><span class="ep-sub">' + esc(show?.name || '') + (ep.date ? ' · ' + formatDate(ep.date) : '') +
    // 时长并进第二行：单独一列会把标题挤到两行就截断（393dp 下净宽只剩 ~178dp）
    (ep.duration ? ' · ' + esc(fmtDuration(ep.duration)) : '') +
    '</span></div>' + acts + '</div>';
}
/* feed 的 description 是多段 HTML。原先走 plainText，/\s+/g 把段边界一起压掉，
   渲染出来就是「VI.The first Grand Theft Auto…」这种句子黏连。这里保留段落再分段渲染。 */
function paraText(text) {
  const holder = document.createElement('div');
  holder.innerHTML = String(text || '')
    .replace(/<br\s*\/?>/gi, '\n\n')
    .replace(/<\/(?:p|div|li|h[1-6]|blockquote)>/gi, '\n\n');
  return (holder.textContent || '')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^\s+|\s+$/g, '');
}
function paraHTML(text) {
  const body = paraText(text);
  if (!body) return '';
  return body.split(/\n\n+/).map(p => '<p>' + esc(p.trim()) + '</p>').join('');
}
function fmtHours(seconds) {
  const total = Number(seconds) || 0;
  if (!total) return '—';  if (total < 3600) return Math.max(1, Math.round(total / 60)) + ' 分钟';
  return (total / 3600).toFixed(1) + ' 小时';
}


function renderHomeContinue() {
  const progress = readAllProgress();
  const entries = Object.entries(progress).filter(([, rec]) => Number(rec.t) > 5);
  const resolved = entries.map(([progressId, rec]) => {
    const key = rec.key || progressId.split(':')[0];
    const epId = progressId.slice(key.length + 1).replace(/^:/, '');
    return { progressId, rec, key, epId, target: playTarget(key, epId) };
  });
  const continuing = resolved.filter(({ rec }) => !rec.d || rec.t < rec.d - 30);
  const continueEntry = continuing
    .filter(item => item.target.ok)
    .sort((a, b) => (b.rec.at || 0) - (a.rec.at || 0))[0];
  const staleCount = continuing.filter(item => !item.target.ok).length;
  const hasVideo = !!homeVideoCard();
  if (continueEntry) {
    const { rec, key, epId } = continueEntry;
    const show = continueEntry.target.show;
    const pct = rec.d ? Math.min(100, Math.round((rec.t / rec.d) * 100)) : 0;
    $('homeContinue').innerHTML = '<div class="continue" data-resume data-key="' + esc(key) + '" data-ep="' +
      esc(epId) + '" data-t="' + Number(rec.t || 0) + '">' +
      coverHTML(show, 'pod-art') + '<div class="continue-main"><strong>' + esc(rec.title || show.name || '继续收听') +
      '</strong><span>' + esc(rec.show || show.name || '') + ' · 已听 ' + fmt(rec.t) + (rec.d ? ' / ' + fmt(rec.d) : '') +
      '</span><div class="progress"><i style="width:' + pct + '%"></i></div></div>' +
      '<button class="round-play" data-resume data-key="' + esc(key) + '" data-ep="' +
      esc(epId) + '" data-t="' + Number(rec.t || 0) + '">▶</button></div>';
    $('continueHint').textContent = staleCount ? '上次停在这里 · ' + staleCount + ' 条失效记录' : '上次停在这里';
  } else if (hasVideo) {
    $('homeContinue').replaceChildren();
    $('continueHint').textContent = '上次看到这里';
  } else if (staleCount) {
    $('homeContinue').innerHTML = emptyLine('上次收听的内容已经失效了。',
      '<button class="btn ghost" data-route="local">检查本地文件</button>');
    $('continueHint').textContent = staleCount + ' 条记录已失效';
  } else {
    $('homeContinue').innerHTML = emptyLine('还没有收听记录；订阅后新单集会出现在这里。');
    $('continueHint').textContent = '';
  }
  return { entries, staleCount };
}
function renderHome() {
  const subs = app.subs.map(s => showByKey(s.key)).filter(Boolean);
  $('heroSubCount').textContent = subs.length;
  const dateEl = $('ledgerDate');
  if (dateEl && dateEl.textContent.trim() === '—') {
    dateEl.textContent = new Date().toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', weekday: 'long' });
  }
  const { entries } = renderHomeContinue();
  appendHomeVideoCard();
  $('homeStats').innerHTML = statHTML('订阅节目', subs.length, '含内置与站外')
    + statHTML('开始收听', entries.length, '有播放位置的单集')
    
    + statHTML('收藏片段', app.bookmarks.length, '播放器里点 ☆', 'subs-off-hide');

  const recent = [];
  for (const show of subs) {
    for (const ep of episodesOf(show).slice(0, 3)) recent.push({ ep, show });
  }
  recent.sort((a, b) => (Date.parse(b.ep.date) || 0) - (Date.parse(a.ep.date) || 0));
  $('homeRecent').innerHTML = recent.length
    ? recent.slice(0, 8).map(item => episodeRowHTML(item.ep, item.show)).join('')
    : emptyLine('订阅节目的最近更新会出现在这里。');
  $('homeRecentCount').textContent = recent.length ? '来自 ' + subs.length + ' 个节目' : '';

  
  const recommended = app.builtinShows
    .filter(show => show.feed)
    .toSorted((a, b) => String(a.slug).localeCompare(String(b.slug)));
  $('homeRecommended').innerHTML = recommended.length
    ? recommended.map(podCardHTML).join('')
    : emptyLine('所有内置节目都已订阅。');
  const wallHost = $('homeRecommended');
  if (wallHost) wallHost.dataset.foliaRender = String(Date.now());   
  backfillWallArt();
  renderHomeOnboard(subs, entries);
}


function renderHomeOnboard(subs, entries) {
  const host = $('homeOnboard');
  if (!host) return;
  if (!subs) subs = app.subs.map(s => showByKey(s.key)).filter(Boolean);
  if (!entries) entries = Object.entries(readAllProgress()).filter(([, rec]) => Number(rec.t) > 5);
  let done = false;
  try { done = localStorage.getItem('myt-onboard-done') === '1'; } catch (e) {}
  if (done) { host.hidden = true; host.replaceChildren(); return; }
  let openedReader = false;
  try { openedReader = localStorage.getItem('myt-reader-opened') === '1'; } catch (e) {}
  const steps = [
    { ok: subs.length > 0, text: '订阅一档节目' },
    { ok: entries.length > 0, text: '播放任意一集' },
    { ok: openedReader, text: '打开一集文字稿' },
  ];
  const finished = steps.filter(step => step.ok).length;
  if (finished >= steps.length) {
    try { localStorage.setItem('myt-onboard-done', '1'); } catch (e) {}
    host.hidden = true;
    host.replaceChildren();
    return;
  }
  const route = !subs.length ? 'discover' : (!entries.length ? 'discover' : 'listening');
  host.hidden = false;
  // 三步本身就是入口：未完成的新用户点哪一步都先去把内容补上，
  // 不再额外占一行放「跳过 / 去发现节目」两个等价按钮（首屏能省一张卡的高度）。
  host.innerHTML =
    '<header><strong>三步开始用 MyTranscript</strong><span>' + finished + ' / ' + steps.length + ' 完成</span></header>' +
    '<div class="onb-steps">' + steps.map((step, index) =>
      '<button type="button" class="onb-step' + (step.ok ? ' done' : '') + '" data-route="' + route + '">' +
        '<b>' + (step.ok ? '✓' : index + 1) + '</b><span>' + esc(step.text) + '</span></button>'
    ).join('') + '</div>' +
    '<footer><small>不用配置也能离线听；AI 功能之后在设置里再开。</small>' +
      '<button class="btn ghost small" type="button" data-onboard-skip>不再提示</button></footer>';
}


function appendHomeVideoCard() {
  const box = $('homeContinue');
  if (!box || box.querySelector('[data-video-resume]')) return;
  const card = homeVideoCard();
  if (!card) return;
  box.insertAdjacentHTML('beforeend', card);
  
  const hint = $('continueHint');
  if (hint && !/条失效记录/.test(hint.textContent)) {
    hint.textContent = box.querySelectorAll('.continue:not([data-video-resume])').length
      ? '上次停在这里' : '上次看到这里';
  }
}
function homeVideoCard() {
  const ep = readJSON('myt-video-ep', null);
  if (!ep || !ep.id) return '';
  
  if (ep.localPath && !app.local.some(item => item.kind === 'video' && (item.localPath === ep.localPath || item.id === ep.id))) return '';
  const rec = readJSON(videoProgressKey(ep), null);
  if (!rec || Number(rec.t) <= 5) return '';
  const dur = Number(rec.duration) || 0;
  const t = Number(rec.t) || 0;
  if (dur && t > dur - 10) return ''; 
  const pct = dur ? Math.min(100, Math.round((t / dur) * 100)) : 0;
  const title = ep.title || ep.name || ep.showName || '继续看视频';
  const meta = [ep.showName, '看到 ' + fmtClock(t) + (dur ? ' / ' + fmtClock(dur) : '')].filter(Boolean).join(' · ');
  return '<div class="continue" data-video-resume>' +
    '<div class="pod-art" aria-hidden="true">▶</div>' +
    '<div class="continue-main"><strong>' + esc(title) + '</strong><span>' + esc(meta) +
    '</span><div class="progress"><i style="width:' + pct + '%"></i></div></div>' +
    '<button class="round-play" data-video-resume>▶</button></div>';
}


function renderLibrary() {
  const query = ($('libraryFilter')?.value || '').trim().toLowerCase();
  const shows = app.subs.map(s => showByKey(s.key)).filter(Boolean)
    .filter(show => !query || (show.name + ' ' + (show.description || '')).toLowerCase().includes(query));
  $('libraryCount').textContent = app.subs.length + ' 个订阅' + (query ? ' · 匹配 ' + shows.length : '');
  $('libraryGrid').innerHTML = shows.length
    ? shows.map(podCardHTML).join('')
    : emptyLine(query ? '没有匹配的播客。' : '还没有订阅。', query ? '' : '<button class="btn primary" data-action="import-builtin">选择导入内置源</button> <button class="btn ghost" data-route="discover">去发现页</button>');
}
function primaryCategory(show) {
  return showCategories(show)[0] || '';
}
function filterCatalogShows(shows, options) {
  const d = Object.assign({ query: '', category: '', sort: 'default', sub: 'all', transcripts: false }, options || {});
  const query = String(d.query || '').trim().toLowerCase();
  let list = (shows || []).filter(show => show && show.feed);
  if (query) {
    list = list.filter(show => [show.name, show.description, showCategoryText(show, 4), showLanguageLabel(show)]
      .filter(Boolean).join(' ').toLowerCase().includes(query));
  }
  if (d.category) list = list.filter(show => showCategories(show).includes(d.category));
  if (d.transcripts) list = list.filter(show => (app.catalog ? Number(show.transcript_count) > 0 : true));
  if (d.sub === 'sub') list = list.filter(show => isSubscribed(show.slug));
  else if (d.sub === 'unsub') list = list.filter(show => !isSubscribed(show.slug));
  const latestAt = show => Date.parse(show.latest_published_at || catalogLatest(show)[0]?.date || '') || 0;
  if (d.sort === 'latest') list = list.toSorted((a, b) => latestAt(b) - latestAt(a));
  else if (d.sort === 'episodes') list = list.toSorted((a, b) => (Number(b.episode_count) || 0) - (Number(a.episode_count) || 0));
  else if (d.sort === 'name') list = list.toSorted((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN'));
  return list;
}
function syncDiscoverControls(shows) {
  const filter = $('discoverFilter');
  if (filter && document.activeElement !== filter && filter.value !== app.discover.query) filter.value = app.discover.query;
  const sort = $('discoverSort');
  if (sort) sort.value = app.discover.sort;
  const sub = $('discoverSub');
  if (sub) sub.value = app.discover.sub;
  const transcripts = $('discoverTranscript');
  if (transcripts) transcripts.checked = !!app.discover.transcripts;
  const select = $('discoverCategory');
  if (!select) return;
  const cats = [...new Set(shows.map(primaryCategory).filter(Boolean))]
    .sort((a, b) => categoryLabel(a).localeCompare(categoryLabel(b), 'zh-CN'));
  const signature = cats.join('|');
  if (select.dataset.options !== signature) {
    select.dataset.options = signature;
    select.innerHTML = '<option value="">全部分类</option>' + cats
      .map(c => '<option value="' + esc(c) + '">' + esc(categoryLabel(c)) + '</option>').join('');
  }
  if (app.discover.category && !cats.includes(app.discover.category)) app.discover.category = '';
  select.value = app.discover.category;
}
function renderDiscover() {
  const all = app.builtinShows.filter(show => show.feed);
  syncDiscoverControls(all);
  const shows = filterCatalogShows(all, app.discover);
  const count = $('discoverCount');
  if (count) {
    count.textContent = app.catalogPending ? '目录加载中…'
      : app.catalog ? shows.length + ' / ' + all.length + ' 个节目' : shows.length + ' 个节目';
  }
  const note = $('discoverCatalogNote');
  if (note) {
    note.textContent = app.catalogFailed
      ? '完整目录读取失败或超时，已降级为节目清单（暂无简介、分类和集数）。'
      : app.catalogPending ? '正在后台加载完整目录，先显示节目清单…' : '';
  }
  $('discoverGrid').innerHTML = shows.length
    ? shows.map(podCardHTML).join('')
    : emptyLine(app.discover.query || app.discover.category
      ? '没有匹配的节目，试试其他关键词或分类。'
      : '内置节目目录还没有生成。');
  const external = app.subs.filter(s => !s.builtin).map(s => showByKey(s.key)).filter(Boolean);
  $('discoverExt').innerHTML = '<h3 class="section-title">站外订阅 <small>' + external.length + ' 个 · 仅音频</small></h3>' +
    (external.length
      ? '<div class="card card-pad">' + external.map(show => '<div class="ep-row" data-open-podcast="' + esc(show.slug) + '">' +
        coverHTML(show, 'ep-art', 300) + '<div class="ep-body"><span class="ep-title">' + esc(show.name) +
        '</span><span class="ep-sub">' + esc(hostOf(show.feed)) + '</span></div><button class="mini-btn" data-remove-sub="' +
        esc(show.slug) + '" title="移除">✕</button></div>').join('') + '</div>'
      : emptyLine('还没有站外订阅。', '<button class="btn ghost" data-action="add-feed">＋ 添加 RSS</button>'));
  renderOnlineResults();
  renderChartPanel();
}


let searchTab = 'all';
function setSearchTab(value) { searchTab = String(value || 'all'); }
function searchIndex() {
  const shows = app.subs.map(s => showByKey(s.key)).filter(Boolean);
  const subscribed = new Set(shows.map(show => show.slug));
  const catalog = app.builtinShows.filter(show => show.feed && !subscribed.has(show.slug));
  const episodes = [];
  for (const show of shows) {
    for (const ep of episodesOf(show).slice(0, 40)) episodes.push({ ep, show });
  }
  return { shows, catalog, episodes };
}
async function idxSearch(q, limit = 60) {
  
  if (!subtitlePluginOn()) return [];
  const records = await idxGetAll();
  const hits = [];
  for (const rec of records) {
    if (!rec.text || !rec.text.includes(q)) continue;
    const lines = (rec.lines || []).filter(line => (line.t + ' ' + line.z).toLowerCase().includes(q)).slice(0, 3);
    if (!lines.length) continue;
    for (const line of lines) hits.push({ rec, line });
    if (hits.length >= limit) break;
  }
  return hits;
}
async function renderSearch(query) {
  
  if (!subtitlePluginOn() && (searchTab === 'library' || searchTab === 'transcripts')) searchTab = 'all';
  const input = $('searchInput');
  if (input && input.value !== query) input.value = query || '';
  const q = String(query || '').trim().toLowerCase();
  if (!q) { $('searchResults').innerHTML = emptyLine('输入关键词，在我的播客中搜索。', '<button class="btn ghost small" data-route="discover">去发现页添加新播客</button>'); syncIndexCount(); return; }
  const { shows, catalog, episodes } = searchIndex();
  const matchShow = show => (show.name + ' ' + (show.description || '')).toLowerCase().includes(q);
  let html = '';
  if (searchTab === 'all' || searchTab === 'podcasts') {
    const matched = shows.filter(matchShow);
    const matchedCatalog = catalog.filter(matchShow);
    html += matched.map(show => '<div class="ep-row" data-open-podcast="' + esc(show.slug) + '">' + coverHTML(show, 'ep-art', 300) +
      '<div class="ep-body"><span class="ep-title">' + esc(show.name) + '</span><span class="ep-sub">播客 · ' +
      esc(show.builtin ? '内置增强文字稿' : '站外') + '</span></div><span class="pill">播客</span></div>').join('');
    if (matchedCatalog.length) {
      html += '<div class="smalltext" style="margin:14px 0 2px">本站目录 · 未订阅</div>' +
        matchedCatalog.map(show => '<div class="ep-row" data-open-podcast="' + esc(show.slug) + '">' + coverHTML(show, 'ep-art', 300) +
          '<div class="ep-body"><span class="ep-title">' + esc(show.name) + '</span><span class="ep-sub">' +
          esc([showCategoryText(show), showLanguageLabel(show)].filter(Boolean).join(' · ') || '内置增强文字稿') +
          '</span></div><span class="pill dim">本站目录</span></div>').join('');
    }
  }
  if (searchTab === 'all' || searchTab === 'episodes') {
    const matched = episodes.filter(({ ep, show }) => ((ep.title || '') + ' ' + (show.name || '')).toLowerCase().includes(q));
    html += matched.slice(0, 40).map(({ ep, show }) => episodeRowHTML(ep, show)).join('');
  }
  if (searchTab === 'library') {
    const hits = await idxSearch(q);
    html += '<div class="smalltext" style="margin-bottom:8px">跨已索引单集搜索；点击结果跳到对应句子。</div>' +
      (hits.length ? hits.map(({ rec, line }) => '<div class="ep-row" data-index-jump data-idx-key="' + esc(rec.id) +
        '" data-idx-t="' + Math.round(line.s) + '"><span class="ep-dur">' + fmt(line.s) + '</span><div class="ep-body"><span class="ep-title">' +
        esc(line.t || line.z) + '</span><span class="ep-sub">' + esc(rec.showName) + ' · ' + esc(rec.title) +
        (line.z ? '<br>' + esc(line.z) : '') + '</span></div></div>').join('')
        : emptyLine('没有匹配的文字稿。先在节目页点「索引当前节目」。'));
  }
  if (searchTab === 'transcripts') {
    if (!state.cues.length) {
      html += emptyLine('当前还没有加载文字稿。先在播放器里打开一集。');
    } else {
      const matched = state.cues.map((cue, index) => ({ cue, index }))
        .filter(({ cue }) => ((cue.text || '') + ' ' + (cue.zh || '')).toLowerCase().includes(q)).slice(0, 30);
      html += '<div class="smalltext" style="margin-bottom:8px">当前单集：' + esc(state.current?.title || '—') + '</div>' +
        matched.map(({ cue, index }) => '<div class="ep-row" data-cue-seek="' + Math.round(cue.start + state.offset) + '">' +
          '<span class="ep-dur">' + fmt(cue.start + state.offset) + '</span><div class="ep-body"><span class="ep-title">' +
          esc(cue.text || '') + '</span>' + (cue.zh ? '<span class="ep-sub">' + esc(cue.zh) + '</span>' : '') + '</div></div>').join('');
    }
  }
  motionFlipEnter($('searchResults'), '.ep-row', () => {
    $('searchResults').innerHTML = html || emptyLine('没有找到匹配结果，试试其他关键词。');
  });
  enhanceClickableRows();
}


window.addEventListener('myt:transcribe-activity', () => {
  try {
    const page = document.getElementById('page-local');
    if (page && page.classList.contains('active')) renderLocal();
  } catch (e) {}
});
function renderLocal() {
  const android = document.documentElement.dataset.platform === 'android';
  const hint = $('localHint');
  if (hint) hint.textContent = app.local.length
    ? app.local.length + ' 个本地音频 · 只读本机文件'
    : (android
      ? '点「选择音频」从手机里挑文件；也可以在文件管理器里「用其他应用打开」直接投递进来。'
      : '从本机文件夹导入音频；不会上传，也不占离线目录。');
  const importBtn = $('localImportBtn');
  if (importBtn) importBtn.textContent = android ? '＋ 选择音频' : '＋ 导入文件夹';
  const localBox = $('localList');
  const batchNow = localBatchText();
  motionFlipEnter(localBox, '.ep-row', () => {
  localBox.innerHTML = app.local.length
    ? '<div class="ep-filter-row" style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap"><span class="smalltext">' + app.local.length + ' 个文件' + (batchNow ? ' · ' + esc(batchNow) : '') + '</span>' +
      '<button class="mini-btn mini-btn-label" data-transcribe-local-all="1" style="margin-left:auto">⚡ 批量预转写</button></div>' +
      app.local.map(ep => '<div class="ep-row" data-motion-key="' + esc(ep.id) + '" ' + (ep.kind === 'video'
        ? 'data-open-video="' + esc(ep.id) + '"'
        : 'data-play-episode data-key="local-files" data-ep="' + esc(ep.id) + '"') + '>' +
        '<span class="ep-art">' + (ep.kind === 'video' ? '▶' : esc((ep.title || '?').slice(0, 2).toUpperCase())) + '</span>' +
        '<div class="ep-body"><span class="ep-title">' + esc(ep.title || ep.name) + '</span><span class="ep-sub">' +
        // 路径/大小都可能缺：拼出来要过滤空段，别留「· 0 B」「· 视频」这种半个分隔符
        esc([ep.localPath || '', ep.size ? fmtBytes(ep.size) : '', ep.kind === 'video' ? '视频' : ''].filter(Boolean).join(' · ')) + '</span></div>' +
        '<button class="mini-btn" data-del-local="' + esc(ep.id) + '" title="从列表移除">✕</button></div>').join('')
    : emptyLine(android
      ? '还没有本地音频。'
      : '还没有本地音频，导入文件夹会递归扫描 3 层内的音频文件。');
  });
  enhanceClickableRows();
  scheduleImportSync();
  // 批量预转写在跑就每 2 秒重画一次这一页，进度/挂起状态不用切页也能看到。
  const busy = !!(app.transcribeJob || (app.transcribeQueue && app.transcribeQueue.length) || app.transcribeHold);
  if (busy && !localBatchTimer) {
    localBatchTimer = setTimeout(() => {
      localBatchTimer = 0;
      const page = $('page-local');
      if (page && page.classList.contains('active')) renderLocal();
    }, 2000);
  } else if (!busy && localBatchTimer) {
    clearTimeout(localBatchTimer);
    localBatchTimer = 0;
  }
}
let localBatchTimer = 0;
let importSyncAt = 0;
let importSyncing = false;
// 安卓：从文件管理器「用其他应用打开」进来的音频落在 Import 目录，
// 进本页时顺手扫一遍，避免用户还要手动再点一次「选择音频」。
function scheduleImportSync() {
  if (importSyncing) return;
  if (document.documentElement.dataset.platform !== 'android') return;
  if (!host() || host().kind !== 'tauri') return;
  if (Date.now() - importSyncAt < 3000) return;
  importSyncAt = Date.now();
  importSyncing = true;
  setTimeout(async () => {
    try {
      const dir = await tauriHost().core.invoke('local_import_dir');
      const files = await tauriHost().core.invoke('local_scan', { path: dir });
      const added = mergeLocalFiles(files);
      if (added > 0) showToast('已自动导入 ' + added + ' 个音频文件。', 4000);
    } catch (e) {
    } finally {
      importSyncing = false;
    }
  }, 0);
}
// Kotlin 侧拷完文件会推 local-import（android_bridge.rs → ImportBridge.nativeImported），
// 收到就立刻重扫，不用等用户退出再进本页。
try {
  const bridge = tauriHost();
  if (bridge && bridge.event) {
    bridge.event.listen('local-import', () => {
      importSyncAt = 0;
      scheduleImportSync();
    });
    // `data-platform` 由启动流程后写，模块求值时可能还是空的，判断要延到 load 之后。
    // 冷启动直接从「分享音频」进来时，Kotlin 的 local-import 事件早于这里的监听，
    // 而扫盘原来只挂在「本地」页渲染里——用户分享完停在首页会以为什么都没发生。
    // 载入后补几次静默重扫（拷 5MB 文件可能比 WebView 就绪更晚），有新文件就走
    // mergeLocalFiles 的「已自动导入 N 个音频文件」提示。
    const bootSync = () => {
      if (document.documentElement.dataset.platform !== 'android') return;
      [1200, 4000, 8000].forEach(ms => setTimeout(scheduleImportSync, ms));
    };
    if (document.readyState === 'complete') bootSync();
    else window.addEventListener('load', bootSync, { once: true });
  }
} catch (e) {}
function mergeLocalFiles(files) {  if (!Array.isArray(files) || !files.length) return 0;
  const existing = new Set(app.local.map(ep => ep.localPath));
  let added = 0;
  files.forEach(file => {
    if (existing.has(file.path)) return;
    const name = String(file.name || '').replace(/\.[^.]+$/, '');
    const video = /\.(mp4|m4v|webm|mov|mkv)$/i.test(String(file.name || ''));
    app.local.push({
      id: 'local-' + hash32(file.path), title: name || file.name, name: file.name,
      localPath: file.path, size: Number(file.size) || 0, modified: Number(file.modified) || 0,
      date: file.modified ? new Date(Number(file.modified) * 1000).toISOString() : '', duration: 0,
      img: '', transcript: null, kind: video ? 'video' : 'audio',
    });
    added++;
  });
  if (!added) return 0;
  writeJSON(LOCAL_KEY, app.local);
  refreshShows();
  renderLocal();
  return added;
}
async function importLocalFolder() {
  if (!host() || typeof host().kind !== 'string' || host().kind !== 'tauri') {
    showToast('本地文件夹只在桌面壳里可用。', 'warn');
    return;
  }
  try {
    const android = document.documentElement.dataset.platform === 'android';
    if (android) {
      const dir = await tauriHost().core.invoke('local_import_dir');
      await tauriHost().core.invoke('local_import_pick');
      showToast('选好音频后会自动导入，最多等 20 秒…', 8000);
      for (let i = 0; i < 25; i++) {
        await new Promise(resolve => setTimeout(resolve, 800));
        let files = [];
        try { files = await tauriHost().core.invoke('local_scan', { path: dir }); } catch (e) { continue; }
        const added = mergeLocalFiles(files);
        if (added > 0) { showToast('已导入 ' + added + ' 个音频文件。', 4000); return; }
      }
      showToast('这次没有新音频进来。', 5000);
      return;
    }
    const picked = await tauriHost().core.invoke('plugin:dialog|open', {
      options: { directory: true, multiple: false, title: '选择本地音频文件夹' },
    });
    const dir = Array.isArray(picked) ? picked[0] : picked;
    if (!dir) return;
    showToast('正在扫描文件夹…', 6000);
    const files = await tauriHost().core.invoke('local_scan', { path: dir });
    if (!Array.isArray(files) || !files.length) { showToast('这个文件夹里没有找到音频文件。', 5000); return; }
    showToast('已导入 ' + mergeLocalFiles(files) + ' 个音频文件。', 4000);
  } catch (err) {
    showToast('导入失败：' + (err && err.message ? err.message : err), 'warn');
  }
}
/* 视频页当前该播哪一条：内存里的选择优先，其次上次播放记录，最后列表第一条。
   上次记录如果指向本地文件，必须回到 `app.local` 里重新核一遍——文件被删/换了路径后
   不能再拿旧标题硬播，否则页面会停在一个「Studio Session / 这个本地视频文件不见了」的
   死状态（截图 app18-video-data.png 就是这个）。 */
function currentVideoEp() {
  const videos = (app.local || []).filter(item => item.kind === 'video');
  const local = videos.find(item => item.id === state.videoId) || videos[0] || null;
  const saved = state.videoEp || readJSON('myt-video-ep', null);
  if (!saved) return local;
  if (!saved.localPath) return saved;
  const hit = videos.find(item => item.id === saved.id ||
    (item.localPath && item.localPath === saved.localPath));
  if (hit) return Object.assign({}, saved, hit);
  return local;
}

function renderVideo() {
  const ep = currentVideoEp();
  const video = $('localVideo');
  if (!ep) {
    $('videoSub').textContent = '没有可播放的视频';
    stopVideoAsr();
    video.removeAttribute('src');
    video.load();
    return;
  }
  $('videoSub').textContent = [ep.showName, ep.title || ep.name || ''].filter(Boolean).join(' · ');
  const direct = ep.videoUrl || '';
  const proxied = direct ? mytMediaUrl(direct) : '';
  const src = ep.localPath && host() && typeof host().asset === 'function'
    ? host().asset(ep.localPath)
    : (proxied || direct);
  /* 没有源就不要写 src=''：这个值会被浏览器解析成当前页面地址，触发 error
     再弹「这个本地视频文件不见了」。清掉旧源、停掉识别就够了。 */
  if (!src) {
    if (video.dataset.src) {
      stopVideoAsr();
      video.removeAttribute('src');
      video.load();
    }
    video.dataset.src = '';
    return;
  }
  if (video.dataset.src !== src) {
    stopVideoAsr();
    video.dataset.src = src;
    video.dataset.direct = direct;
    video.dataset.proxied = proxied || '';
    
    if (proxied && src === proxied) video.setAttribute('crossorigin', 'anonymous');
    else video.removeAttribute('crossorigin');
    video.src = src;
    video.load();
    bindVideoExtras(video, ep);
  }
}

function leaveVideoPage() {
  const video = $('localVideo');
  if (video && !video.paused) video.pause();
  stopVideoAsr();
}

function videoProgressKey(ep) { return 'myt-video-progress:' + String(ep && ep.id ? ep.id : ''); }
function bindVideoExtras(video, ep) {
  video._mytEp = ep || null;
  if (video.dataset.extrasBound !== '1') {
    video.dataset.extrasBound = '1';
    let lastSave = 0;
    video.addEventListener('timeupdate', () => {
      const cuesBox = $('videoCues');
      const playing = video._mytEp || null;
      const cues = (state.current && playing && state.current.id === playing.id) ? state.cues : [];
      const overlay = syncVideoCues(cuesBox, cues, video.currentTime) || sideCueText(video.currentTime) || videoLiveText(video.currentTime);
      if (cuesBox) {
        cuesBox.hidden = !overlay;
        if (!cuesBox.hidden && cuesBox.textContent !== overlay) cuesBox.textContent = overlay;
      }
      const now = Date.now();
      if (playing && video.currentTime > 0 && now - lastSave > 2000) {
        lastSave = now;
        writeJSON(videoProgressKey(playing), {
          t: Math.round(video.currentTime), duration: Math.round(video.duration || 0), updatedAt: now,
        });
      }
    });
    video.addEventListener('loadedmetadata', () => {
      const ep2 = video._mytEp;
      if (!ep2) return;
      const saved = readJSON(videoProgressKey(ep2), null);
      if (!saved || !saved.t) return;
      const total = Number(video.duration) || 0;
      if (total && saved.t > total - 10) return; 
      if (saved.t < 8) return;
      video.currentTime = saved.t;
      showToast('从 ' + fmtClock(saved.t) + ' 继续', 3000);
    });
    
    
    
    video.addEventListener('pointerdown', () => { kickVideoAudio(video); }, true);
    video.addEventListener('play', () => {
      kickVideoAudio(video);
      
      startSideAsr(video, video._mytEp).then(ok => {
        if (ok) { videoAsrMute(true); return; }
        videoAsrMute(false);
        startVideoAsr(video, video._mytEp);
      }).catch(() => {
        videoAsrMute(false);
        startVideoAsr(video, video._mytEp);
      });
    });
    video.addEventListener('pause', () => { videoAsrMute(true); });
    video.addEventListener('seeking', () => { videoAsrAnchor(video); });
    video.addEventListener('ratechange', () => {
      
      if (sideActive()) return;
      if (Math.abs(Number(video.playbackRate) || 1) > 1.01) {
        VIDEO_ASR.hold = true;
        videoAsrMute(true);
        videoAsrStatus('倍速播放时暂停转写，回到 1× 自动继续');
      } else if (VIDEO_ASR.id) {
        VIDEO_ASR.hold = false;
        videoAsrMute(false);
        videoAsrStatus(videoAsrLabel());
      }
    });
    video.addEventListener('error', () => {
      const direct = video.dataset.direct || '';
      
      if (direct && video.dataset.src === video.dataset.proxied) {
        stopVideoAsr();
        video.removeAttribute('crossorigin');
        video.dataset.src = direct;
        video.src = direct;
        video.load();
        videoAsrStatus('代理没接上，已切回直连（这一集没有字幕）', true);
      } else {
        showToast(ep?.localPath ? '这个本地视频文件不见了，请重新导入。' : '视频加载失败，地址可能已经失效。', 7000);
      }
    });
  }
}

const VIDEO_ASR = {
  video: null, ep: null, graph: null, ctx: null,
  id: 0, base: 0, fed: 0, pending: [], pendingLen: 0,
  inflight: false, cue: null, cues: [], lastTs: -1, timer: 0, model: '', hold: false,
};


function kickVideoAudio(video) {
  if (VIDEO_ASR.graph && VIDEO_ASR.graph.ctx) {
    const c = VIDEO_ASR.graph.ctx;
    if (c.state !== 'running') { try { c.resume().catch(() => {}); } catch (e) {} }
    return;
  }
  if (!VIDEO_ASR.ctx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    try { VIDEO_ASR.ctx = new AC(); } catch (e) { return; }
  }
  const c = VIDEO_ASR.ctx;
  if (c.state !== 'running') { try { c.resume().catch(() => {}); } catch (e) {} }
}

function mytMediaUrl(url) {
  if (!url || !/^https?:/i.test(url)) return '';
  const T = tauriHost();
  if (!T || !T.core || typeof T.core.convertFileSrc !== 'function') return '';
  return 'http://mytmedia.localhost/?u=' + encodeURIComponent(url);
}

function videoAsrBox() { return $('videoAsrStatus'); }
function videoAsrStatus(text, warn) {
  const box = videoAsrBox();
  if (!box) return;
  if (!text) { box.hidden = true; box.textContent = ''; return; }
  box.hidden = false;
  box.textContent = text;
  box.className = 'video-asr' + (warn ? ' warn' : '');
}
function videoAsrLabel() {
  const name = videoAsrModelName(VIDEO_ASR.model);
  const at = VIDEO_ASR.video ? Number(VIDEO_ASR.video.currentTime) || 0 : 0;
  return '边看边转写 · ' + name + (at ? ' · 播到 ' + fmtClock(at) : '');
}
function videoAsrModelName(id) {
  try { return asrModelName(id); } catch (e) { return id || '本机模型'; }
}
function videoAsrMute(on) {
  const node = VIDEO_ASR.graph && VIDEO_ASR.graph.node;
  if (!node) return;
  try { node.port.postMessage({ type: 'mute', value: Boolean(on) }); } catch (e) {}
}
function videoAsrAnchor(video) {
  if (!VIDEO_ASR.id) return;
  VIDEO_ASR.base = Number(video.currentTime) || 0;
  VIDEO_ASR.fed = 0;
  VIDEO_ASR.seg = null;
  VIDEO_ASR.cues = [];
  VIDEO_ASR.lastTs = -1;
  VIDEO_ASR.pending = [];
  VIDEO_ASR.pendingLen = 0;
  videoAsrMute(true);
  try { host().asrReset(VIDEO_ASR.id); } catch (e) {}
  setTimeout(() => videoAsrMute(false), 400);
}

async function startVideoAsr(video, ep) {
  if (!ep || !ep.videoUrl) return;                       
  const H = host();
  if (!H || typeof H.asrOpen !== 'function') return;
  if (prefs.modules && prefs.modules.liveAsr === false) return;
  if (VIDEO_ASR.video !== video) stopVideoAsr();
  if (VIDEO_ASR.id) return;
  try {
    videoAsrStatus('准备本机识别模型…');
    const model = prefs.asrModel || ASR_MODEL_DEFAULT;
    const dir = await H.asrPrepare(model);
    const id = await H.asrOpen(dir, 2);
    if (typeof id !== 'number') throw new Error('识别器创建失败');
    let graph = VIDEO_ASR.graph;
    if (!graph || graph.video !== video) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) throw new Error('这个壳没有 AudioContext');
      const ctx = VIDEO_ASR.ctx || new AC();
      VIDEO_ASR.ctx = ctx;
      await ctx.audioWorklet.addModule('./asr-worklet.js');
      
      
      let srcNode = null;
      let tapped = 'element';
      try {
        if (typeof video.captureStream === 'function') {
          const stream = video.captureStream();
          if (stream && stream.getAudioTracks().length) {
            srcNode = ctx.createMediaStreamSource(stream);
            tapped = 'stream';
          }
        }
      } catch (e) {}
      if (!srcNode) srcNode = ctx.createMediaElementSource(video);
      const node = new AudioWorkletNode(ctx, 'myt-asr-tap');
      srcNode.connect(node);
      if (tapped === 'element') srcNode.connect(ctx.destination);   
      node.port.onmessage = ev => videoAsrPush(ev.data);
      graph = { video, ctx, srcNode, node, tapped };
    }
    if (graph.ctx.state === 'suspended') { try { await graph.ctx.resume(); } catch (e) {} }
    if (graph.ctx.state !== 'running') {
      videoAsrStatus('音频通道被浏览器挡着（' + graph.ctx.state + '）：点一下画面再播', true);
    }
    VIDEO_ASR.graph = graph;
    VIDEO_ASR.video = video;
    VIDEO_ASR.ep = ep;
    VIDEO_ASR.id = id;
    VIDEO_ASR.model = model;
    try { window.__mytAsr = VIDEO_ASR; } catch (e) {}
    VIDEO_ASR.base = Number(video.currentTime) || 0;
    VIDEO_ASR.fed = 0;
    VIDEO_ASR.seg = null;
    VIDEO_ASR.cues = [];
    VIDEO_ASR.lastTs = -1;
    VIDEO_ASR.pending = [];
    VIDEO_ASR.pendingLen = 0;
    videoAsrMute(false);
    videoAsrStatus(videoAsrLabel());
    if (!VIDEO_ASR.timer) VIDEO_ASR.timer = setInterval(flushVideoAsr, 900);
  } catch (err) {
    stopVideoAsr();
    videoAsrStatus('转写没起来：' + ((err && err.message) || err), true);
  }
}

function stopVideoAsr() {
  if (VIDEO_ASR.timer) { clearInterval(VIDEO_ASR.timer); VIDEO_ASR.timer = 0; }
  const id = VIDEO_ASR.id;
  VIDEO_ASR.id = 0;
  VIDEO_ASR.pending = [];
  VIDEO_ASR.pendingLen = 0;
  VIDEO_ASR.inflight = false;
  VIDEO_ASR.seg = null;
  VIDEO_ASR.cues = [];
  VIDEO_ASR.lastTs = -1;
  VIDEO_ASR.fed = 0;
  VIDEO_ASR.ep = null;
  if (id) { try { host().asrClose(id); } catch (e) {} }
  sideReset();
}

function videoAsrPush(msg) {
  if (!VIDEO_ASR.id || !msg || !msg.pcm || !msg.pcm.length) return;
  const rate = Number(msg.rate) || 16000;
  VIDEO_ASR.pending.push({ pcm: msg.pcm, rate });
  VIDEO_ASR.pendingLen += msg.pcm.length;
  if (VIDEO_ASR.pendingLen >= rate) flushVideoAsr();
}

function videoAsrBatch() {
  const parts = VIDEO_ASR.pending;
  if (!parts.length) return null;
  let len = 0;
  parts.forEach(p => { len += p.pcm.length; });
  const out = new Float32Array(len);
  let at = 0;
  parts.forEach(p => { out.set(p.pcm, at); at += p.pcm.length; });
  return { pcm: out, rate: parts[0].rate || 16000 };
}

async function flushVideoAsr() {
  if (!VIDEO_ASR.id || VIDEO_ASR.inflight) return;
  const batch = videoAsrBatch();
  if (!batch || !batch.pcm.length) return;
  VIDEO_ASR.pending = [];
  VIDEO_ASR.pendingLen = 0;
  const id = VIDEO_ASR.id;
  VIDEO_ASR.inflight = true;
  try {
    
    const t0 = VIDEO_ASR.video ? Number(VIDEO_ASR.video.currentTime) || 0 : 0;
    await host().asrFeed(id, Array.from(batch.pcm), Math.round(batch.rate));
    if (VIDEO_ASR.id !== id) return;
    const json = await host().asrResult(id);
    if (VIDEO_ASR.id !== id) return;
    videoAsrParse(json, t0);
    if (!VIDEO_ASR.hold) videoAsrStatus(videoAsrLabel());
  } catch (err) {
    if (VIDEO_ASR.id === id) videoAsrStatus('识别停了一下：' + ((err && err.message) || err), true);
  } finally {
    VIDEO_ASR.inflight = false;
  }
}

function videoAsrParse(json, t0) {
  let r = null;
  try { r = JSON.parse(json || '{}'); } catch (e) { return; }
  const toks = (r && r.tokens) || [];
  const ts = (r && r.timestamps) || [];
  if (!toks.length || !ts.length) return;
  const startRel = Number(ts[0]) || 0;
  if (!VIDEO_ASR.seg || startRel < VIDEO_ASR.seg.lastRel - 0.02) {
    
    VIDEO_ASR.seg = { base: Number(t0) || 0, ts: [], toks: [], lastRel: -1 };
  }
  VIDEO_ASR.seg.lastRel = startRel;
  VIDEO_ASR.seg.ts = ts.map(Number);
  VIDEO_ASR.seg.toks = toks.map(String);
}

function videoLiveText(now) {
  
  const seg = VIDEO_ASR.seg;
  if (!seg || !seg.ts.length) return '';
  const newest = seg.base + seg.ts[seg.ts.length - 1];
  const from = Math.max(now - 11, newest - 9);
  let out = '';
  for (let i = 0; i < seg.ts.length; i += 1) {
    if (seg.base + seg.ts[i] >= from) out += seg.toks[i];
  }
  out = out.replace(/\s+/g, ' ').trim();
  return out.length > 240 ? out.slice(-240) : out;
}

const VASR = {
  sid: 0, since: 0, tokens: [], audio: 0, stage: '', total: 0, downloaded: 0,
  timer: 0, video: null, ep: null, starting: false, failed: false,
};
try { window.__mytVasr = VASR; } catch (e) {}

function sideActive() { return !!(VASR.sid && VASR.stage !== 'error' && VASR.stage !== 'cancel'); }

function sideReset() {
  if (VASR.timer) { clearInterval(VASR.timer); VASR.timer = 0; }
  if (VASR.sid) { try { host().videoAsrCancel(VASR.sid); } catch (e) {} }
  if (VASR.sid) { try { host().videoAsrClose(VASR.sid); } catch (e) {} }
  VASR.sid = 0; VASR.since = 0; VASR.tokens = []; VASR.audio = 0;
  VASR.stage = ''; VASR.total = 0; VASR.downloaded = 0;
  VASR.video = null; VASR.ep = null; VASR.starting = false; VASR.failed = false;
}

async function startSideAsr(video, ep) {
  if (VASR.sid) return true;
  const H = host();
  if (!H || typeof H.videoAsrStart !== 'function' || !cap('videoAsr')) return false;
  if (!ep || !ep.videoUrl) return false;
  if (VASR.starting) return true;
  VASR.starting = true;
  VASR.video = video;
  VASR.ep = ep;
  try {
    const model = prefs.asrModel || ASR_MODEL_DEFAULT;
    const dir = await H.asrPrepare(model);
    if (!dir) throw new Error('模型没准备好');
    const sid = await H.videoAsrStart(ep.videoUrl, String(dir), 2);
    VASR.sid = Number(sid) || 0;
    if (!VASR.sid) throw new Error('宿主没给会话号');
    VASR.stage = 'download';
    videoAsrStatus('旁路转写 · 准备中…');
    VASR.timer = setInterval(() => { pollSideAsr(); }, 900);
    return true;
  } catch (err) {
    VASR.failed = true;
    videoAsrStatus('旁路转写没起来，改用实时识别：' + ((err && err.message) || err), true);
    return false;
  } finally {
    VASR.starting = false;
  }
}

async function pollSideAsr() {
  const H = host();
  if (!VASR.sid || !H || typeof H.videoAsrPoll !== 'function') return;
  let r = null;
  try { r = await H.videoAsrPoll(VASR.sid, VASR.since); } catch (e) { return; }
  if (!r || !VASR.sid) return;
  if (Array.isArray(r.tokens) && r.tokens.length) {
    for (const pair of r.tokens) {
      if (!Array.isArray(pair)) continue;
      const at = Number(pair[0]) || 0;
      const word = String(pair[1] || '');
      if (word) VASR.tokens.push([at, word]);
    }
    VASR.since = Number(r.index) || VASR.tokens.length;
  }
  VASR.audio = Number(r.audioSec) || 0;
  VASR.total = Number(r.total) || 0;
  VASR.downloaded = Number(r.downloaded) || 0;
  VASR.stage = String(r.stage || '');
  const name = videoAsrModelName(prefs.asrModel || ASR_MODEL_DEFAULT);
  if (VASR.stage === 'download') {
    const pct = VASR.total ? Math.round((VASR.downloaded / VASR.total) * 100) : 0;
    videoAsrStatus('旁路转写 · ' + name + ' · 下载 ' + pct + '%');
  } else if (VASR.stage === 'decode') {
    videoAsrStatus('旁路转写 · ' + name + ' · 已转写 ' + fmtClock(VASR.audio));
  } else if (VASR.stage === 'done') {
    videoAsrStatus('旁路转写 · ' + name + ' · 完成 ' + fmtClock(VASR.audio));
    if (VASR.timer) { clearInterval(VASR.timer); VASR.timer = 0; }
  } else if (VASR.stage === 'error') {
    videoAsrStatus('旁路转写失败：' + (r.error || '未知原因') + '，改用实时识别', true);
    if (VASR.timer) { clearInterval(VASR.timer); VASR.timer = 0; }
    
    const video = VASR.video;
    const ep = VASR.ep;
    VASR.sid = 0;
    if (video) { videoAsrMute(false); startVideoAsr(video, ep); }
  }
}


function sideCueText(now) {
  const list = VASR.tokens;
  if (!list.length) return '';
  const at = Number(now) || 0;
  let out = '';
  let last = -1;
  for (let i = 0; i < list.length; i += 1) {
    const t = list[i][0];
    if (t > at + 4) break;
    if (t < at - 9) continue;
    
    if (t > at && last >= 0 && out === '') out += list[last][1];
    out += list[i][1];
    last = i;
  }
  out = out.replace(/\s+/g, ' ').trim();
  return out.length > 260 ? out.slice(-260) : out;
}

function syncVideoCues(box, cues, time) {
  if (!box) return '';
  if (!Array.isArray(cues) || !cues.length) return '';
  let hit = null;
  for (let i = 0; i < cues.length; i += 1) {
    if (Number(cues[i].start) <= time + 0.05) hit = cues[i];
    else break;
  }
  if (!hit || time > Number(hit.end) + 1.5) return '';
  return String(hit.text || '');
}
function fmtClock(sec) {
  const total = Math.max(0, Math.floor(Number(sec) || 0));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return m + ':' + String(s).padStart(2, '0');
}
function renderPodcast(key) {

  const show = showByKey(key);
  const view = $('podcastView');
  if (!show) { showToast('找不到这档节目，可能已经退订。', 6000); navigate('home'); return; }
  const subscribed = isSubscribed(show.slug);
  const feed = memoryFeed(show);
  const episodes = show.local ? episodesOf(show) : (feed?.episodes || catalogLatest(show));
  const count = show.episode_count || episodes.length;
  const desc = plainText(show.description || app.catalogBySlug.get(show.slug)?.description || '');
  const error = app.feedErrors?.get(show.slug);
  const feedUrl = show.feed ? absoluteFeed(show.feed) : '';
  const loadAll = !feed && show.feed
    ? '<button class="btn ghost small" data-load-full="' + esc(show.slug) + '">' + (show.builtin ? '加载全部单集' : '重新读取 feed') + '</button>'
    : '';
  const filter = app.epFilter || 'all';
  const showPref = showPrefFor(show.slug);
  const filtered = episodes.filter(ep => episodeFilterMatch(show.slug, ep, filter));
  const filterChips = '<div class="ep-filter-row">' + [
    ['all', '全部'], ['unplayed', '未听'], ['played', '已听'], ['favorite', '收藏'], ['offline', '离线'],
  ].map(([id, label]) => '<button data-ep-filter="' + id + '" class="' + (filter === id ? 'on' : '') + '">' + label + '</button>').join('') + '</div>';
  
  const trail = app.pageTrail || [];
  let backPage = '';
  for (let i = trail.length - 1; i >= 0 && !backPage; i--) {
    const p = trail[i];
    if (p !== 'podcast' && BACK_PAGES.includes(p)) backPage = p;
  }
  if (!backPage) backPage = (app.lastPage && BACK_PAGES.includes(app.lastPage)) ? app.lastPage : 'library';
  const backLabel = PAGE_NAMES[backPage] || '播客库';
  view.innerHTML = '<div class="page-head"><div><div class="eyebrow">' + (show.builtin ? 'BUILT-IN SHOW' : 'EXTERNAL FEED') +
    '</div><h1>' + esc(show.name) + '</h1><div class="subtitle">' + (count ? count + ' 集' : '') +
    subtitleShowSuffix(show) + '</div></div><button class="btn ghost" data-route="' + backPage + '">← 返回' + backLabel + '</button></div>' +
    '<div class="detail-hero show-hero">' + coverHTML(show, 'pod-art') + '<div class="detail-hero-main"><div class="detail-meta"><span>' +
    (show.builtin ? '内置增强 Feed' : '站外订阅') + '</span><span>' + esc(show.builtin ? '本站' : hostOf(show.feed || '')) + '</span><span>' +
    (count ? count + ' 集' : '—') + '</span></div></div><div class="detail-hero-wide"><div class="show-desc-wrap">' + '<div class="show-desc">' + (paraHTML(desc) || '<p>暂无简介。</p>') + '</div>' + (desc && desc.length > 260 ? '<button class="textbtn show-desc-toggle" type="button">展开简介</button>' : '') + '</div><div class="detail-actions">' +
    (episodes[0] ? '<button class="btn primary" data-play-episode data-key="' + esc(show.slug) + '" data-ep="' + esc(episodes[0].id) + '">▶ 播放最新</button>' : '') +
    (show.local
      ? '<button class="btn ghost" data-route="local">管理本地文件</button>'
      : (show.builtin
        ? '<button class="btn ghost" data-sub-toggle="' + esc(show.slug) + '" title="点击退订">' + (subscribed ? '✓ 已订阅 · 退订' : '＋ 订阅') + '</button>'
        : '<button class="btn ghost" data-remove-sub="' + esc(show.slug) + '">移除订阅</button>')) +
    '</div>' + (error ? '<div class="modal-note err" style="margin-top:10px">' + esc(error) + '</div>' : '') + '</div></div>' +
    '<div class="grid two" style="margin-top:16px"><div class="card card-pad"><h3 class="section-title">单集 <small>' +
    (feed ? episodes.length + ' 集' : (show.episode_count && episodes.length < show.episode_count
      ? '最近 ' + episodes.length + ' / ' + show.episode_count + ' 集' : episodes.length + ' 集')) + '</small>' + loadAll + '</h3>' + filterChips + (filtered.length
      ? filtered.map(ep => episodeRowHTML(ep, show)).join('')
      : emptyLine(episodes.length ? '这个筛选下没有单集。' : (feed ? '该 feed 没有单集。' : '还没有读取单集。'))) + '</div><div class="card card-pad"><h3 class="section-title">节目资料</h3>' +
    '<div class="kv"><span>类型</span><b>' + (show.builtin ? '内置' : '站外') + '</b></div>' +
    '<div class="kv"><span>Feed</span><b>' + (show.feed ? '增强 RSS' : '—') + '</b></div>' +
    (subtitleKvLabel(show) ? '<div class="kv"><span>文字稿</span><b>' + subtitleKvLabel(show) + '</b></div>' : '') +
    '<div class="kv"><span>宿主</span><b>' + esc(show.builtin ? '本站 GitHub Pages' : hostOf(show.feed || '')) + '</b></div>' +
    '<div style="margin-top:14px;display:flex;gap:7px;flex-wrap:wrap">' +
    (show.feed ? '<button class="btn ghost small" data-copy-feed="' + esc(feedUrl) + '">复制 Feed 地址</button>' : '') +
    '</div></div></div>' +
    '<div class="card card-pad" style="margin-top:16px"><h3 class="section-title">这档节目的设置 <small>只影响本节目</small></h3>' +
    '<div class="setting-row"><div><strong>播放速度</strong><p>进入本节目时使用；播放器里改速度只影响本次</p></div><select data-show-speed="' + esc(show.slug) + '">' +
    [0.75, 1, 1.25, 1.5, 1.75, 2].map(v => '<option value="' + v + '"' + (Number(showPref.speed) === v ? ' selected' : '') + '>' + v + '×</option>').join('') + '</select></div>' +
    '<div class="setting-row"><div><strong>自动下载新集</strong><p>只对刷新发现的新单集生效</p></div><button class="switch" data-show-auto="' + esc(show.slug) + '" role="switch" aria-checked="' + String(showPref.autoDownload !== false) + '"></button></div>' +
    '<div class="setting-row"><div><strong>新集通知</strong><p>这档节目有新集时发通知</p></div><button class="switch" data-show-notify="' + esc(show.slug) + '" role="switch" aria-checked="' + String(showPref.notify !== false) + '"></button></div>' +
    '<div class="setting-row"><div><strong>跳过开头</strong><p>从第几秒开始播放，0 表示关闭</p></div><input type="number" min="0" max="600" step="1" data-show-intro="' + esc(show.slug) + '" value="' + (Number(showPref.skipIntro) || 0) + '"></div>' +
    '<div class="setting-row"><div><strong>跳过结尾</strong><p>剩余多少秒时结束或续播，0 表示关闭</p></div><input type="number" min="0" max="600" step="1" data-show-outro="' + esc(show.slug) + '" value="' + (Number(showPref.skipOutro) || 0) + '"></div>' +
    '</div>';
  if (!show.builtin && !feed && !error && show.feed) {
    ensureShowFeed(show).then(() => renderPodcast(key)).catch(err => {
      app.feedErrors = app.feedErrors || new Map();
      app.feedErrors.set(show.slug, err.message);
      renderPodcast(key);
    });
  }
  enhanceClickableRows();
}

function epSlotPayload(show, ep, offlineRec) {
  const payload = {
    showKey: show.slug,
    showName: show.name || '',
    episodeId: ep.id,
    title: ep.title || '',
    duration: Number(ep.duration) || 0,
    video: !!ep.video,
    videoUrl: ep.videoUrl || '',
    hasTranscript: !!ep.transcript?.url,
    localPath: ep.localPath || (offlineRec && offlineRec.path) || '',
    persons: (ep.persons || []).slice(0, 12),
    alternates: (ep.alternates || []).slice(0, 6),
  };
  try { return esc(JSON.stringify(payload)); } catch (err) { return ''; }
}
async function renderEpisode(key, epId) {
  const show = showByKey(key);
  const view = $('episodeView');
  if (!show) { showToast('找不到这档节目，可能已经退订。', 6000); navigate('home'); return; }
  let episodes = episodesOf(show);
  let ep = episodes.find(item => item.id === epId);
  if (!ep && show.feed && !hasFreshFeed(show.slug)) {
    view.innerHTML = '<div class="empty">' + loaderHTML('正在读取单集…') + '</div>';
    try {
      const feed = await ensureShowFeed(show);
      episodes = feed.episodes;
      ep = episodes.find(item => item.id === epId);
    } catch (err) {
      view.innerHTML = emptyLine(err.message, '<button class="btn ghost" data-load-full="' + esc(show.slug) + '">重试</button>');
      return;
    }
  }
  if (!ep) { view.innerHTML = emptyLine('找不到这一集。', '<button class="btn ghost" data-open-podcast="' + esc(show.slug) + '">返回节目</button>'); return; }
  const desc = plainText(ep.description || '');
  const offlineRec = app.offline ? app.offline.get(offlineKeyFor(show, ep)) : null;
  const offlineAction = !offlineRec ? '⤓ 整集下载'
    : (offlineRec.hasTranscript ? '✓ 离线+字幕' : (isJsonTranscript(ep.transcript) ? '＋ 补字幕' : '✓ 仅音频'));
  const moreActions = [
    (moduleOn('study') && subtitleCapability() === 'on' && ep.transcript?.url ? '<button class="btn ghost" data-ai-episode data-key="' + esc(show.slug) + '" data-ep="' + esc(ep.id) + '" title="用 LLM 总结本集，并生成可跳转的主题时间戳">AI 总结</button>' : ''),
    (ep.videoUrl ? '<button class="btn ghost" data-open-video-ep data-key="' + esc(show.slug) + '" data-ep="' + esc(ep.id) + '">▶ 视频</button>' : ''),
    '<button class="btn ghost" data-queue-episode data-key="' + esc(show.slug) + '" data-ep="' + esc(ep.id) + '">＋ 队列</button>',
    '<button class="btn ghost" data-fav-episode data-key="' + esc(show.slug) + '" data-ep="' + esc(ep.id) + '">' +
      (isFavorite(show.slug, ep.id) ? '★ 已收藏' : '☆ 收藏') + '</button>',
    '<button class="btn ghost" data-played-episode data-key="' + esc(show.slug) + '" data-ep="' + esc(ep.id) + '">' +
      (isPlayed(show.slug, ep.id) ? '✓ 已听' : '○ 标记已听') + '</button>',
    '<button class="btn ghost" data-list-episode data-key="' + esc(show.slug) + '" data-ep="' + esc(ep.id) + '">＋ 列表</button>',
    '<button class="btn ghost" data-copy-link data-key="' + esc(show.slug) + '" data-ep="' + esc(ep.id) + '">复制链接</button>',
  ].join('');
  view.innerHTML = '<div class="ep-head"><button class="crumb-link" type="button" data-open-podcast="' + esc(show.slug) + '">← 返回节目</button><span class="ep-head-meta">' + (ep.date ? formatDate(ep.date) : '') +
    (fmtDuration(ep.duration) ? ' · ' + esc(fmtDuration(ep.duration)) : '') + '</span></div>' +
    '<div class="detail-hero ep-hero">' + episodeCover(ep, show, 480) + '<div class="ep-hero-body">' +
    '<div class="eyebrow">EPISODE</div><h1 class="ep-title">' + esc(ep.title || '(无标题)') + '</h1>' +
    '<div class="detail-meta"><span>' + esc(show.name) + '</span>' +
    (subtitleEpisodeLabel(show, ep) ? '<span>' + subtitleEpisodeLabel(show, ep) + '</span>' : '') + '</div>' +
    '<div class="detail-actions">' +
    '<button class="btn primary" data-play-episode data-key="' + esc(show.slug) + '" data-ep="' + esc(ep.id) + '">▶ 播放单集</button>' +
    (host() ? '<button class="btn ghost" data-offline-episode data-key="' + esc(show.slug) + '" data-ep="' + esc(ep.id) + '" title="整集下载会同时保存文字稿">' +
      offlineAction + '</button>' : '') +
    (moreActions ? '<details class="more-menu"><summary class="btn ghost" aria-label="更多操作" title="更多操作">⋯</summary><div class="more-list">' + moreActions + '</div></details>' : '') +
    '<span class="plugin-slot" data-plugin-slot="episode.header.actions" data-slot-payload="' + epSlotPayload(show, ep, offlineRec) + '" data-slot-payload-version="1"></span>' +
    '</div></div></div>' +
    '<div class="plugin-slot" data-plugin-slot="episode.body.before" data-slot-payload="' + epSlotPayload(show, ep, offlineRec) + '" data-slot-payload-version="1"></div>' +
    '<div class="card card-pad" style="margin-top:16px"><h3 class="section-title">简介</h3><div class="smalltext ep-desc">' +
    (paraHTML(desc) || '<p>该 feed 没有提供单集简介。</p>') + '</div></div>';
  enhanceClickableRows();
  applySlotMounts(view);
}


function inboxEpisode(item) {
  const show = showByKey(item.showKey) || { slug: item.showKey, name: item.show || item.showKey, key: item.showKey };
  const ep = episodesOf(show).find(entry => entry.id === item.ep) || {
    id: item.ep, title: item.title, date: item.date, duration: item.duration, img: item.img,
  };
  return { show, ep };
}
function renderInbox() {
  const hint = $('inboxHint');
  if (hint) hint.textContent = app.inbox.length ? app.inbox.length + ' 集待处理 · 新单集先放这里' : '新单集先放这里，决定入队、收藏或标记已听。';
  
  const clearBtn = $('inboxClearBtn');
  if (clearBtn) clearBtn.hidden = !app.inbox.length;
  const inboxBox = $('inboxList');
  motionFlipEnter(inboxBox, '.ep-row', () => {
  inboxBox.innerHTML = app.inbox.length
    ? app.inbox.map(item => {
      const { show, ep } = inboxEpisode(item);
      const target = playTarget(show.slug, ep.id);
      return '<div class="ep-row' + (target.ok ? '' : ' is-stale') + '" data-play-episode data-key="' + esc(show.slug) + '" data-ep="' + esc(ep.id) + '">' +
        episodeCover(ep, show) + '<div class="ep-body"><span class="ep-title">' + esc(item.title || ep.title || '(无标题)') +
        '</span><span class="ep-sub">' + esc(item.show || show.name || '') + (item.date ? ' · ' + formatDate(item.date) : '') +
        (target.ok ? '' : ' · ' + playTargetLabel(target)) +
        '</span></div><div class="ep-actions">' +
        '<button class="mini-btn" data-queue-episode data-key="' + esc(show.slug) + '" data-ep="' + esc(ep.id) + '" title="加入队列">＋</button>' +
        '<button class="mini-btn" data-fav-episode data-key="' + esc(show.slug) + '" data-ep="' + esc(ep.id) + '" title="收藏">' + (isFavorite(show.slug, ep.id) ? '★' : '☆') + '</button>' +
        '<button class="mini-btn" data-inbox-played data-key="' + esc(show.slug) + '" data-ep="' + esc(ep.id) + '" title="标记已听并移出收件箱">✓</button>' +
        '<button class="mini-btn" data-inbox-remove="' + esc(item.key) + '" title="忽略">✕</button></div></div>';
    }).join('')
    : emptyLine('收件箱是空的。开启「订阅自动化」并定时刷新后，新单集会自动进来。', '<button class="btn ghost" data-route="settings">去设置</button>');
  });
  enhanceClickableRows();
}
function renderFavorites() {
  const items = [...app.favorites].map(key => {
    const at = key.indexOf(':');
    return { showKey: key.slice(0, at), epId: key.slice(at + 1) };
  }).filter(item => item.showKey && item.epId);
  const favoriteBox = $('favoriteList');
  motionFlipEnter(favoriteBox, '.ep-row', () => {
  favoriteBox.innerHTML = items.length
    ? items.map(item => {
      const target = playTarget(item.showKey, item.epId);
      const show = target.show || { slug: item.showKey, name: item.showKey, key: item.showKey };
      const ep = episodesOf(show).find(entry => entry.id === item.epId) || { id: item.epId, title: '单集 ' + item.epId.slice(0, 8) };
      return '<div class="ep-row' + (target.ok ? '' : ' is-stale') + '" data-play-episode data-key="' + esc(show.slug) + '" data-ep="' + esc(ep.id) + '">' +
        episodeCover(ep, show) + '<div class="ep-body"><span class="ep-title">' + esc(ep.title || '(无标题)') +
        '</span><span class="ep-sub">' + esc(show.name || '') + (ep.date ? ' · ' + formatDate(ep.date) : '') +
        (target.ok ? '' : ' · ' + playTargetLabel(target)) +
        '</span></div><div class="ep-actions"><button class="mini-btn" data-fav-episode data-key="' + esc(show.slug) +
        '" data-ep="' + esc(ep.id) + '" title="取消收藏">★</button></div></div>';
    }).join('')
    : emptyLine('还没有收藏的单集。在单集页点「☆ 收藏」。');
  });
  enhanceClickableRows();
}
function saveQueue() { writeJSON(QUEUE_KEY, app.queue); }
function addToQueue(show, ep) {
  if (!show || !ep) return;
  if (app.queue.some(item => item.key === show.slug && item.ep === ep.id)) { showToast('已在队列中。'); return; }
  app.queue.push({
    key: show.slug, ep: ep.id, title: ep.title || '', show: show.name || '',
    date: ep.date || '', duration: ep.duration || '', img: ep.img || '', at: Date.now(),
  });
  saveQueue(); showToast('已加入播放队列。'); renderAfterStateChange();
}
function renderQueue() {
  $('queueHint').textContent = app.queue.length ? app.queue.length + ' 集待播' : '按加入顺序依次播放。';
  const queueBox = $('queueList');
  motionFlipEnter(queueBox, '.ep-row', () => {
  queueBox.innerHTML = app.queue.length
    ? app.queue.map((item, index) => {
      const target = playTarget(item.key, item.ep);
      const show = target.show || { slug: item.key, name: item.show, key: item.key };
      return '<div class="ep-row' + (target.ok ? '' : ' is-stale') + '" data-play-episode data-key="' + esc(item.key) + '" data-ep="' + esc(item.ep) + '">' +
        '<span class="ep-dur">' + String(index + 1).padStart(2, '0') + '</span>' +
        episodeCover({ id: item.ep, img: item.img }, show) + '<div class="ep-body"><span class="ep-title">' +
        esc(item.title || '(无标题)') + '</span><span class="ep-sub">' + esc(show.name || item.show || '') +
        (item.date ? ' · ' + formatDate(item.date) : '') + (target.ok ? '' : ' · ' + playTargetLabel(target)) + '</span></div><span class="ep-dur">' +
        esc(fmtDuration(item.duration)) + '</span><button class="mini-btn" data-remove-queue="' + index + '">✕</button></div>';
    }).join('')
    : emptyLine('队列是空的。在播客或单集页点“＋ 队列”。', '<button class="btn ghost" data-route="library">去播客库</button>');
  });
  enhanceClickableRows();
}
function renderHistory() {
  const all = readAllProgress();
  const entries = Object.entries(all).sort((a, b) => (b[1].at || 0) - (a[1].at || 0));
  const finished = entries.filter(([, rec]) => rec.d && rec.t >= rec.d - 30).length;
  $('historyStats').innerHTML = statHTML('收听记录', entries.length, '有播放位置的单集')
    + statHTML('听完', finished, '接近结尾')
    + statHTML('最近一次', entries[0]?.[1]?.at ? new Date(entries[0][1].at).toLocaleDateString('zh-CN') : '—', '');
  const historyBox = $('historyList');
  motionFlipEnter(historyBox, '.ep-row', () => {
  historyBox.innerHTML = entries.length
    ? entries.map(([progressId, rec]) => {
      const key = rec.key || progressId.split(':')[0];
      const epId = progressId.slice(key.length + 1).replace(/^:/, '');
      const target = playTarget(key, epId);
      const show = target.show || { slug: key, name: rec.show || key, key };
      const pct = rec.d ? Math.min(100, Math.round((rec.t / rec.d) * 100)) : 0;
      return '<div class="ep-row' + (target.ok ? '' : ' is-stale') + '" data-resume data-key="' + esc(key) + '" data-ep="' + esc(epId) + '" data-t="' + Number(rec.t || 0) + '">' +
        episodeCover({ id: epId, img: rec.img }, show) + '<div class="ep-body"><span class="ep-title">' +
        esc(rec.title || '(无标题)') + '</span><span class="ep-sub">' + esc(rec.show || show.name || '') + ' · ' +
        fmt(rec.t) + (rec.d ? ' / ' + fmt(rec.d) : '') + (target.ok ? '' : ' · ' + playTargetLabel(target)) + '</span><div class="progress"><i style="width:' + pct + '%"></i></div></div>' +
        '<button class="mini-btn" data-resume data-key="' + esc(key) + '" data-ep="' + esc(epId) + '" data-t="' + Number(rec.t || 0) + '">▶</button></div>';
    }).join('')
    : emptyLine('还没有收听记录。');
  });
  enhanceClickableRows();
}
function renderStats() {
  const all = readAllProgress();
  const records = Object.entries(all).map(([key, rec]) => ({ key, ...rec }));
  const total = records.reduce((sum, rec) => sum + Math.min(Number(rec.t) || 0, Number(rec.d) || Number(rec.t) || 0), 0);
  const finished = records.filter(rec => rec.d && Number(rec.t) >= Number(rec.d) - 30).length;
  const byShow = new Map();
  for (const rec of records) {
    const key = rec.key || rec.show || '未知';
    const name = rec.show || showByKey(key)?.name || key;
    byShow.set(key, { name, seconds: (byShow.get(key)?.seconds || 0) + (Number(rec.t) || 0), count: (byShow.get(key)?.count || 0) + 1 });
  }
  const top = [...byShow.values()].sort((a, b) => b.seconds - a.seconds).slice(0, 6);
  $('statsCards').innerHTML = statHTML('累计收听', (total / 3600).toFixed(1) + ' 小时', '按播放位置估算')
    + statHTML('听过的单集', records.length, '有播放记录')
    + statHTML('听完', finished, '接近结尾');
  $('statsShows').innerHTML = top.length
    ? top.map(item => {
      const max = top[0].seconds || 1;
      return '<div class="stat-bar"><div class="stat-bar-head"><span>' + esc(item.name) + '</span><b>' + fmtHours(item.seconds) + ' · ' + item.count + ' 集</b></div>' +
        '<div class="stat-track"><i style="width:' + Math.max(2, Math.round(item.seconds / max * 100)) + '%"></i></div></div>';
    }).join('')
    : emptyLine('还没有足够的收听记录。');
  const days = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - i);
    const next = new Date(d); next.setDate(next.getDate() + 1);
    const recs = records.filter(rec => Number(rec.at) >= d.getTime() && Number(rec.at) < next.getTime());
    days.push({ label: d.toLocaleDateString('zh-CN', { weekday: 'short' }), seconds: recs.reduce((sum, rec) => sum + (Number(rec.t) || 0), 0), count: recs.length });
  }
  const maxDay = Math.max(1, ...days.map(day => day.seconds));
  $('statsDays').innerHTML = days.map(day =>
    '<div class="stat-bar"><div class="stat-bar-head"><span>' + day.label + '</span><b>' + (day.seconds ? (day.seconds / 60).toFixed(0) + ' 分钟 · ' + day.count + ' 集' : '—') + '</b></div>' +
    (day.seconds ? '<div class="stat-track"><i style="width:' + Math.max(2, Math.round(day.seconds / maxDay * 100)) + '%"></i></div>' : '') + '</div>').join('');
  renderEcho();
}
function renderEcho() {
  const all = readAllProgress();
  const records = Object.entries(all).map(([key, rec]) => ({ key, ...rec }));
  const years = [...new Set(records.map(rec => new Date(Number(rec.at) || 0).getFullYear()).filter(year => year > 1970))];
  const currentYear = new Date().getFullYear();
  if (!years.includes(currentYear)) years.push(currentYear);
  years.sort((a, b) => b - a);
  const select = $('echoYear');
  const wanted = Number(select?.value) || Number(app.echoYear) || years[0];
  if (select) select.innerHTML = years.map(year => '<option value="' + year + '"' + (year === wanted ? ' selected' : '') + '>' + year + ' 年</option>').join('');
  app.echoYear = wanted;
  const items = records.filter(rec => new Date(Number(rec.at) || 0).getFullYear() === wanted);
  const total = items.reduce((sum, rec) => sum + Math.min(Number(rec.t) || 0, Number(rec.d) || Number(rec.t) || 0), 0);
  const finished = items.filter(rec => rec.d && Number(rec.t) >= Number(rec.d) - 30).length;
  const shows = new Map();
  const months = Array.from({ length: 12 }, () => 0);
  items.forEach(rec => {
    const key = rec.key || rec.show || '未知';
    const name = rec.show || showByKey(key)?.name || key;
    shows.set(key, { name, seconds: (shows.get(key)?.seconds || 0) + (Number(rec.t) || 0), count: (shows.get(key)?.count || 0) + 1 });
    const month = new Date(Number(rec.at) || 0).getMonth();
    if (month >= 0 && month < 12) months[month] += Number(rec.t) || 0;
  });
  const top = [...shows.values()].sort((a, b) => b.seconds - a.seconds);
  const busiest = months.indexOf(Math.max(...months));
  $('echoCards').innerHTML = statHTML('这一年听了', fmtHours(total), items.length + ' 集有记录')
    + statHTML('听完', finished, '接近结尾')
    + statHTML('最忙月份', total ? (busiest + 1) + ' 月' : '—', total ? fmtHours(months[busiest]) : '');
  const maxMonth = Math.max(1, ...months);
  $('echoBody').innerHTML = items.length
    ? '<div class="section-title">年度最常听 <small>按累计播放位置</small></div>' +
      top.slice(0, 5).map((item, index) => '<div class="stat-bar"><div class="stat-bar-head"><span>' + (index + 1) + '. ' +
        esc(item.name) + '</span><b>' + fmtHours(item.seconds) + ' · ' + item.count + ' 集</b></div>' +
        '<div class="stat-track"><i style="width:' + Math.max(2, Math.round(item.seconds / (top[0].seconds || 1) * 100)) + '%"></i></div></div>').join('') +
      '<div class="section-title" style="margin-top:22px">每月收听 <small>按最后播放时间归属</small></div>' +
      months.map((seconds, index) => '<div class="stat-bar"><div class="stat-bar-head"><span>' + (index + 1) + ' 月</span><b>' +
        (seconds ? fmtHours(seconds) : '—') + '</b></div>' + (seconds ? '<div class="stat-track"><i style="width:' +
        Math.max(2, Math.round(seconds / maxMonth * 100)) + '%"></i></div>' : '') + '</div>').join('')
    : emptyLine('这一年还没有收听记录。');
}
function renderBookmarks() {
  const bookmarkBox = $('bookmarkList');
  motionFlipEnter(bookmarkBox, '.ep-row', () => {
  bookmarkBox.innerHTML = app.bookmarks.length
    ? app.bookmarks.map(item => '<div class="ep-row" data-resume data-key="' + esc(item.key) + '" data-ep="' +
      esc(item.ep) + '" data-t="' + Number(item.t || 0) + '"><span class="ep-dur">' + fmt(item.t) + '</span>' +
      '<div class="ep-body"><span class="ep-title">“' + esc(item.en || '') + '”</span><span class="ep-sub">' +
      esc(item.show || '') + ' · ' + esc(item.title || '') + (item.zh ? ' · ' + esc(item.zh) : '') +
        (playTarget(item.key, item.ep).ok ? '' : ' · ' + playTargetLabel(playTarget(item.key, item.ep))) +
      '</span></div><button class="mini-btn" data-del-bookmark="' + esc(item.id) + '">✕</button></div>').join('')
    : emptyLine('还没有书签。播放时点 ☆ 收藏当前句。');
  });
  enhanceClickableRows();
}
function renderNotes() {
  const select = $('noteShow');
  if (select && select.dataset.filled !== String(app.subs.length)) {
    select.innerHTML = '<option value="">不关联节目</option>' + app.subs.map(sub => {
      const show = showByKey(sub.key);
      return '<option value="' + esc(sub.key) + '">' + esc(show?.name || sub.name || sub.key) + '</option>';
    }).join('');
    select.dataset.filled = String(app.subs.length);
  }
  $('noteCount').textContent = app.notes.length + ' 条';
  const notesBox = $('notesList');
  motionFlip(notesBox, '.note-item', () => {
  notesBox.innerHTML = app.notes.length
    ? app.notes.map(item => '<div class="note-item" data-motion-key="' + esc(item.id) + '"><strong>' + esc(item.title) + '</strong><p>' + esc(item.body) +
      '</p><small>' + esc(item.show || '') + ' · ' + new Date(item.at).toLocaleString('zh-CN') +
      '</small><div style="margin-top:6px"><button class="mini-btn" data-del-note="' + esc(item.id) + '">✕</button></div></div>').join('')
    : emptyLine('还没有笔记。');
  });
  enhanceClickableRows();
}




/* 收听模式的图标用内联 SVG，不再用 ◱ ◖ ■ ⟲ ⌁ 这些字符：
   它们在不同系统字库里落到的字形完全不一样（■ 会变成实心方块像「停止」，⌁ 像闪电）。 */
const listenIcon = path => '<svg viewBox="0 0 24 24" aria-hidden="true">' + path + '</svg>';
const ICON_DOC_READ = listenIcon('<rect x="3.5" y="4" width="17" height="16" rx="2.5"/><path d="M7 8.6h10M7 12h6"/><rect x="6.5" y="15.4" width="11" height="2.2" rx="1.1" fill="currentColor" stroke="none"/>');
const ICON_DRIVE = listenIcon('<circle cx="12" cy="12" r="7.6"/><path d="M10.4 9.4 15.2 12l-4.8 2.6z" fill="currentColor" stroke="none"/>');
const ICON_STOP_END = listenIcon('<path d="M4 12h10"/><rect x="16.4" y="7.4" width="3.8" height="9.2" rx="1.2" fill="currentColor" stroke="none"/>');
const ICON_LOOP = listenIcon('<path d="M5.2 12a6.8 6.8 0 0 1 11.4-5"/><path d="M16.6 3.6v3.6h-3.6"/><path d="M18.8 12a6.8 6.8 0 0 1-11.4 5"/><path d="M7.4 20.4V16.8h3.6"/>');
const ICON_RADIO = listenIcon('<circle cx="12" cy="10" r="2.1"/><path d="M12 12.1V20"/><path d="M8.8 7a4.6 4.6 0 0 1 6.4 0"/><path d="M6.2 4.4a8.4 8.4 0 0 1 11.6 0"/>');
const LISTEN_APPEARANCE = {
  default: { name: '默认界面', icon: ICON_DOC_READ, desc: '正文与底栏都在，适合边听边读。', note: '日常使用' },
  car: { name: '简洁驾驶', icon: ICON_DRIVE, desc: '隐藏正文，放大核心播放按钮。', note: '驾驶或走路时用' },
};
const LISTEN_CONTINUE = {
  single: { name: '播完即停', icon: ICON_STOP_END, desc: '这一集播完就停下，不自动往下走。', note: '适合精听一集' },
  continuous: { name: '连续播放', icon: ICON_LOOP, desc: '播完接着放队列里的下一集。', note: '适合长时间收听' },
  radio: { name: '节目电台', icon: ICON_RADIO, desc: '围绕当前节目连续往下播。', note: '适合连听一档节目' },
};
function renderListenGroup(id, map, active, attr) {
  const grid = $(id);
  if (!grid) return;
  grid.innerHTML = Object.entries(map).map(([key, mode]) => {
    const on = active === key;
    return '<button class="listen-card ' + (on ? 'selected' : '') + '" data-' + attr + '="' + key + '" role="radio" aria-checked="' + on + '">' +
      '<span class="listen-ico">' + mode.icon + '</span><strong>' + mode.name + '</strong><small>' + mode.desc +
      '</small><em>' + mode.note + '</em></button>';
  }).join('');
}
function renderListening() {
  renderListenGroup('listenAppearance', LISTEN_APPEARANCE, app.appearance, 'appearance');
  renderListenGroup('listenContinue', LISTEN_CONTINUE, app.cont, 'continue');
  syncAutoNextSwitch();
  document.querySelectorAll('[data-sleep]').forEach(button => {
    const value = button.dataset.sleep;
    
    
    const remainMin = app.sleepUntil ? (app.sleepUntil - Date.now()) / 60000 : -1;
    const on = value === 'end' ? app.sleepEnd
      : value === 'off' ? (!app.sleepUntil && !app.sleepEnd)
      : (remainMin > 0 && Math.abs(remainMin - Number(value)) <= 1);
    button.classList.toggle('active', !!on);
  });
  const status = $('sleepStatus');
  if (status) {
    if (app.sleepEnd) status.textContent = '本集结束后自动暂停';
    else if (app.sleepUntil) status.textContent = '将在 ' + new Date(app.sleepUntil).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) + ' 暂停';
    else status.textContent = '未设置睡眠定时';
  }
  renderPlaylists();
  renderOfflineList();
}
function renderAutoSettings() {
  const auto = app.auto;
  const refresh = $('autoRefresh'); if (refresh) refresh.value = String(Number(auto.refreshHours) || 0);
  const count = $('autoCount'); if (count) count.value = String(Number(auto.downloadCount) || 1);
  const cap = $('autoCap'); if (cap) cap.value = String(Number(auto.capMB) || 0);
  const switches = [['autoDownload', !!auto.autoDownload], ['autoDeletePlayed', !!auto.deletePlayed],
    ['autoDeleteQueue', !!auto.deleteNotInQueue], ['autoKeepFav', !!auto.keepFavorites], ['autoNotify', !!auto.notify]];
  switches.forEach(([id, on]) => { const el = $(id); if (el) el.setAttribute('aria-checked', String(on)); });
  const status = $('autoStatus');
  if (status) {
    status.textContent = auto.lastRefreshAt
      ? '上次刷新：' + new Date(Number(auto.lastRefreshAt)).toLocaleString('zh-CN', { hour12: false }) +
        ' · 收件箱 ' + inboxCount() + ' 集'
      : '尚未刷新 · 收件箱 ' + inboxCount() + ' 集';
  }
}
function renderSettings() {
  document.querySelectorAll('[data-module]').forEach(btn => btn.setAttribute('aria-checked', String(moduleOn(btn.dataset.module))));
  syncStudySettings();
  const themes = $('themeGrid');
  if (themes) {
    themes.innerHTML = Object.entries(THEME_NAMES).map(([id, name]) =>
      '<button class="theme-card swatch" data-theme="' + id + '" role="radio" aria-checked="false"><span class="sw"></span>' +
      esc(name) + '</button>').join('');
  }
  if ($('ctCss')) syncCustomThemeEditor();
  if ($('pluginList')) refreshPluginSettings();
  const subList = $('settingsSubs');
  if (subList) {
    subList.innerHTML = app.subs.map(sub => {
      const show = showByKey(sub.key);
      return '<div class="ep-row"><div class="ep-body"><span class="ep-title">' + esc(show?.name || sub.name || sub.key) +
        '</span><span class="ep-sub">' + esc(show?.feed ? absoluteFeed(show.feed) : '仅保存链接') + '</span></div>' +
        '<span class="pill ' + (sub.builtin ? '' : 'dim') + '">' + (sub.builtin ? '内置' : '站外') + '</span>' +
        '<button class="mini-btn" data-remove-sub="' + esc(sub.key) + '" title="移除">✕</button></div>';
    }).join('') || emptyLine('还没有订阅。');
  }
  const speed = $('setSpeed'); if (speed) speed.value = String(prefs.speed || 1);
  if (typeof syncRateSeg === 'function') syncRateSeg();
  if (typeof syncDockBadge === 'function') syncDockBadge();
  if (typeof syncDockSleep === 'function') syncDockSleep();
  const auto = $('setAutoNext'); if (auto) auto.setAttribute('aria-checked', String(app.cont !== 'single'));
  const remember = $('setRemember'); if (remember) remember.setAttribute('aria-checked', String(prefs.remember !== false));
  const lang = $('setLang'); if (lang) lang.value = reader.lang;
  const lead = $('setLiveLead'); if (lead) syncLiveLeadSelect();
  const mse = $('setLiveMse'); if (mse) mse.setAttribute('aria-checked', String(!!prefs.liveMse));
  const qo = $('setQueueOrder'); if (qo) qo.value = prefs.queueOrder || 'sequential';
  const vc = $('setVolumeCap'); if (vc) vc.value = String(Number(prefs.volumeCap) || 1);
  const sa = $('setSkipAds'); if (sa) sa.setAttribute('aria-checked', String(!!prefs.skipAds));
  const sl = $('setSkipLevel'); if (sl) sl.value = String(Math.max(1, Math.min(3, Number(prefs.skipLevel) || 2)));
  [['setSkipSilence', 'skipSilence'], ['setLoudness', 'loudness'], ['setSkipChapterAds', 'skipChapterAds']].forEach(([id, key]) => {
    const el = $(id); if (el) el.setAttribute('aria-checked', String(!!prefs[key]));
  });
  const fields = [['setScale', reader.scale, 'setScaleOut', reader.scale + '%'], ['setLh', reader.lh, 'setLhOut', Number(reader.lh).toFixed(2)],
    ['setWidth', reader.width, 'setWidthOut', reader.width + ' px'], ['setGap', reader.gap, 'setGapOut', reader.gap + ' px'],
    ['setPending', reader.pending, 'setPendingOut', reader.pending + '%']];
  fields.forEach(([id, value, outId, label]) => { const input = $(id); if (input) input.value = value; const out = $(outId); if (out) out.textContent = label; });
  const proxy = $('corsProxy'); if (proxy) proxy.value = localStorage.getItem('myt-cors-proxy') || '';
  // 「内置节目 15 个」这行已从关于页移除：它数的是清单条数，而发现页数的是带 feed 的
  // 可播节目（14），两个数并排放着怎么都对不上，干脆只留发现页一处口径。
  renderAutoSettings();
  syncThemeSwatches();
  if (typeof syncTranslateSettings === 'function') syncTranslateSettings();
  // 设置页每次渲染完通知一次：17-mobile-nav 借这个时机补分组标题、锚点条与底栏槽位控件。
  document.dispatchEvent(new CustomEvent('myt:settings'));
}


const TR_KEY = 'myt-translate';
const TR_DEFAULTS = { on: false, engine: 'mymemory', target: 'zh-CN', endpoint: '', key: '', region: '', model: '' };
let TR = (() => {
  try {
    const saved = JSON.parse(localStorage.getItem(TR_KEY) || 'null');
    if (saved && typeof saved === 'object') return Object.assign({}, TR_DEFAULTS, saved);
  } catch (e) {}
  return Object.assign({}, TR_DEFAULTS);
})();
const TR_CACHE = new Map();
let trLastErrorAt = 0;
function trNative() { return !!(tauriHost() && tauriHost().core); }
function trReady() {
  if (!TR.on || !trNative()) return false;
  if (TR.engine === 'google' || TR.engine === 'mymemory') return true;
  return !!String(TR.key || '').trim();
}
function trSave() { try { localStorage.setItem(TR_KEY, JSON.stringify(TR)); } catch (e) {} }
function trStatus(text, bad) {
  const el = $('trStatus');
  if (!el) return;
  el.textContent = text || '';
  el.style.color = bad ? '#c96363' : '';
}
function trConfig() {
  return { engine: TR.engine, target: TR.target, endpoint: TR.endpoint || '', key: TR.key || '', region: TR.region || '', model: TR.model || '' };
}
async function trBatch(texts) {
  const host = tauriHost();
  if (!host || !host.core) throw new Error('自动翻译只在桌面版可用');
  const out = await host.core.invoke('tr_translate', { req: { config: trConfig(), texts } });
  if (!Array.isArray(out) || out.length !== texts.length) throw new Error('翻译返回条数不对');
  return out;
}
async function trText(text) {
  const value = String(text || '').trim();
  if (!value) return '';
  if (TR_CACHE.has(value)) return TR_CACHE.get(value);
  const [out] = await trBatch([value]);
  if (out) TR_CACHE.set(value, out);
  return out || '';
}
function trNoteError(err) {
  const msg = err && err.message ? err.message : String(err);
  trStatus('翻译失败：' + msg, true);
  if (Date.now() - trLastErrorAt > 30000) {
    trLastErrorAt = Date.now();
    showToast('自动翻译失败：' + msg, 7000);
  }
}

function trPrimeCues(ci) {
  if (!trReady() || ci < 0) return;
  const want = [];
  for (let i = ci; i < Math.min(state.cues.length, ci + 3); i++) {
    const cue = state.cues[i];
    if (!cue || !cue.text || cue.zh || cue.trPending || cue.quiet || isBracket(cue.text)) continue;
    cue.trPending = true;
    want.push(cue);
  }
  if (!want.length) return;
  trBatch(want.map(cue => cue.text)).then(out => {
    want.forEach((cue, i) => {
      cue.trPending = false;
      if (out[i]) {
        cue.zh = out[i];
        TR_CACHE.set(cue.text, out[i]);
      }
      const idx = state.cues.indexOf(cue);
      const node = idx >= 0 ? state.nodes[idx] : null;
      if (node && cue.zh && reader.lang === 'both' && !node.el.querySelector('.zh')) {
        const z = document.createElement('span');
        z.className = 'zh'; z.lang = 'zh-CN'; z.textContent = cue.zh;
        node.el.append(z);
      }
    });
    syncMiniCaption();
  }).catch(err => {
    want.forEach(cue => { cue.trPending = false; });
    trNoteError(err);
  });
}
function syncTranslateSettings() {
  const on = $('trOn'); if (on) on.setAttribute('aria-checked', String(!!TR.on));
  const engine = $('trEngine'); if (engine) engine.value = TR.engine;
  const target = $('trTarget'); if (target) target.value = TR.target;
  const endpoint = $('trEndpoint'); if (endpoint) endpoint.value = TR.endpoint || '';
  const key = $('trKey'); if (key) key.value = TR.key || '';
  const region = $('trRegion'); if (region) region.value = TR.region || '';
  const model = $('trModel'); if (model) model.value = TR.model || '';
  const builtin = TR.engine === 'google' || TR.engine === 'mymemory';
  const rowEndpoint = $('trRowEndpoint'); if (rowEndpoint) rowEndpoint.hidden = builtin;
  const rowKey = $('trRowKey'); if (rowKey) rowKey.hidden = builtin;
  const rowRegion = $('trRowRegion'); if (rowRegion) rowRegion.hidden = TR.engine !== 'microsoft';
  const rowModel = $('trRowModel'); if (rowModel) rowModel.hidden = TR.engine !== 'openai';
  if (!trNative()) trStatus('自动翻译需要在桌面版使用（网页版受跨域限制）', false);
  else if (!TR.on) trStatus('未开启', false);
  else if (!trReady()) trStatus('还缺 API Key', true);
}
export { CATEGORY_LABELS, LISTEN_APPEARANCE, LISTEN_CONTINUE, TR, TR_CACHE, TR_DEFAULTS, TR_KEY, addToQueue, applyRoute, categoryLabel, coverageHTML, currentVideoEp, enhanceClickableRows, episodeRowHTML, filterCatalogShows, fmtHours, idxSearch, importLocalFolder, inboxEpisode, openPlayerRoute, podCardHTML, primaryCategory, renderAutoSettings, renderBookmarks, renderDiscover, renderEcho, renderEpisode, renderFavorites, renderHistory, renderHome, renderInbox, renderLibrary, renderListenGroup, renderListening, renderLocal, renderNotes, renderPage, renderPodcast, renderQueue, renderSearch, renderSettings, renderStats, renderVideo, saveQueue, searchIndex, searchTab, setSearchTab, showCategories, showCategoryText, showLanguageLabel, syncDiscoverControls, syncTranslateSettings, trBatch, trConfig, trLastErrorAt, trNative, trNoteError, trPrimeCues, trReady, trSave, trStatus, trText, transcriptCoverage, updateDocumentTitle };
registerLayer('07-routes-pages', { CATEGORY_LABELS, LISTEN_APPEARANCE, LISTEN_CONTINUE, TR, TR_CACHE, TR_DEFAULTS, TR_KEY, addToQueue, applyRoute, categoryLabel, coverageHTML, currentVideoEp, enhanceClickableRows, episodeRowHTML, filterCatalogShows, fmtHours, idxSearch, importLocalFolder, inboxEpisode, openPlayerRoute, podCardHTML, primaryCategory, renderAutoSettings, renderBookmarks, renderDiscover, renderEcho, renderEpisode, renderFavorites, renderHistory, renderHome, renderInbox, renderLibrary, renderListenGroup, renderListening, renderLocal, renderNotes, renderPage, renderPodcast, renderQueue, renderSearch, renderSettings, renderStats, renderVideo, saveQueue, searchIndex, searchTab, setSearchTab, showCategories, showCategoryText, showLanguageLabel, syncDiscoverControls, syncTranslateSettings, trBatch, trConfig, trLastErrorAt, trNative, trNoteError, trPrimeCues, trReady, trSave, trStatus, trText, transcriptCoverage, updateDocumentTitle });

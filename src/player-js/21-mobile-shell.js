// 手机外壳（2026-12 重构）：一级页大标题、二级页返回栏、我的页计数。
//
// 为什么单开一层：顶栏/底栏原来只是「桌面顶栏 + 四个槽位」，一级页和详情页长得一样，
// 手机上分不出「我在浏览」还是「我在某一集里」。现在按页面层级切两种壳：
//   一级页（首页/播客/电台/发现/我的）顶栏整条不显示，页面自己出大标题；
//   二级页（详情/设置/队列…）顶栏变成「返回 + 页面名」，标题就是来路。
// 只改手机：桌面一行不动，靠 html[data-ui="mobile"] 和 data-mt-layout 两个开关。

import { $, audio, state } from './00-runtime.js';
import { readJSON, writeJSON } from './15-store.js';
import { app, navigate, readAllProgress, episodesOf, playTarget, notifyPlayTargetFailure, showByKey, seekBy, isPlayed, isSubscribed, catalogLatest, offlineEntries, downloadInfo, fmtBytes, fmtDuration, applyRate, toggleFavorite, isFavorite, downloadEpisode, copyPlain, routeHash, NOTE_KEY } from './05-transport-transcript-nav.js';
import { esc, fmt, showToast, applyCustomTheme } from './01-theme-reader-shell.js';
import { reader as mtReaderPrefs, applyReader as mtApplyReader, rebuildCues as mtRebuildCues, paint as mtPaintTranscript } from './01-theme-reader-shell.js';
import { lazyFn, layerObject, layerValue, registerLayer } from './00-layers.js';
import { mtCoverIn, mtCoverOut, mtRouteApplied, mtTakePlayerOrigin } from './22-mobile-motion.js';

const THEME_NAMES = layerObject('05-transport-transcript-nav', 'THEME_NAMES');

const coverHTML = lazyFn('06-catalog-feeds-search', 'coverHTML');
const showCategoryText = lazyFn('07-routes-pages', 'showCategoryText');
const categoryLabel = lazyFn('07-routes-pages', 'categoryLabel');
const currentVideoEp = lazyFn('07-routes-pages', 'currentVideoEp');

const PRIMARY = ['home', 'library', 'radio', 'discover', 'me'];
/* 原型首页日期是「12月5日 周六」（短格式），不是「星期六」 */
const WEEKDAY = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

const openMoreSheet = lazyFn('17-mobile-nav', 'openMoreSheet');

function isMobile() {
  return document.documentElement.dataset.ui === 'mobile';
}

// 路由 hash 的片段是 encodeURIComponent 过的（slug 里可能有 %、/、中文）。
// 直接 split 拿到的是编码态，`99%-invisible` 这类 slug 会查不到节目，页面只剩空壳。
function mtHashArgs() {
  const raw = String(location.hash || '').replace(/^#\/?/, '').split('?')[0];
  return raw.split('/').filter(Boolean).map(part => {
    try { return decodeURIComponent(part); } catch (err) { return part; }
  });
}

function greeting(hour) {
  if (hour < 5) return '夜深了';
  if (hour < 11) return '早安';
  if (hour < 14) return '午安';
  if (hour < 19) return '下午好';
  return '晚上好';
}

function putCount(id, value) {
  const el = $(id);
  if (el) el.textContent = String(Math.max(0, Number(value) || 0));
}

const mtIcon = name => '<svg viewBox="0 0 24 24" aria-hidden="true"><use href="#' + name + '"/></svg>';
const mtIb = (attr, icon, label) =>
  '<button class="mt-ib" type="button" ' + attr + ' aria-label="' + label + '" title="' + label + '">' + mtIcon(icon) + '</button>';

/* 一级页大标题（原型 topBig）：52px 行（左页面名、右动作）+ 28px 标题 + 13px 副标题。
   一级页共用这一块，二级页走 navbar 形态（返回键 + 标题）。 */
/* 目录简介来自 feed 原文，带 <p>/<a> 这类标签和 &amp; 这类实体；直接 esc 会把标签
   当正文印出来（发现页「本站目录」实测是 `<p>A programming podcast hoste`）。 */
function mtPlainText(text) {
  return String(text || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&[a-zA-Z#0-9]+;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function paintHomeHead(page) {
  const pageName = page || (String(location.hash || '').replace(/^#\/?/, '').split('/')[0] || 'home');
  const barTitle = $('mtHomeBarTitle');
  const date = $('mtHomeDate');
  const title = $('mtHomeGreet');
  const actions = $('mtHomeActions');
  const now = new Date();
  const today = (now.getMonth() + 1) + '月' + now.getDate() + '日 ' + WEEKDAY[now.getDay()];

  const HEADS = {
    home: { title: '首页', sub: today },
    library: { title: '播客', sub: app.subs.length + ' 个订阅' },
    radio: { title: '电台', sub: (app.stations?.length || 0) + ' 个台' },
    discover: { title: '发现', sub: '全网播客与本站精选' },
    /* 原型「我的」副标题是「6 个订阅 · 7 集已听」——两个数都取真实库：
       订阅数走 app.subs，已听数走 progress（和历史页同一口径，不读 app.played）。 */
    me: {
      title: '我的',
      /* 「已听」必须和「历史」页同一口径（readAllProgress 的记录条数）：
         读 app.progress 时那是个内存缓存，冷启动还没水合，副标题会写「0 集已听」
         而历史页有 4 条——用户只会以为数据丢了。 */
      sub: (app.subs?.length || 0) + ' 个订阅 · ' + Object.keys(readAllProgress() || {}).length + ' 集已听',
    },
  };
  const head = HEADS[pageName] || HEADS.home;
  /* 海报墙主题：首页大标题直接叫「海报墙」，副标题是日期 + 订阅数
     （主题的首页就是一面墙，写「首页」等于把主题的身份藏起来）。 */
  if (mtPosterOn() && pageName === 'home') {
    head.title = '海报墙';
    head.sub = today + ' · ' + (app.subs?.length || 0) + ' 个订阅';
  }
  /* 电台墙照原型 radioScreen 的 `sub: ''`：顶栏只有「电台 + 分类 chip」两行。
     台数/收藏数做第三行会把分段条压到 y≈134（参考图 y=92）。
     走 head.sub 清空而不是页面里自己藏节点——paintHomeHead 每次都会重写这一行。 */
  if (pageName === 'radio' && ctOnWall('radio')) head.sub = '';
  // 封面墙态照原型：首页这面墙的标题也叫「播客」，副标题是「N 个新单集 · M 个节目有更新」。
  const wallMode = ctOnWall(pageName);
  const fresh = (app.inbox && app.inbox.length) || 0;
  const freshShows = new Set((app.inbox || []).map(item => item.showKey)).size;
  if (wallMode && (pageName === 'home' || pageName === 'library')) {
    head.title = '播客';
    const wallSeg = document.documentElement.dataset.ctSeg;
    head.sub = wallSeg === 'new' && fresh
      /* 原型 newOn 的副标题：「只看有更新的 N 个节目 · M 集未听」（app.js 用的是「未听」） */
      ? '只看有更新的 ' + freshShows + ' 个节目 · ' + fresh + ' 集未听'
      : fresh
        ? fresh + ' 个新单集 · ' + freshShows + ' 个节目有更新'
        : (app.subs?.length || 0) + ' 个订阅';
  }
  const headEl = $('mtHomeHead');
  /* 顶栏玻璃只在「真的有墙」时挂：原型覆盖层（`overHdr`）仅限首页的节目段与电台页，
     单集 / 主播是同一顶栏下的普通列表——顶栏不浮、不加玻璃，列表从它下面正常开始。
     以前无差别写 data-ct-wall，切到单集后玻璃还压在空底色上，行列表又从 y=0 开始。 */
  const segNow = document.documentElement.dataset.ctSeg || 'shows';
  const headList = (pageName === 'home' || pageName === 'library') && mtWallIsListSeg(segNow);
  if (headEl) {
    /* 海报墙报头：这个标记是手机层唯一的选择器入口（`#mtHomeHead` 在 page-home
       之外，没法用 :has 从墙反查；主题切走 / 换页要立刻摘掉）。 */
    if (mtPosterOn() && pageName === 'home') {
      headEl.dataset.mtPoster = '1';
      headEl.dataset.mtPosterTight = (($('shellMain')?.scrollTop) || 0) > 48 ? '1' : '0';
    } else {
      delete headEl.dataset.mtPoster;
      delete headEl.dataset.mtPosterTight;
    }
    /* 玻璃只给真的有墙的三页（首页 / 播客 / 电台）。我的 / 发现 也是「一级页」，
       但 ctOnWall() 判的是全局视图档，等于给没有墙的页也挂上玻璃——顶栏会被主题
       那条 [data-ct-wall] 规则改成透明 + relative，滚动时标题压在内容上糊成一片。 */
    const wallPage = pageName === 'home' || pageName === 'library' || pageName === 'radio';
    if (wallMode && !headList && wallPage) headEl.dataset.ctWall = '1';
    else delete headEl.dataset.ctWall;
  }
  /* 列表段照原型 shell 的分层：`.hdr` 静态、`.body` 自己滚。
     顶栏不动，只有行列表在它下面滚动；墙态不挂（墙整屏、不吃滚动容器）。 */
  ['page-home', 'page-library'].forEach(id => {
    const el = $(id);
    if (!el) return;
    if (id === 'page-' + pageName && headList) el.dataset.ctList = '1';
    else delete el.dataset.ctList;
  });
  const segNode = $('mtWallSeg');
  if (segNode) segNode.hidden = !(wallMode && (pageName === 'home' || pageName === 'library'));
  if (barTitle) barTitle.textContent = head.title;
  if (title) title.textContent = head.title;
  if (date) {
    /* 墙态也有副标题：原型「15 个新单集 · 7 个节目有更新」就压在「播客」下面。
       只有电台墙这种没有统计口径的页面才整行收掉。 */
    date.textContent = head.sub || '';
    date.parentElement.hidden = !head.sub;
  }

  if (actions) {
    if (pageName === 'home') {
      const fresh = (app.inbox && app.inbox.length) || 0;
      /* 墙态右上角照原型是「我的 + 设置」两枚圆钮；「新 N」不是顶栏按钮，
         它是分段条里的第一格。非墙态保留搜索入口。 */
      actions.innerHTML = wallMode
        ? mtIb('data-route="me"', 'i-user', '我的') + mtIb('data-route="settings"', 'i-settings', '设置')
        : (fresh ? '<button type="button" class="mp-newchip" data-route="inbox">新 ' + (fresh > 99 ? '99+' : fresh) + '</button>' : '') +
          mtIb('data-route="search"', 'i-search', '搜索');
    } else if (pageName === 'library') {
      const view = ctView();
      // 墙态的按钮是「网格视图」（点了进网格）；网格/列表两态互切，回墙只走长按左圆钮菜单。
      const next = view === 'wall' ? 'grid' : (view === 'grid' ? 'list' : 'grid');
      const label = next === 'list' ? '列表视图' : (view !== 'wall' ? '网格视图' : '网格视图');
      actions.innerHTML = view === 'wall'
        ? mtIb('data-route="me"', 'i-user', '我的') + mtIb('data-route="settings"', 'i-settings', '设置')
        : mtIb('data-libview="' + next + '"', next === 'list' ? 'i-list' : 'i-grid', label) +
          mtIb('data-mtadd="1"', 'i-plus', '添加播客');
    } else if (pageName === 'radio') {
      // 墙态照原型：我的 + 设置（「添加电台」在墙里没有位置，挂在长按菜单/浮层）。
      actions.innerHTML = ctOnWall('radio')
        ? mtIb('data-route="me"', 'i-user', '我的') + mtIb('data-route="settings"', 'i-settings', '设置')
        : mtIb('data-route="search"', 'i-search', '搜索') + mtIb('data-mtadd="1"', 'i-plus', '添加电台');
    } else if (pageName === 'me') {
      actions.innerHTML = mtIb('data-route="settings"', 'i-settings', '设置');
    } else if (pageName === 'discover') {
      /* 原型发现页顶栏右上是搜索圆钮（下面还有一条搜索框）；缺了它这一屏右上角是空的。 */
      actions.innerHTML = mtIb('data-route="search"', 'i-search', '搜索');
    } else {
      actions.innerHTML = '';
    }
  }
}

/* 骨架可以由主题整块换掉（a/b/c 变体与主题自带骨架），返回键不一定还在。
   缺了就按需造一颗，插进顶栏左侧；这样「二级页能回去」不依赖任何主题。 */
function ensureBackButton() {
  const has = $('mtBack');
  if (has) return has;
  const crumb = document.querySelector('.topbar .crumb') || document.querySelector('.topbar');
  if (!crumb) return null;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'mt-back';
  btn.id = 'mtBack';
  btn.setAttribute('aria-label', '返回');
  btn.title = '返回';
  btn.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><use href="#i-back"/></svg>';
  crumb.insertBefore(btn, crumb.firstChild);
  return btn;
}

/* ---------- 首页内容（1:1 对齐原型 home()） ----------
   原型结构：继续收听横滑 hero → 今日新单集 rows → 接下来播放 qcard 横滑
   → 本周收听 week → 为你推荐 rec 横滑。分区间距/字号全部照 screens.css 抄。 */

/* 推荐位「换一批」的游标：点一次往后挪 5 个，到末尾绕回。 */
let homeRecOffset = 0;
/* 播客库视图状态（原型 S.libView / S.libChip） */
let libView = 'grid';
let libChip = 'all';
/* cover-tint 主题把形态扩成 wall / grid / list 并落盘；普通主题仍是 grid / list。
   23 层通过 registerLayer 暴露 libViewOf，拿不到就回落到本层默认。 */
function ctView() {
  /* 三形态只属于封面染色主题包：别的主题哪怕本地存储里留着 wall，也必须照旧 grid/list，
     否则「墙」这个形态会漏进所有主题（门禁里播客库 chip 直接消失就是这个原因）。 */
  if (document.documentElement.dataset.themePack !== 'ct-pack-cover-tint') return libView;
  const flagged = document.documentElement.dataset.mtLibView;
  if (['wall', 'grid', 'list'].includes(flagged)) return flagged;
  try {
    const fn = layerValue('23-cover-tint', 'libViewOf');
    if (typeof fn === 'function') {
      const v = fn();
      if (['wall', 'grid', 'list'].includes(v)) return v;
    }
  } catch (err) {}
  return libView;
}
/* 这一屏在主题里是不是「墙面形态」：播客库看三形态，电台在这个主题下恒为墙。 */
function ctOn() {
  return document.documentElement.dataset.themePack === 'ct-pack-cover-tint';
}
function ctOnWall(pageName) {
  if (!ctOn()) return false;
  if (pageName === 'home') return ctView() === 'wall';
  if (pageName === 'library') return ctView() === 'wall';
  return pageName === 'radio';
}
/* 列表页分段：历史（全部/今天/本周）、收藏（全部/节目/单集）、收件箱（全部/未听/有文字稿） */
let histChip = 'all';
let favChip = 'all';
let inboxChip = 'all';
let libQuery = '';

const MP_CHEV = '<svg class="mp-ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M9.2 5.6 14.8 12 9.2 18.4"/></svg>';
const MP_PLAY = '<svg class="mp-ic play" viewBox="0 0 24 24" aria-hidden="true"><path d="M8.4 5.8v12.4L19.2 12z"/></svg>';
const MP_PAUSE = '<svg class="mp-ic play" viewBox="0 0 24 24" aria-hidden="true"><path d="M8.2 5.6h2.8v12.8H8.2zM13 5.6h2.8v12.8H13z"/></svg>';
const MP_REFRESH = '<svg class="mp-ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5.4a6.6 6.6 0 1 0 6.2 8.6"/><path d="M12.4 2.6v3.4h-3.4"/></svg>';
/* 原型 ic('sort')：两列六点的拖拽把手 */
const MP_SORT = '<svg class="mp-ic" viewBox="0 0 16 24" aria-hidden="true">' +
  '<rect x="3" y="7" width="10" height="1.6" rx="0.8"/><rect x="3" y="11.2" width="10" height="1.6" rx="0.8"/>' +
  '<rect x="3" y="15.4" width="10" height="1.6" rx="0.8"/></svg>';

/* 目录 / RSS 里的时长两种形状：数字秒，或 `01:03:29` / `63:29` 这样的时间串。
   Number('01:03:29') 是 NaN，直接算会让整条时长消失（真机单集页只剩「节目 · 日期」）。 */
function mtSeconds(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return 0;
  if (raw.includes(':')) {
    const parts = raw.split(':').map(Number);
    if (parts.some(n => !Number.isFinite(n))) return 0;
    return parts.reduce((acc, n) => acc * 60 + n, 0);
  }
  const n = Number(raw);
  return Number.isFinite(n) ? n : 0;
}
/* 原型首页斜杠行右缘是 fmt() 的「分钟:秒」（`54:00`，超过一小时就是 `63:29`，
   不进位成 1:03:29）；节目页行内和队列行才用中文分钟。两者共用 mtSeconds。 */
function mpClock(value) {
  const n = Math.round(mtSeconds(value));
  if (!n) return '';
  const s = n % 60;
  const m = Math.floor(n / 60);
  return m + ':' + String(s).padStart(2, '0');
}
/* 原型 durText：分钟、小时两级。不足一分钟的短视频单集不能用
   `Math.round(20 / 60)` 算成「0 分钟」，直接报秒。 */
/* 章节时间：原型的写法是 `0:00 / 12:05 / 1:03:20`（分钟不补零，和 `00:00` 区分）。
   宿主通用的 fmt() 给的是 `00:00`，这里按原型单独格式化，别改全局。 */
function mpChapTime(sec) {
  const n = Math.max(0, Math.round(Number(sec) || 0));
  const h = Math.floor(n / 3600);
  const m = Math.floor((n % 3600) / 60);
  const s = n % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : String(m)) + ':' + String(s).padStart(2, '0');
}

function mpDur(sec) {
  const n = mtSeconds(sec);
  if (!n) return '';
  if (n < 60) return n + ' 秒';
  const m = Math.round(n / 60);
  if (m <= 90) return m + ' 分钟';
  const h = Math.floor(m / 60);
  const r = m % 60;
  return h + ' 小时' + (r ? ' ' + r + ' 分' : '');
}

/* 原型 ep.ago：今天/昨天/N 天前/N 个月前，粗粒度就够。 */
function mpAgo(dateStr) {
  const at = Date.parse(dateStr || '');
  if (!at) return '';
  const diff = Date.now() - at;
  if (diff < 0) return '刚刚';
  const h = diff / 3600000;
  if (h < 1) return '刚刚';
  if (h < 24) return Math.round(h) + ' 小时前';
  const d = Math.floor(h / 24);
  if (d === 1) return '昨天';
  if (d < 30) return d + ' 天前';
  return Math.round(d / 30) + ' 个月前';
}

/* 节目页卡片的日期粒度比单集页粗：原型写「2 小时前 / 上周 / 2 周前 / 3 周前」，
   不是「22 天前」。单集页仍用 mpAgo（它要精确到天）。 */
function mpAgoWeek(dateStr) {
  const at = Date.parse(dateStr || '');
  if (!at) return '';
  const diff = Date.now() - at;
  if (diff < 0) return '刚刚';
  const h = diff / 3600000;
  if (h < 1) return '刚刚';
  if (h < 24) return Math.round(h) + ' 小时前';
  const d = Math.floor(h / 24);
  if (d === 1) return '昨天';
  if (d < 7) return d + ' 天前';
  if (d < 14) return '上周';
  if (d < 30) return Math.round(d / 7) + ' 周前';
  return Math.round(d / 30) + ' 个月前';
}

/* 斜杠行（原型 .mp-row）：副标题「节目 · 多久前」，右缘是时长文字。
   原来是右缘一颗圆形 ▶，点行本身进单集页、点 ▶ 才起播——原型没有这颗键（行右缘就是时长）。 */
function mpRow(item) {
  const show = item.show || { slug: item.key, name: item.show || item.key, key: item.key };
  const key = item.key || show.slug;
  const epId = item.ep || item.id || '';
  const meta = [
    esc(show.name || item.show || ''),
    esc(mpAgo(item.date)),
  ].filter(Boolean).join('<i class="mp-dot"></i>');
  return '<div class="mp-row" data-open-episode data-key="' + esc(key) + '" data-ep="' + esc(epId) + '">' +
    coverHTML(show, 'mp-art', 96) +
    '<div class="mp-row-main"><span class="mp-row-t">' + esc(item.title || '(无标题)') + '</span>' +
    '<span class="mp-row-s">' + meta + '</span></div>' +
    '<span class="mp-rowsep">' + esc(mpClock(item.duration)) + '</span></div>';
}

/* ---------- 海报墙主题（folia-poster）的手机首页 ----------
   为什么单开一段：这档主题自带的手机层（themes/folia-poster-mobile.css）原来只改
   `#homeRecommended` / `.dock` / `.detail-hero` 这些桌面选择器。手机上 `#homeRecommended`
   实测 375×0（桌面首页整块被宿主藏掉）、`.dock` / `.detail-hero` 也不是手机壳的节点，
   整份 cssMobile 一条都不命中——手机上只剩「通用 mp-* 首页 + 深色令牌」，跟桌面那面
   海报墙毫无关系。这里给它画一版真的手机海报墙：
   继续收听 hero + 2 列出血瓦片墙（每 7 格一张宽幅、编号、渐变压字、未读角标、
   正在播放描边），数据仍取 app.builtinShows（和桌面同源、同顺序）。
   主题判定只认 dataset.theme —— 手机上 data-theme-pack 只有 mobileOnly 包才会写，
   folia-poster 是 rail 包（见 13-theme.js 的 setTheme）。 */
function mtPosterOn() {
  const el = document.documentElement;
  return el.dataset.theme === 'ct-pack-folia-poster' && el.dataset.ui === 'mobile';
}
function mtPosterReduced() {
  const mq = typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  return !!mq || document.documentElement.classList.contains('m-off');
}

/* 海报墙的动效状态（模块级，跨重画保留）：
   - 进场错峰只在本次页面加载首次画出 /home 时播一次；路由返回 / custom-home /
     theme-change 重画都不重播；
   - reveal 记录已经出现过的节目 slug，重画后不再从 opacity:0 重新浮现；
   - observer / rAF 在重画时先断旧再挂新，不在旧节点上留尾巴。 */
let posterEnterPlayed = false;
let posterParallaxRaf = 0;
let posterRevealIO = null;
const posterRevealed = new Set();

function mtPosterTeardownReveal() {
  if (!posterRevealIO) return;
  try { posterRevealIO.disconnect(); } catch (err) {}
  posterRevealIO = null;
}

/* 首次进场：hero 220ms 淡入上移 6px；同屏瓦片按行 min(row,5)*36ms 错峰，总时长 ≤ 420ms。
   只改 transform / opacity；减弱动效直接到终态。 */
function mtPosterEnter(host) {
  const root = host && host.querySelector('.mp-pt');
  if (!root) return;
  const shell = $('shellMain');
  const sr = shell ? shell.getBoundingClientRect() : null;
  const tiles = [...root.querySelectorAll('.mp-pt-tile')];
  const rowTops = [];
  const play = !posterEnterPlayed && !mtPosterReduced();
  tiles.forEach(tile => {
    const r = tile.getBoundingClientRect();
    let row = rowTops.findIndex(v => Math.abs(v - r.top) <= 2);
    if (row < 0) { rowTops.push(r.top); row = rowTops.length - 1; }
    const inView = !sr || (r.bottom > sr.top && r.top < sr.bottom);
    if (!inView) return;
    const slug = tile.dataset.openPodcast || '';
    if (slug) posterRevealed.add(slug);
    if (play) tile.style.setProperty('--mt-enter-delay', (Math.min(row, 5) * 36) + 'ms');
  });
  posterEnterPlayed = true;
  if (!play) return;
  const hero = root.querySelector('.mp-pt-hero');
  if (hero) hero.style.setProperty('--mt-enter-delay', '0ms');
  root.classList.add('is-entering');
  setTimeout(() => root.classList.remove('is-entering'), 460);
}

/* 壁内 scroll reveal：观察窗口外的瓦片，进入 #shellMain 视口后 220ms 到位，
   同批 30ms 错峰；已经出现过 / 已显示的不再重放。 */
function mtPosterReveal(host) {
  mtPosterTeardownReveal();
  const shell = $('shellMain');
  if (!shell || !mtPosterOn() || mtPosterReduced()) return;
  if (typeof IntersectionObserver !== 'function') return;
  const sr = shell.getBoundingClientRect();
  const pending = [...host.querySelectorAll('.mp-pt-tile')].filter(tile => {
    const slug = tile.dataset.openPodcast || '';
    if (slug && posterRevealed.has(slug)) return false;
    const r = tile.getBoundingClientRect();
    return !(r.bottom > sr.top && r.top < sr.bottom);
  });
  if (!pending.length) return;
  pending.forEach(tile => tile.classList.add('mp-pt-reveal'));
  const io = new IntersectionObserver(entries => {
    const hit = entries.filter(e => e.isIntersecting).map(e => e.target);
    if (!hit.length) return;
    hit.sort((a, b) => {
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      return ra.top - rb.top || ra.left - rb.left;
    });
    hit.forEach((tile, i) => {
      tile.style.setProperty('--mt-reveal-delay', (Math.min(i, 8) * 30) + 'ms');
      tile.classList.add('is-revealed');
      const slug = tile.dataset.openPodcast || '';
      if (slug) posterRevealed.add(slug);
      try { io.unobserve(tile); } catch (err) {}
    });
  }, { root: shell, threshold: 0.01, rootMargin: '0px 0px -2% 0px' });
  posterRevealIO = io;
  pending.forEach(tile => io.observe(tile));
}

/* hero 模糊底视差：随 #shellMain.scrollTop 位移 0.35 倍 + scale 1→1.06，
   只在 hero 可见且未减弱动效时写 transform。 */
function mtPosterParallax() {
  const host = $('mtHomeBody');
  const bg = host && host.querySelector('.mp-pt-hero-bg');
  if (!bg) return;
  if (!mtPosterOn() || !host.dataset.mtPoster || mtPosterReduced()) {
    bg.style.removeProperty('transform');
    return;
  }
  const shell = $('shellMain');
  const hero = host.querySelector('.mp-pt-hero');
  if (!shell || !hero) return;
  const sr = shell.getBoundingClientRect();
  const hr = hero.getBoundingClientRect();
  if (hr.bottom <= sr.top || hr.top >= sr.bottom) return;
  const s = Math.max(0, Number(shell.scrollTop) || 0);
  if (s <= 0.5) { bg.style.removeProperty('transform'); return; }
  const h = Math.max(1, hr.height);
  const y = Math.min(s, h) * 0.35;
  const p = Math.min(1, s / h);
  bg.style.transform = 'translate3d(0,' + y.toFixed(2) + 'px,0) scale(' + (1 + p * 0.06).toFixed(3) + ')';
}
function mtPosterParallaxSoon() {
  if (posterParallaxRaf || typeof requestAnimationFrame !== 'function') return;
  posterParallaxRaf = requestAnimationFrame(() => {
    posterParallaxRaf = 0;
    mtPosterParallax();
  });
}

/* 本周收听：最近 7 天（今天在右）、按进度换算收听秒数、连续天数。
   首页通用分区和海报墙都读这一份，别再各算一遍（两处口径一旦不同，
   同一屏的「本周 1 小时」和「连续 3 天」会互相打脸）。 */
function mtWeekStats(progress) {
  const records = Object.entries(progress || {}).map(([, rec]) => rec);
  const week = [];
  let maxDay = 1, weekTotal = 0;
  for (let i = 6; i >= 0; i--) {
    const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - i);
    const next = new Date(d); next.setDate(next.getDate() + 1);
    const sec = records
      .filter(rec => Number(rec.at) >= d.getTime() && Number(rec.at) < next.getTime())
      .reduce((sum, rec) => sum + Math.min(Number(rec.t) || 0, Number(rec.d) || Number(rec.t) || 0), 0);
    week.push({ sec, label: ['日', '一', '二', '三', '四', '五', '六'][d.getDay()], on: i === 0 });
    maxDay = Math.max(maxDay, sec);
    weekTotal += sec;
  }
  // 连续收听：从今天（或昨天）往前数连续有记录的天数
  let streak = 0;
  for (let i = 0; i < 60; i++) {
    const day = week.length && i < 7 ? week[week.length - 1 - i] : null;
    let sec = 0;
    if (day) sec = day.sec;
    else {
      const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - i);
      const next = new Date(d); next.setDate(next.getDate() + 1);
      sec = records.filter(rec => Number(rec.at) >= d.getTime() && Number(rec.at) < next.getTime()).length;
    }
    if (!sec) { if (i === 0) continue; break; }
    streak += 1;
  }
  return { week, maxDay, weekTotal, streak };
}

/* 正在播的那一档：手机上瓦片墙要给它描边 + 「正在播放」。暂停时不算
   （桌面的 syncPlayingTiles 同一条口径：只在真的出声时标记）。 */
function mtPosterNowKey() {
  if (!audio || audio.paused) return '';
  return String(state.show?.slug || state.show?.key || '');
}

function mtPosterMarkPlaying() {
  const host = $('mtHomeBody');
  if (!host || !host.dataset.mtPoster) return;
  const key = mtPosterNowKey();
  host.querySelectorAll('.mp-pt-tile').forEach(tile => {
    tile.classList.toggle('is-playing', !!key && tile.dataset.openPodcast === key);
  });
}

/* 第三方封面加载失败（离线 / CDN 挂了）时，瓦片不能只剩「渐变 + 水印首字母」——
   截图里那种像图没加载出来的空洞，用户会以为墙坏了。把这一格当场切成书封式：
   隐藏坏图、露出类别小字 + 18px 台名；图片若后来加载成功再切回标签。
   失败时机由 04 层 `coverOnError` 在「小图 + 原图都失败」时回调（`__mtCoverGiveUp`），
   不能只监听 error：04 放弃时会把 img 从 DOM 摘掉，摘掉后 closest() 就找不到瓦片了。 */
/* 坏图那一格切成书封式（或图片恢复后切回标签）。有封面瓦片的 meta 本来就只是类别，
   退成书封后类别已经写在上方小字里，下面再写一遍就成了「历史 / 名字 / 历史」——
   同一格重复两行；两边文字相同才藏 meta，带「N 集」或具体更新时间的照留。 */
function mtPosterSetFallback(tile, on) {
  if (!tile) return;
  if (!on) {
    delete tile.dataset.mtArtFallback;
    delete tile.dataset.mtMetaDup;
    tile.classList.remove('is-fallback');
    return;
  }
  tile.dataset.mtArtFallback = '1';
  tile.classList.add('is-fallback');
  const cat = tile.querySelector('.mp-pt-cat');
  const meta = tile.querySelector('.mp-pt-meta');
  if (cat && meta && cat.textContent.trim() === meta.textContent.trim()) tile.dataset.mtMetaDup = '1';
  else delete tile.dataset.mtMetaDup;
}

function mtPosterWatchCovers(host) {
  if (!host || host.__mtCoverWatch) return;
  host.__mtCoverWatch = true;
  const tileOf = img => {
    if (!img || img.tagName !== 'IMG' || !img.closest) return null;
    return img.closest('.mp-pt-art') ? img.closest('.mp-pt-tile') : null;
  };
  host.addEventListener('load', e => {
    const img = e.target;
    if (img && img.tagName === 'IMG' && img.closest
      && img.closest('.mp-pt-art, .mp-pt-hero-art')) img.classList.add('is-loaded');
    const tile = tileOf(img);
    if (!tile || !tile.dataset.mtArtFallback) return;
    mtPosterSetFallback(tile, false);
  }, true);
  if (typeof window !== 'undefined' && !window.__mtCoverGiveUp) {
    window.__mtCoverGiveUp = img => {
      const tile = tileOf(img);
      if (!tile) return false;
      mtPosterSetFallback(tile, true);
      return true; /* 宿主接手了：保留 img（CSS 藏掉），别让 04 摘掉 */
    };
  }
}

/* 更新时间只有「新鲜」才值得当信息：14 天以内写得具体（昨天更新 / 3 天前更新），
   更老的每格都写「1 个月前更新」——实测 8 格重复同一句，占满下半截还没信息量。 */
function mtPosterRecent(dateStr) {
  const at = Date.parse(dateStr || '');
  if (!at) return '';
  const diff = Date.now() - at;
  if (diff < 0 || diff >= 14 * 86400000) return '';
  const ago = mpAgo(dateStr);
  return ago === '刚刚' ? '刚刚更新' : ago + '更新';
}

function mtPosterTileHTML(show, i, progByShow) {
  const unread = mtUnread(show);
  const latest = catalogLatest(show)[0] || episodesOf(show)[0] || null;
  /* 封面来自第三方 CDN，绝大多数播客封面本身印着大号台名；我们的压字再做一遍
     15px/800 紧字距的「标题」，就会和封面上的字打架（实测 8/10 张撞车）。
     所以：有封面 → caption 是「界面标签」（13px/700 + 一条细线分隔，只补充封面给不了
     的信息：新鲜度 / 类别）；没有封面 → caption 才当海报标题用（19px/800 + 类别签 + accent 细线）。 */
  const hasArt = !!show.artwork;
  const cat = showCategoryText(show, 1) || '内置节目';
  const prog = (progByShow || {})[show.slug] || null;
  /* 宽幅只放在「行首」能容纳它的位置：两列网格里一张 span 2 落到第二格会顶到下一行，
     左边留出一块空黑（实测第 3 张后右半屏是空的）。按「2 张小卡 + 1 张宽幅 + 3 行小卡」
     的节奏排（i = 2, 9, 16…），14 档时正好两张宽幅、无空洞。 */
  const wide = i % 7 === 2;
  const latestAt = Date.parse(latest && latest.date || '') || 0;
  /* 24h 内更新的节目最多给前两格挂 NEW（只作提示，不改变排序本身）。 */
  const now = Date.now();
  const fresh24 = i < 2 && latestAt > 0 && now >= latestAt && now - latestAt < 86400000;
  /* 已听完：该档最新一集已经听完（app.played 或进度 t≥d-30，与 isPlayed 同一口径）。
     与「部分收听」的底边 2px 进度线是两个状态，不要混。 */
  const done = !!(latest && latest.id && isPlayed(show.slug, latest.id));
  const recent = mtPosterRecent(latest && latest.date);
  /* 未读已经在右上角角标里（也写进 aria-label），meta 不再重复「N 集未读」；
     时间太老的也不硬写「1 个月前更新」，退到类别 / 集数，让每一格的副标题有区分度。 */
  const eps = episodesOf(show).length;
  const meta = recent || (hasArt ? cat : (eps ? eps + ' 集' : cat));
  const aria = ['打开播客 ' + (show.name || show.slug)];
  if (unread) aria.push(unread + ' 集未读');
  if (prog) aria.push('已听 ' + prog.pct + '%');
  if (done) aria.push('最新一集已听完');
  if (fresh24) aria.push('24 小时内有更新');
  return '<button type="button" class="mp-pt-tile' + (wide ? ' is-wide' : '') +
    (hasArt ? '' : ' is-fallback') +
    (done ? ' is-done' : '') +
    (show.slug === mtPosterNowKey() ? ' is-playing' : '') +
    '" data-open-podcast="' + esc(show.slug) + '"' +
    (latest && latest.date ? ' data-latest="' + esc(latest.date) + '"' : '') +
    ' aria-label="' + esc(aria.join('，')) + '">' +
    coverHTML(show, 'mp-pt-art', wide ? 720 : 400) +
    '<span class="mp-pt-no" aria-hidden="true">' + String(i + 1).padStart(2, '0') + '</span>' +
    (unread ? '<span class="mp-pt-badge" aria-hidden="true">' + (unread > 99 ? '99+' : unread) + '</span>' : '') +
    '<span class="mp-pt-txt"><span class="mp-pt-live"><i aria-hidden="true"></i>正在播放</span>' +
    (fresh24 ? '<span class="mp-pt-new" aria-hidden="true">NEW</span>' : '') +
    '<span class="mp-pt-cat" aria-hidden="true">' + esc(cat) + '</span>' +
    '<span class="mp-pt-name">' + esc(show.name || show.slug) + '</span>' +
    '<span class="mp-pt-meta">' + esc(meta) + '</span>' +
    (done ? '<span class="mp-pt-done" aria-hidden="true">已听完</span>' : '') +
    '</span>' +
    (prog ? '<span class="mp-pt-prog" aria-hidden="true"><i style="width:' + prog.pct + '%"></i></span>' : '') +
    '</button>';
}

function mtPosterHeroHTML(item) {
  const rec = item.rec || {};
  const t = Number(rec.t) || 0;
  const d = Number(rec.d) || 0;
  const pct = d ? Math.min(100, Math.round((t / d) * 100)) : 0;
  const left = d ? Math.max(1, Math.round((d - t) / 60)) : 0;
  const showName = item.show?.name || rec.show || '';
  return '<div class="mp-pt-hero" data-resume data-key="' + esc(item.key) + '" data-ep="' + esc(item.epId) + '" data-t="' + Math.round(t) + '">' +
    '<div class="mp-pt-hero-bg">' + coverHTML(item.show, 'mp-pt-hero-blur', 96) + '</div>' +
    '<div class="mp-pt-hero-row">' + coverHTML(item.show, 'mp-pt-hero-art', 256) +
      '<div class="mp-pt-hero-txt">' +
        '<span class="mp-pt-kicker">继续收听' + (left ? ' · 剩 ' + left + ' 分钟' : '') + '</span>' +
        '<strong>' + esc(rec.title || '继续收听') + '</strong>' +
        '<span class="mp-pt-hero-sub">' +
          esc([showName, mpChapTime(t) + ' / ' + (d ? mpChapTime(d) : '—')].filter(Boolean).join(' · ')) +
        '</span>' +
      '</div>' +
    '</div>' +
    '<div class="mp-pt-hero-foot"><span class="mp-pt-bar"><i style="width:' + pct + '%"></i></span>' +
      '<button type="button" class="mp-pt-play" data-play-episode data-key="' + esc(item.key) +
        '" data-ep="' + esc(item.epId) + '" aria-label="继续播放">' + MP_PLAY + '</button>' +
    '</div></div>';
}

function mtPosterFootHTML(stats) {
  const mins = Math.round(stats.weekTotal / 60);
  const weekText = mins >= 60
    ? Math.floor(mins / 60) + ' 小时' + (mins % 60 ? ' ' + (mins % 60) + ' 分' : '')
    : mins + ' 分钟';
  const inbox = (app.inbox || []).length;
  /* 本周 0 分钟不写「—」：20px 的破折号像一个报错占位，直接写「0 分钟」。 */
  const cells = [stats.weekTotal
    ? ['stats', weekText, '本周收听']
    : ['stats', '0 分钟', '本周还没收听']];
  if (stats.streak > 1) cells.push(['stats', stats.streak + ' 天', '连续收听']);
  if (inbox) cells.push(['inbox', String(inbox), '条未听新单集']);
  return '<div class="mp-pt-foot">' + cells.map(cell =>
    '<button type="button" class="mp-pt-stat" data-route="' + cell[0] + '">' +
      '<strong>' + esc(cell[1]) + '</strong><span>' + cell[2] + '</span></button>').join('') +
  '</div>';
}

/* 每个节目最近一条「听到一半」的进度（<100%，>0）：瓦片底边的 2px 进度线用。
   已听完的不标，免得满墙都是满格条。 */
function mtPosterProgressByShow(progress) {
  const out = {};
  for (const [pid, rec] of Object.entries(progress || {})) {
    if (!rec) continue;
    const key = rec.key || String(pid).split(':')[0];
    const t = Number(rec.t) || 0;
    const d = Number(rec.d) || 0;
    if (!key || !d || t <= 0 || t >= d) continue;
    const at = Number(rec.at) || 0;
    if (out[key] && out[key].at >= at) continue;
    out[key] = { pct: Math.min(100, Math.max(1, Math.round(t / d * 100))), at };
  }
  return out;
}

function mtPosterLatestAt(show) {
  const latest = catalogLatest(show)[0] || episodesOf(show)[0] || null;
  return Date.parse(latest && latest.date || '') || 0;
}

function paintPosterHome(host, ctx) {
  /* 编号 01…N 按「最近更新」排：原来按 slug 字母序，编号读起来像名次却毫无语义。
     最近更新的排最前，编号与信息量同时成立；同一天更新再按 slug 兜底稳定。 */
  const catalog = (app.builtinShows || [])
    .filter(show => show.feed)
    .slice()
    .sort((a, b) => mtPosterLatestAt(b) - mtPosterLatestAt(a)
      || String(a.slug).localeCompare(String(b.slug)));
  const stats = mtWeekStats(ctx.progress || {});
  const progByShow = mtPosterProgressByShow(ctx.progress || {});
  /* 零订阅首屏：不给一面空墙 / 三步卡，改给精选墙预览（最新几档可点进去试听），
     底下仍是真实出口（添加订阅 / 导入本地 / 去发现页）——只在这档海报墙主题生效。 */
  const preview = !(app.subs || []).length && !ctx.continuing.length;
  host.dataset.mtPoster = '1';
  /* 目录取不到（首跑离线 / shows.json 拉失败）时不能只画一块黑：给一句说明 + 出口。
     14 档节目是静态目录，正常不会空；但空墙比空态更像坏了。 */
  const grid = catalog.length
    ? '<div class="mp-pt-grid">' +
      (preview ? catalog.slice(0, 5) : catalog).map((show, i) => mtPosterTileHTML(show, i, progByShow)).join('') +
      '</div>'
    : '<p class="mp-pt-empty">节目目录还没加载出来。' +
      '<button type="button" class="mp-pt-link" data-route="discover">去发现页添加订阅</button></p>';
  const previewHead = preview
    ? '<div class="mp-pt-preview-head">' +
        '<span class="mp-pt-kicker">还没有订阅 · 先逛一圈</span>' +
        '<h2>' + (catalog.length ? catalog.length + ' 档带双语文字稿的英文播客' : '带双语文字稿的英文播客') + '</h2>' +
        '<p>点任意封面进节目页，试听一集再决定订阅；也可以粘贴 RSS 或导入本地音频。</p>' +
        '<div class="mp-pt-preview-acts">' +
          '<button type="button" class="mp-pt-link" data-mt-onboard="rss">添加订阅</button>' +
          '<button type="button" class="mp-pt-link" data-mt-onboard="local">导入本地音频</button>' +
          '<button type="button" class="mp-pt-link" data-route="discover">去发现页</button>' +
        '</div>' +
      '</div>'
    : '';
  host.innerHTML = '<div class="mp-pt">' +
    (preview ? previewHead : (ctx.continuing.length ? mtPosterHeroHTML(ctx.continuing[0]) : '')) +
    grid +
    (preview
      ? (catalog.length ? '<p class="mp-pt-note">订阅后这里变成你的海报墙：继续收听 hero + 两列出血封面 + 本周收听。</p>' : '')
      : mtPosterFootHTML(stats)) +
    (!preview && catalog.length ? '<p class="mp-pt-note">' + catalog.length + ' 档英文播客 · 每集都有逐词对齐的中英文字幕</p>' : '') +
    '</div>';
  /* 懒加载失败不会触发任何整页错误：绑定一次捕获监听，把坏图那格切成书封式；
     已经缓存成失败（complete && naturalWidth === 0）的也要补一刀。加载成功的
     封面立即挂 .is-loaded 淡入（缓存命中直接到终态，不重复闪）。 */
  mtPosterWatchCovers(host);
  host.querySelectorAll('.mp-pt-art img, .mp-pt-hero-art img').forEach(img => {
    if (!img.complete) return;
    if (img.complete && !img.naturalWidth) {
      const tile = img.closest('.mp-pt-tile');
      if (tile) mtPosterSetFallback(tile, true);
    } else {
      img.classList.add('is-loaded');
    }
  });
  if (mtPosterOn()) {
    mtPosterEnter(host);
    mtPosterReveal(host);
    mtPosterParallaxSoon();
  }
  mtPosterMarkPlaying();
}

/* 底栏首页角标 = 收件箱未读数（原型 nav 上的 .dot.num） */
function mtNavHomeBadge() {
  const badge = $('navHomeBadge');
  if (!badge) return;
  const n = (app.inbox || []).length;
  badge.hidden = n <= 0;
  badge.textContent = n > 99 ? '99+' : String(n);
}

function paintHomeMobile() {
  if (!isMobile()) return;
  // 主题首页注入晚于本函数首跑（13 的 boot 在 07 路由之后）：它写完 customHomeMount
  // 会发 myt:custom-home，这里重画一次，「主题接管首页」的判断才会生效。
  if (!paintHomeMobile.__ctBound) {
    paintHomeMobile.__ctBound = true;
    document.addEventListener('myt:custom-home', () => {
      if (isMobile() && mtHashArgs()[0] === 'home') paintHomeMobile();
    });
    // 海报墙的「正在播放」描边跟着音频走：起播/暂停不用整页重画，
    // 只翻瓦片上的 class（音频状态变化不会触发 07 的 renderHome）。
    const mark = () => { if (isMobile() && mtPosterOn()) mtPosterMarkPlaying(); };
    ['play', 'pause', 'ended'].forEach(name => audio.addEventListener(name, mark));
    // 报告头/墙面跟着换主题当场重画：主题浮层里点一个包不会重新路由（setTheme 只换 dataset +
    // 注入 CSS），下面这两个标记和标题就停在旧主题上——用户看到「皮肤换了，标题还写着海报墙」。
    document.addEventListener('myt:theme-change', () => {
      if (!isMobile() || mtHashArgs()[0] !== 'home') return;
      paintHomeMobile();
      paintHomeHead('home');
    });
    /* 海报墙的报头是 sticky 的（宿主第 53 节），整块大标题会一直占掉 149px。
       滚过 48px 就把大标题收起来，只留「新 N + 搜索 + 小标题」这一条（≈84px），
       墙多出 65px 的浏览面积；回到顶部再展开。别的页面不挂这个标记，行为不变。 */
    const shell = $('shellMain');
    if (shell) shell.addEventListener('scroll', () => {
      if (!isMobile() || !mtPosterOn()) return;
      mtPosterParallaxSoon();
      const head = $('mtHomeHead');
      if (!head || !head.dataset.mtPoster) return;
      const tight = shell.scrollTop > 48 ? '1' : '0';
      if (head.dataset.mtPosterTight !== tight) head.dataset.mtPosterTight = tight;
    }, { passive: true });
  }
  const page = $('page-home');
  if (!page) return;
  // 主题自带首页（customHomeMount 有内容）时不接管，避免和主题打架。
  const custom = $('customHomeMount');
  const themed = !!custom && !custom.hidden && custom.childElementCount > 0;
  page.classList.toggle('mt-themed-home', themed);
  let host = $('mtHomeBody');
  if (themed) { if (host) host.hidden = true; return; }
  if (!host) {
    host = document.createElement('div');
    host.id = 'mtHomeBody';
    host.className = 'mt-home-body';
    page.appendChild(host);
  }
  host.hidden = false;
  // 主题切走时别把海报墙的标记留在宿主上（CSS 全部挂在 [data-mt-poster] 下）
  delete host.dataset.mtPoster;

  /* 原型里封面墙就是首页，没有另一套「今日新单集 / 本周收听」的首页。
     墙态下把首页直接交给墙，下面的旧首页分区整块不再画；网格/列表两档仍是旧首页。 */
  if (ctOn() && ctView() === 'wall') { paintHomeWall(host); scheduleCoverTone(); return; }

  const progress = readAllProgress() || {};
  const continuing = Object.entries(progress).map(([progressId, rec]) => {
    const key = rec.key || progressId.split(':')[0];
    const epId = progressId.slice(key.length + 1).replace(/^:/, '');
    const target = playTarget(key, epId);
    if (!target.ok) return null;
    return { key, epId, rec, show: target.show };
  }).filter(Boolean)
    .filter(item => Number(item.rec.t) > 5 && (!item.rec.d || Number(item.rec.t) < Number(item.rec.d) - 30))
    .sort((a, b) => (Number(b.rec.at) || 0) - (Number(a.rec.at) || 0))
    .slice(0, 8);

  const subs = app.subs.map(s => showByKey(s.key)).filter(Boolean);
  const recent = [];
  for (const show of subs) for (const ep of episodesOf(show).slice(0, 3)) recent.push({ show, ep });
  recent.sort((a, b) => (Date.parse(b.ep.date) || 0) - (Date.parse(a.ep.date) || 0));

  const queue = (app.queue || []).slice(0, 12);

  // 海报墙主题：整页交给墙（继续收听 hero + 出血瓦片墙 + 本周/未读脚注）。
  // 放在首次启动引导之前：零订阅时墙自己画「精选墙预览 + 真实添加/导入出口」，
  // 不让通用三步卡把这档主题的首屏整个换走（别的主题仍是三步卡）。
  if (mtPosterOn()) {
    paintPosterHome(host, { progress, continuing });
    mtNavHomeBadge();
    return;
  }

  // 首次启动（一个订阅都没有）：照原型「开始使用」那张卡——先逛封面墙 / 添加订阅 / 导入本地音频，
  // 底部一句「本地优先：不登录也能用，数据都在本机」。
  if (!subs.length && !continuing.length) {
    host.innerHTML =
      '<section class="mp-sec first"><div class="mp-onboard">' +
        '<h2>你的播客还没有内容</h2><p>三步就能开始读播客。</p>' +
        '<div class="mp-steps">' +
          '<button type="button" class="mp-step" data-mt-onboard="wall"><span class="mp-step-n">1</span>' +
            '<span class="mp-step-t"><b>先逛封面墙</b><small>14 个带双语文字稿的节目</small></span>' + MP_CHEV + '</button>' +
          '<button type="button" class="mp-step" data-mt-onboard="rss"><span class="mp-step-n">2</span>' +
            '<span class="mp-step-t"><b>添加订阅</b><small>RSS 地址、OPML 或站内精选</small></span>' + MP_CHEV + '</button>' +
          '<button type="button" class="mp-step" data-mt-onboard="local"><span class="mp-step-n">3</span>' +
            '<span class="mp-step-t"><b>导入本地音频</b><small>mp3 / m4a / wav，不上传</small></span>' + MP_CHEV + '</button>' +
        '</div>' +
        '<p class="mp-onboard-note">本地优先：不登录也能用，数据都在本机。</p></div></section>' +
      '<section class="mp-sec"><div class="mp-head"><h2>为什么是「读」播客</h2></div>' +
        '<div class="mp-note">每集都有逐词对齐的中英文字稿：点句子跳播、长按单词查词、在「笔记」页记下没懂的地方。手机上逐字稿不做文本选中（长按留给查词），笔记统一走「笔记」页「+」。</div></section>';
    return;
  }

  // 本周收听：最近 7 天（今天在右），按进度换算收听秒数
  const { week, maxDay, weekTotal, streak } = mtWeekStats(progress);

  const recPool = (app.builtinShows || []).filter(show => show.feed && !app.subs.some(s => s.key === show.slug));
  const recs = recPool.length
    ? Array.from({ length: Math.min(5, recPool.length) }, (_, i) => recPool[(homeRecOffset + i) % recPool.length])
    : [];

  const secHead = (title, more) =>
    '<div class="mp-head"><h2>' + title + '</h2>' + (more || '') + '</div>';
  const moreLink = (label, route, icon) =>
    '<button type="button" class="mp-more" data-route="' + route + '">' + label + (icon || MP_CHEV) + '</button>';

  let html = '';

  // 1) 继续收听
  html += '<section class="mp-sec first">' + secHead('继续收听', moreLink('全部', 'history')) +
    (continuing.length
      ? '<div class="mp-hscroll">' + continuing.map(item => {
        const rec = item.rec;
        const pct = rec.d ? Math.min(100, Math.round((Number(rec.t) / Number(rec.d)) * 100)) : 0;
        const left = rec.d ? Math.max(1, Math.round((Number(rec.d) - Number(rec.t)) / 60)) : 0;
        return '<div class="mp-hero" data-open-episode data-key="' + esc(item.key) + '" data-ep="' + esc(item.epId) + '">' +
          '<div class="mp-hero-top">' + coverHTML(item.show, 'mp-hero-art', 256) +
          '<div class="mp-hero-txt"><span class="mp-hero-show">' + esc(item.show.name || rec.show || '') + '</span>' +
          '<div class="mp-hero-title">' + esc(rec.title || '') + '</div></div></div>' +
          '<div class="mp-hero-prog"><div class="mp-prog"><i style="width:' + pct + '%"></i></div>' +
          '<span>' + (left ? '剩 ' + left + ' 分钟' : '已听完') + '</span></div>' +
          '<div class="mp-hero-act">' +
          '<button type="button" class="mp-btn primary" data-play-episode data-key="' + esc(item.key) + '" data-ep="' + esc(item.epId) + '">' + MP_PLAY + '继续播放</button>' +
          '<button type="button" class="mp-btn soft" data-open-episode data-key="' + esc(item.key) + '" data-ep="' + esc(item.epId) + '">读文字稿</button>' +
          '</div></div>';
      }).join('') + '</div>'
      : '<p class="mp-empty">还没有收听记录；订阅后新单集会出现在这里。</p>') + '</section>';

  // 2) 今日新单集
  html += '<section class="mp-sec">' + secHead('今日新单集',
    app.inbox.length ? moreLink('收件箱 ' + app.inbox.length, 'inbox') : '') +
    (recent.length
      ? '<div class="mp-rows">' + recent.slice(0, 5).map(item => mpRow({
        key: item.show.slug, ep: item.ep.id, title: item.ep.title,
        show: item.show, date: item.ep.date, duration: item.ep.duration,
      })).join('') + '</div>'
      : '<p class="mp-empty">订阅节目的最近更新会出现在这里。</p>') + '</section>';

  // 3) 接下来播放
  html += '<section class="mp-sec">' + secHead('接下来播放',
    app.queue.length ? moreLink('队列 ' + app.queue.length, 'queue') : '') +
    (queue.length
      ? '<div class="mp-hscroll">' + queue.map(item => {
        const show = showByKey(item.key) || { slug: item.key, name: item.show, key: item.key };
        return '<button type="button" class="mp-qcard" data-open-episode data-key="' + esc(item.key) + '" data-ep="' + esc(item.ep) + '">' +
          coverHTML(show, 'mp-ql-art', 296) + '<span class="mp-q-t">' + esc(item.title || '(无标题)') + '</span>' +
          '<span class="mp-q-m">' + esc(mpDur(item.duration)) + '</span></button>';
      }).join('') + '</div>'
      : '<p class="mp-empty">队列是空的。在单集页点「加入队列」，或在播客页的单集行点「队列」。</p>') + '</section>';

  // 4) 本周收听
  const wh = Math.floor(weekTotal / 3600);
  const wm = Math.floor((weekTotal % 3600) / 60);
  html += '<section class="mp-sec">' + secHead('本周收听', weekTotal ? moreLink('详情', 'stats') : '') +
    (weekTotal
      ? '<div class="mp-week"><div class="mp-week-nums"><div class="mp-week-big">' + wh + '<small>小时</small>' + wm +
        '<small>分</small></div><div class="mp-week-sub">连续收听 ' + streak + ' 天</div></div>' +
        '<div class="mp-week-bars">' + week.map(d => '<div><i' + (d.sec ? ' class="on"' : ' data-zero="1"') +
          ' style="height:' + Math.max(3, Math.round(d.sec / maxDay * 34)) + 'px"></i><span' + (d.on ? ' class="today"' : '') + '>' + d.label + '</span></div>').join('') +
        '</div></div>'
      : '<p class="mp-empty">听过的单集会计入本周统计。</p>') + '</section>';

  // 5) 为你推荐
  html += '<section class="mp-sec">' + secHead('为你推荐',
    recs.length ? '<button type="button" class="mp-more mp-refresh">' + MP_REFRESH + '换一批</button>' : '') +
    (recs.length
      ? '<div class="mp-hscroll">' + recs.map(show =>
        '<div class="mp-rec"><div class="mp-rec-top">' + coverHTML(show, 'mp-rec-art', 128) +
        '<div class="mp-rec-txt"><div class="mp-rec-t">' + esc(show.name || show.slug) + '</div>' +
        '<div class="mp-rec-s">' + esc(showCategoryText(show, 2) || '内置节目') + '</div></div></div>' +
        (show.description ? '<div class="mp-rec-d">' + esc(mtPlainText(show.description)) + '</div>' : '') +
        '<div class="mp-rec-foot"><span>' + episodesOf(show).length + ' 集</span>' +
        mtSubBtn(show) + '</div></div>').join('') + '</div>'
      : '<p class="mp-empty">所有内置节目都已订阅。</p>') + '</section>';

  host.innerHTML = html;

  // 底栏首页角标 = 收件箱未读数（原型 nav 上的 .dot.num）
  mtNavHomeBadge();
}

/* ---------- 发现（1:1 对齐原型 discover()） ----------
   field 搜索 → 分类 chips → 排行榜横卡（名次压在封面左下）→ 精选合集 → 本站目录。 */
/* 原型发现页首屏默认选中「科技」（黑底 chip），不是全未选中。但原型 demo 每个分类都有
   4 档上下的节目；真实目录里「科技」可能只有 1 档，照抄这个默认值会让「本站目录」只剩
   一行、副标题写「1 个节目」，看着像页面坏了。所以默认值改成「按数据决定」：null =
   用户还没点过，按当前目录里「科技」的档数决定预不预选（见 paintDiscoverMobile）。 */
let discChip = null;
/* 发现页搜索框的输入值：重绘（切 chip、订阅变化）时留住已输入的文字 */
let discQuery = '';

function mtCatalogPool() {
  const cat = Array.isArray(app.catalog) ? app.catalog : [];
  return cat.length ? cat : (app.builtinShows || []).filter(show => show.feed);
}

function mtShowCats(show) {
  // 目录里的分类是英文枚举，界面统一走 categoryLabel 翻成中文，别把 News 直接怼给人看。
  const raw = Array.isArray(show.categories) && show.categories.length ? show.categories : [];
  const labels = raw.map(value => categoryLabel(value)).filter(Boolean);
  if (labels.length) return labels;
  const text = showCategoryText(show, 2);
  return text ? text.split(/[·/、]/).map(s => s.trim()).filter(Boolean) : [];
}

function mtSubBtn(show, cls) {
  const on = app.subs.some(s => s.key === show.slug);
  return '<button type="button" class="' + (cls || 'mp-btn soft sm') + '" data-sub-toggle="' + esc(show.slug) + '">' +
    (on ? '已订阅' : '订阅') + '</button>';
}

function paintDiscoverMobile() {
  if (!isMobile()) return;
  const page = $('page-discover');
  if (!page) return;
  page.classList.add('mt-native');
  let host = $('mtDiscoverBody');
  if (!host) {
    host = document.createElement('div');
    host.id = 'mtDiscoverBody';
    host.className = 'mt-home-body';
    page.appendChild(host);
  }
  host.hidden = false;

  const pool = mtCatalogPool();
  const cats = ['科技', '设计', '心理', '历史', '犯罪', '商业', '科学', '音乐'];
  /* 默认芯片：原型首屏就预选「科技」（白胶囊是这一屏的视觉锚点）。
     真实目录里这一档一档都没有时才不预选——那是唯一「选了也什么都没变」的情况；
     只有一两档也照原型选上，用户能看到明确的选中态，而不是八枚灰胶囊一片。
     点过任何 chip 之后 discChip 有值，就完全按他点的来。 */
  const activeChip = discChip != null
    ? discChip
    : (pool.filter(show => mtShowCats(show).includes('科技')).length >= 1 ? '科技' : '');
  // 分类 chip 只做过滤；这一档没有节目时回落到全量，别把首屏清空
  const filtered = activeChip ? pool.filter(show => mtShowCats(show).includes(activeChip)) : pool;
  const chipPool = filtered.length ? filtered : pool;

  // 精选合集：按现有目录里出现最多的分类拼两张卡（真实数据，不写死文案）
  const catCount = new Map();
  for (const show of pool) for (const c of mtShowCats(show)) catCount.set(c, (catCount.get(c) || 0) + 1);
  const topCats = [...catCount.entries()].sort((a, b) => b[1] - a[1]).slice(0, 2);
  /* 合集简介：原型是一句写给这一组的话。真机没有策展文案，原来直接截首个节目的
     RSS 描述（"SmartLess" with Jason Bateman, Sean Hayes…），一整屏中文里突然一段英文。
     这里用与原型一致的一句通用文案，至少在语言与语气上对得上。 */
  const collectCopy = text => '按顺序听完这一组，是理解这个门类最快的路。';
  /* 合集分组：优先按目录里真实出现最多的分类；目录没带分类（很多 feed 只给一个泛类）时，
     退回一组「编辑推荐」，否则整段「精选合集」在真机上永远不出现，和原型少一整块。 */
  const groups = topCats.length
    ? topCats.map(([cat, count]) => ({
        cat,
        count,
        items: pool.filter(show => mtShowCats(show).includes(cat)).slice(0, 12),
      })).filter(group => group.items.length)
    : (pool.length ? [{ cat: '编辑推荐', count: pool.length, items: pool.slice(0, 6) }] : []);
  const collects = groups.map(group => {
    /* 整组都算进来：原来只取前 3 个节目算「共 N 集」，却写着「N 个节目」，
       和第二行的三张封面一起看就是三处对不上（4 个节目 / 3 张封面 / 只加了 3 个的集数）。
       封面横向排、超出就横滑，张数永远等于节目数。 */
    const inCat = group.items;
    const eps = inCat.reduce((sum, show) => sum + (Number(show.episode_count) || episodesOf(show).length), 0);
    return '<div class="mp-collect"><div class="mp-collect-h">' + coverHTML(inCat[0], 'mp-collect-art', 112) +
      '<div><div class="mp-collect-t">' + esc(group.cat) + '精选</div>' +
      '<div class="mp-collect-s">' + group.count + ' 个节目 · 共 ' + eps + ' 集</div></div></div>' +
      '<div class="mp-collect-b">' + esc(collectCopy(inCat[0]?.description)) + '</div>' +
      '<div class="mp-collect-row">' + inCat.map(show =>
        '<button type="button" class="mp-collect-cell" data-open-podcast="' + esc(show.slug) + '">' +
        coverHTML(show, 'mp-collect-thumb', 112) + '</button>').join('') + '</div></div>';
  }).join('');

  const catalogRows = chipPool.slice(0, 4).map(show =>
    '<div class="mp-row">' + coverHTML(show, 'mp-art', 112) +
    '<div class="mp-row-main" data-open-podcast="' + esc(show.slug) + '"><span class="mp-row-t">' + esc(show.name || show.slug) + '</span>' +
    '<span class="mp-row-s">' + esc(mtPlainText(show.description).slice(0, 30) || mtShowMeta(show)) + '</span></div>' +
    '<span class="mp-row-act">' + mtSubBtn(show) + '</span></div>').join('');

  host.innerHTML =
    '<div class="mlib-search"><div class="mp-field">' + MP_SEARCH +
      '<input id="mtDiscQ" aria-label="搜索全网播客、节目、主题" placeholder="搜索全网播客、节目、主题" autocomplete="off" enterkeyhint="search" value="' + esc(discQuery) + '"></div></div>' +
    '<div class="mp-chips">' + cats.map(c =>
      '<button type="button" class="mp-chip' + (activeChip === c ? ' on' : '') + '" data-discchip="' + esc(c) + '">' + c + '</button>'
    ).join('') + '</div>' +
    '<section class="mp-sec mp-charts-sec">' + mtChartSectionHTML() + '</section>' +
    (collects ? '<section class="mp-sec"><div class="mp-head"><h2>精选合集</h2></div>' + collects + '</section>' : '') +
    (catalogRows ? '<section class="mp-sec"><div class="mp-head"><h2>本站目录</h2>' +
      '<span class="mp-sub">' + chipPool.length + ' 个节目 · 全部有双语文字稿</span></div>' +
      '<div class="mp-rows">' + catalogRows + '</div></section>' : '');

  // 搜索框原来是可以打字、但回车什么都不发生（原型那边同样是假输入框）。
  // 这里接到真搜索：回车 / 软键盘「搜索」→ #/search/<关键词>，07 会渲染结果。
  const discQ = $('mtDiscQ');
  if (discQ) {
    const go = () => {
      const q = String(discQ.value || '').trim();
      if (!q) return;
      discQuery = q;
      mtSaveRecent(q);
      navigate('search', [q]);
    };
    discQ.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === 'Go' || event.keyCode === 13) { event.preventDefault(); go(); }
    });
    discQ.addEventListener('search', go);
  }
  mtChartPull();
}

/* ---------- 排行榜：真榜单（Apple 前 50），不是「拿本站目录凑 8 张」 ----------
   用户报「排行榜点击是其他页面」：榜单标题右侧那颗按钮原来是 data-route="search"，
   点了直接落到搜索页。这里把它接成真正的榜单：标题按 app.chart 的当前地区/分类，
   横滑卡取榜单前 8，点标题开「排行榜」浮层（地区 + 分类 + 前 50，行内可直接订阅）。
   浏览器 / 离线取不到榜单时回落到本站目录（首屏不留空），标题也随之写「本站」。 */
const CHART_STORES = layerObject('06-catalog-feeds-search', 'CHART_STORES');
const loadChart = lazyFn('06-catalog-feeds-search', 'loadChart');
const setChartStorefront = lazyFn('06-catalog-feeds-search', 'setChartStorefront');
const setChartCategory = lazyFn('06-catalog-feeds-search', 'setChartCategory');
const chartSupported = lazyFn('06-catalog-feeds-search', 'chartSupported');
const onlineRowHTML = lazyFn('06-catalog-feeds-search', 'onlineRowHTML');
const ensureChartCategories = lazyFn('06-catalog-feeds-search', 'ensureChartCategories');
const findBuiltinForTitle = lazyFn('06-catalog-feeds-search', 'findBuiltinForTitle');
const subscribedShowForFeed = lazyFn('06-catalog-feeds-search', 'subscribedShowForFeed');

function mtChartStoreName(id) {
  const stores = CHART_STORES || [];
  for (let i = 0; i < stores.length; i += 1) if (stores[i][0] === id) return stores[i][1];
  return id || '中国大陆';
}

function mtChartCategoryName() {
  const chart = app.chart || {};
  if (!chart.category) return '总榜';
  const hit = (chart.categories || []).find(cat => cat.id === chart.category);
  return (hit ? hit.name : '分类') + '榜';
}

/* 榜单条目只有一个 feedUrl（还没订阅），按钮交给 10 的委托（data-online-*）。 */
function mtChartRowAction(row, cls) {
  const c = cls || 'mp-btn soft sm';
  const builtin = findBuiltinForTitle(row.title, app.builtinShows);
  if (builtin) return '<button type="button" class="' + c + '" data-online-builtin="' + esc(builtin.slug) + '">打开</button>';
  const sub = subscribedShowForFeed(row.feedUrl);
  if (sub) return '<button type="button" class="' + c + '" data-online-open="' + esc(sub.slug) + '">已订阅</button>';
  if (row.feedUrl) return '<button type="button" class="' + c + '" data-online-subscribe="' + esc(row.feedUrl) + '">订阅</button>';
  return '<span class="mp-chart-only">仅榜单</span>';
}

/* 序号位置是「主题选择」：原型把 mp-rank 写在标题行里（序号 · 标题同行），
   宿主基线把它压在封面左上角（深色小方块）。cover-tint 下按原型排，
   其它主题保持宿主原样，别为了一个主题改掉全站的基线观感。 */
function mtRankHTML(rank) {
  return '<span class="mp-rank">' + rank + '</span>';
}
function mtChartCard(row, rank) {
  const show = { key: row.feedUrl || row.appleId || '', name: row.title || '', artwork: row.image };
  const hitAttr = row.feedUrl ? ' data-online-detail="' + esc(row.feedUrl) + '"' : '';
  const inline = typeof ctOn === 'function' && ctOn();
  return '<div class="mp-chart">' +
    '<button type="button" class="mp-chart-hit"' + hitAttr + '>' +
      coverHTML(show, 'mp-chart-art', 300) +
      (inline ? '' : mtRankHTML(rank)) + '</button>' +
    '<div class="mp-chart-name">' + (inline ? mtRankHTML(rank) : '') + esc(row.title || '') + '</div>' +
    '<div class="mp-chart-host">' + esc(row.author || row.genre || '播客') + '</div>' +
    '<div class="mp-chart-sub">' + mtChartRowAction(row) + '</div></div>';
}

/* 回落：没有榜单数据时按本站目录的集数排（原来那一版），卡片照旧进节目页。 */
function mtLocalChartTop() {
  const count = show => Number(show.episode_count) || episodesOf(show).length;
  return mtCatalogPool().slice().sort((a, b) => count(b) - count(a)).slice(0, 8);
}
function mtLocalChartCards() {
  const inline = typeof ctOn === 'function' && ctOn();
  return mtLocalChartTop().map((show, i) =>
      '<div class="mp-chart">' +
        '<button type="button" class="mp-chart-hit" data-open-podcast="' + esc(show.slug) + '">' +
          coverHTML(show, 'mp-chart-art', 300) +
          (inline ? '' : mtRankHTML(i + 1)) + '</button>' +
        '<div class="mp-chart-name">' + (inline ? mtRankHTML(i + 1) : '') + esc(show.name || show.slug) + '</div>' +
        '<div class="mp-chart-host">' + esc(mtShowCats(show)[0] || '播客') + '</div>' +
        '<div class="mp-chart-sub">' + mtSubBtn(show) + '</div>' +
      '</div>').join('');
}

/* 同一批 8 档，竖排版本：浮层里没有真榜单数据时用它补齐，
   页面上摆的是这 8 张、浮层里就得是这 8 档，不能一句「还没有数据」把页面上的东西吃掉。
   行长相跟真榜单那条一致：序号 + 封面 + 标题 + 「分类 · 集数」+ 订阅键（原型 rows 就是这个结构）。 */
function mtChartFallbackRow(show, rank) {
  return '<div class="online-row" role="link" tabindex="0" data-open-podcast="' + esc(show.slug) + '">' +
    '<span class="chart-rank' + (rank <= 3 ? ' top' : '') + '">' + rank + '</span>' +
    coverHTML(show, 'online-art', 300) +
    '<span class="online-body"><span class="online-title">' + esc(show.name || show.slug) + '</span>' +
      '<span class="online-sub">' + esc([mtShowCats(show)[0] || '播客', (Number(show.episode_count) || episodesOf(show).length) + ' 集'].join(' · ')) + '</span></span>' +
    '<span class="online-actions">' + mtSubBtn(show) + '</span></div>';
}
function mtLocalChartRows() {
  return mtLocalChartTop().map((show, i) => mtChartFallbackRow(show, i + 1)).join('');
}

function mtChartSectionHTML() {
  const chart = app.chart || {};
  const rows = Array.isArray(chart.rows) ? chart.rows.slice(0, 8) : [];
  const cards = rows.length ? rows.map((row, i) => mtChartCard(row, row.rank || i + 1)).join('') : mtLocalChartCards();
  const label = rows.length ? mtChartStoreName(chart.storefront) + ' · ' + mtChartCategoryName() : '本站 · 按集数';
  return '<div class="mp-head"><h2>排行榜</h2>' +
    '<button type="button" class="mp-more" data-mtchart="open">' + esc(label) + MP_CHEV + '</button></div>' +
    (cards ? '<div class="mp-hscroll mp-charts">' + cards + '</div>' : '<p class="mp-empty">没有可排行的节目。</p>');
}

/* 只在发现页原地重画榜单这一节：整页重画会把搜索框里正在输的字抹掉。 */
function mtRepaintChartSection() {
  const sec = $('mtDiscoverBody')?.querySelector('.mp-charts-sec');
  if (!sec) return;
  sec.innerHTML = mtChartSectionHTML();
  if ($('mtChartSheet')) mtChartSheetPaint();
}

let mtChartPulling = false;
function mtChartPull() {
  if (mtChartPulling) return;
  const chart = app.chart;
  if (!chart || chart.rows.length || chart.loading) return;
  let ok = false;
  try { ok = !!chartSupported(); } catch (err) { ok = false; }
  if (!ok) return;
  mtChartPulling = true;
  Promise.resolve(loadChart(false)).catch(() => {}).then(() => {
    mtChartPulling = false;
    if (mtHashArgs()[0] === 'discover') mtRepaintChartSection();
  });
}

let mtChartWatchTimer = 0;
function mtChartWatch() {
  if (mtChartWatchTimer) { clearInterval(mtChartWatchTimer); mtChartWatchTimer = 0; }
  /* 已经取完就不用等：直接把发现页那一节按新口径重画一遍 */
  if (!(app.chart || {}).loading) { mtRepaintChartSection(); return; }
  mtChartWatchTimer = setInterval(() => {
    if ($('mtChartSheet')) mtChartSheetPaint();
    if (!(app.chart || {}).loading) {
      /* 换地区 / 换分类取完数：发现页那一节（标题 + 横滑 8 张）也得跟着换，
         否则浮层写着「美国 · 总榜」、页面还挂着「中国大陆 · 总榜」的旧卡片。
         浮层关得早时这一支也得跑：取数还在路上，关掉就没人重画页面了。 */
      mtRepaintChartSection();
      clearInterval(mtChartWatchTimer);
      mtChartWatchTimer = 0;
    }
  }, 400);
}

function mtChartSheetPaint() {
  const sheet = $('mtChartSheet');
  if (!sheet) return;
  const chart = app.chart || {};
  const meta = $('mtChartMeta');
  if (meta) {
    const at = Number(chart.at) || 0;
    meta.textContent = mtChartStoreName(chart.storefront) + ' · ' + mtChartCategoryName() +
      (at ? ' · ' + new Date(at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) + ' 更新' : '');
  }
  const regions = $('mtChartRegions');
  if (regions) {
    const stores = CHART_STORES || [];
    let html = '';
    for (let i = 0; i < stores.length; i += 1) {
      const [id, name] = stores[i];
      html += '<button type="button" class="mp-chip' + (chart.storefront === id ? ' on' : '') +
        '" data-mtchart-region="' + esc(id) + '">' + esc(name) + '</button>';
    }
    regions.innerHTML = html;
  }
  const cats = $('mtChartCats');
  if (cats) {
    cats.innerHTML = '<button type="button" class="mp-chip' + (chart.category ? '' : ' on') +
      '" data-mtchart-cat="">总榜</button>' +
      (chart.categories || []).map(cat => '<button type="button" class="mp-chip' +
        (chart.category === cat.id ? ' on' : '') + '" data-mtchart-cat="' + esc(cat.id) + '">' + esc(cat.name) + '</button>').join('');
  }
  const list = $('mtChartList');
  if (!list) return;
  if (chart.loading) { list.innerHTML = '<div class="mp-empty">' + esc(chart.stage || '正在读取榜单…') + '</div>'; return; }
  /* 没数据 / 取不到时：页面上摆的是「本站 · 按集数」那 8 张卡，浮层里就得是同一批，
     否则点标题进来看到「这个榜单还没有数据」，页面上明明有 8 张，像两页对不上。 */
  const localFallback = () => {
    const rows = mtLocalChartRows();
    return rows ? '<div class="mt-chart-subhead">下面是本站按集数排的前八档（点一下进节目）</div>' +
      '<div class="chart-rows">' + rows + '</div>' : '';
  };
  if (chart.error) {
    list.innerHTML = '<div class="mp-empty">' + esc(chart.error) +
      '<button type="button" class="mp-btn soft sm" data-mtchart-retry>重试</button></div>' + localFallback();
    return;
  }
  if (!chart.rows.length) {
    list.innerHTML = '<div class="mp-empty">' + esc(mtChartStoreName(chart.storefront) + ' · ' + mtChartCategoryName()) +
      ' 暂时没有返回数据（离线或被榜单接口限流时常见）。' +
      '<button type="button" class="mp-btn soft sm" data-mtchart-retry>重试</button></div>' + localFallback();
    return;
  }
  list.innerHTML = chart.rows.map(row => onlineRowHTML(row, row.rank)).join('');
}

function mtChartSheetOpen(open) {
  const page = $('page-discover');
  if (!page) return;
  let sheet = $('mtChartSheet');
  if (!open) {
    if (!sheet) return;
    sheet.classList.remove('on');
    if (mtChartWatchTimer) { clearInterval(mtChartWatchTimer); mtChartWatchTimer = 0; }
    if (sheet.__mtChartState) {
      document.removeEventListener('myt:state-change', sheet.__mtChartState);
      sheet.__mtChartState = null;
    }
    mtRepaintChartSection();
    /* 关得早、榜单还在路上：接着盯到取完，否则页面停在回落卡片上。 */
    if ((app.chart || {}).loading) mtChartWatch();
    setTimeout(() => { if (sheet && !sheet.classList.contains('on')) sheet.remove(); }, 260);
    return;
  }
  if (sheet) return;
  sheet = document.createElement('div');
  sheet.id = 'mtChartSheet';
  sheet.className = 'mt-chart-sheet';
  sheet.innerHTML =
    '<div class="mt-chart-scrim" data-mtchart-close></div>' +
    '<div class="mt-chart-panel" role="dialog" aria-label="排行榜">' +
      '<span class="mt-chart-grab"></span>' +
      '<div class="mt-chart-head"><h3>排行榜</h3><span class="mt-chart-meta" id="mtChartMeta"></span>' +
        '<button type="button" class="mt-chart-x" data-mtchart-close aria-label="关闭">✕</button></div>' +
      '<div class="mp-chips" id="mtChartRegions"></div>' +
      '<div class="mp-chips" id="mtChartCats"></div>' +
      '<div class="mt-chart-list" id="mtChartList"></div>' +
    '</div>';
  /* 挂在 body 上而不是 page-discover：手机样式表有
     `#page-discover > *:not(#mtDiscoverBody) { display:none !important }`，
     挂在页面里会被整块隐藏（实测浮层 h=0、点了像没反应）。 */
  document.body.appendChild(sheet);
  sheet.addEventListener('click', event => {
    const target = event.target;
    if (!target || !target.closest) return;
    if (target.closest('[data-mtchart-close]')) { mtChartSheetOpen(false); return; }
    const region = target.closest('[data-mtchart-region]');
    if (region) {
      const id = region.dataset.mtchartRegion;
      if (id && id !== (app.chart || {}).storefront) setChartStorefront(id);
      mtChartSheetPaint();
      mtChartWatch();
      return;
    }
    const cat = target.closest('[data-mtchart-cat]');
    if (cat) {
      const id = cat.dataset.mtchartCat || '';
      if (id !== ((app.chart || {}).category || '')) setChartCategory(id);
      mtChartSheetPaint();
      mtChartWatch();
      return;
    }
    if (target.closest('[data-mtchart-retry]')) { loadChart(true); mtChartSheetPaint(); mtChartWatch(); }
  });
  requestAnimationFrame(() => sheet.classList.add('on'));
  /* 订阅 / 取消订阅走的是 10 的委托（data-online-subscribe 等），它成功后派发
     myt:state-change；不跟着重画的话，浮层里那一行的按钮会一直停在「订阅」。 */
  sheet.__mtChartState = () => { if ($('mtChartSheet')) mtChartSheetPaint(); };
  document.addEventListener('myt:state-change', sheet.__mtChartState);
  try { ensureChartCategories(); } catch (err) {}
  if (!(app.chart || {}).rows.length && !(app.chart || {}).loading) loadChart(false);
  mtChartSheetPaint();
  mtChartWatch();
}

/* ---------- 播客库（1:1 对齐原型 library()） ----------
   搜索 field → 4 个 chip → 两列封面网格（右上未读角标）+ 名称/集数；
   列表视图是 56 封面 + 名称/集数 + ›。 */
const MP_BACK = mtIcon('i-back');
const MP_SEARCH = '<svg class="mp-ic" viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.6" cy="10.6" r="6.4"/><path d="M15.4 15.4 20 20"/></svg>';

function mtUnread(show) {
  // 「未读」按收件箱算：只有真正新到、还没点开过的单集才画角标。
  return app.inbox.filter(item => item.showKey === show.slug).length;
}

function mtShowMeta(show) {
  const eps = episodesOf(show).length;
  const unread = mtUnread(show);
  // 0 集的节目什么都不标：以前会写「0 集 · 已听完」，读起来像在自相矛盾。
  if (!eps) return '0 集';
  return eps + ' 集' + (unread ? ' · ' + unread + ' 集未读' : ' · 已听完');
}

/* 封面墙只属于「节目」段。原型 wallScreen 里 `S.seg === 'shows'` 才走 wallHTML，
   单集 / 主播 / 新 N 都是**同一顶栏下的纵向行列表**（app.js 的 epRows / showRows）；
   app.js:678 那句「单集 / 主播是同一顶栏下的纵向列表，不是墙，也就不浮」说得更直白。
   宿主以前把这三段也塞进墙里：同一档节目的几集铺的是同一张封面，只能靠底部标题区分，
   跟原型不是一回事。下面这三段改用行列表。 */
function mtWallIsListSeg(seg) { return seg === 'episodes' || seg === 'hosts' || seg === 'new'; }

/* 单集段：原型按节目轮流取前 6 集、取满 18 行（`for k<6 SHOWS.forEach`），
   这样一屏里能看到多档节目，而不是同一档的连续几集。 */
function mtLatestEpRows(shows, per = 6, cap = 18) {
  const out = [];
  for (let k = 0; k < per; k++) {
    shows.forEach(show => {
      const ep = (episodesOf(show) || [])[k];
      if (ep) out.push({ show, ep });
    });
  }
  return out.slice(0, cap);
}
/* 新 N：原型是「有更新的节目各取前 N 集（N=未读数），按时间倒序」的今日清单。 */
function mtUnreadEpRows(shows, cap = 30) {
  const out = [];
  shows.forEach(show => {
    const n = mtUnread(show);
    if (!n) return;
    (episodesOf(show) || []).slice(0, n).forEach(ep => out.push({ show, ep }));
  });
  out.sort((a, b) => (Date.parse(b.ep.date) || 0) - (Date.parse(a.ep.date) || 0));
  return out.slice(0, cap);
}
/* 原型 epRows()：封面 + 标题 + 「节目名 · 2 小时前」+ 右缘时长。 */
function mtEpRowsHTML(rows) {
  return '<div class="mp-rows">' + rows.map(({ show, ep }) => {
    const when = ep.date ? mpAgoWeek(ep.date) : '';
    const sub = [show.name || show.slug, when].filter(Boolean).join(' · ');
    return '<div class="mp-row" data-open-episode data-key="' + esc(show.slug) + '" data-ep="' + esc(ep.id) + '">' +
      coverHTML(show, 'mp-art', 96) +
      '<div class="mp-row-main"><span class="mp-row-t">' + esc(ep.title || '未命名单集') + '</span>' +
      '<span class="mp-row-s">' + esc(sub) + '</span></div>' +
      '<span class="mp-rowsep">' + esc(mpDur(ep.duration || 0)) + '</span></div>';
  }).join('') + '</div>';
}
/* 原型 showRows()：封面 + 节目名 +「主播 · 更新频率」+ 箭头（主播段就用这一份）。
   副行照原型取 host/freq（`s.host + ' · ' + s.freq`），不用「N 集 · 未读」——
   这一段的标题是「主播」，副行写集数等于把主播名藏了，跟原型不是一份东西。
   feed 里两样都没有的节目才退回 mtShowMeta，免得留一条空副行。 */
function mtShowRowsHTML(shows) {
  /* 副行照原型 showRows 是「主播 · 频率」。没有 <itunes:author> 的源（15 档里 2 档）
     用真实分类顶上——别退回 mtShowMeta 的「N 集 · 已听完」，那是订阅侧的进度，
     主播段不表达收听进度。 */
  const hostLine = show => {
    const author = String(show.author || '').trim();
    const freq = String(show.frequency || '').trim();
    if (author) return [author, freq].filter(Boolean).join(' · ');
    const cat = (mtShowCats(show) || [])[0] || String(show.language || '').trim();
    return [cat, freq].filter(Boolean).join(' · ') || '未标注主播';
  };
  return '<div class="mp-rows">' + shows.map(show =>
    '<div class="mp-row" data-open-podcast="' + esc(show.slug) + '">' +
    coverHTML(show, 'mp-art', 112) +
    '<div class="mp-row-main"><span class="mp-row-t">' + esc(show.name || show.slug) + '</span>' +
    '<span class="mp-row-s">' + esc(hostLine(show)) + '</span></div>' +
    '<span class="mp-rowsep">' + MP_CHEV + '</span></div>').join('') + '</div>';
}
/* 主播段的数据池：原型 showRows(SHOWS) 列的是**目录里的全部节目**，不是只列订阅过的。
   真实数据取 app.builtinShows —— mergeCatalog() 之后它带封面、简介和 06 层补的 author；
   catalog.json 还没回来时退回 mtCatalogPool()。 */
function mtHostPool() {
  const all = (app.builtinShows || []).filter(show => show && show.slug);
  return all.length ? all : mtCatalogPool();
}
/* 列表段（单集 / 主播 / 新 N）的统一出口；空数组给空态文案。 */
function mtWallListHTML(seg, shows) {
  if (seg === 'hosts') {
    return shows.length ? mtShowRowsHTML(shows) : '<p class="mp-empty">还没有可列的节目。</p>';
  }
  const rows = seg === 'new' ? mtUnreadEpRows(shows) : mtLatestEpRows(shows);
  if (rows.length) return mtEpRowsHTML(rows);
  return '<p class="mp-empty">' + (seg === 'new' ? '没有待听的新单集。' : '这些节目还没有可播放的单集。') + '</p>';
}
function mtWallSegChipsHTML(seg, includeNew = true) {
  const inbox = app.inbox || [];
  /* 「新 N」的 N 照原型是**有更新的节目数**（app.js `unreadShows.length`），不是单集数：
     同一档节目进了三集也只算一个节目，顶栏副行里才写「M 集未读」。 */
  const fresh = new Set(inbox.map(item => item.showKey)).size;
  /* 「新 N」是首页分段条的第一格（原型 01-home 选中它就是珊瑚色），不是顶栏圆钮。
     收件箱空着时这一格不出现，免得墙顶挂一个「新 0」；播客库墙只有节目/单集/主播三格。 */
  const items = [['shows', '节目'], ['episodes', '单集'], ['hosts', '主播']];
  if (includeNew && fresh) items.unshift(['new', '新 ' + (fresh > 99 ? '99+' : fresh)]);
  return items.map(item =>
    '<button type="button" class="mp-chip' + (seg === item[0] ? ' on' : '') + '" data-libseg="' + item[0] + '">' + item[1] + '</button>'
  ).join('');
}
function mtWallDefaultSeg() {
  /* 原型 01-home 默认停在「节目」（`S.wseg = 'all'`）：一进来就是整面订阅封面，
     「新 N」是可选的第一格、不是默认视图。以前有未读就默认选中「新 N」，
     墙上只剩有更新的那几档，和参考图第一屏不是一回事。 */
  return 'shows';
}
/* 首页墙的分段条画在顶栏里、不是页面里：顶栏是盖在墙上的玻璃层，
   放进 .mt-home-body 会被顶栏（z-index 5）整个压住——芯片看得见却点不到，
   玻璃加深后更是完全消失。挂在 #mtHomeHead 里，才真的是「浮在封面上的玻璃条」。 */
function mtWallSegNode() {
  const head = $('mtHomeHead');
  if (!head) return null;
  let seg = $('mtWallSeg');
  if (!seg) {
    seg = document.createElement('div');
    seg.id = 'mtWallSeg';
    seg.className = 'mp-chips mp-seg';
    head.appendChild(seg);
  }
  return seg;
}
function mtWallSegSync(seg, visible, includeNew = true) {
  const node = mtWallSegNode();
  if (!node) return;
  if (!visible) { node.hidden = true; return; }
  node.hidden = false;
  node.innerHTML = mtWallSegChipsHTML(seg, includeNew);
}
/* 空态出口：一级页只剩一行 14px 的灰字时，用户既不知道去哪、也没有可点的东西
   （真机截图：首页/播客库只剩「还没有订阅；去发现页挑几个节目。」，而「发现」
   在这套底栏里没有独立标签）。这里统一换成居中空态：图标 + 标题 + 说明 + 两颗真按钮。
   按钮不新增动作路径：data-route 走 07/10 的既有委托，data-mt-onboard="rss" 走
   mtBindSectionDelegates 里的「添加订阅」抽屉。 */
function mtEmptySubsHTML() {
  return '<div class="mp-empty-hero">' +
    '<span class="mp-eh-ic" aria-hidden="true"><svg viewBox="0 0 24 24"><use href="#i-library"/></svg></span>' +
    '<h4>还没有订阅</h4>' +
    '<p>去发现页挑一档节目，或把 RSS 地址贴进来。订阅后，这里就是你的封面墙。</p>' +
    '<div class="mp-empty-act">' +
      '<button type="button" class="btn primary" data-route="discover">去发现页</button>' +
      '<button type="button" class="btn ghost" data-mt-onboard="rss">添加订阅</button>' +
    '</div></div>';
}

/* 渲染兜底：paint* 里真抛异常时，别把 `ERR TypeError: Cannot read …` 直接写到屏幕上
   （那是给开发者看的，用户只看到一屏英文 + 什么都没有）。给一句中文 + 一颗「重试」，
   原始堆栈进控制台。2026-12-14 静态扫出 4 处（收听模式 / 收件箱 / 历史 / 收藏）。 */
function mtPaintFailed(host, err, again) {
  try { console.warn('[shell] 页面渲染失败', err); } catch (e) {}
  if (!host) return;
  host.textContent = '';
  const box = document.createElement('div');
  box.className = 'mp-empty';
  box.textContent = '这一页没画出来，重试一下。';
  const act = document.createElement('div');
  act.className = 'mp-empty-act';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn ghost';
  btn.textContent = '重试';
  btn.addEventListener('click', () => {
    try { again(); } catch (e) { try { console.warn('[shell] 重画失败', e); } catch (e2) {} }
  });
  act.appendChild(btn);
  host.appendChild(box);
  host.appendChild(act);
}

/* 首页墙：原型首页就是这一面墙。容器结构与播客库墙一致（同一个 23 层引擎），
   只把落点从 #mtWall 换成 #mtHomeWall。 */
function paintHomeWall(host) {
  const seg = document.documentElement.dataset.ctSeg || mtWallDefaultSeg();
  const shows = app.subs.map(s => showByKey(s.key)).filter(Boolean);
  mtWallSegSync(seg, true);
  /* 单集 / 主播 / 新 N 是列表，不是墙（原型 wallScreen 的三个分支）。
     主播段列全部目录节目（原型 showRows(SHOWS)），单集与新 N 只列订阅里的内容。 */
  if (mtWallIsListSeg(seg)) {
    try {
      const release = layerValue('23-cover-tint', 'releaseWall');
      if (typeof release === 'function') release();
    } catch (err) {}
    const pool = seg === 'hosts' ? mtHostPool() : shows;
    host.innerHTML = pool.length
      ? mtWallListHTML(seg, pool)
      : mtEmptySubsHTML();
    return;
  }
  if (!shows.length) {
    host.innerHTML = mtEmptySubsHTML();
    return;
  }
  host.innerHTML =
    '<div class="mp-wall" id="mtHomeWall" data-wallkind="shows"><div class="wall-cells"></div></div>';
  try {
    const mount = layerValue('23-cover-tint', 'mountWall');
    if (typeof mount === 'function') mount($('mtHomeWall'), 'shows', shows);
  } catch (err) {}
}

function paintLibraryMobile() {
  if (!isMobile()) return;
  const page = $('page-library');
  if (!page) return;
  paintHomeHead('library');
  page.classList.add('mt-native');
  let host = $('mtLibraryBody');
  if (!host) {
    host = document.createElement('div');
    host.id = 'mtLibraryBody';
    host.className = 'mt-home-body';
    page.appendChild(host);
  }
  host.hidden = false;

  const query = libQuery.trim().toLowerCase();
  let list = app.subs.map(s => showByKey(s.key)).filter(Boolean);
  if (libChip === 'unread') list = list.filter(show => mtUnread(show) > 0);
  if (libChip === 'recent') list = list.slice().sort((a, b) => {
    const at = show => Date.parse(catalogLatest(show)[0]?.date || '') || 0;
    return at(b) - at(a);
  });
  // 「按分类」：原型是按主分类归并，这里等价成「按分类名 + 节目名」排序
  // （没有分组标题时，排序比什么都不做更接近原型的阅读顺序）。
  if (libChip === 'cat') list = list.slice().sort((a, b) => {
    const ka = (mtShowCats(a)[0] || '') + '\u0000' + (a.name || '');
    const kb = (mtShowCats(b)[0] || '') + '\u0000' + (b.name || '');
    return ka.localeCompare(kb, 'zh-Hans-CN');
  });
  const filtered = query
    ? list.filter(show => (show.name + ' ' + (show.description || '')).toLowerCase().includes(query))
    : list;

  const chips = [['all', '全部'], ['recent', '最近更新'], ['unread', '有未读'], ['cat', '按分类']];
  const wallMode = ctView() === 'wall';
  /* 墙态三段（原型 header 的 SEGS）：节目 / 单集 / 主播。**只有节目段是封面墙**，
     单集与主播是同一顶栏下的纵向行列表（原型 wallScreen 的 epRows / showRows）。 */
  const wallSeg0 = document.documentElement.dataset.ctSeg;
  const wallSeg = ['shows', 'episodes', 'hosts'].includes(wallSeg0) ? wallSeg0 : 'shows';
  mtWallSegSync(wallSeg, wallMode, false);
  const listSeg = wallMode && mtWallIsListSeg(wallSeg);

  /* 墙态照原型：没有搜索框，芯片换成「节目 / 单集 / 主播」三段
     （墙铺满整屏，这两行浮在封面上，靠 CSS 的 .mp-wall 浮层规则压住）。 */
  let html = wallMode
    ? ''
    : '<div class="mlib-search"><div class="mp-field">' + MP_SEARCH +
      '<input id="mtLibQ" aria-label="在我的播客中搜索" placeholder="在我的播客中搜索" autocomplete="off" value="' + esc(libQuery) + '"></div></div>' +
      '<div class="mp-chips">' + chips.map(c =>
        '<button type="button" class="mp-chip' + (libChip === c[0] ? ' on' : '') + '" data-libchip="' + c[0] + '">' + c[1] + '</button>'
      ).join('') + '</div>';

  if (listSeg) {
    try {
      const release = layerValue('23-cover-tint', 'releaseWall');
      if (typeof release === 'function') release();
    } catch (err) {}
    /* 主播段不过筛选芯片、也不吃搜索（原型 wallScreen 的 hosts 分支直接 showRows(SHOWS)），
       且列的是目录全部节目而不是订阅。 */
    const pool = wallSeg === 'hosts' ? mtHostPool() : filtered;
    html += pool.length ? mtWallListHTML(wallSeg, pool)
      : mtEmptySubsHTML();
  } else if (!filtered.length) {
    html += query
      ? '<p class="mp-empty" style="padding:12px 20px">没有匹配的播客。</p>'
      : mtEmptySubsHTML();
  } else if (wallMode) {
    /* 封面墙：几何与抽屉都在 23 层（主题激活时才有 wall 形态）。
       这里只出容器，墙自己铺满内容区、自己吃拖拽与捏合。 */
    html += '<div class="mp-wall" id="mtWall" data-wallkind="shows"><div class="wall-cells"></div></div>';
  } else if (ctView() === 'grid') {
    html += '<div class="mp-pgrid">' + filtered.map(show => {
      const unread = mtUnread(show);
      return '<button type="button" class="mp-pcell" data-open-podcast="' + esc(show.slug) + '">' +
        '<div class="mp-cell-wrap">' + coverHTML(show, 'mp-cell-art', 320) +
        (unread ? '<span class="mp-cell-badge">' + (unread > 99 ? '99+' : unread) + '</span>' : '') + '</div>' +
        '<div class="mp-pname">' + esc(show.name || show.slug) + '</div>' +
        '<div class="mp-pmeta">' + esc(mtShowMeta(show)) + '</div></button>';
    }).join('') + '</div>';
  } else {
    html += '<div class="mp-rows">' + filtered.map(show =>
      '<div class="mp-row" data-open-podcast="' + esc(show.slug) + '">' +
      coverHTML(show, 'mp-art', 112) +
      '<div class="mp-row-main"><span class="mp-row-t">' + esc(show.name || show.slug) + '</span>' +
      '<span class="mp-row-s">' + esc(mtShowMeta(show)) + '</span></div>' +
      '<span class="mp-rowsep">' + MP_CHEV + '</span></div>').join('') + '</div>';
  }

  host.innerHTML = html;
  if (wallMode && !listSeg && filtered.length) {
    try {
      const mount = layerValue('23-cover-tint', 'mountWall');
      if (typeof mount === 'function') mount($('mtWall'), 'shows', filtered);
    } catch (err) {}
  }
  scheduleCoverTone();
  // 边输入边筛：只隐藏不匹配的单元，不重排 DOM，输入焦点不丢。
  const input = $('mtLibQ');
  if (input) {
    input.addEventListener('input', () => {
      libQuery = input.value;
      const q = libQuery.trim().toLowerCase();
      host.querySelectorAll('.mp-pcell').forEach(cell => {
        const name = cell.querySelector('.mp-pname')?.textContent || '';
        cell.hidden = !!q && !name.toLowerCase().includes(q);
      });
    });
  }
}

/* 电台页的原型版式（正在直播 hero + 台列表）要等 20-radio 暴露目录数据后再接，
   这里先不改旧版式，只保证 syncMobileShell 不炸。 */

/* ---------- 播放器封面页（对齐原型 playerCover：大封面 + 进度 + 三键 + 快捷芯片） ----------
   只为手机做：桌面播放器/字幕区在手机播放态整体让位，这一层直接读 state + audio，
   控制都转发给底部原有按钮（#play / #prevEpBtn / #nextEpBtn / #back），不重造播放逻辑。 */
let mtPcBound = false;
let mtPcClassObserver = null;
let mtPcHideTimer = 0;

function mtPlayerShowInfo() {
  const show = state.show || {};
  return {
    title: state.current?.title || '(无标题)',
    show: show.name || '',
    key: show.slug || '',
  };
}

function mtPlayerSync() {
  const el = $('mtPlayerCover');
  if (!el) return;
  const open = document.body.classList.contains('player-open') && isMobile();
  if (!open) {
    /* 收起：整页 240ms 加速滑出 + 封面飞回药丸（原型 detent10 / cover FLIP），
       播完再 hidden —— 直接 hidden 会把退场动画一起吞掉。 */
    if (el.dataset.opened) {
      el.dataset.opened = '';
      el.hidden = false;
      el.classList.remove('mt-pv-in');
      el.classList.add('mt-pv-out');
      mtCoverOut($('mtPcArt'));
      document.body.classList.add('mt-mini-back');
      clearTimeout(mtPcHideTimer);
      mtPcHideTimer = setTimeout(() => {
        if (document.body.classList.contains('player-open')) return;
        el.hidden = true;
        el.classList.remove('mt-pv-out');
        document.body.classList.remove('mt-mini-back');
      }, 260);
    } else if (!el.classList.contains('mt-pv-out')) {
      el.hidden = true;
    }
    return;
  }
  el.hidden = false;
  if (!el.dataset.opened) {
    el.dataset.opened = '1';
    clearTimeout(mtPcHideTimer);
    document.body.classList.remove('mt-mini-back');
    el.classList.remove('mt-pv-out');
    /* 整页从下方滑入（原型 mPvIn 420ms 减速），封面单独从药丸那张长过来（FLIP 420ms）。 */
    el.classList.add('mt-pv-in');
    setTimeout(() => el.classList.remove('mt-pv-in'), 560);
    mtCoverIn($('mtPcArt'));
  }
  const info = mtPlayerShowInfo();
  const title = $('mtPcTitle');
  const sub = $('mtPcShow');
  if (title) title.textContent = info.title;
  if (sub) sub.textContent = info.show;
  const art = $('mtPcArt');
  if (art && art.dataset.key !== info.key + '|' + (state.current?.id || '')) {
    art.dataset.key = info.key + '|' + (state.current?.id || '');
    art.innerHTML = '';
    if (state.show) {
      /* 播放页封面不能只看 state.show.artwork：演示/站外节目的 show 经常没有封面，
         而目录里的节目或当前单集有。缺图时向上取一级，避免整页退回首字母块。 */
      const base = state.show;
      const cat = typeof showByKey === 'function' && base.key ? showByKey(base.key) : null;
      const ep = state.current;
      const eps = (!cat || !cat.artwork) && typeof episodesOf === 'function'
        ? (episodesOf(cat || base) || []) : [];
      const fallback = (cat && cat.artwork) || (ep && ep.img) || ((eps.find(e => e && e.img) || {}).img) || '';
      art.innerHTML = coverHTML(Object.assign({}, base, { artwork: base.artwork || fallback }),
        'mt-pc-art', 320);
      /* 播放页封面是整屏主图，`loading=lazy` 在这层里永远不触发（实测 naturalWidth 恒 0，
         整页只见首字母块）；墙上的格子继续 lazy。 */
      art.querySelectorAll('img').forEach(img => { img.loading = 'eager'; });
    }
    art.classList.toggle('is-live', !!state.stream);
  }
  // 音频元素由 00-runtime 创建，不在 DOM 里（$('audio') 恒为 null）：必须用运行时导出的 audio，
  // 否则进度条不动、播放键永远显示「播放」——看起来就是「按钮全都没反应」。
  const media = audio;
  const dur = Number(media?.duration) || Number(state.current?.duration) || 0;
  const cur = Number(media?.currentTime) || 0;
  const pct = dur ? Math.min(100, (cur / dur) * 100) : 0;
  const fill = $('mtPcFill');
  if (fill) fill.style.width = pct + '%';
  const knob = $('mtPcKnob');
  if (knob) knob.style.left = pct + '%';
  const curEl = $('mtPcCur');
  if (curEl) curEl.textContent = fmt(cur);
  const leftEl = $('mtPcLeft');
  if (leftEl) leftEl.textContent = dur ? '−' + fmt(Math.max(0, dur - cur)) : '—';
  /* 倍速芯片：改速度后立刻反映在这儿（原型芯片读的是 S.rate）。 */
  const rateChip = document.querySelector('#mtPlayerCover [data-mtpc-action="rate"] span');
  if (rateChip) rateChip.textContent = mtRateLabel();
  const toggle = $('mtPcPlay');
  const playing = !!(media && !media.paused && !media.ended);
  if (toggle) toggle.classList.toggle('playing', playing);
  el.classList.toggle('is-playing', playing);
}

/* 芯片上显示的是当前倍速（原型「1×」），不是一个叫「速度」的标签。 */
function mtRateLabel() {
  const now = Number(audio && audio.playbackRate) || 1;
  const rounded = Math.round(now * 100) / 100;
  return (Number.isInteger(rounded) ? String(rounded) : String(rounded)) + '×';
}

function mtEnsurePlayerCover() {
  if (!isMobile()) return;
  let el = $('mtPlayerCover');
  if (el) return;
  el = document.createElement('div');
  el.id = 'mtPlayerCover';
  el.className = 'mt-pcover';
  el.hidden = true;
  el.innerHTML =
    '<div class="mt-pc-grab"><button type="button" class="mt-pc-close" data-mtpc-close aria-label="收起播放器">' +
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 10.5 12 15.5 17 10.5"/></svg></button>' +
      '<span class="mt-pc-kicker">正在播放</span>' +
      '<button type="button" class="mt-pc-more" data-mtpc-more aria-label="更多">' +
      '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="6" cy="12" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="18" cy="12" r="1.7"/></svg></button></div>' +
    '<div id="customPlayerMount" class="ct-zone-mount" hidden></div>' +
    '<div class="mt-pc-artbox" id="mtPcArt"></div>' +
    '<h2 id="mtPcTitle">—</h2>' +
    '<div class="mt-pc-show" id="mtPcShow"></div>' +
    '<div class="mt-pc-seek" data-mtpc-seek><div class="mt-pc-track"><i id="mtPcFill"></i><span id="mtPcKnob" class="mt-pc-knob"></span></div>' +
      '<div class="mt-pc-times"><span class="num" id="mtPcCur">—</span><span class="num" id="mtPcLeft">—</span></div></div>' +
    '<div class="mt-pc-ctl">' +
      '<button type="button" class="mt-pc-btn" data-mtpc-prev aria-label="上一集">' +
        '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 5v14M18 6l-8 6 8 6z"/></svg></button>' +
      '<button type="button" class="mt-pc-btn skip" data-mtpc-back aria-label="后退 15 秒">−15″</button>' +
      '<button type="button" class="mt-pc-play" id="mtPcPlay" data-mtpc-toggle aria-label="播放/暂停">' +
        '<svg class="i-play" viewBox="0 0 24 24" aria-hidden="true"><path d="M8.2 5.6 19 12 8.2 18.4z"/></svg>' +
        '<svg class="i-pause" viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="5" width="3.6" height="14" rx="1.4"/><rect x="13.4" y="5" width="3.6" height="14" rx="1.4"/></svg></button>' +
      '<button type="button" class="mt-pc-btn skip" data-mtpc-forward aria-label="前进 30 秒">+30″</button>' +
      '<button type="button" class="mt-pc-btn" data-mtpc-next aria-label="下一集">' +
        '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 5v14M6 6l8 6-8 6z"/></svg></button>' +
    '</div>' +
    '<div class="mt-pc-chips">' +
      [['rate', 'i-speed', null], ['sleep', 'i-sleep', '睡眠'], ['chapter', 'i-chapter', '章节'],
       ['queue', 'i-queue', '队列'], ['translate', 'i-translate', '译文'], ['download', 'i-download', '下载'],
       ['share', 'i-share', '分享'], ['star', 'i-star', '收藏']].map(([key, icon, label]) =>
        '<button type="button" class="mp-chip icon" data-mtpc-action="' + key + '">' + mtIcon(icon) +
        '<span>' + (key === 'rate' ? mtRateLabel() : (key === 'translate' ? '译文' : label)) + '</span></button>').join('') +
    '</div>';
  document.body.appendChild(el);
  // 播放器是持久节点：它建出来之前 applyCustomTheme() 里取不到 #customPlayerMount，
  // 所以建好立刻补一次，已经在用的自定义主题才不会等到下次切换才出现。
  applyCustomTheme();

  // 遮罩显隐只认 body.player-open，但摘掉这个类的是路由渲染（异步、时机不受我们控制，
  // 实测在慢设备上会晚于 close handler 里那三次 setTimeout 同步），遮罩就留在最上层。
  // 监听 body class 里 player-open 的翻转作为兜底，任何来源的开关都能同步到。
  if (!mtPcClassObserver) {
    let wasOpen = document.body.classList.contains('player-open');
    mtPcClassObserver = new MutationObserver(() => {
      const nowOpen = document.body.classList.contains('player-open');
      if (nowOpen === wasOpen) return;
      wasOpen = nowOpen;
      mtPlayerSync();
    });
    mtPcClassObserver.observe(document.body, { attributes: true, attributeFilter: ['class'] });
  }

  const click = id => { const btn = $(id); if (btn) btn.click(); };
  el.addEventListener('click', event => {
    if (event.target.closest('[data-mtpc-close]')) {
      /* 收起播放器 = 回到它盖住的那一页。
         原来一律 goBack()：从单集页返回播放器再收起时 pageTrail 已空，会落到首页；
         现在 22 在「进播放器」那一刻记下了脚下 hash，这里直接替换当前历史项再重新路由，
         连按返回也不会再弹回播放器。 */
      const origin = mtTakePlayerOrigin();
      if (origin) {
        try {
          history.replaceState(null, '', origin);
          window.dispatchEvent(new HashChangeEvent('hashchange'));
        } catch (err) {
          goBack();
        }
      } else {
        goBack();
      }
      // 播放页遮罩的显隐由 mtPlayerSync 读 body.player-open 决定，而 goBack 只改路由、
      // 渲染是异步的：只调 goBack 时遮罩会留在最上层（模拟器实测点「收起」后整页还是播放器）。
      mtPlayerSync();
      setTimeout(mtPlayerSync, 60);
      setTimeout(mtPlayerSync, 260);
      return;
    }
    // 封面即入口：点封面/标题进阅读页（原型靠上滑，这里补一个单指可达的动作）。
    if (event.target.closest('#mtPcArt') || event.target.closest('#mtPcTitle')) { mtSetReaderMode(true); return; }
    if (event.target.closest('[data-mtpc-prev]')) { click('prevEpBtn'); return; }
    if (event.target.closest('[data-mtpc-next]')) { click('nextEpBtn'); return; }
    if (event.target.closest('[data-mtpc-toggle]')) { click('play'); return; }
    if (event.target.closest('[data-mtpc-back]')) { click('back'); return; }
    if (event.target.closest('[data-mtpc-forward]')) { click('forward'); return; }
    const action = event.target.closest('[data-mtpc-action]');
    if (action) {
      try { mtPcAction(action.dataset.mtpcAction, action); } catch (err) { console.error(err); }
      return;
    }
    if (event.target.closest('[data-mtpc-more]')) { mtPcAction('more'); }
  });

  const bar = el.querySelector('[data-mtpc-seek]');
  if (bar && !mtPcBound) {
    mtPcBound = true;
    const seek = ev => {
      const media = audio;
      if (!media || !Number.isFinite(media.duration)) return;
      const rect = bar.getBoundingClientRect();
      const pct = Math.min(1, Math.max(0, (ev.clientX - rect.left) / rect.width));
      media.currentTime = pct * media.duration;
      mtPlayerSync();
    };
    bar.addEventListener('pointerdown', ev => {
      seek(ev);
      /* 拖拽时关掉进度条 1s linear 的追赶，否则手指走、填充在后面爬 */
      document.body.classList.add('mt-seek-drag');
      const move = e2 => seek(e2);
      const up = () => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        document.body.classList.remove('mt-seek-drag');
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up, { once: true });
    });
  }
  if (audio && !audio.dataset.mtPc) {
    audio.dataset.mtPc = '1';
    ['timeupdate', 'play', 'pause', 'durationchange', 'loadedmetadata'].forEach(name =>
      audio.addEventListener(name, () => { if (document.body.classList.contains('player-open')) mtPlayerSync(); }));
  }
}

/* ---------- 播放页那排芯片：每颗都接到真动作 ----------
   原先一律 click('dockToolsBtn') / click('dockRateBtn')：那是桌面 dock 的按钮，
   手机端整块被 CSS 藏起来，点了等于没点（用户看到的就是「所有按钮都无效」）。
   现在直接调 05 的能力；速度和睡眠用覆盖层自己的小面板，不再依赖桌面 sheet。 */
function mtPcCurrent() {
  const show = state.show;
  const ep = state.current;
  if (!show || !ep) return null;
  return { show, ep, slug: show.slug || show.key || '' };
}

function mtPcSheet(title, rows) {
  /* 面板挂在 body 上，不依赖播放页存在——底栏长按菜单里的「睡眠定时 / 播放速度」
     在首页也能开（原型 dockMenuAct 就是从任意页 S.pcOpen=true 起这张浮层）。
     以前这里 `if (!$('mtPlayerCover')) return`，冷启动在首页长按胶囊点睡眠，
     面板永远不出现、也没有 toast，看着就是死键。 */
  if (!isMobile()) return;
  const old = $('mtPcSheet');
  if (old) old.remove();
  const sheet = document.createElement('div');
  sheet.id = 'mtPcSheet';
  sheet.className = 'mt-pcs';
  sheet.innerHTML = '<div class="mt-pcs-scrim" data-pcs-close></div>' +
    '<div class="mt-pcs-panel"><span class="mt-pcs-grab"></span>' +
    '<div class="mt-pcs-head"><h3>' + esc(title) + '</h3>' +
      '<button type="button" class="mt-pcs-x" data-pcs-close aria-label="关闭">' +
        mtIcon('i-close') + '</button></div>' +
    /* 原型这组行装在一张圆角卡里（.msheet-actlist），面板左右各留 16——原来行直接铺在
       面板上、面板内边距 8/34，跟原型的密度与留白都对不上。 */
    '<div class="mt-pcs-body"><div class="mt-pcs-list">' +
    rows.map((row, i) => '<button type="button" class="mt-pcs-row' + (row.on ? ' on' : '') + '" data-pcs="' + i + '">' +
      (row.icon ? '<span class="mt-pcs-ic">' + mtIcon(row.icon) + '</span>' : '') +
      '<span class="mt-pcs-t">' + esc(row.label) + '</span>' +
      (row.value ? '<span class="mt-pcs-v">' + esc(row.value) + '</span>' : '') +
      (row.on && !row.quietOn ? '<i>当前</i>' : '') +
      '<span class="mt-pcs-chev">' + MP_CHEV + '</span>' +
      '</button>').join('') +
    '</div></div>' +
    '</div>';
  /* 挂 body 而不是播放器封面：封面层带 transform（进场/收起动画），
     会让 position:fixed 的浮层改以它为包含块——面板贴在半屏、底行被切掉。 */
  document.body.appendChild(sheet);
  /* 关闭先播 240ms 退场再摘节点（原型 mSheetOut）；直接 remove 会让浮层瞬间消失 */
  const closeSheet = () => {
    if (sheet.classList.contains('mt-pcs-out')) return;
    sheet.classList.add('mt-pcs-out');
    setTimeout(() => sheet.remove(), 240);
  };
  sheet.addEventListener('click', event => {
    if (event.target.closest('[data-pcs-close]')) { closeSheet(); return; }
    const rowEl = event.target.closest('[data-pcs]');
    if (!rowEl) return;
    const row = rows[Number(rowEl.dataset.pcs)];
    closeSheet();
    if (row && row.run) { try { row.run(); } catch (err) { console.error(err); } }
  });
}

/* ---------- 分享（原型「分享」抽屉四行）---------
   原型 1641 那张 sheet2='share'：复制单集链接 / 复制当前位置（0:14）/ 系统分享 / 生成分享卡。
   这里原来一点就复制链接、只弹一个 toast——用户点「分享」看不见任何分享界面。
   节目页右上圆钮、单集页「分享」chip、播放页「⋯ → 分享」三个入口共用这一张。 */
function mtShareContext() {
  const parts = mtHashArgs();
  const page = parts[0] || '';
  const base = location.origin + location.pathname;
  if (page === 'podcast' || page === 'show') {
    const show = showByKey(parts[1] || '');
    if (!show) return null;
    const slug = show.slug || show.key || parts[1] || '';
    return {
      link: base + '#/podcast/' + encodeURIComponent(slug),
      title: show.title || show.name || '节目',
      sub: '节目',
      pos: null,
    };
  }
  /* 在听直播时「正在播放」是一条伪 current（show.slug='radio'、id='radio:<台>'）：
     照单集拼出来是 `#/episode/radio/radio%3A…`，点开什么都没有。直播分享给电台页。 */
  if (state.stream && state.stream.id) {
    return { link: base + '#/radio', title: state.stream.name || '电台直播', sub: '电台 · 直播', pos: null };
  }
  const cur = mtPcCurrent();
  if (!cur) return null;
  const playingSame = state.current && cur.ep && state.current.id === cur.ep.id;
  const pos = playingSame && audio ? Number(audio.currentTime) || 0 : 0;
  return {
    link: base + '#/episode/' + encodeURIComponent(cur.slug) + '/' + encodeURIComponent(cur.ep.id),
    title: cur.ep.title || '未命名单集',
    sub: cur.show.title || cur.show.name || '',
    pos,
  };
}

function mtCopyText(text, okText) {
  Promise.resolve(copyPlain(text))
    .then(() => showToast(okText, 1600))
    .catch(() => showToast('复制失败', 1600));
}

function mtSystemShare(ctx) {
  const payload = { title: ctx.title, text: ctx.title + ' · ' + ctx.sub, url: ctx.link };
  try {
    if (navigator.share) {
      navigator.share(payload).catch(() => {});
      return;
    }
  } catch (err) {}
  /* 浏览器 / 没有分享面板的 WebView：别装作发出去了，说明一句并把链接放进剪贴板 */
  mtCopyText(ctx.link, '这个环境没有系统分享，链接已复制');
}

/* 分享卡：原型这一行只弹 toast（「生成分享卡」是设计稿占位），这里真画一张卡——
   封面缩写块 + 标题 + 节目 · 位置 + 链接，配一行「复制卡片文案」，不假装能存图。 */
function mtShareCardSheet(ctx) {
  const initials = String(ctx.title || '?').replace(/[^\p{L}\p{N}]/gu, '').slice(0, 2).toUpperCase() || '·';
  const posLabel = ctx.pos ? fmt(Math.round(ctx.pos)) : '';
  const card =
    '<div class="mt-share-card">' +
      '<div class="mt-share-art"><span>' + esc(initials) + '</span></div>' +
      '<b class="mt-share-ct">' + esc(ctx.title) + '</b>' +
      '<span class="mt-share-cs">' + esc([ctx.sub, posLabel && ('从 ' + posLabel + ' 开始')].filter(Boolean).join(' · ')) + '</span>' +
      '<span class="mt-share-cu">' + esc(ctx.link.replace(/^https?:\/\//, '')) + '</span>' +
    '</div>';
  const rows = [{ label: '复制卡片文案', icon: mtRdIcon('note'), run: () => {
    mtCopyText('《' + ctx.title + '》\n' + ctx.sub + (posLabel ? ' · 从 ' + posLabel + ' 开始' : '') + '\n' + ctx.link, '卡片文案已复制');
  } }];
  const sheet = mtRdSheetHost('分享卡', card + mtRdSheetRows(rows), 'mt-sht-tight');
  sheet.addEventListener('click', event => {
    const rowEl = event.target.closest('[data-mt-sht-row]');
    if (!rowEl) return;
    const row = rows[Number(rowEl.dataset.mtShtRow)];
    mtRdSheetClose();
    if (row && row.run) { try { row.run(); } catch (err) { console.error(err); } }
  });
}

function mtShareSheet() {
  if (!isMobile()) return;
  const ctx = mtShareContext();
  if (!ctx) { showToast('还没有可分享的内容', 1600); return; }
  const posLabel = fmt(Math.round(ctx.pos || 0));
  const rows = [
    { label: '复制单集链接', icon: mtRdIcon('link'), run: () => mtCopyText(ctx.link, '链接已复制') },
    /* 原型这一行无论有没有播过都在（值就是当前位置，没播过就是 0:00） */
    { label: '复制当前位置', value: posLabel, icon: mtRdIcon('clock'), run: () =>
      mtCopyText(ctx.link + '\n从 ' + posLabel + ' 开始', '已复制（含当前位置）') },
    { label: '系统分享', icon: mtRdIcon('share'), run: () => mtSystemShare(ctx) },
    { label: '生成分享卡', icon: mtRdIcon('grid'), run: () => mtShareCardSheet(ctx) },
  ];
  const sheet = mtRdSheetHost('分享', mtRdSheetRows(rows), 'mt-sht-tight');
  sheet.addEventListener('click', event => {
    const rowEl = event.target.closest('[data-mt-sht-row]');
    if (!rowEl) return;
    const row = rows[Number(rowEl.dataset.mtShtRow)];
    mtRdSheetClose();
    if (row && row.run) { try { row.run(); } catch (err) { console.error(err); } }
  });
}

const MT_PC_RATES = [0.8, 1, 1.2, 1.5, 1.8, 2];

function mtPcAction(kind) {
  const cur = mtPcCurrent() || {};
  const toEp = () => {
    if (!cur) { showToast('还没有正在播放的单集', 1600); return; }
    navigate('episode/' + encodeURIComponent(cur.slug) + '/' + encodeURIComponent(cur.ep.id));
  };
  /* 「更多」：原型是一个六行的底部浮层（查看节目 / 收藏这一集 / 睡眠定时 / 播放速度 /
     打开文字稿 / 分享），右边带当前值。原来是直接 navigate 去单集页——播放页当场关掉，
     用户只是点了个「⋯」，却回到了上一页。 */
  if (kind === 'more') {
    if (!cur) { showToast('还没有正在播放的单集', 1600); return; }
    const isFav = () => {
      try { return !!(layerValue('05-transport-transcript-nav', 'isFavorite')(cur.slug, cur.ep.id)); } catch (err) { return false; }
    };
    const rate = () => {
      const p = lazyFn('05-transport-transcript-nav', 'readJSON') || (() => ({}));
      try {
        const prefs = p('myt-prefs', {}) || {};
        const r = Number(prefs.speed || prefs.rate || 1) || 1;
        /* 原型右侧值是「1×」不是「1.0×」；非整数档才带一位小数 */
        return (r === 1 ? '1' : String(Math.round(r * 10) / 10)) + '×';
      } catch (err) { return '1×'; }
    };
    const sleepLeft = () => {
      const until = Number(app.sleepUntil) || 0;
      return until > Date.now() ? Math.max(1, Math.ceil((until - Date.now()) / 60000)) + '′' : '关闭';
    };
    mtPcSheet('更多', [
      { icon: 'i-info', label: '查看节目', run: toEp },
      { icon: 'i-star', label: isFav() ? '取消收藏这一集' : '收藏这一集', run: () => {
        try {
          const on = layerValue('05-transport-transcript-nav', 'toggleFavorite')(cur.slug, cur.ep.id);
          showToast(on ? '已收藏这一集' : '已取消收藏');
          mtPlayerSync();
        } catch (err) {}
      } },
      { icon: 'i-sleep', label: '睡眠定时', value: sleepLeft(), run: () => mtPcAction('sleep') },
      { icon: 'i-speed', label: '播放速度', value: rate(), run: () => mtPcAction('rate') },
      { icon: 'i-note', label: '打开文字稿', run: () => mtSetReaderMode(true) },
      { icon: 'i-share', label: '分享', run: () => mtPcAction('share') },
    ]);
    return;
  }
  /* 章节 / 队列：原型（pv-cover 的 .chips）里都是**盖在播放器上的浮层**，
     点了不该把人踢回单集页 / 队列页——原来这两颗 chip 直接 navigate 走，播放页当场关掉，
     只能靠迷你条回去（模拟器实测）。 */
  if (kind === 'chapter') {
    if (!cur) { showToast('还没有正在播放的单集', 1600); return; }
    const chapters = Array.isArray(cur.ep.chapters) ? cur.ep.chapters : [];
    if (!chapters.length) { showToast('这一集没有章节数据', 1600); return; }
    const now = Number(audio && audio.currentTime) || 0;
    let curIdx = 0;
    chapters.forEach((chapter, i) => { if (now + 0.5 >= Number(chapter.start || chapter.t || 0)) curIdx = i; });
    mtPcSheet('章节', chapters.map((chapter, i) => {
      const at = Math.max(0, Number(chapter.start || chapter.t || 0) || 0);
      return {
        label: fmt(at) + '  ' + (chapter.title || chapter.name || ('第 ' + (i + 1) + ' 章')),
        on: i === curIdx,
        run: () => {
          try { audio.currentTime = Math.min(at, Number.isFinite(audio.duration) ? audio.duration : at); } catch (err) {}
          mtPlayerSync();
        },
      };
    }));
    return;
  }
  if (kind === 'queue') {
    const items = Array.isArray(app.queue) ? app.queue : [];
    if (!items.length) { showToast('队列是空的。在单集页点「加入队列」，或在播客页的单集行点「队列」', 1600); return; }
    mtPcSheet('接下来播放（' + items.length + '）', items.slice(0, 20).map(item => ({
      label: item.title || item.ep || '(无标题)',
      run: () => {
        // 和队列页的行走同一条 playTarget：失败要说话，别让点了像没反应
        const target = playTarget(item.key, item.ep);
        if (!target || !target.ok) { notifyPlayTargetFailure(target || {}); return; }
        mtPlayerSync();
      },
    })));
    return;
  }
  if (kind === 'rate') {
    const now = Number(audio && audio.playbackRate) || 1;
    mtPcSheet('播放速度', MT_PC_RATES.map(rate => ({
      icon: 'i-play',
      label: (Math.round(rate * 100) / 100) + '×',
      on: Math.abs(now - rate) < 0.01,
      /* 原型这一行是「浅一档的底」，不写「当前」两个字（睡眠定时同理） */
      quietOn: true,
      run: () => { applyRate(rate); showToast('播放速度 ' + rate + '×', 1600); },
    })));
    return;
  }
  if (kind === 'sleep') {
    /* 原型五档：关 / 15 分钟 / 30 分钟 / 1 小时 / 播完本集；每行前是时钟图标盒，
       当前那一档用浅底标出来。原来的六档（45 / 60 / 关闭）文案和原型不一样。 */
    const quick = [['off', '关'], ['15', '15 分钟'], ['30', '30 分钟'], ['60', '1 小时'], ['end', '播完本集']];
    const sleepOn = !!(app.sleepUntil || app.sleepEnd);
    mtPcSheet('睡眠定时', quick.map(([value, label]) => ({
      icon: 'i-sleep',
      label,
      on: value === 'off' ? !sleepOn : (value === 'end' ? !!app.sleepEnd
        : !!(app.sleepUntil && Math.abs((app.sleepUntil - Date.now()) / 60000 - Number(value)) < 1)),
      quietOn: true,
      run: () => {
        // 真入口有两处：设置页「睡眠定时」那排 chip（#sleepOptions [data-sleep]），以及
        // 桌面 dock 的循环键（手机端被 CSS 藏掉）。旧路径找的 [data-sleep-quick] 在整套
        // 标记里根本不存在 —— 点了只会弹「入口不可用」，睡眠芯片等于空响（门禁实测）。
        const chip = document.querySelector('[data-sleep-quick="' + value + '"]')
          || document.querySelector('#sleepOptions [data-sleep="' + value + '"]');
        if (chip) { chip.click(); return; }
        const setSleep = lazyFn('10-desktop-bridge-tail', 'setSleep');
        if (typeof setSleep === 'function') { setSleep(value); return; }
        showToast('睡眠定时入口不可用', 1600);
      },
    })));
    return;
  }
  if (!cur) { showToast('还没有正在播放的单集', 1600); return; }
  if (kind === 'translate') { mtSetReaderMode(true); return; }
  if (kind === 'download') { mtDownloadSheet(cur.show, cur.ep); return; }
  if (kind === 'share') {
    mtShareSheet();
    return;
  }
  if (kind === 'star') {
    const on = toggleFavorite(cur.slug, cur.ep.id);
    const label = document.querySelector('[data-mtpc-action="star"] span');
    if (label) label.textContent = on ? '已收藏' : '收藏';
    showToast(on ? '已加入收藏' : '已取消收藏', 1600);
  }
}

// 二级页/首页里那些「重绘就换节点」的按钮，统一用 document 级代理（只绑一次）。
/* 手机「导入音频」：原型是一张三行抽屉（从文件选择 / 从链接导入 / 录一段）。
   本版只有「选文件」是真能力（安卓走系统选择器，桌面走文件夹）；
   链接导入与边录边转写在这个版本还没有接入，点了要说清楚，不装作能导。 */
function mtImportAudioSheet() {
  const rows = [
    { label: '从文件选择', value: 'mp3 / m4a / wav', icon: mtRdIcon('folder'), run: () => {
      mtRdSheetClose();
      const fn = lazyFn('07-routes-pages', 'importLocalFolder');
      if (fn) { try { fn(); } catch (err) { console.error(err); } }
      else showToast('这个环境没有本地文件权限', 1800);
    } },
    { label: '从链接导入', value: '直链或分享链接', icon: mtRdIcon('link'), run: () => {
      showToast('这个版本还没有从链接导入，先用「从文件选择」导入本地音频', 2600);
    } },
    { label: '录一段', value: '边录边转写', icon: mtRdIcon('radio'), run: () => {
      showToast('这个版本还没有边录边转写', 2000);
    } },
  ];
  const sheet = mtRdSheetHost('导入音频', mtRdSheetRows(rows) +
    '<div class="mt-sht-foot">导入的文件只存在本机，文字稿可以在本机用 whisper 转。</div>', 'mt-sht-tight');
  mtRdSheetBindRows(sheet, rows);
}

/* 手机「添加播客」：原型是「添加订阅」抽屉（地址框 + 订阅这个地址 / 从 OPML 导入 /
   推荐 The Daily / 推荐 Hidden Brain + 底部说明）。原来这里点 ＋ 会拉起桌面的三页签模态
   （RSS 链接 / 粘贴内容 / OPML 文件），在 360 宽的手机上是另一套长相。 */
function mtAddFeedSheet() {
  const rows = [
    { label: '订阅这个地址', icon: mtRdIcon('plus'), keepOpen: true, run: () => {
      const input = document.querySelector('#mtAddrssInput');
      const url = String((input && input.value) || '').trim();
      if (!url) { showToast('先粘贴 RSS 地址或节目链接', 1600); return; }
      mtRdSheetClose();
      const add = lazyFn('10-desktop-bridge-tail', 'addFeedFromUrl');
      if (add) { try { add(url); } catch (err) { console.error(err); } }
    } },
    { label: '从 OPML 导入', icon: mtRdIcon('download'), run: () => {
      const file = document.getElementById('opmlFile');
      if (file) file.click();
      else showToast('这个环境没有文件选择器', 1600);
    } },
    { label: '推荐：The Daily', icon: mtRdIcon('spark'), run: () => mtGoPodcast('the-daily') },
    { label: '推荐：Hidden Brain', icon: mtRdIcon('spark'), run: () => mtGoPodcast('hidden-brain') },
  ];
  const sheet = mtRdSheetHost('添加订阅',
    '<div class="mt-sht-field"><span class="mt-sht-fic">' + mtRdIcon('search') + '</span>' +
      '<input id="mtAddrssInput" type="url" placeholder="粘贴 RSS 地址或节目链接" autocomplete="off" spellcheck="false" aria-label="粘贴 RSS 地址或节目链接"></div>' +
    mtRdSheetRows(rows) +
    '<div class="mt-sht-foot">支持 RSS / Atom / Apple 播客链接；本站内置节目会自动匹配文字稿。</div>',
    'mt-sht-tight');
  sheet.addEventListener('click', event => {
    const rowEl = event.target.closest('[data-mt-sht-row]');
    if (!rowEl) return;
    const row = rows[Number(rowEl.dataset.mtShtRow)];
    if (row && row.run) { try { row.run(); } catch (err) { console.error(err); } }
  });
}

function mtGoPodcast(slug) {
  mtRdSheetClose();
  try {
    const show = showByKey(slug);
    if (show) { navigate('podcast/' + encodeURIComponent(show.slug || slug)); return; }
  } catch (err) {}
  navigate('podcast/' + encodeURIComponent(slug));
}

/* ---------- 下载（原型 SHEETS.download 四行）---------
   原型：点单集页「下载」先开抽屉——下载这一集（右侧时长）/ 连文字稿一起存（开关）/
   只在 Wi-Fi 下下载（开关）/ 下载队列（N 集 · 体积）→ 下载页。
   本版原来点一下就直接进下载队列，没有这层；四行里的两个开关也没有落盘处。 */
const MT_DL_SUB_KEY = 'myt-dl-with-transcript';
/* 落盘一律走 15-store（架构门禁：21 层不许直连存储）。 */
function mtDlRead(key, fallback) {
  try {
    const read = lazyFn('15-store', 'readJSON');
    if (typeof read === 'function') return read(key, fallback);
  } catch (err) {}
  return fallback;
}
function mtDlWrite(key, value) {
  try {
    const write = lazyFn('15-store', 'writeJSON');
    if (typeof write === 'function') return write(key, value);
  } catch (err) {}
  return false;
}
function mtDlWithTranscript() {
  /* 原型默认勾上：下载时顺手把文字稿一起存下来，只有用户手动关过才不存。 */
  return mtDlRead(MT_DL_SUB_KEY, true) !== false;
}
function mtDlDuration(show, ep) {
  let dur = mtSeconds(ep && (ep.duration || ep.dur));
  if (!dur) {
    try {
      const all = readAllProgress();
      const rec = all && all[(show.slug || show.key) + ':' + ep.id];
      dur = Number(rec && rec.d) || 0;
    } catch (err) {}
  }
  return dur;
}
function mtDlQueueValue() {
  let n = 0;
  let bytes = 0;
  try {
    offlineEntries().forEach(rec => {
      n += 1;
      bytes += (Number(rec.size) || 0) + (Number(rec.transcriptSize) || 0);
    });
    /* 正在下的也算进「队列」：体积用 total-got 的剩余部分，拿不到就只算集数。 */
    if (app.downloadProgress && app.downloadProgress.forEach) {
      app.downloadProgress.forEach(p => {
        if (!p || p.phase === 'asr') return;
        n += 1;
        bytes += Math.max(0, (Number(p.total) || 0) - (Number(p.got) || 0));
      });
    }
  } catch (err) {}
  if (!n) return '还没有下载';
  return n + ' 集' + (bytes ? ' · 剩余 ' + fmtBytes(bytes) : '');
}
function mtDlWifiOnly() {
  /* 先读落盘值：toggleWifiOnly 走 savePrefs 写 myt-prefs，运行时的 prefs 对象
     可能已被 replacePrefs 换掉，内存里那份不一定和盘上同步。 */
  try {
    const saved = mtDlRead('myt-prefs', null);
    if (saved && saved.wifiOnlyDownload !== undefined) return saved.wifiOnlyDownload !== false;
  } catch (err) {}
  try {
    const p = lazyFn('00-runtime', 'prefs');
    return !(p && p.wifiOnlyDownload === false);
  } catch (err) { return true; }
}
function mtDownloadSheet(show, ep) {
  if (!show || !ep) { showToast('找不到这一集', 1600); return; }
  const wifiOn = mtDlWifiOnly();
  const dur = mtDlDuration(show, ep);
  const rows = [
    { icon: mtRdIcon('download'), label: '下载这一集', value: dur ? mpDur(dur) : '—',
      run: () => {
        Promise.resolve(downloadEpisode(show, ep))
          .then(() => {
            if (mtDlWithTranscript()) {
              const keep = lazyFn('05-transport-transcript-nav', 'saveOfflineTranscript');
              if (keep) { try { keep(show, ep); } catch (err) {} }
            }
            showToast('已加入下载队列', 1600);
            try { navigate('downloads'); } catch (err) {}
          })
          .catch(() => showToast('下载失败', 1600));
      } },
    { icon: mtRdIcon('book'), label: '连文字稿一起存', sw: mtDlWithTranscript(), keepOpen: true,
      run: () => {
        const next = !mtDlWithTranscript();
        mtDlWrite(MT_DL_SUB_KEY, next);
        const sw = document.querySelector('.mt-sht [data-mt-sht-row="1"] .mt-sht-sw');
        if (sw) sw.classList.toggle('on', next);
        showToast(next ? '下载时会一起存文字稿' : '只下音频', 1400);
      } },
    { icon: mtRdIcon('download'), label: '只在 Wi-Fi 下下载', sw: wifiOn, keepOpen: true,
      run: () => {
        const toggle = lazyFn('05-transport-transcript-nav', 'toggleWifiOnly');
        if (toggle) { try { toggle(); } catch (err) {} }
        const now = mtDlWifiOnly();
        const sw = document.querySelector('.mt-sht [data-mt-sht-row="2"] .mt-sht-sw');
        if (sw) sw.classList.toggle('on', now);
      } },
    { icon: mtRdIcon('queue'), label: '下载队列', value: mtDlQueueValue(),
      run: () => { try { navigate('downloads'); } catch (err) {} } },
  ];
  const sheet = mtRdSheetHost('下载', mtRdSheetRows(rows), 'mt-sht-tight');
  mtRdSheetBindRows(sheet, rows);
  /* 顶栏那颗下载动作和单集页 chip 都是「重绘就换节点」的，绑定统一走 document 代理。 */
}

function mtDlContextFrom(el) {
  const key = el && el.dataset ? el.dataset.key : '';
  if (!key) return null;
  const epId = el.dataset.ep || '';
  try {
    const show = showByKey(key);
    if (!show) return null;
    const ep = episodesOf(show).find(x => String(x.id) === String(epId));
    return ep ? { show, ep } : null;
  } catch (err) { return null; }
}

/* 「添加播客」的唯一入口还是桌面侧栏那颗按钮，手机大标题里的 ＋ 只是
   同一动作的第二个门脸；找不到入口就什么也不做，别让点击变成空响。 */
function mtOpenAddFeed() {
  if (isMobile()) { mtAddFeedSheet(); return true; }
  const add = document.querySelector('[data-action="add-feed"], #sidebarAdd, [data-add-feed]');
  if (add) add.click();
  return !!add;
}

function mtBindSectionDelegates() {
  if (!document.body.dataset.mtReadEp) {
    document.body.dataset.mtReadEp = '1';
    // 捕获阶段：单集页里别的模块会在冒泡阶段 stopPropagation，冒泡监听收不到这一下。
    document.addEventListener('click', event => {
      if (event.target.closest('[data-read-episode]')) mtOpenReaderForCurrentEpisode();
    }, true);
  }
  // 首页空态的三步引导：1/2 都走「添加 RSS」，3 去发现页。
  // 绑定标记不能写成 data-mt-onboard —— body 上挂了这个属性后，closest() 会让
  // 页面上任何一次点击都命中 body，于是点底栏也会弹「添加播客」。
  if (!document.body.dataset.mtOnboardBound) {
    document.body.dataset.mtOnboardBound = '1';
    document.addEventListener('click', event => {
      const step = event.target.closest('[data-mt-onboard]');
      if (!step || step === document.body) return;
      const kind = step.dataset.mtOnboard;
      if (kind === 'discover') { try { navigate('discover'); } catch (err) {} return; }
      if (kind === 'wall') { try { navigate('library'); } catch (err) {} return; }
      if (kind === 'local') { try { navigate('local'); } catch (err) {} return; }
      if (kind !== 'builtin' && kind !== 'rss') return;
      mtOpenAddFeed();
    });
  }
  // 大标题右侧的 ＋（播客库、电台）：和空态引导第 2 步是同一个动作。
  // 原来只画了图标没接动作，点了没反应。
  if (!document.body.dataset.mtAddBound) {
    document.body.dataset.mtAddBound = '1';
    document.addEventListener('click', event => {
      if (!event.target.closest('[data-mtadd]')) return;
      /* 电台页那颗「＋」标的是「添加电台」：原型是 addStation 浮层（搜索 / 按城市 /
         粘贴直播流 / OPML），不是播客的「添加订阅」抽屉。非墙态（别的主题）才走到这里。 */
      if (mtHashArgs()[0] === 'radio') { mtRadioAddSheet(); return; }
      mtOpenAddFeed();
    });
  }
  // 设置 · 订阅与 RSS 里的「添加 RSS」、以及各页里散落的 data-action="add-feed"
  // 原来直通桌面弹窗 openAddFeed：手机上会弹出一张带三个 chip 的表单，
  // 和原型「添加订阅」四行抽屉是两副面孔。cover-tint 下统一改走抽屉。
  if (!document.body.dataset.mtAddFeedRoute) {
    document.body.dataset.mtAddFeedRoute = '1';
    document.addEventListener('click', event => {
      const opener = event.target.closest('[data-action="add-feed"], #rssAddBtn, #libAddBtn, #discoverAddBtn');
      if (!opener || !isMobile()) return;
      const ct = window.__mtCoverTint;
      if (!ct || typeof ct.ctOn !== 'function' || !ct.ctOn()) return;
      event.preventDefault(); event.stopPropagation();
      mtAddFeedSheet();
    }, true);
  }
  // 电台错误态里的「重试」：20-radio 的委托挂在 #page-radio 上（会先于 document
  // 冒泡监听执行），手机这边要在捕获阶段截住，才能先给一句 toast 反馈再重拉。
  // 绑定标记不能写成 data-mt-radio-retry —— 挂到 body 上后，closest() 会让页面上
  // 任何一次点击都命中 body，整站的点都停在这一层（实测：首页空态的按钮全部点不动）。
  if (!document.body.dataset.mtRadioRetryBound) {
    document.body.dataset.mtRadioRetryBound = '1';
    document.addEventListener('click', event => {
      const btn = event.target.closest('[data-mt-radio-retry]');
      if (!btn || !isMobile()) return;
      event.preventDefault(); event.stopPropagation();
      showToast('正在重新连接电台目录…', 1400);
      try {
        const load = layerValue('20-radio', 'radioLoad');
        if (typeof load === 'function') load(true);
      } catch (err) {}
    }, true);
  }
  // 单集页那颗「下载」chip：原型先开四行抽屉（这一集的时长 / 连文字稿 / 仅 Wi-Fi / 队列）。
  // 原来直通 10 层的 data-offline-episode → 立刻开始下载，抽屉根本没出现过。
  if (!document.body.dataset.mtDlSheet) {
    document.body.dataset.mtDlSheet = '1';
    document.addEventListener('click', event => {
      const chip = event.target.closest('[data-offline-episode]');
      if (!chip || !isMobile()) return;
      const ct = window.__mtCoverTint;
      if (!ct || typeof ct.ctOn !== 'function' || !ct.ctOn()) return;
      event.preventDefault(); event.stopPropagation();
      const ctx = mtDlContextFrom(chip);
      if (ctx) mtDownloadSheet(ctx.show, ctx.ep);
    }, true);
  }
  // 外观分组里的「封面墙镜头档位」行：抽屉在这个模块里，面板挂在设置页里，
  // 所以只能走 document 级委托（挂 #mtSettingsBody 收不到）。
  if (!document.body.dataset.mtWallZoomBound) {
    document.body.dataset.mtWallZoomBound = '1';
    document.addEventListener('click', event => {
      if (!event.target.closest('[data-mt-wallzoom]')) return;
      mtWallZoomSheet();
    });
  }
  /* 设置二级页的下拉行：手机端点行开详情抽屉（原型 mp-setrow），
     不再把 select 摊在行里。原 select 只作为保存/门禁的真相源留在 DOM。 */
  if (!document.body.dataset.mtSetDetailBound) {
    document.body.dataset.mtSetDetailBound = '1';
    document.addEventListener('click', event => {
      if (!isMobile()) return;
      const row = event.target.closest('#page-settings .settings-pane .setting-row.mt-set-link');
      if (!row || event.target.closest('select')) return;
      event.preventDefault();
      if (row.classList.contains('mt-set-field')) { mtSettingFieldSheet(row); return; }
      if (row.classList.contains('mt-set-range')) { mtSettingRangeSheet(row); return; }
      if (row.classList.contains('mt-set-action') || row.classList.contains('mt-set-actions')) { mtSettingActionSheet(row); return; }
      mtSettingSelectSheet(row);
    });
  }
  // 「画了但没人接」的控件统一在这里收口（2026-12-06 第七轮清单）。
  // 这些按钮所在的 host 会被 07 的 renderXxx 整块 innerHTML 重写，挂在 host 上的监听器
  // 会跟着节点一起消失（节目页就是这么整页点不动的）；一律 document 级委托 + 一次注册。
  if (!document.body.dataset.mtPageCtl) {
    document.body.dataset.mtPageCtl = '1';
    document.addEventListener('click', event => {
      const el = event.target;
      if (!el || !el.closest) return;
      const libChipBtn = el.closest('[data-libchip]');
      if (libChipBtn) { libChip = libChipBtn.dataset.libchip; paintLibraryMobile(); return; }
      const libViewBtn = el.closest('[data-libview]');
      if (libViewBtn) {
        libView = libViewBtn.dataset.libview === 'list' ? 'list' : 'grid';
        paintHomeHead('library');
        paintLibraryMobile();
        return;
      }
      const discChipBtn = el.closest('[data-discchip]');
      if (discChipBtn) { discChip = discChipBtn.dataset.discchip; paintDiscoverMobile(); return; }
      /* 排行榜标题右侧那颗：以前写死 data-route="search"，一点就落到搜索页
         （用户报「排行榜点击是其他页面」）。现在开榜单浮层，不换页。 */
      if (el.closest('[data-mtchart="open"]')) { mtChartSheetOpen(true); return; }
      /* 「去启用文字稿模块」这类直达某组设置的按钮：先换页再等设置页长出那一组。 */
      const paneGo = el.closest('[data-mt-pane]');
      if (paneGo) { mtGotoSettingsPane(paneGo.dataset.mtPane); return; }
      const podMore = el.closest('.mp-podmore');
      if (podMore) {
        const body = podMore.closest('.mt-home-body');
        const desc = body && body.querySelector('.mp-poddesc');
        if (desc) { desc.textContent = String(showByKey(mtHashArgs()[1])?.description || ''); podMore.remove(); }
        return;
      }
      const podFilter = el.closest('[data-pod-filter]');
      if (podFilter) {
        app.epFilter = podFilter.dataset.podFilter;
        paintPodcastMobile();
        return;
      }
      if (el.closest('[data-pod-play]')) { mtPlayLatestOfShow(); return; }
      /* 节目页右上分享圆钮：原型 data-sheet2="share"，开同一张四行分享抽屉。 */
      if (el.closest('#mtShowShare')) {
        mtShareSheet();
        return;
      }
      /* 单集页「分享」chip：原型开同一张分享抽屉（四行），不是「点了静默复制」 */
      if (el.closest('[data-mt-share]')) {
        mtShareSheet();
        return;
      }
      const chap = el.closest('[data-mtchap]');
      if (chap) { mtSeekChapter(chap); return; }
      const day = el.closest('[data-stday]');
      if (day) { mtStatsDay(day); }
    });
  }
  mtBindQueueDrag();
}

/* 节目页「最新一集」：playTarget 只验「还在不在」，真正起播是 10 的 playEpisode。 */
function mtPlayLatestOfShow() {
  const slug = mtHashArgs()[1] || '';
  const show = showByKey(slug);
  const ep = show && episodesOf(show)[0];
  if (!ep) { showToast('这档节目还没有单集。'); return; }
  const target = playTarget(slug, ep.id);
  if (!target.ok) { notifyPlayTargetFailure(target); return; }
  try {
    const start = lazyFn('10-desktop-bridge-tail', 'playEpisode');
    if (start) start(slug, ep.id);
  } catch (err) {}
}

/* 单集页章节行：同一集直接跳，别的集先起播再落到该时间点。
   不用 05 的 seekChapter(i)：它读的是 state.chapters，只在「正在播这一集」时才有值。 */
function mtSeekChapter(btn) {
  const parts = mtHashArgs();
  const slug = parts[1] || '';
  const epId = parts.slice(2).join('/');
  const start = Math.max(0, Number(btn.dataset.mtchapStart) || 0);
  const cur = state.current || {};
  const curShow = state.show || {};
  const same = String(cur.id || '') === epId && String(curShow.slug || '') === slug;
  if (same) {
    try { audio.currentTime = start; audio.play().catch(() => {}); } catch (err) {}
    return;
  }
  const target = playTarget(slug, epId);
  if (!target.ok) { notifyPlayTargetFailure(target); return; }
  try {
    const play = lazyFn('10-desktop-bridge-tail', 'playEpisode');
    if (play) play(slug, epId, start);
  } catch (err) {}
}

/* 统计页「点一天看明细」：这一天的收听记录按时间倒序列出来。 */
function mtStatsDay(btn) {
  const ts = Number(btn.dataset.stday) || 0;
  const host = btn.closest('.mt-home-body') || document;
  const week = btn.closest('.st-week');
  let box = host.querySelector('#mtStDay');
  const same = box && !box.hidden && box.dataset.day === String(ts);
  host.querySelectorAll('.st-day.sel').forEach(el => el.classList.remove('sel'));
  if (!box) {
    box = document.createElement('div');
    box.id = 'mtStDay';
    box.className = 'st-detail';
    (week && week.parentElement ? week.parentElement : host).appendChild(box);
  }
  if (same) { box.hidden = true; box.dataset.day = ''; return; }
  const all = readAllProgress();
  const rows = Object.entries(all)
    .map(([key, rec]) => Object.assign({ key }, rec))
    .filter(rec => Number(rec.at) >= ts && Number(rec.at) < ts + 86400000)
    .sort((a, b) => Number(b.at) - Number(a.at));
  const d = new Date(ts);
  box.dataset.day = String(ts);
  box.hidden = false;
  btn.classList.add('sel');
  box.innerHTML = '<div class="st-detail-h">' + (d.getMonth() + 1) + '月' + d.getDate() + '日 · ' +
    (rows.length ? rows.length + ' 条记录' : '没有记录') + '</div>' +
    (rows.length ? rows.slice(0, 8).map(rec =>
      '<div class="st-detail-row"><span class="st-detail-t">' + esc(rec.title || '（无标题）') + '</span>' +
      '<span class="st-detail-s">' + esc(rec.show || rec.key || '') + '</span>' +
      '<span class="st-detail-h2">' + Math.max(1, Math.round((Number(rec.t) || 0) / 60)) + ' 分钟</span></div>').join('')
      : '<div class="mp-empty" style="padding:10px 0">这一天没有收听记录。</div>');
}

/* 队列拖动重排：拖的是 DOM，松手时才按 DOM 顺序回写 app.queue 并持久化，
   中途不重绘（重绘会把正在拖的节点换掉，pointermove 就断了）。 */
function mtBindQueueDrag() {
  if (document.body.dataset.mtQdrag) return;
  document.body.dataset.mtQdrag = '1';
  document.addEventListener('pointerdown', event => {
    const handle = event.target.closest ? event.target.closest('.mp-qdrag') : null;
    if (!handle) return;
    const row = handle.closest('.mp-qrow');
    /* 每行外面还套着 .mp-swipe（左滑露「移除」用），移动的必须是这层壳，不是行本身。
       其他页面（单集章节等）的 .mp-qrow 没有这层壳，不参与拖动重排。 */
    const cell = row && row.parentElement && row.parentElement.classList.contains('mp-swipe') ? row.parentElement : null;
    const host = cell && cell.parentElement;
    if (!cell || !host) return;
    event.preventDefault();
    const cells = () => [...host.children].filter(el => el.classList.contains('mp-swipe'));
    const rows = () => [...host.querySelectorAll('.mp-qrow')];
    let moved = false;
    row.classList.add('is-dragging');
    const move = ev => {
      moved = true;
      const y = ev.clientY;
      let before = null;
      for (const other of cells()) {
        if (other === cell) continue;
        const box = other.getBoundingClientRect();
        if (y < box.top + box.height / 2) { before = other; break; }
      }
      if (before) host.insertBefore(cell, before);
      else host.appendChild(cell);
    };
    const up = () => {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', up);
      document.removeEventListener('pointercancel', up);
      row.classList.remove('is-dragging');
      if (!moved) return;
      const queue = Array.isArray(app.queue) ? app.queue.slice() : [];
      const next = rows().map(el => queue[Number(el.dataset.qidx)]).filter(Boolean);
      if (next.length === queue.length) {
        app.queue = next;
        try { const save = lazyFn('07-routes-pages', 'saveQueue'); if (save) save(); } catch (err) {}
      }
      paintQueueMobile();
    };
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', up);
    document.addEventListener('pointercancel', up);
  });
}

function mtBindPlayerCover() {
  mtEnsurePlayerCover();
  mtPlayerSync();
  mtBindReader();
}

/* ---------- 单集页（1:1 对齐原型 episode()） ----------
   居中大封面 130 + 标题 + 元信息 + 播放/读文字稿 + 四个小 chip + 章节白卡。 */
function paintEpisodeMobile() {
  if (!isMobile()) return;
  const view = $('episodeView');
  if (!view) return;
  const parts = mtHashArgs();
  const slug = parts[1] || '';
  const epId = parts.slice(2).join('/');
  const show = showByKey(slug);
  if (!show) return;
  const ep = episodesOf(show).find(item => item.id === epId);
  if (!ep) return;
  view.classList.add('mt-native');
  let host = $('mtEpisodeBody');
  if (!host) {
    host = document.createElement('div');
    host.id = 'mtEpisodeBody';
    host.className = 'mt-home-body';
    view.appendChild(host);
  }
  host.hidden = false;

  /* 原型单集页元信息用相对时间（ep.ago：「2 小时前」），不是绝对日期；
     解析不出日期时再退回「11月12日」。 */
  const date = mpAgo(ep.date) || (ep.date ? (() => {
    const d = new Date(ep.date);
    return isNaN(d.getTime()) ? '' : (d.getMonth() + 1) + '月' + d.getDate() + '日';
  })() : '');
  /* 时长：单集自带 duration 优先，没有就用本地进度里记的总长（首页列表也是这么兜的），
     否则原型那条「节目 · 时间 · 时长 · 章数」会缺一段。 */
  const rec = readAllProgress()[show.slug + ':' + ep.id];
  const dur = mpDur(ep.duration || (rec && rec.d));
  /* 章节：优先这一集自带的 chapters；没有就退回 05 层已经载进 state 的那份
     （播放页/桌面侧边栏可能已经拉过一章表，这里不该再显示「没有标注章节」）。 */
  const chapters = (Array.isArray(ep.chapters) && ep.chapters.length ? ep.chapters
    : (Array.isArray(state.chapters) && state.chapters.length ? state.chapters : []));
  const fav = isFavorite(show.slug, ep.id);
  // 节目说明：原型 ep-sec「节目说明」卡，正文取 feed 里的 description（去标签后原样排）
  const shownotes = String(ep.description || ep.summary || show.description || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  // 文字稿预览：有 transcript 才渲染骨架，正文异步取回来再填（原型 3 句 + 读全文）
  const hasTx = !!(ep.transcript && ep.transcript.url);

  /* 单集页大封面：show.artwork 为空时不能直接退回首字母块——目录里很多节目
     的图只在单集上（播放页早就做了这层回落，单集页漏了）。先取这一集的 img，
     再退到该节目任意一集的图，最后才让 coverHTML 画字母。 */
  const epArt = (ep && ep.img) || show.artwork ||
    ((episodesOf(show) || []).find(item => item && item.img) || {}).img || '';
  host.innerHTML =
    /* 原型第二条「封面即入口」：单集页封面 → 节目页。宿主这里原来只是个
       <div class="mp-eph">，同位置点下去毫无反应（CONTRACT §2 记着「落地时同批补」）。 */
    '<div class="mp-eph" data-open-podcast="' + esc(show.slug) + '" role="button" tabindex="0" aria-label="查看节目">' +
      coverHTML(Object.assign({}, show, { artwork: epArt }), 'mp-epart', 132) + '</div>' +
    '<h1 class="mp-ephead">' + esc(ep.title || '(无标题)') + '</h1>' +
    '<div class="mp-epsub">' + esc([show.name, date, dur, chapters.length ? chapters.length + ' 章' : ''].filter(Boolean).join(' · ')) + '</div>' +
    '<div class="mp-epbig">' +
      '<button type="button" class="mp-btn big primary" data-play-episode data-key="' + esc(show.slug) + '" data-ep="' + esc(ep.id) + '">' + MP_PLAY + '播放</button>' +
      '<button type="button" class="mp-btn big soft" data-read-episode="1">' + MP_BOOKTXT + '读文字稿</button>' +
    '</div>' +
    '<div class="mp-epchips">' +
      '<button type="button" class="mp-chip" data-queue-episode data-key="' + esc(show.slug) + '" data-ep="' + esc(ep.id) + '">' + mtRdIcon('queue') + '加入队列</button>' +
      '<button type="button" class="mp-chip" data-offline-episode data-key="' + esc(show.slug) + '" data-ep="' + esc(ep.id) + '">' + mtRdIcon('download') + '下载</button>' +
      /* 原型单集页第三枚芯片是「视频」：这档节目有视频版时进视频单集页。 */
      (ep.video || ep.videoUrl || show.video ? '<button type="button" class="mp-chip" data-open-video-ep data-key="' + esc(show.slug) + '" data-ep="' + esc(ep.id) + '">' + MP_PLAY + '视频</button>' : '') +
      '<button type="button" class="mp-chip" data-fav-episode data-key="' + esc(show.slug) + '" data-ep="' + esc(ep.id) + '">' + mtRdIcon('star') + (fav ? '已收藏' : '收藏') + '</button>' +
      '<button type="button" class="mp-chip" data-mt-share data-key="' + esc(show.slug) + '" data-ep="' + esc(ep.id) + '">' + mtRdIcon('share') + '分享</button>' +
      /* 「加入列表」是原型没有的第六枚，放在「分享」之后：前五枚（队列/下载/视频/收藏/分享）
         与原型 episodeScreen 的顺序逐位对齐。它走 10 层的 data-list-episode →
         addToPlaylistDialog（手机上是底部浮层），收听模式页「播放列表」的空态文案指向它。 */
      '<button type="button" class="mp-chip" data-list-episode data-key="' + esc(show.slug) + '" data-ep="' + esc(ep.id) + '">' + mtRdIcon('list') + '加入列表</button>' +
    '</div>' +
    (true ? '<section class="mp-sec mp-sec-pad"><div class="mp-head"><h2>章节</h2></div>' +
      '<div class="mp-chapters">' + (chapters.length ? chapters.map((chapter, index) => {
        const at = Math.max(0, Math.round(Number(chapter.start || chapter.t || 0) || 0));
        // 原型是 <button data-act="seek">：点一下跳到该时间点。原来是 <div>，永远点不动。
        return '<button type="button" class="mp-chap" data-mtchap="' + index + '" data-mtchap-start="' + at + '">' +
          '<span class="mp-chap-num">' + (index + 1) + '</span>' +
          '<span class="mp-chap-name">' + esc(chapter.title || chapter.name || '') + '</span>' +
          '<span class="mp-chap-time">' + esc(mpChapTime(at)) + '</span></button>';
      }).join('')
        : '<div class="mp-chap empty"><span class="mp-chap-name">这一集没有标注章节</span></div>') +
      '</div></section>' : '') +
    (hasTx ? '<section class="mp-sec mp-sec-pad" id="mtEpTx"><div class="mp-head"><h2>文字稿</h2>' +
      '<button type="button" class="mp-more" data-read-episode="1">读全文</button></div>' +
      '<div class="mp-tx" id="mtEpTxBody"></div></section>' : '') +
    (shownotes ? '<section class="mp-sec mp-sec-pad"><div class="mp-head"><h2>节目说明</h2></div>' +
      '<div class="mp-shownotes">' + esc(shownotes) + '</div></section>' : '');

  /* 单集页封面是首屏主图，别让它停在 lazy 的首字母帧上。 */
  host.querySelectorAll('.mp-epart img').forEach(img => { img.loading = 'eager'; });

  /* 章节一条都没有、但这一集有 chaptersUrl：让 05 去拉一次 Podcasting 2.0 章节表，
     回来把这屏重画一遍（最多试一次，避免拉不到时反复请求）。 */
  if (!chapters.length && ep.chaptersUrl && host.dataset.chapTry !== ep.id) {
    host.dataset.chapTry = ep.id;
    try {
      const loadChap = lazyFn('05-transport-transcript-nav', 'loadChapters');
      if (loadChap) {
        loadChap(ep);
        setTimeout(() => { if ((state.chapters || []).length) paintEpisodeMobile(); }, 900);
      }
    } catch (err) {}
  }

  if (hasTx) {
    try {
      const load = lazyFn('05-transport-transcript-nav', 'readTranscriptDoc');
      Promise.resolve(load ? load(show, ep) : null).then(res => {
        const body = host.querySelector('#mtEpTxBody');
        if (!body) return;
        const segs = (res && res.doc && Array.isArray(res.doc.segments) ? res.doc.segments : [])
          .filter(seg => seg && (seg.text || seg.en));
        if (!segs.length) { const sec = body.closest('.mp-sec'); if (sec) sec.remove(); return; }
        body.innerHTML = segs.slice(0, 3).map(seg =>
          '<div class="mp-txline"><div class="mp-txq">' + esc(seg.en || seg.text || '') + '</div>' +
          (seg.zh ? '<div class="mp-txzh">' + esc(seg.zh) + '</div>' : '') + '</div>').join('');
      }).catch(() => {});
    } catch (err) {}
  }
}

const MP_BOOKTXT = '<svg class="mp-ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5.5h6a3 3 0 0 1 3 3v10a2 2 0 0 0-2-2H4z"/><path d="M20 5.5h-6a3 3 0 0 0-3 3v10a2 2 0 0 1 2-2h7z"/></svg>';

function bindEpisodeMobile(host) {
  // 改由 document 级代理绑定（见 initMobileShell）：单集页每次重绘会换掉 host 节点，
  // 挂在 host 上的监听器会跟着丢，点「读文字稿」就只剩默认行为。
  if (host) host.dataset.mtEpisodeBound = '1';
}

function mtOpenReaderForCurrentEpisode() {
  const parts = mtHashArgs();
  const slug = parts[1] || '';
  const epId = parts.slice(2).join('/');
  // 先校验再起播：playTarget 只验「这一集还在不在」，真正切集是 playEpisode。
  // 以前只调 playTarget 就开 reader，结果打开的永远是上一集（朗读的是别的节目）。
  const target = playTarget(slug, epId);
  if (!target.ok) { notifyPlayTargetFailure(target); return; }
  try {
    const start = lazyFn('10-desktop-bridge-tail', 'playEpisode');
    if (start) start(slug, epId);
  } catch (err) {}
  mtSetReaderMode(true);
}

/* ---------- 节目页（1:1 对齐原型 podcast()） ----------
   封面 96 + 名称/分类/两个主按钮 → 简介收三段 + 展开 → chips → 单集白卡列表。 */
/* 原型节目页元信息是「主播 · 更新频率」（.ph-m）；本地源没有主播时退回分类 + 集数。 */
function podMetaLine(show) {
  const bits = [];
  if (show.author) bits.push(String(show.author).trim());
  if (show.frequency) bits.push(show.frequency);
  if (!bits.length) {
    const cat = mtShowCats(show)[0];
    if (cat) bits.push(cat);
    if (show.episode_count) bits.push(show.episode_count + ' 集');
  }
  return bits.join(' · ') || '播客';
}

function episodeCardHTML(show, ep) {
  const rec = readAllProgress()[show.slug + ':' + ep.id];
  const pct = rec && rec.d ? Math.min(100, Math.round((rec.t / rec.d) * 100)) : 0;
  const played = isPlayed(show.slug, ep.id);
  const offline = app.offline && app.offline.get(offlineKeyGuess(show, ep));
  let date = mpAgoWeek(ep.date);
  return '<article class="mp-epcard" data-open-episode data-key="' + esc(show.slug) + '" data-ep="' + esc(ep.id) + '">' +
    '<div class="mp-epmeta">' + esc([date, mpDur(ep.duration || (rec && rec.d))].filter(Boolean).join(' · ')) + '</div>' +
    '<h3 class="mp-eptitle">' + esc(ep.title || '(无标题)') + '</h3>' +
    '<div class="mp-epbadges">' +
      (ep.transcript || ep.hasTranscript ? '<span class="mp-badge">有文字稿</span>' : '') +
      (offline ? '<span class="mp-badge">已下载</span>' : '') +
      (played ? '<span class="mp-badge">已听完</span>' : '') +
    '</div>' +
    (pct ? '<div class="mp-epprog"><i style="width:' + pct + '%"></i></div>' : '') +
    '<div class="mp-epacts">' +
      '<button type="button" class="mp-epbtn play" data-play-episode data-key="' + esc(show.slug) + '" data-ep="' + esc(ep.id) + '">' + MP_PLAY + '播放</button>' +
      '<button type="button" class="mp-epbtn soft" data-queue-episode data-key="' + esc(show.slug) + '" data-ep="' + esc(ep.id) + '">队列</button>' +
      '<button type="button" class="mp-epmore" data-open-episode data-key="' + esc(show.slug) + '" data-ep="' + esc(ep.id) + '" aria-label="更多">···</button>' +
    '</div></article>';
}

function offlineKeyGuess(show, ep) {
  try {
    const fn = lazyFn('05-transport-transcript-nav', 'offlineKeyOf');
    return fn ? fn(show, ep) : '';
  } catch (err) { return ''; }
}

function paintPodcastMobile() {
  if (!isMobile()) return;
  const view = $('podcastView');
  if (!view) return;
  const slug = mtHashArgs()[1] || '';
  /* 搜索 / 发现点进「本站目录」里还没订阅的节目时，showByKey 只认已订阅与当前目录，
     返回 null 会让整页停在空白（真机实测 #/podcast/the-daily 只有底色）。
     补一层内置目录回落：未订阅也能先进节目页看头图与单集，再决定订阅。 */
  const show = showByKey(slug) ||
    (Array.isArray(app.builtinShows) ? app.builtinShows.find(item => item && item.slug === slug) : null) ||
    (Array.isArray(app.catalog) ? app.catalog.find(item => item && item.slug === slug) : null);

  if (!show) return;
  view.classList.add('mt-native');
  let host = $('mtPodcastBody');
  if (!host) {
    host = document.createElement('div');
    host.id = 'mtPodcastBody';
    host.className = 'mt-home-body';
    view.appendChild(host);
  }
  host.hidden = false;

  const subscribed = isSubscribed(show.slug);
  let episodes = episodesOf(show);
  const filter = app.epFilter || 'all';
  const q = '';
  if (filter === 'unplayed') episodes = episodes.filter(ep => !isPlayed(show.slug, ep.id));
  if (filter === 'played') episodes = episodes.filter(ep => isPlayed(show.slug, ep.id));
  if (filter === 'offline') episodes = episodes.filter(ep => app.offline && app.offline.get(offlineKeyGuess(show, ep)));
  /* 封面染色主题照原型 showScreen() 重排：整屏 bleed 封面底 + 顶部返回/分享两枚圆钮 +
     hero 84 + 「host · 频率 · 分类」meta + 单集卡（无简介、卡内 flags 在 meta 行内）。
     其它主题一颗字都不动，仍走下面宿主那版带简介/展开的排版。 */
  if (ctOn()) {
    host.innerHTML = ctPodcastHTML(show, episodes, filter, subscribed);
    /* 节目页封面/bleed 是首屏主图：lazy 在 WebView 里会晚 1–2 秒才发请求，
       首帧只剩首字母块与纯色顶栏；这两张改成 eager。 */
    host.querySelectorAll('.mp-podhead img, .mp-podbleed img').forEach(img => { img.loading = 'eager'; });
    ctShowShareMount();
    ctPodcastBleedMount();
    host.dataset.build = slug + '|' + app.epFilter + '|ct';
    return;
  }

  const desc = String(show.description || '').trim();
  const shownDesc = desc.length > 120 ? desc.slice(0, 120) + '…' : desc;

  host.innerHTML =
    '<div class="mp-podhead">' +
      coverHTML(show, 'mp-podart', 104) +
      '<div class="mp-podtext"><h2>' + esc(show.name || '') + '</h2>' +
        '<div class="mp-podmeta">' + esc(podMetaLine(show)) + '</div>' +
        '<div class="mp-podacts">' +
          '<button type="button" class="mp-btn primary" data-pod-play>' + MP_PLAY + '最新一集</button>' +
          '<button type="button" class="mp-btn soft' + (subscribed ? ' on' : '') + '" data-sub-toggle="' + esc(show.slug) + '">' + (subscribed ? '已订阅' : '订阅') + '</button>' +
        '</div></div>' +
    '</div>' +
    (desc ? '<p class="mp-poddesc">' + esc(shownDesc) + '</p>' + (desc.length > 120 ? '<button type="button" class="mp-podmore">展开</button>' : '') : '') +
    '<div class="mp-chips mp-podchips">' +
      [['all', '最新'], ['earliest', '最早'], ['unplayed', '未听'], ['offline', '已下载']].map(([key, label]) =>
        '<button type="button" class="mp-chip' + (filter === key ? ' on' : '') + '" data-pod-filter="' + key + '">' + label + '</button>').join('') +
      '<button type="button" class="mp-chip icon" data-route="search" aria-label="搜索">' + MP_SEARCH + '</button>' +
    '</div>' +
    '<div class="mp-eplist">' + (episodes.length ? episodes.map(ep => episodeCardHTML(show, ep)).join('') : '<div class="mp-empty">这档节目还没有单集。</div>') + '</div>';
  host.querySelectorAll('.mp-podhead img').forEach(img => { img.loading = 'eager'; });

  host.dataset.build = slug + '|' + app.epFilter;
}

/* ---------- 节目页（封面染色主题版，1:1 照原型 showScreen） ----------
   `.mp-bleed` 是整屏封面底（原图放大 + 模糊 + 顶部渐隐），`.mp-showshare` 是右上分享圆钮，
   两者都 position:fixed，随 body 一起重建，离开这一屏自然消失。 */
function ctShowMeta(show) {
  const host = String(show.author || '').trim() || (show.builtin ? '本站' : '站外');
  return [host, show.frequency, mtShowCats(show)[0]].filter(Boolean).join(' · ');
}

function ctEpisodeCardHTML(show, ep) {
  const rec = readAllProgress()[show.slug + ':' + ep.id];
  const pct = rec && rec.d ? Math.min(100, Math.round((rec.t / rec.d) * 100)) : 0;
  const played = isPlayed(show.slug, ep.id);
  let date = mpAgoWeek(ep.date);
  const cur = mtPcCurrent() || {};
  const on = cur.slug === show.slug && cur.ep && cur.ep.id === ep.id && cur.playing;
  return '<article class="mp-epcard"' + (on ? ' data-on="1"' : '') + ' data-open-episode data-key="' + esc(show.slug) + '" data-ep="' + esc(ep.id) + '">' +
    '<div class="mp-epmeta">' + esc([date, mpDur(ep.duration || (rec && rec.d))].filter(Boolean).join(' · ')) +
      (ep.transcript || ep.hasTranscript ? '<span class="mp-epflag">有文字稿</span>' : '') +
      (played ? '<span class="mp-epflag dim">已听完</span>' : '') +
    '</div>' +
    '<h3 class="mp-eptitle">' + esc(ep.title || '(无标题)') + '</h3>' +
    (pct ? '<div class="mp-epprog"><i style="width:' + pct + '%"></i></div>' : '') +
    '<div class="mp-epacts">' +
      '<button type="button" class="mp-epbtn play" data-play-episode data-key="' + esc(show.slug) + '" data-ep="' + esc(ep.id) + '">' + MP_PLAY + '播放</button>' +
      '<button type="button" class="mp-epbtn soft" data-queue-episode data-key="' + esc(show.slug) + '" data-ep="' + esc(ep.id) + '">队列</button>' +
      '<button type="button" class="mp-epmore" data-open-episode data-key="' + esc(show.slug) + '" data-ep="' + esc(ep.id) + '" aria-label="更多">' + mtRdIcon('more') + '</button>' +
    '</div>' + (on ? '<span class="mp-eq" aria-hidden="true"><i></i><i></i><i></i></span>' : '') + '</article>';
}

/* 右上分享圆钮：挂在顶栏里（和 #mtBack 同一行、同一尺寸），只在这一屏出现。
   不放进滚动内容里——那边有 transform 的祖先，fixed 会被算成相对 body 定位。 */
function ctShowShareMount() {
  const bar = document.querySelector('.topbar');
  if (!bar) return;
  let btn = $('mtShowShare');
  if (!btn) {
    btn = document.createElement('button');
    btn.id = 'mtShowShare';
    btn.type = 'button';
    btn.className = 'mt-ib mp-showshare';
    btn.setAttribute('aria-label', '分享');
    btn.title = '分享';
    btn.innerHTML = mtIcon('i-share');
    bar.appendChild(btn);
  }
  btn.hidden = false;
}

/* 节目页的整屏封面底必须盖住状态栏那一段。它原来在 `#mtPodcastBody` 里，
   而 `.shell-main` 自身是 `overflow:auto` 的滚动容器（顶在 80），fixed 子元素
   也会被滚动容器的上边界裁掉，顶栏那一截只能露出纯色底。这里把它挂到 body 上：
   `body > .mp-podbleed` 在主题里提到 z0，`.main` 抬到 z1 且透明，正文才干净。 */
function ctPodcastBleedMount() {
  const host = $('mtPodcastBody');
  const bleed = host && host.querySelector('.mp-podbleed');
  if (!bleed) return;
  document.querySelectorAll('body > .mp-podbleed').forEach(n => { if (n !== bleed) n.remove(); });
  if (bleed.parentElement !== document.body) {
    bleed.classList.add('mp-podbleed-global');
    document.body.appendChild(bleed);
  }
}

function ctPodcastBleedClear() {
  document.querySelectorAll('body > .mp-podbleed').forEach(n => n.remove());
}

function ctPodcastHTML(show, episodes, filter, subscribed) {
  const first = episodes[0];
  const artShow = (show && show.artwork) ? show : Object.assign({}, show, { artwork: (first && first.img) || '' });
  return '<div class="mp-podbleed" aria-hidden="true">' + coverHTML(artShow, 'mp-bleedimg', 64) + '</div>' +
    '<div class="mp-podhead">' +
      '<div class="mp-podartbox"' + (first ? ' data-open-episode data-key="' + esc(show.slug) + '" data-ep="' + esc(first.id) + '" role="button" tabindex="0"' : '') + '>' +
        coverHTML(artShow, 'mp-podart', 96) + '</div>' +
      '<div class="mp-podtext"><h2>' + esc(show.name || '') + '</h2>' +
        '<div class="mp-podmeta">' + esc(ctShowMeta(show)) + '</div>' +
        '<div class="mp-podacts">' +
          '<button type="button" class="mp-btn primary" data-pod-play>' + MP_PLAY + '最新一集</button>' +
          '<button type="button" class="mp-btn soft' + (subscribed ? ' on' : '') + '" data-sub-toggle="' + esc(show.slug) + '">' + (subscribed ? '已订阅' : '订阅') + '</button>' +
        '</div></div>' +
    '</div>' +
    '<div class="mp-chips mp-podchips">' +
      [['all', '最新'], ['earliest', '最早'], ['unplayed', '未听'], ['offline', '已下载']].map(([key, label]) =>
        '<button type="button" class="mp-chip' + (filter === key ? ' on' : '') + '" data-pod-filter="' + key + '">' + label + '</button>').join('') +
      '<button type="button" class="mp-chip icon" data-route="search" aria-label="搜索">' + MP_SEARCH + '</button>' +
    '</div>' +
    '<div class="mp-eplist">' + (episodes.length ? episodes.map(ep => ctEpisodeCardHTML(show, ep)).join('') : '<div class="mp-empty">这档节目还没有单集。</div>') + '</div>';
}

/* 节目页的点击不再挂在这里：07 的 renderPodcast() 会把 #mtPodcastBody 整块 innerHTML
   重写，旧 host 带着监听器一起被丢掉（整页按钮点不动就是这么来的）。
   现在统一由 mtBindSectionDelegates() 的 document 委托接手。 */

/* ---------- 阅读页（原型 reader：收起行 + 分段 + 句级正文 + 浮起控制条） ----------
   正文仍由字幕内核写 #transcript（不复制一份渲染），这里只补手机端的壳：
   顶部收起行 / 五个分段 / 面板（笔记、书签、生词、章节）。 */
const MT_RD_TABS = [['text', '文字稿'], ['notes', '笔记'], ['marks', '书签'], ['vocab', '生词'], ['series', '章节']];
let mtReaderTab = 'text';
let mtReaderOpen = false;

function mtRdIcon(name) {
  return '<svg viewBox="0 0 24 24" aria-hidden="true"><use href="#i-' + name + '"/></svg>';
}

function mtRdCurrentEpisode() {
  const cur = state.current || {};
  const show = state.show || {};
  return { cur, show };
}

/* ---------- 收藏当前句（书签） ----------
   书签页的文案一直写着「在句子上点 ☆ 收藏当前句」，但手机阅读页从来没有这个入口：
   桌面那条 `<button data-rail-action="bookmark">` 在手机被 CSS 整块藏掉，于是书签
   列表只能看、没法新增（页面文案指向的是不存在的按钮）。这里按**眼前这一句**取：
   JSON 文字稿和实时 ASR 是两份句表，state.cues 里未必是屏幕上那句。 */
const MT_BOOKMARK_KEY = layerObject('05-transport-transcript-nav', 'BOOKMARK_KEY');

function mtRdCueInfo() {
  const node = document.querySelector('#transcript .cue.active') || document.querySelector('#transcript .cue');
  if (node) {
    const en = node.querySelector('span[lang="en"]') || node.querySelector('.cue-text');
    const zh = node.querySelector('.zh, .cue-zh');
    const stamp = node.querySelector('.stamp');
    let t = -1;
    const m = stamp ? /(\d+):(\d+)/.exec(stamp.textContent || '') : null;
    if (m) t = Number(m[1]) * 60 + Number(m[2]);
    if (t < 0 && node.dataset && node.dataset.t !== undefined) t = Math.round(Number(node.dataset.t) || 0);
    if (t < 0) t = Math.round(Number(audio && audio.currentTime) || 0);
    return { text: en ? en.textContent.trim() : '', zh: zh ? zh.textContent.trim() : '', t };
  }
  const cue = (state.cues || [])[state.activeCue] || (state.cues || [])[0];
  if (!cue) return null;
  return { text: cue.text || '', zh: cue.zh || '', t: Math.round((Number(cue.start) || 0) + (Number(state.offset) || 0)) };
}

function mtRdBookmarkAt(info) {
  const show = state.show;
  const ep = state.current;
  if (!show || !ep || !info) return false;
  return (app.bookmarks || []).some(item => item.key === show.slug && item.ep === ep.id && Math.abs(Number(item.t) - info.t) <= 2);
}

function mtRdToggleBookmark() {
  const show = state.show;
  const ep = state.current;
  if (!show || !ep) { showToast('先播放一集。', 1600); return false; }
  const info = mtRdCueInfo();
  if (!info || !info.text) { showToast('当前没有可收藏的句子。', 1600); return false; }
  const id = show.slug + '|' + ep.id + '|' + info.t;
  const index = (app.bookmarks || []).findIndex(item => item.id === id);
  if (index >= 0) {
    app.bookmarks.splice(index, 1);
    writeJSON(MT_BOOKMARK_KEY, app.bookmarks);
    showToast('已移除书签。', 1600);
    return false;
  }
  app.bookmarks.unshift({
    id, key: show.slug, ep: ep.id, show: show.name || '', title: ep.title || '',
    t: info.t, en: info.text, zh: info.zh || '', at: Date.now(),
  });
  writeJSON(MT_BOOKMARK_KEY, app.bookmarks);
  showToast('已收藏当前句。', 1600);
  return true;
}

function mtReaderEnsure() {
  const reader = document.querySelector('.reader');
  if (!reader) return null;
  let chrome = $('mtReaderChrome');
  if (chrome) return chrome;
  chrome = document.createElement('div');
  chrome.id = 'mtReaderChrome';
  chrome.className = 'mt-rd';
  chrome.innerHTML =
    '<div class="mt-rd-top">' +
      '<button type="button" class="mt-rd-ib" data-rd-collapse aria-label="收起阅读页">' + mtRdIcon('chev-d') + '</button>' +
      '<div class="mt-rd-title" id="mtRdTitle"></div>' +
      '<button type="button" class="mt-rd-ib" data-rd-find aria-label="查找">' + mtRdIcon('search') + '</button>' +
      '<button type="button" class="mt-rd-ib" data-rd-type aria-label="阅读设置">' + mtRdIcon('aa') + '</button>' +
      '<button type="button" class="mt-rd-ib" data-rd-more aria-label="更多">' + mtRdIcon('more') + '</button>' +
    '</div>' +
    '<div class="mt-rd-tabs">' + MT_RD_TABS.map(item =>
      '<button type="button" class="mt-rd-tab' + (mtReaderTab === item[0] ? ' on' : '') + '" data-rd-tab="' + item[0] + '">' + item[1] + '</button>').join('') + '</div>' +
    '<div class="mt-rd-panel" id="mtRdPanel" hidden></div>';
  reader.insertBefore(chrome, reader.firstChild);
  chrome.addEventListener('click', mtReaderClick);
  return chrome;
}

function mtReaderClick(event) {
  const button = event.target.closest('button');
  if (!button) return;
  if (button.dataset.rdCollapse !== undefined) { mtSetReaderMode(false); return; }
  if (button.dataset.rdFind !== undefined) { mtRdSheetOpen('find'); return; }
  if (button.dataset.rdType !== undefined) { mtRdSheetOpen('type'); return; }
  if (button.dataset.rdMore !== undefined) { mtRdSheetOpen('more'); return; }
  /* 面板空态里的出口（「去开启插件」）：阅读层是叠加层，不先收起会盖住设置页。 */
  if (button.dataset.mtPane) {
    event.stopPropagation();
    mtSetReaderMode(false);
    mtGotoSettingsPane(button.dataset.mtPane);
    return;
  }
  if (button.dataset.rdTab) { mtReaderTab = button.dataset.rdTab; mtReaderPaint(); return; }
  if (button.dataset.rdSeek !== undefined) {
    const target = Number(button.dataset.rdSeek) || 0;
    const el = document.getElementById('audio');
    const now = el ? Number(el.currentTime) || 0 : 0;
    try { seekBy(target - now); } catch (err) {}
    return;
  }
}

/* ---------- 阅读页顶栏三颗按钮 → 手机端底部浮层（原型 reader 的 find / type / more） ----------
   旧实现三条路全废：🔍 调 lazyFn('05-transcript-nav', …)，模块 id 少一个 ‑transport‑，
   永远排在被等队列里 → 点了没反应；Aa 直接 navigate('settings') 把阅读页关掉；
   ⋯ 去点桌面 dock 的 #dockToolsBtn —— 打开的是桌面「播放工具」13 块瓦片（原型里根本没有），
   而且那次点击还会继续冒泡到 document 的「点外部关闭」监听上，面板当场又关掉。
   现在三颗都开本页自己的 sheet：标题 + 分组行，动作全接真能力。 */
const MT_RD_SERIF = '"Iowan Old Style","Palatino Linotype",Georgia,"Songti SC","Noto Serif SC",serif';
const MT_RD_SANS = '-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",system-ui,sans-serif';
const MT_RD_TYPE_KEY = 'myt-rd-type';
const MT_RD_TYPE_DEFAULT = { fs: 17, lh: 1.7, serif: true, zoom: true, follow: true };
let mtRdSheetEl = null;
let mtRdType = null;

function mtRdTypeState() {
  if (mtRdType) return mtRdType;
  mtRdType = { ...MT_RD_TYPE_DEFAULT };
  try {
    const saved = readJSON(MT_RD_TYPE_KEY, null);
    if (saved && typeof saved === 'object') {
      if (Number.isFinite(Number(saved.fs))) mtRdType.fs = Math.min(24, Math.max(14, Number(saved.fs)));
      if (Number.isFinite(Number(saved.lh))) mtRdType.lh = Math.min(2.1, Math.max(1.3, Number(saved.lh)));
      if (typeof saved.serif === 'boolean') mtRdType.serif = saved.serif;
      if (typeof saved.zoom === 'boolean') mtRdType.zoom = saved.zoom;
      if (typeof saved.follow === 'boolean') mtRdType.follow = saved.follow;
    }
  } catch (err) {}
  return mtRdType;
}

/* 排版偏好落在 .reader 上（不是 :root）：只改这一层，壳层和其它页面的 --serif 不受影响。 */
function mtRdTypeApply(persist) {
  const cfg = mtRdTypeState();
  const reader = document.querySelector('.reader');
  const host = reader || document.documentElement;
  host.style.setProperty('--mt-rd-fs', cfg.fs + 'px');
  host.style.setProperty('--mt-rd-fs-on', (cfg.zoom ? cfg.fs + 2 : cfg.fs) + 'px');
  host.style.setProperty('--mt-rd-lh', String(cfg.lh));
  host.style.setProperty('--serif', cfg.serif ? MT_RD_SERIF : MT_RD_SANS);
  if (persist) writeJSON(MT_RD_TYPE_KEY, cfg);
}

function mtRdSheetClose() {
  if (!mtRdSheetEl) return;
  const sheet = mtRdSheetEl;
  mtRdSheetEl = null;
  document.body.classList.remove('mt-sht-open');
  /* 进场走关键帧，退场先播 mt-sht-out 再摘节点（和 mt-pcs 同一套节奏） */
  sheet.classList.add('mt-sht-out');
  setTimeout(() => sheet.remove(), 260);
}

function mtRdSheetHost(title, body, panelClass) {
  mtRdSheetClose();
  /* 抽屉里再开抽屉（阅读页「⋯」→「在本集里查找/阅读设置」）时，上一张还在 260ms 退场动画里：
     mtRdSheetEl 已被置空，close 抓不到它，两张面板会同时挂 260ms（截图上就是「叠了两层」）。
     这里同步摘掉所有残留，保证任何时刻只有一张浮层。 */
  document.querySelectorAll('.mt-sht').forEach(node => node.remove());
  const sheet = document.createElement('div');
  sheet.className = 'mt-sht';
  sheet.innerHTML =
    '<div class="mt-sht-scrim" data-mt-sht-close></div>' +
    '<div class="mt-sht-panel' + (panelClass ? ' ' + panelClass : '') + '" role="dialog" aria-modal="true" aria-label="' + esc(title) + '">' +
      '<div class="mt-sht-grab"></div>' +
      '<div class="mt-sht-head"><h3>' + esc(title) + '</h3>' +
        '<button type="button" class="mt-sht-x" data-mt-sht-close aria-label="关闭">' + mtRdIcon('close') + '</button></div>' +
      '<div class="mt-sht-body">' + body + '</div>' +
    '</div>';
  document.body.appendChild(sheet);
  document.body.classList.add('mt-sht-open');
  mtRdSheetEl = sheet;
  sheet.addEventListener('click', event => {
    if (event.target.closest('[data-mt-sht-close]')) mtRdSheetClose();
  });
  return sheet;
}

function mtRdSheetRows(rows) {
  return '<div class="mt-sht-list">' + rows.map((row, i) =>
    '<button type="button" class="mt-sht-row' + (row.on ? ' on' : '') + '" data-mt-sht-row="' + i + '">' +
      '<span class="mt-sht-ic">' + row.icon + '</span>' +
      '<span class="mt-sht-grow"><span class="mt-sht-t">' + esc(row.label) + '</span>' +
        (row.sub ? '<span class="mt-sht-m">' + esc(row.sub) + '</span>' : '') + '</span>' +
      (row.value ? '<span class="mt-sht-v">' + esc(row.value) + '</span>' : '') +
      (row.sw !== undefined
        ? '<span class="mt-sht-sw' + (row.sw ? ' on' : '') + '"><i></i></span>'
        : (row.noChev ? '' : '<span class="mt-sht-chev">' + MP_CHEV + '</span>')) +
    '</button>').join('') + '</div>';
}

function mtRdSheetBindRows(sheet, rows) {
  sheet.addEventListener('click', event => {
    const el = event.target.closest('[data-mt-sht-row]');
    if (!el) return;
    const row = rows[Number(el.dataset.mtShtRow)];
    if (!row) return;
    if (!row.keepOpen) mtRdSheetClose();
    if (row.run) { try { row.run(); } catch (err) { console.error(err); } }
  });
}

const MT_RD_CHECK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12.5l5.2 5.2L20 6.6"/></svg>';

/* 译文档位：both / en / zh 写回 reader.lang（桌面设置页、#dockLangBtn、插件 api.setLang 共用一条偏好），
   然后照阔原生流程重建句表并重画——切到「仅中文」时内核会把句子换成译文、丢掉词级时间戳，
   切回「双语」时再把 zh 挂回英文句下面，这两步只能走 merge，不能只加 CSS 类。 */
function mtRdSetLang(value) {
  const next = ['both', 'en', 'zh'].includes(String(value)) ? String(value) : 'both';
  if (String(mtReaderPrefs.lang) === next) return;
  mtReaderPrefs.lang = next;
  try { mtApplyReader(true); } catch (err) {}
  try {
    if (state.vtt) mtRebuildCues();
    else lazyFn('12-subtitle', 'renderCues')?.();
  } catch (err) { console.error(err); }
  /* 重画后当前句的高亮/滚动要补回来（renderCues 会把 active 清掉） */
  setTimeout(() => { try { mtPaintTranscript(true); } catch (err) {} }, 40);
  showToast(next === 'both' ? '已显示双语' : next === 'zh' ? '只显示中文' : '只显示英文', 1400);
}


function mtRdSheetOpen(kind) {
  if (!isMobile()) return;
  /* 原型「查找」浮层：标题 + 搜索框 + 上一处/下一处两行 + 页脚「共 N 处匹配 · 当前第 M 处」。
     原来这里是「命中列表」，点了某一行才跳——原型的读法是「边输边报数，用两枚键在句子间走」。 */
  if (kind === 'find') {
    const sheet = mtRdSheetHost('查找',
      '<div class="mt-sht-field"><span class="mt-sht-fic">' + mtRdIcon('search') + '</span>' +
      '<input id="mtRdFindInput" type="search" placeholder="在这一集里查找" autocomplete="off" spellcheck="false" aria-label="在本集文字稿里搜索"></div>' +
      '<div class="mt-sht-list">' +
        '<button type="button" class="mt-sht-row" data-mt-findnav="-1">' +
          '<span class="mt-sht-ic"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 5v14M18 6l-8 6 8 6z"/></svg></span>' +
          '<span class="mt-sht-grow"><span class="mt-sht-t">上一处</span></span>' +
          '<span class="mt-sht-chev">' + MP_CHEV + '</span></button>' +
        '<button type="button" class="mt-sht-row" data-mt-findnav="1">' +
          '<span class="mt-sht-ic"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 5v14M6 6l8 6-8 6z"/></svg></span>' +
          '<span class="mt-sht-grow"><span class="mt-sht-t">下一处</span></span>' +
          '<span class="mt-sht-chev">' + MP_CHEV + '</span></button>' +
      '</div>' +
      '<div class="mt-sht-foot" id="mtRdFindCount">输入关键词，在本集文字稿里查找。</div>');
    mtRdFindState = { query: '', hits: [], cursor: 0 };
    const input = sheet.querySelector('#mtRdFindInput');
    if (input) {
      input.addEventListener('input', () => mtRdFindPaint(sheet, input.value, 0));
      setTimeout(() => { try { input.focus(); } catch (err) {} }, 260);
    }
    sheet.addEventListener('click', event => {
      const nav = event.target.closest('[data-mt-findnav]');
      if (!nav) return;
      const step = Number(nav.dataset.mtFindnav) || 0;
      if (!mtRdFindState.hits.length) { showToast('先输入关键词', 1400); return; }
      const next = (mtRdFindState.cursor + step + mtRdFindState.hits.length) % mtRdFindState.hits.length;
      mtRdFindPaint(sheet, mtRdFindState.query, next);
    });
    return;
  }
  /* 原型 Aa 打开的是「阅读设置」五行（app.js SHEETS.reader）：
     字号 17 px / 行距 1.7 倍 / 双语并排 英 + 中 / 跟随播放滚动（开关）/ 衬线体 开。
     原来我们这边是「分段条 + 字号滑杆 + 当前句放大开关」另一套结构，密度和文案都对不上。
     行为沿用原型：点一下在该项里循环一档，值直接写在行右侧。 */
  if (kind === 'type') {
    let rows = [];
    let sheet = null;
    const hasZh = () => !!state.zhVtt || (state.cues || []).some(cue => cue && cue.zh);
    const langLabel = () => {
      const lang = String(mtReaderPrefs.lang || 'both');
      return lang === 'zh' ? '仅中文' : lang === 'en' ? '仅英文' : '英 + 中';
    };
    const langCycle = () => {
      const lang = String(mtReaderPrefs.lang || 'both');
      if (lang === 'both') return 'en';
      if (lang === 'en') return hasZh() ? 'zh' : 'both';
      return 'both';
    };
    const build = () => {
      const cfg = mtRdTypeState();
      rows = [
        { label: '字号', value: cfg.fs + ' px', icon: mtRdIcon('aa'), keepOpen: true, run: () => {
          const cfg2 = mtRdTypeState();
          cfg2.fs = cfg2.fs >= 21 ? 14 : cfg2.fs + 1;
          mtRdTypeApply(true); paint();
        } },
        { label: '行距', value: cfg.lh.toFixed(1) + ' 倍', icon: mtRdIcon('book'), keepOpen: true, run: () => {
          const cfg2 = mtRdTypeState();
          cfg2.lh = cfg2.lh >= 2.0 ? 1.4 : Math.round((cfg2.lh + 0.2) * 10) / 10;
          mtRdTypeApply(true); paint();
        } },
        { label: '双语并排', value: langLabel(), icon: mtRdIcon('translate'), keepOpen: true, run: () => {
          const next = langCycle();
          if (next === 'zh' && !hasZh()) { showToast('这一集还没有中文文字稿', 1600); return; }
          mtRdSetLang(next); paint();
        } },
        { label: '跟随播放滚动', icon: mtRdIcon('list'), keepOpen: true, sw: !!cfg.follow, run: () => {
          const cfg2 = mtRdTypeState();
          cfg2.follow = !cfg2.follow;
          writeJSON(MT_RD_TYPE_KEY, cfg2);
          /* 关掉就把「用户滚动锁」推远（12 层的 scrollCue 认 state.userScrollUntil），
             打开就清零并立刻回落到当前句。 */
          try {
            if (cfg2.follow) { setState({ userScrollUntil: 0 }); mtPaintTranscript(true); }
            else lazyFn('12-subtitle', 'stopScroll')?.();
          } catch (err) {}
          paint();
        } },
        { label: '衬线体', value: cfg.serif ? '开' : '关', icon: mtRdIcon('sun'), keepOpen: true, run: () => {
          const cfg2 = mtRdTypeState();
          cfg2.serif = !cfg2.serif;
          mtRdTypeApply(true); paint();
        } },
      ];
      return mtRdSheetRows(rows);
    };
    const paint = () => {
      const host = sheet && sheet.querySelector('.mt-sht-body');
      if (!host) return;
      const list = host.querySelector('.mt-sht-list');
      if (list) list.outerHTML = build();
    };
    sheet = mtRdSheetHost('阅读设置', build(), 'mt-sht-tight');
    /* 这套行是「停留型」的：点一下循环一档，不关抽屉；rows 每次重建，
       所以不能把数组交给 mtRdSheetBindRows（它会把旧数组闭包住）。 */
    sheet.addEventListener('click', event => {
      const el = event.target.closest('[data-mt-sht-row]');
      if (!el) return;
      const row = rows[Number(el.dataset.mtShtRow)];
      if (row && row.run) { try { row.run(); } catch (err) { console.error(err); } }
    });
    return;
  }
  /* 原型阅读页「⋯」是**文字稿**浮层，不是桌面单集页那堆零碎动作：
     阅读设置 / 在本集里查找 / 复制全文 / 导出文字稿（SRT·JSON）/ 书签列表。
     前四条都在这里落到已有能力（排版 sheet、页内查找、剪贴板），
     收藏当前句留在最后一组——手机阅读页没有别处能加书签，去掉这个入口
     就回到「书签只能看不能加」。 */
  const cueInfo = mtRdCueInfo();
  const bookmarked = mtRdBookmarkAt(cueInfo);
  const cueLines = () => mtRdFindSource();
  const stampSrt = sec => {
    const total = Math.max(0, Number(sec) || 0);
    const ms = Math.floor((total - Math.floor(total)) * 1000);
    const hh = String(Math.floor(total / 3600)).padStart(2, '0');
    const mm = String(Math.floor((total % 3600) / 60)).padStart(2, '0');
    const ss = String(Math.floor(total % 60)).padStart(2, '0');
    return hh + ':' + mm + ':' + ss + ',' + String(ms).padStart(3, '0');
  };
  const srtText = () => {
    const list = cueLines();
    return list.map((line, i) => {
      const start = (Number(line.start) || 0) / 1000;
      const next = list[i + 1] ? (Number(list[i + 1].start) || 0) / 1000 : start + 6;
      return String(i + 1) + '\n' + stampSrt(start) + ' --> ' + stampSrt(Math.max(next, start + 1)) + '\n' +
        [line.text, line.zh].filter(Boolean).join('\n');
    }).join('\n\n');
  };
  const plainText = () => cueLines().map(line => [line.text, line.zh].filter(Boolean).join('\n')).filter(Boolean).join('\n\n');
  const rows = [
    { icon: mtRdIcon('aa'), label: '阅读设置', sub: '字号 · 行距 · 译文 · 当前句放大', value: '',
      run: () => mtRdSheetOpen('type') },
    { icon: mtRdIcon('search'), label: '在本集里查找', sub: '在本集文字稿里搜关键词',
      run: () => mtRdSheetOpen('find') },
    { icon: mtRdIcon('note'), label: '复制全文', sub: '英文 + 中文，整集文字稿',
      run: () => {
        const text = plainText();
        if (!text) { showToast('这一集的文字稿还没加载好', 1600); return; }
        Promise.resolve(copyPlain(text)).then(ok => showToast(ok ? '已复制整集文字稿' : '复制失败，可长按正文手动选取', 2000));
      } },
    { icon: mtRdIcon('download'), label: '导出文字稿', sub: 'SRT · JSON（复制到剪贴板）', value: 'SRT / JSON',
      run: () => {
        const srt = srtText();
        if (!srt) { showToast('这一集的文字稿还没加载好', 1600); return; }
        /* Android WebView 没有 DownloadListener，blob 下载会静默失败还照旧弹「已保存」，
           所以这里是「复制出去」：剪贴板粘到哪都能用，也是唯一不骗人的做法。 */
        Promise.resolve(copyPlain(srt)).then(ok => showToast(ok ? '已复制 SRT 字幕，可直接存成文件' : '复制失败，稍后重试', 2200));
      } },
    { icon: mtRdIcon('bookmark'), label: '书签列表', sub: '本集里收藏过的句子',
      run: () => {
        const tab = document.querySelector('.mt-rd-tab[data-rd-tab="marks"]');
        if (tab) { tab.click(); return; }
        try { mtSetReaderMode(true); } catch (err) {}
      } },
    { icon: mtRdIcon('star'), label: bookmarked ? '移除当前句书签' : '收藏当前句', sub: '书签页按句跳回来', value: bookmarked ? '已收藏' : '',
      run: () => mtRdToggleBookmark() },
  ];
  const sheet = mtRdSheetHost('文字稿', mtRdSheetRows(rows), 'mt-sht-tight');
  mtRdSheetBindRows(sheet, rows);
}

/* 页内查找的结果：逐句过一遍，命中给数字徽标 + 高亮，点行跳过去。
   和桌面 #findBar 不是一套（桌面那条是 fixed 62px 的细条，手机上没位置也没触摸尺寸）。 */
/* 「页内查找」搜的是**眼前这份文字稿**：阅读页正文由字幕内核直接写进 #transcript，
   JSON 文字稿和实时 ASR 的句表是两份数据，state.cues 里只有正在跑的那一路。
   所以优先读 DOM 里的 .cue（data-ci 与 .stamp 都在），没有阅读页才退回 state.cues。 */
function mtRdFindSource() {
  const nodes = Array.from(document.querySelectorAll('#transcript .cue'));
  if (nodes.length) {
    return nodes.map((node, index) => {
      const textSpan = node.querySelector('span[lang="en"]') || node.querySelector('.cue-text') || node.children[node.children.length - 1];
      const zhSpan = node.querySelector('.zh, .cue-zh');
      const stamp = node.querySelector('.stamp');
      const en = textSpan ? textSpan.textContent.replace(/句级|官网/g, '').trim() : '';
      const at = stamp ? String(stamp.textContent || '').trim() : '';
      const parts = at.split(':');
      const sec = parts.length === 2 ? (Number(parts[0]) || 0) * 60 + (Number(parts[1]) || 0) : 0;
      return { index, text: en, zh: zhSpan ? zhSpan.textContent.trim() : '', start: sec * 1000, node };
    });
  }
  const cues = Array.isArray(state.cues) ? state.cues : [];
  return cues.map((cue, index) => ({ index, text: cue.text || '', zh: cue.zh || '', start: Number(cue.start) || 0, node: null }));
}

let mtRdFindState = { query: '', hits: [], cursor: 0 };

function mtRdFindJump(hit) {
  if (!hit) return;
  const node = document.querySelector('#transcript .cue[data-ci="' + hit.index + '"]');
  if (node) {
    node.scrollIntoView({ block: 'center', behavior: 'smooth' });
    if (hit.start) {
      const el = document.getElementById('audio');
      const now = el ? Number(el.currentTime) || 0 : 0;
      try { seekBy(hit.start / 1000 - now); } catch (err) {}
    }
    return;
  }
  const jumpCue = lazyFn('05-transport-transcript-nav', 'jumpCue');
  const base = Number(state.activeCue) >= 0 ? Number(state.activeCue) : 0;
  try { jumpCue(hit.index - base); } catch (err) {}
}

/* 查找只做「报数 + 走位」：每敲一次重新数命中，页脚写「共 N 处匹配 · 当前第 M 处」，
   上一处/下一处按环形游标跳（原型 find 的行为）。 */
function mtRdFindPaint(sheet, query, cursor) {
  const foot = sheet.querySelector('#mtRdFindCount');
  if (!foot) return;
  const norm = text => String(text || '').toLowerCase().replace(/[\s\u00a0]+/g, '');
  const key = norm(query);
  mtRdFindState.query = String(query || '');
  if (!key) {
    mtRdFindState.hits = [];
    mtRdFindState.cursor = 0;
    foot.textContent = '输入关键词，在本集文字稿里查找。';
    return;
  }
  const source = mtRdFindSource();
  const hits = source.filter(cue => (norm(cue.text) + ' ' + norm(cue.zh)).includes(key));
  mtRdFindState.hits = hits;
  if (!hits.length) {
    mtRdFindState.cursor = 0;
    foot.textContent = '没有找到「' + String(query) + '」';
    return;
  }
  const idx = Math.max(0, Math.min(hits.length - 1, Number(cursor) || 0));
  mtRdFindState.cursor = idx;
  foot.textContent = '共 ' + hits.length + ' 处匹配 · 当前第 ' + (idx + 1) + ' 处';
  mtRdFindJump(hits[idx]);
}

function mtReaderRows(items, icon, title, sub, extra) {
  if (!items.length) return '<div class="mp-note">' + extra + '</div>';
  return '<div class="mt-rd-list">' + items.map(item =>
    '<button type="button" class="mt-rd-item" data-rd-seek="' + Number(item.seek || 0) + '">' +
      '<span class="mt-rd-ic">' + mtRdIcon(icon) + '</span>' +
      '<span class="mt-rd-body"><span class="mt-rd-t">' + esc(item.title) + '</span>' +
      (item.sub ? '<span class="mt-rd-s">' + esc(item.sub) + '</span>' : '') +
      (item.meta ? '<span class="mt-rd-d">' + esc(item.meta) + '</span>' : '') + '</span>' +
    '</button>').join('') + '</div>';
}

function mtReaderPanelHTML(tab) {
  const { cur, show } = mtRdCurrentEpisode();
  if (tab === 'notes') {
    const rows = (app.notes || []).filter(note => !show.name || !note.show || note.show === show.name)
      .slice(0, 30).map(note => ({ title: note.title || '(无标题)', sub: note.body, meta: new Date(note.at).toLocaleDateString('zh-CN') }));
    return mtReaderRows(rows, 'note', '', '', '还没有这一集的笔记。在「笔记」页记一条，会自动关联节目。');
  }
  if (tab === 'marks') {
    const rows = (app.bookmarks || []).filter(item => !cur.key || !item.key || item.key === show.slug || item.show === show.name)
      .slice(0, 40).map(item => ({ title: item.text || item.title || '(无内容)', sub: item.show || show.name || '', meta: item.at ? fmt(Number(item.t || 0)) : '', seek: item.t }));
    return mtReaderRows(rows, 'bookmark', '', '', '还没有书签。点右上「⋯」→「收藏当前句」，就会出现在这里。');
  }
  if (tab === 'vocab') {
    /* 查词是长按（短按是跳到那个词的时间点），文案写「点任意单词」会让人点一下只看到
       时间跳了，以为坏了。另外整套挂在 study 插件上（lookupWord 第一行就是
       `if (!studyPluginOn()) return`），插件关着时长按什么都不会发生。 */
    const studyOn = (() => {
      try { const fn = lazyFn('04-local-audio-plugin-host', 'studyPluginOn'); return !!(fn && fn()); } catch (err) { return false; }
    })();
    if (!studyOn) {
      return '<div class="mp-empty mp-empty-center">生词本要开启「AI 学英语」插件才能查词。' +
        '<div class="mp-empty-act"><button type="button" class="btn ghost" data-mt-pane="plugins">去开启插件</button></div></div>';
    }
    let vocab = [];
    try { vocab = lazyFn('15-store', 'readJSON')('myt-study-vocab', []) || []; } catch (err) { vocab = []; }
    const rows = (Array.isArray(vocab) ? vocab : []).slice(0, 60).map(item => ({
      title: item.word || '',
      sub: item.meaning || item.def || item.zh || '',
      meta: [item.status === 'known' ? '已掌握' : '学习中', item.due ? '到期 ' + new Date(Number(item.due)).toLocaleDateString('zh-CN') : ''].filter(Boolean).join(' · '),
    }));
    return mtReaderRows(rows, 'book', '', '', '生词本还是空的。在文字稿里长按任意单词，可以查词并加入生词本。');
  }
  const chapters = Array.isArray(cur.chapters) ? cur.chapters : [];
  const rows = chapters.map((chapter, index) => ({
    title: chapter.title || chapter.name || ('第 ' + (index + 1) + ' 章'),
    meta: fmt(Number(chapter.start || chapter.t || 0)),
    seek: Number(chapter.start || chapter.t || 0),
  }));
  return mtReaderRows(rows, 'list', '', '', '这一集没有章节数据。');
}

/* 阅读页就是原型那页歌词：当前句放大、逐词点亮、离当前越远越淡越糊。
   真机逐字稿是 #transcript .cue（JSON 与实时 ASR 两份句表都在这里），
   07 的 tileLyric 渲染器只喂桌面首页磁贴——这一层只做「距离」，不动句表。 */
let mtRdLyricObserver = null;
let mtRdLastActive = -1;
function mtRdCueNodes() {
  const root = $('transcript');
  return root ? [...root.querySelectorAll('.cue')] : [];
}
function mtRdSyncLyric() {
  const cues = mtRdCueNodes();
  if (!cues.length) return;
  let index = cues.findIndex(node => node.classList.contains('active'));
  if (index < 0) {
    const i = Number(state.activeCue);
    index = Number.isFinite(i) && i >= 0 && i < cues.length ? i : 0;
  }
  cues.forEach((node, i) => {
    const dist = Math.min(4, Math.abs(i - index));
    node.dataset.dist = String(dist);
    node.dataset.side = i === index ? 'cur' : (i < index ? 'prev' : 'next');
  });
  /* 当前句变了就把它拉回视线：手机阅读页是歌词视图，当前句一直在屏外
     等于「播到哪了不知道」。只在 index 变时滚，逐词 class 变化不能反复抖。 */
  if (index !== mtRdLastActive) {
    mtRdLastActive = index;
    const active = cues[index];
    requestAnimationFrame(() => {
      try { lazyFn('12-subtitle', 'scrollCue')?.(active, true); } catch (err) {}
    });
  }
}
function mtRdLyricObserve() {
  const root = $('transcript');
  if (!root || mtRdLyricObserver || typeof MutationObserver !== 'function') return;
  mtRdLyricObserver = new MutationObserver(mtRdSyncLyric);
  mtRdLyricObserver.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] });
}
function mtReaderPaint() {
  const chrome = mtReaderEnsure();
  if (!chrome) return;
  const { cur } = mtRdCurrentEpisode();
  const title = $('mtRdTitle');
  if (title) {
    // 顶栏标题跟着路由里的那一集走：播放状态可能还没切过来，用 state.current 会显示上一集。
    const parts = mtHashArgs();
    const routeShow = showByKey(parts[1] || '');
    const routeEp = routeShow ? episodesOf(routeShow).find(item => item.id === parts.slice(2).join('/')) : null;
    title.textContent = routeEp?.title || cur.title || '文字稿';
  }
  chrome.querySelectorAll('.mt-rd-tab').forEach(tab => tab.classList.toggle('on', tab.dataset.rdTab === mtReaderTab));
  const panel = $('mtRdPanel');
  const transcript = $('transcript');
  const isText = mtReaderTab === 'text';
  if (panel) {
    panel.hidden = isText;
    if (!isText) panel.innerHTML = mtReaderPanelHTML(mtReaderTab);
  }
  if (transcript) transcript.hidden = !isText;
  chrome.classList.toggle('is-panel', !isText);
  if (isText) { mtRdSyncLyric(); mtRdLyricObserve(); }
}

function mtSetReaderMode(open) {
  if (!isMobile()) return;
  mtReaderOpen = !!open;
  const body = document.body;
  if (open) {
    // 阅读层是叠加在播放页之上的一档，不参与路由：只挂 reader-open，
    // 否则路由每次重渲染都会把 player-open 摘掉，阅读页跟着消失。
    body.classList.add('reader-open');
    mtRdLastActive = -1;
    mtRdTypeApply(false);
    mtMarkRead();
    mtReaderPaint();
    mtRdBarEnsure();
    mtRdBarBindAudio();
    mtRdBarSync();
  } else {
    body.classList.remove('reader-open');
    mtRdSheetClose();
    try { lazyFn('05-transport-transcript-nav', 'closeFind')?.(); } catch (err) {}
  }
}

/* 「读过文字稿」的计数：打开阅读层时把 slug:ep 记进 myt-read（15-store 登记过的字典）。
   我的页那一格统计的是「读过多少集文字稿」，不是收藏片段数。 */
function mtMarkRead() {
  try {
    const parts = mtHashArgs();
    const slug = parts[0] === 'player' || parts[0] === 'episode' ? (parts[1] || '') : '';
    const epId = parts.slice(2).join('/');
    if (!slug || !epId) return;
    const readJSON = lazyFn('15-store', 'readJSON');
    const writeJSON = lazyFn('15-store', 'writeJSON');
    if (!readJSON || !writeJSON) return;
    const all = readJSON('myt-read', {}) || {};
    const key = slug + ':' + epId;
    if (all[key]) return;
    all[key] = Date.now();
    writeJSON('myt-read', all);
  } catch (err) {}
}

/* ---------- 阅读页底部的悬浮控制条（1:1 原型 .rd-bar） ----------
   以前这里是把桌面 footer.dock 整条借过来改样式：−15″ / +30″ 是桌面那两颗米色文字按钮，
   右边还是桌面的「⋯」，播放键还带着桌面的阴影，跟原型（时间 / ↺ / ▶ / ↺ / 收起）差得远。
   现在自带一条 .mt-rd-bar：顶部 3px 进度线 + 时间 + 两颗旋转箭头 + 48px 主键 + 收起，
   控制动作仍转发给底部原有按钮（#back / #play / #forward），不重造播放逻辑。 */
const MT_RD_IC_ROTATE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19.4 12a7.4 7.4 0 1 1-2.4-5.5"/><path d="M19.6 4.4v3.8h-3.8"/></svg>';
const MT_RD_IC_SLIDE = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.4" y="4.6" width="17.2" height="14.8" rx="2.6"/><path d="M3.4 15.2h17.2"/><circle cx="8" cy="9.8" r="1.4" fill="currentColor" stroke="none"/></svg>';
const MT_RD_IC_PLAY = '<svg class="ico-play" viewBox="0 0 24 24" aria-hidden="true"><path d="M8.4 5.2c0-.9 1-1.4 1.7-.9l9.1 6.1c.7.5.7 1.5 0 2l-9.1 6.1c-.7.5-1.7 0-1.7-.9V5.2z"/></svg>';
const MT_RD_IC_PAUSE = '<svg class="ico-pause" viewBox="0 0 24 24" aria-hidden="true"><rect x="6.6" y="4.6" width="3.9" height="14.8" rx="1.4"/><rect x="13.5" y="4.6" width="3.9" height="14.8" rx="1.4"/></svg>';

function mtRdBarEnsure() {
  let bar = $('mtRdBar');
  if (bar) return bar;
  if (!document.querySelector('.reader')) return null;
  bar = document.createElement('div');
  bar.id = 'mtRdBar';
  bar.className = 'mt-rd-bar';
  bar.innerHTML =
    '<div class="rb-line" aria-hidden="true"><i id="mtRdBarFill"></i></div>' +
    '<span class="mt-rd-time" id="mtRdTime">0:00</span>' +
    '<button type="button" class="mt-rd-ctl" data-rd-skip="-15" aria-label="后退 15 秒">' + MT_RD_IC_ROTATE + '</button>' +
    '<button type="button" class="mt-rd-ctl main" data-rd-toggle aria-label="播放">' + MT_RD_IC_PLAY + MT_RD_IC_PAUSE + '</button>' +
    '<button type="button" class="mt-rd-ctl" data-rd-skip="30" aria-label="前进 30 秒">' + MT_RD_IC_ROTATE + '</button>' +
    '<span class="sp"></span>' +
    '<button type="button" class="mt-rd-ib" data-rd-collapse aria-label="收起阅读页">' + MT_RD_IC_SLIDE + '</button>';
  document.body.appendChild(bar);
  bar.addEventListener('click', mtRdBarClick);
  return bar;
}

function mtRdBarClick(event) {
  const btn = event.target.closest('button');
  if (!btn) return;
  if (btn.dataset.rdCollapse !== undefined) { mtSetReaderMode(false); return; }
  if (btn.dataset.rdToggle !== undefined) { const p = $('play'); if (p) p.click(); else mtRdBarToggleLocal(); setTimeout(mtRdBarSync, 80); return; }
  if (btn.dataset.rdSkip !== undefined) {
    const forward = Number(btn.dataset.rdSkip) > 0;
    const target = $(forward ? 'forward' : 'back');
    if (target) target.click();
    else { try { seekBy(Number(btn.dataset.rdSkip) || 0); } catch (err) {} }
    setTimeout(mtRdBarSync, 80);
  }
}

/* 桌面那颗 #play 万一不在（壳被换掉 / 独立预览页），至少别让主键变成死键。 */
function mtRdBarToggleLocal() {
  if (!audio) return;
  if (audio.paused) audio.play().catch(() => {}); else audio.pause();
}

function mtRdBarSync() {
  const bar = $('mtRdBar');
  if (!bar) return;
  const cur = audio ? Number(audio.currentTime) || 0 : 0;
  const dur = audio && Number.isFinite(audio.duration) ? Number(audio.duration) : 0;
  const time = $('mtRdTime');
  if (time) time.textContent = fmt(Math.floor(cur)) || '0:00';
  const fill = $('mtRdBarFill');
  if (fill) fill.style.width = (dur > 0 ? Math.min(100, (cur / dur) * 100) : 0).toFixed(2) + '%';
  const playing = !!audio && !audio.paused;
  bar.classList.toggle('playing', playing);
  const main = bar.querySelector('.mt-rd-ctl.main');
  if (main) main.setAttribute('aria-label', playing ? '暂停' : '播放');
}

function mtRdBarBindAudio() {
  if (!audio || audio.dataset.mtRdBar) return;
  audio.dataset.mtRdBar = '1';
  ['timeupdate', 'play', 'pause', 'durationchange', 'loadedmetadata', 'ended'].forEach(name =>
    audio.addEventListener(name, mtRdBarSync));
  mtRdBarSync();
}

function mtBindReader() {
  const chrome = mtReaderEnsure();
  if (!chrome) return;
  mtRdBarEnsure();
  mtRdBarBindAudio();
  if (!chrome.dataset.mtSwipe) {
    chrome.dataset.mtSwipe = '1';
    let startY = 0;
    chrome.addEventListener('touchstart', event => { startY = event.touches[0].clientY; }, { passive: true });
    chrome.addEventListener('touchend', event => {
      const dy = event.changedTouches[0].clientY - startY;
      if (dy > 60) mtSetReaderMode(false);
    }, { passive: true });
  }
  const art = $('mtPcArt');
  if (art && !art.dataset.mtOpen) {
    art.dataset.mtOpen = '1';
    art.addEventListener('click', () => mtSetReaderMode(true));
    let sy = 0;
    art.addEventListener('touchstart', event => { sy = event.touches[0].clientY; }, { passive: true });
    art.addEventListener('touchend', event => {
      if (sy - event.changedTouches[0].clientY > 50) mtSetReaderMode(true);
    }, { passive: true });
  }
}

/* ---------- 统计与回顾（1:1 对齐原型 stats()） ----------
   三块数字瓦片 → 听最多的节目（横条 + 小时）→ 最近 7 天柱状 → 年度回顾月份条。 */
function paintStatsMobile() {
  if (!isMobile()) return;
  const page = $('page-stats');
  if (!page) return;
  page.classList.add('mt-native');
  let host = $('mtStatsBody');
  if (!host) {
    host = document.createElement('div');
    host.id = 'mtStatsBody';
    host.className = 'mt-home-body';
    page.appendChild(host);
  }
  host.hidden = false;

  const all = readAllProgress();
  // 只认对象记录：数组/数字混进来时下面每条 reduce 都在读不存在的 t/d（坏数据探针实测）。
  const records = Object.entries(all)
    .filter(([, item]) => item && typeof item === 'object' && !Array.isArray(item))
    .map(([key, rec]) => ({ key, ...rec }));
  const total = records.reduce((sum, rec) => sum + Math.min(Number(rec.t) || 0, Number(rec.d) || Number(rec.t) || 0), 0);
  const finished = records.filter(rec => rec.d && Number(rec.t) >= Number(rec.d) - 30).length;
  const monthStart = new Date(new Date().getFullYear(), new Date().getMonth(), 1).getTime();
  const monthSec = records.filter(rec => Number(rec.at) >= monthStart).reduce((sum, rec) => sum + (Number(rec.t) || 0), 0);

  /* 连续天数：按「有收听记录的连续自然日」算，起点今天没有就从昨天起算
     （今天还没听不代表断了）。原实现只看本月的记录，月末/月初一律算出 0。 */
  const allDayKeys = new Set(records.filter(rec => Number(rec.at)).map(rec => new Date(Number(rec.at)).toDateString()));
  let streak = 0;
  const cursor = new Date();
  if (!allDayKeys.has(cursor.toDateString())) cursor.setDate(cursor.getDate() - 1);
  for (let i = 0; i < 365; i++) {
    if (!allDayKeys.has(cursor.toDateString())) break;
    streak += 1;
    cursor.setDate(cursor.getDate() - 1);
  }

  const byShow = new Map();
  for (const rec of records) {
    const key = rec.key || '未知';
    /* 进度键是「节目slug:单集id」，直接拿整串查节目名查不到，榜单上就露出内部键
       （实测过「听最多的节目 smartless:ep1」）。先拆出 slug 再查。 */
    const slug = String(key).split(':')[0];
    let resolved = '';
    try { resolved = showByKey(slug)?.name || ''; } catch (err) {}
    const name = rec.show || resolved || (slug === '未知' ? '未知' : slug);
    /* 榜单是「节目」不是「单集」：按整串进度键聚合会把同一档的两集画成两行同名条目。 */
    byShow.set(name, { name, seconds: (byShow.get(name)?.seconds || 0) + (Number(rec.t) || 0) });
  }
  const top = [...byShow.values()].sort((a, b) => b.seconds - a.seconds).slice(0, 5);
  const topMax = Math.max(1, top[0]?.seconds || 1);

  const days = [];
  for (let i = 6; i >= 0; i--) {
    const day = new Date(); day.setHours(0, 0, 0, 0); day.setDate(day.getDate() - i);
    const next = new Date(day); next.setDate(next.getDate() + 1);
    const sec = records.filter(rec => Number(rec.at) >= day.getTime() && Number(rec.at) < next.getTime())
      .reduce((sum, rec) => sum + (Number(rec.t) || 0), 0);
    days.push({ sec, ts: day.getTime(), on: sec > 0, today: i === 0, label: '日一二三四五六'[day.getDay()] });
  }
  const dayMax = Math.max(1, ...days.map(day => day.sec));

  const monthMap = new Map();
  for (const rec of records) {
    const at = Number(rec.at);
    if (!at) continue;
    const d = new Date(at);
    const key = d.getFullYear() + '-' + (d.getMonth() + 1);
    const cur = monthMap.get(key) || { sec: 0, n: 0 };
    cur.sec += Number(rec.t) || 0;
    cur.n += 1;
    monthMap.set(key, cur);
  }

  host.innerHTML =
    '<div class="st-tiles">' +
      '<div class="st-tile"><b>' + Math.round(monthSec / 3600) + '<small>小时</small></b><span>本月时长</span></div>' +
      '<div class="st-tile"><b>' + finished + '<small>集</small></b><span>听完</span></div>' +
      '<div class="st-tile"><b>' + streak + '<small>天</small></b><span>连续</span></div>' +
    '</div>' +
    '<section class="mp-sec"><div class="mp-head"><h2>听最多的节目</h2><span class="mp-sec-hint">全部时间</span></div>' +
      '<div class="st-shows">' + (top.length ? top.map(show =>
        '<div class="st-show"><span class="st-show-name">' + esc(show.name) + '</span>' +
        '<span class="st-show-bar"><i style="width:' + Math.max(6, Math.round(show.seconds / topMax * 100)) + '%"></i></span>' +
        '<span class="st-show-h">' + esc(mpDur(show.seconds)) + '</span></div>').join('')
        : '<div class="mp-empty">还没有足够的收听记录</div>' +
          '<div class="mp-empty-act"><button type="button" class="btn ghost" data-route="library">去播客库挑一集</button></div>') + '</div></section>' +
    '<section class="mp-sec"><div class="mp-head"><h2>最近 7 天</h2><span class="mp-sec-hint">点一天看明细</span></div>' +
      '<div class="st-week">' + days.map(day =>
        '<button type="button" class="st-day' + (day.on ? ' on' : '') + (day.today ? ' today' : '') + '" data-stday="' + day.ts + '" aria-label="' + esc(day.label + ' ' + mpDur(day.sec)) + '">' +
        '<span class="st-day-bar"><i' + (day.on ? ' class="on"' : '') + (day.sec ? '' : ' data-zero="1"') +
        ' style="height:' + (day.sec ? Math.max(8, Math.round(day.sec / dayMax * 100)) : 4) + '%"></i></span>' +
        '<small>' + esc(day.label) + '</small></button>').join('') + '</div>' +
      '<div class="st-detail" id="mtStDay" hidden></div></section>' +
    '<section class="mp-sec"><div class="mp-head"><h2>年度回顾</h2><span class="mp-sec-hint">' + new Date().getFullYear() + ' ›</span></div></section>' +
      /* 真机是 12 个月横滑一张排到底：原来只画有记录的月份，demo 里就只剩一张卡，
         看着像「年度回顾没做」。空月照画（0 小时），当月加 .on。 */
      '<div class="st-year" id="mtYearMonths">' + Array.from({ length: 12 }, (_, i) => {
        const key = new Date().getFullYear() + '-' + (i + 1);
        const val = monthMap.get(key) || { sec: 0, n: 0 };
        const nowMonth = new Date().getMonth() === i;
        return '<div class="st-ycard' + (nowMonth ? ' on' : '') + '"><div class="st-y-m">' + (i + 1) + ' 月</div>' +
          '<div class="st-y-b">' + Math.round(val.sec / 3600) + '<small>小时</small></div>' +
          '<div class="st-y-l">听了 <b>' + val.n + '</b> 集 · 平均每天 <b>' +
            (val.sec ? Math.max(1, Math.round(val.sec / 30 / 60)) : 0) + '</b> 分钟</div></div>';
      }).join('') + '</div>';
}

/* ---------- 搜索（1:1 对齐原型 search 初始态） ----------
   顶行大胶囊输入 + 取消 → 分类 chips → 最近搜索 → 试试搜索；结果仍交给 07 的搜索逻辑渲染。 */
let mtSearchRecent = null;

function mtRecentSearches() {
  if (mtSearchRecent) return mtSearchRecent;
  try {
    const read = lazyFn('15-store', 'readJSON');
    const rows = read('myt-search-recent', []);
    mtSearchRecent = Array.isArray(rows) ? rows.slice(0, 6) : [];
  } catch (err) { mtSearchRecent = []; }
  return mtSearchRecent;
}

function mtSaveRecent(term) {
  const q = String(term || '').trim();
  if (!q) return;
  const rows = mtRecentSearches().filter(item => item !== q);
  rows.unshift(q);
  mtSearchRecent = rows.slice(0, 6);
  try { lazyFn('15-store', 'writeJSON')('myt-search-recent', mtSearchRecent); } catch (err) {}
}

/* 底栏「搜索」长按菜单的「清空最近搜索」：键是 myt-search-recent（不是
   myt-recent-search），清完把内存缓存一起丢掉，搜索页开着就当场重画——
   否则列表还在、只弹一句「已清空」。 */
function mtClearRecentSearches() {
  mtSearchRecent = [];
  try { lazyFn('15-store', 'writeJSON')('myt-search-recent', []); } catch (err) {}
  const host = $('mtSearchBody');
  if (host) { delete host.dataset.built; delete host.dataset.q; }
  try {
    if (String(location.hash || '').indexOf('#/search') === 0) paintSearchMobile();
  } catch (err) {}
  return [];
}

function mtSearchTabKey() {
  const active = document.querySelector('#page-search [data-search-tab].active');
  return active ? active.dataset.searchTab : 'all';
}

function paintSearchMobile() {
  if (!isMobile()) return;
  const page = $('page-search');
  if (!page) return;
  page.classList.add('mt-native');
  document.body.classList.add('mt-search-mode');
  let host = $('mtSearchBody');
  if (!host) {
    host = document.createElement('div');
    host.id = 'mtSearchBody';
    host.className = 'mt-home-body';
    page.appendChild(host);
  }
  host.hidden = false;
  /* 这个壳只画一次是对的，但必须跟着 hash 里的关键词重画：
     原来 dataset.built 一旦是 1 就直接 return，于是「点最近搜索 / 输入回车」只改了 hash，
     页面还停在初始态（最近搜索 + 试试搜索），结果全在看不见的 #searchResults 里。 */
  const initialQ = (mtHashArgs()[1] || '').trim();
  if (host.dataset.built === '1' && host.dataset.q === initialQ) return;
  host.dataset.built = '1';
  host.dataset.q = initialQ;

  /* 后两个 chip 只有文字稿模块开着才有意义：开关关着时点「文字稿 / 文字稿库」，
     桌面会静默退回「全部」，结果列表看着像没反应。这里直接按模块状态显示，
     并把 library 的名字对齐桌面（文字稿库），别再叫「生词」。 */
  const chips = [['all', '全部'], ['podcasts', '节目'], ['episodes', '单集']];
  if (mtSubtitlesOn()) chips.push(['transcripts', '文字稿'], ['library', '文字稿库']);
  const tab = chips.some(([key]) => key === mtSearchTabKey()) ? mtSearchTabKey() : 'all';
  const recent = mtRecentSearches();
  const tries = ['剧本', '排练', '地铁图', '记忆', '算法'];

  /* 结果节点上一次已经挪进 #mtSearchResults；重画 host 前先把它搬回页面，
     否则 host.innerHTML 会把结果整块销毁，随后 attachResults 找不到 #searchResults。 */
  const carryResults = $('searchResults');
  if (carryResults && host.contains(carryResults)) page.appendChild(carryResults);

  host.innerHTML =
    '<div class="ms-top"><button type="button" class="ms-back" data-ms-back aria-label="返回">' + MP_BACK + '</button><div class="mp-field ms-field">' + MP_SEARCH +
      '<input id="mtSearchQ" aria-label="搜索节目、单集、文字稿" placeholder="搜索节目、单集、文字稿" autocomplete="off" value="' +
      esc(initialQ || ($('searchInput')?.value || '')) + '"></div>' +
      '<button type="button" class="ms-cancel" data-ms-cancel>取消</button></div>' +
    '<div class="mp-chips ms-chips">' + chips.map(([key, label]) =>
      '<button type="button" class="mp-chip' + (tab === key ? ' on' : '') + '" data-ms-tab="' + key + '">' + label + '</button>').join('') + '</div>' +
    '<div class="ms-recent"><div class="ms-label">最近搜索</div>' +
      (recent.length ? recent.map(term =>
        '<div class="ms-row"><span class="ms-clock">' + mtIcon('i-clock') + '</span>' +
        '<button type="button" class="ms-term" data-ms-run="' + esc(term) + '">' + esc(term) + '</button>' +
        '<button type="button" class="ms-x" data-ms-del="' + esc(term) + '" aria-label="删除">×</button></div>').join('')
        : '<div class="ms-hint">还没有搜索记录</div>') +
    '</div>' +
    '<div class="ms-tries"><div class="ms-label">试试搜索</div><div class="ms-trychips">' +
      tries.map(term => '<button type="button" class="mp-chip" data-ms-run="' + esc(term) + '">' + esc(term) + '</button>').join('') +
    '</div></div>';

  const input = $('mtSearchQ');
  if (input) {
    let timer = 0;
    const attachResults = () => {
      const old = $('mtSearchResults');
      if (old) old.remove();
      const body = document.createElement('div');
      const results = $('searchResults');
      if (!results) return;
      body.id = 'mtSearchResults';
      body.className = 'ms-results';
      body.appendChild(results);
      host.appendChild(body);
    };
    const run = () => {
      const q = input.value.trim();
      const recentBox = host.querySelector('.ms-recent');
      const triesBox = host.querySelector('.ms-tries');
      if (recentBox) recentBox.hidden = !!q;
      if (triesBox) triesBox.hidden = !!q;
      const legacy = $('searchInput');
      if (legacy) legacy.value = input.value;
      /* searchBtn 是桌面那颗隐藏按钮，点它只是转一手 runSearch；手机上直接走路由，
         否则「最近搜索」和输入回车都停在原地（真机实测点了只把字填进输入框）。 */
      if (q) { try { navigate('search', [q]); } catch (err) {} }
      attachResults();
    };
    /* 带着关键词进来（最近搜索、试试搜索、发现页搜索框）时，首帧就该是结果页，
       不要先闪一下「最近搜索」。结果节点由 07 的 renderSearch 已经画好。 */
    if (initialQ) {
      const recentBox = host.querySelector('.ms-recent');
      const triesBox = host.querySelector('.ms-tries');
      if (recentBox) recentBox.hidden = true;
      if (triesBox) triesBox.hidden = true;
      attachResults();
    }
    input.addEventListener('input', () => {
      if (!input.value.trim()) {
        const recentBox = host.querySelector('.ms-recent');
        const triesBox = host.querySelector('.ms-tries');
        if (recentBox) recentBox.hidden = false;
        if (triesBox) triesBox.hidden = false;
        const box = $('mtSearchResults');
        if (box) box.remove();
      }
      clearTimeout(timer);
      timer = setTimeout(run, 260);
    });
    input.addEventListener('keydown', event => {
      if (event.key === 'Enter') {
        event.preventDefault();
        mtSaveRecent(input.value);
        run();
      }
    });
  }

}

function bindSearchMobile(host) {
  host.addEventListener('click', event => {
    if (event.target.closest('[data-ms-cancel]') || event.target.closest('[data-ms-back]')) { try { goBack(); } catch (err) {} return; }
    const del = event.target.closest('[data-ms-del]');
    if (del) {
      mtSearchRecent = mtRecentSearches().filter(item => item !== del.dataset.msDel);
      try { lazyFn('15-store', 'writeJSON')('myt-search-recent', mtSearchRecent); } catch (err) {}
      host.dataset.built = '';
      paintSearchMobile();
      return;
    }
    const run = event.target.closest('[data-ms-run]');
    if (run && $('mtSearchQ')) {
      $('mtSearchQ').value = run.dataset.msRun;
      mtSaveRecent(run.dataset.msRun);
      const legacy = $('searchInput');
      if (legacy) legacy.value = run.dataset.msRun;
      try { navigate('search', [run.dataset.msRun]); } catch (err) {}
      return;
    }
    const tab = event.target.closest('[data-ms-tab]');
    if (tab) {
      const legacyTab = document.querySelector('#page-search [data-search-tab="' + tab.dataset.msTab + '"]');
      if (legacyTab) legacyTab.click();
      host.dataset.built = '';
      paintSearchMobile();
    }
  });
}

/* ---------- 通用列表页（对齐原型 listPage + groupedRows + epRow） ----------
   原型：分段 chip 条 → 日期分组标题 → 透明行（48 封面 / 16-600 两行标题 /
   13 副信息 / 44 圆形播放键）。收件箱、历史、收藏共用这一套。 */

/* 顶栏右侧文字动作（原型的 .nb-text「清空 / 清除 / 导入」）。
   每页画自己那条；切页时由 hideTopAction() 收掉，避免残留到别的页面。 */
function mtTopAction(page, text, id, iconHtml, label) {
  const bar = document.querySelector('.topbar');
  if (!bar) return null;
  let btn = bar.querySelector('.mt-topact');
  if (!btn) {
    btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'mt-topact';
    bar.appendChild(btn);
  }
  if (!text && !iconHtml) {
    btn.hidden = true; btn.textContent = ''; btn.innerHTML = ''; btn.id = '';
    btn.classList.remove('icon');
    return btn;
  }
  btn.hidden = false;
  btn.dataset.mtTopact = page;
  btn.id = id || '';
  /* 只有图标的按钮要自带中文读名：原来把路由键（downloads / notes）塞进 aria-label，
     读屏会念英文键名。label 缺省才回落到路由键。 */
  if (iconHtml) { btn.innerHTML = iconHtml; btn.classList.add('icon'); btn.setAttribute('aria-label', label || page); }
  else { btn.textContent = text; btn.classList.remove('icon'); btn.removeAttribute('aria-label'); }
  return btn;
}
function hideTopAction(page) {
  const btn = document.querySelector('.topbar .mt-topact');
  if (btn && btn.dataset.mtTopact !== page) { btn.hidden = true; btn.textContent = ''; btn.id = ''; }
}

const MT_LIST_CHIPS = (id, items, active) =>
  '<div class="mp-tools"><div class="mp-chiprow">' +
  items.map(it => '<button type="button" class="mp-chip' + (it[0] === active ? ' on' : '') +
    '" data-mtchip="' + id + '" data-val="' + esc(it[0]) + '">' + esc(it[1]) + '</button>').join('') +
  '</div></div>';

/* 列表里的日期小标题：今天/昨天用口语，其余 M月D日（与原型 .grp 一致）。 */
function mtDayLabel(ts) {
  if (!ts) return '';
  const d = new Date(ts), now = new Date();
  const same = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  if (same(d, now)) return '今天';
  if (same(d, new Date(now.getTime() - 864e5))) return '昨天';
  return (d.getMonth() + 1) + '月' + d.getDate() + '日';
}

/* rows: [{ts, html}] —— 按日期切片，相邻同日合并到同一个 .mp-lrows */
function mtGroupRows(rows) {
  let out = '', cur = null;
  rows.forEach(row => {
    const label = mtDayLabel(row.ts);
    if (label !== cur) {
      if (cur !== null) out += '</div>';
      out += (label ? '<div class="mp-grp">' + esc(label) + '</div>' : '') + '<div class="mp-lrows">';
      cur = label;
    }
    out += row.html;
  });
  if (cur !== null) out += '</div>';
  return out;
}

/* 一行：封面 / 标题 / 副信息（show · 时长 · 相对时间）/ 播放键 */
function mtListRow(attrs, show, title, metas) {
  const meta = metas.filter(Boolean).map((m, i) => (i ? '<i class="mp-dot"></i>' : '') + '<span>' + esc(m) + '</span>').join('');
  return '<button type="button" class="mp-lrow" ' + attrs + '>' +
    coverHTML(show || {}, 'mp-lart', 96) +
    '<span class="mp-lmain"><span class="mp-lt">' + esc(title || '(无标题)') + '</span>' +
    '<span class="mp-lm">' + meta + '</span></span>' +
    /* 原型列表行的右缘是 chevron（点行进详情），不是一颗圆形播放键——那颗键在手机上
       看着像「这一行可以单独播放」，和历史/收件箱的语义都不对。 */
    '<span class="mp-lchev">' + MP_CHEV + '</span>' +
  '</button>';
}

function showByKeySafe(key) {
  try { return showByKey(key) || null; } catch (err) { return null; }
}

/* 列表页共用的小工具：一张带 date 的 {ts, html} 行 */
function mtRowOf(ts, html) { return { ts: Number(ts) || 0, html }; }

/* 笔记 / 书签卡：引用原文 + 译文/批注 + 页脚（对齐原型 .note-card） */
function mtNoteCard(attrs, quote, lines, footIcon, foot) {
  return '<div class="mp-ncard" ' + attrs + '>' +
    '<div class="mp-nc-q">' + esc(quote || '(无标题)') + '</div>' +
    lines.filter(Boolean).map(line => '<div class="mp-nc-line">' + esc(line) + '</div>').join('') +
    '<div class="mp-nc-f">' + (footIcon || '') + '<span>' + esc(foot || '') + '</span></div>' +
  '</div>';
}

/* ---------- 下载（原型 downloads()：顶栏刷新 + 存储卡 + 日期分组行） ---------- */
function paintDownloadsMobile() {
  if (!isMobile()) return;
  const page = $('page-downloads');
  if (!page) return;
  page.classList.add('mt-native');
  let host = $('mtDownloadsBody');
  if (!host) {
    host = document.createElement('div');
    host.id = 'mtDownloadsBody';
    host.className = 'mt-home-body';
    page.appendChild(host);
  }
  host.hidden = false;

  let entries = [];
  try { entries = offlineEntries() || []; } catch (err) { entries = []; }
  let active = [];
  try {
    active = [...(app.downloadProgress ? app.downloadProgress.values() : [])]
      .filter(p => p && p.key && p.phase !== 'asr');
  } catch (err) { active = []; }
  let bytes = 0;
  /* 原型 downloads() 的行是首页那种 `.mp-row`（48 封面 / 两行标题 / 右缘 ×），
     不是列表页的日期分组 `.mp-lrow`（96 封面）。副行只写「已下载 · 大小」
     或「下载中 N% · 大小」，不带节目名和「含文字稿」。 */
  const dlSize = n => {
    const b = Number(n) || 0;
    if (b >= 1024 * 1024 * 1024) return (b / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
    const mb = b / (1024 * 1024);
    return (mb >= 10 ? mb.toFixed(1).replace(/\.0$/, '') : mb.toFixed(1)) + ' MB';
  };
  const dlRow = (key, info, sub, progress) => {
    const show = info.show || { slug: '', name: info.groupName };
    const epId = info.ep ? info.ep.id : '';
    return '<div class="mp-row" data-open-episode data-key="' + esc(key) + '" data-ep="' + esc(epId) + '">' +
      coverHTML(show, 'mp-art', 96) +
      '<div class="mp-row-main"><span class="mp-row-t">' + esc(info.title) + '</span>' +
      '<span class="mp-row-s">' + esc(sub) + '</span>' +
      (progress >= 0 ? '<span class="dl-bar"><i style="width:' + Math.max(0, Math.min(100, progress)) + '%"></i></span>' : '') +
      '</div><span class="mp-row-act"><button type="button" class="mp-qx" data-dl-del data-key="' +
      esc(key) + '" aria-label="删除下载">' +
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/></svg></button></span></div>';
  };
  const rows = [];
  entries.forEach(rec => {
    const info = downloadInfo(rec);
    /* 原型 `total` 只把 `x.size`（音频）加起来；副行那句「文字稿随单集一起存」
       说的是策略，不是把文字稿体积也计进已用容量。 */
    bytes += Number(rec.size) || 0;
    const size = Number(rec.size) ? ' · ' + dlSize(rec.size) : '';
    rows.push(dlRow(rec.key, info, '已下载' + size, -1));
  });
  active.forEach(p => {
    const info = downloadInfo({ key: p.key });
    const pct = Number(p.pct);
    const got = Number(p.got) || 0;
    const total = Number(p.total) || 0;
    const size = got || total ? ' · ' + dlSize(got || total) : '';
    const sub = (pct >= 0 ? '下载中 ' + Math.round(pct) + '%' : '下载中') + size;
    rows.push(dlRow(p.key, info, sub, pct >= 0 ? pct : 0));
  });
  const rowsHTML = rows.join('');

  const used = bytes ? (bytes / (1024 * 1024 * 1024)).toFixed(2) + ' GB' : '0 MB';
  const pct = Math.min(100, Math.round((bytes / (8 * 1024 * 1024 * 1024)) * 100));
  /* 原型汇总卡是「大字已用容量 + 一枚『下载当前单集』」：大字说清占了多少，
     右边那颗键是这个页面唯一能立刻做的事（没有在播单集时按原型置灰）。
     副行只报「N 集 · 文字稿随单集一起存」，不把节目数 / 上限塞进来。 */
  const cur = mtPcCurrent() || {};
  const canDl = !!(cur.ep && cur.slug);
  const store =
    '<div class="mp-store">' +
      '<div class="mp-store-head"><b class="mp-store-big">' + used + '</b>' +
        '<button type="button" class="mp-btn soft mp-dlnow"' + (canDl ? '' : ' disabled') +
          ' data-offline-episode data-key="' + esc(canDl ? cur.slug : '') + '" data-ep="' + esc(canDl ? cur.ep.id : '') + '">' +
          mtRdIcon('download') + '下载当前单集</button></div>' +
      '<div class="mp-store-sub">' + (entries.length + active.length) + ' 集 · 文字稿随单集一起存</div>' +
      '<div class="mp-store-bar"><i style="width:' + Math.max(bytes ? 2 : 0, pct) + '%"></i></div>' +
    '</div>';

  mtTopAction('downloads', '', 'mtDlRefresh', MP_REFRESH, '刷新下载');

  const note = '<div class="mp-qnote">' + mtIcon('i-info') +
    '<span>下载的单集会连文字稿一起存下来，离线也能读。删除只删本机文件，不影响订阅。</span></div>';
  host.innerHTML = store + (rows.length
    ? '<div class="mp-rows">' + rowsHTML + '</div><div class="mp-dl-foot"><button type="button" class="mp-btn soft" data-dl-clear>' +
      '全部删除</button></div>'
    : '<div class="mp-empty">还没有下载。在单集页点「下载」把单集存到本地。</div>' +
      '<div class="mp-empty-act"><button type="button" class="btn ghost" data-route="library">去播客库挑一集</button></div>') + note;
  /* 行尾 × 与「全部删除」：原型两张屏都有 ×，这里原来只能靠单集页的菜单删。
     host 是常驻节点，监听只绑一次（paint 只换 innerHTML）。 */
  if (!host.dataset.dlBound) {
    host.dataset.dlBound = '1';
    host.addEventListener('click', event => {
      const del = event.target.closest('[data-dl-del]');
      const clear = event.target.closest('[data-dl-clear]');
      if (!del && !clear) return;
      event.preventDefault();
      event.stopPropagation();
      const remove = layerValue('05-transport-transcript-nav', 'removeOffline');
      const keys = clear
        ? (offlineEntries() || []).map(rec => rec.key)
        : [String(del.dataset.key || '')];
      if (!keys.length) return;
      Promise.all(keys.map(key => Promise.resolve(remove(key)).catch(() => null)))
        .then(() => { showToast(clear ? '已删除 ' + keys.length + ' 个下载' : '已删除这个下载', 1600); paintDownloadsMobile(); })
        .catch(() => showToast('删除失败', 1600));
    });
  }
}

/* ---------- 本地文件（原型 local()：顶栏「导入」+ 无卡片空态） ---------- */
function paintLocalMobile() {
  if (!isMobile()) return;
  const page = $('page-local');
  if (!page) return;
  page.classList.add('mt-native');
  let host = $('mtLocalBody');
  if (!host) {
    host = document.createElement('div');
    host.id = 'mtLocalBody';
    host.className = 'mt-home-body';
    page.appendChild(host);
  }
  const items = Array.isArray(app.local) ? app.local : [];
  /* 原型顶栏只有「返回 + 本地文件」，导入入口是下面那颗白 chip，不再放右上「＋」。 */
  mtTopAction('local', '', '');
  page.classList.toggle('mt-local-has', false);
  /* 原型 local()：两颗大 chip（导入音频 / 批量转写）→ 文件行（圆角图标盒 + 名称 +
     时长·转写状态 + ×）→ 一条「本地文件不经过服务器」说明卡。原来是空态 hero 撑满屏，
     有文件时又把桌面那份 ep-row 列表（路径 + 体积 + ✕）顶上来，两套都不像原型。 */
  const prog = readAllProgress() || {};
  const rows = items.map(ep => {
    const rec = prog['local-files:' + ep.id] || null;
    const dur = Number(ep.duration) || (rec ? Number(rec.d) : 0);
    const done = !!(ep.transcript && ep.transcript.url);
    /* 原型每行都带「时长 · 状态」。时长要等转写/元数据回来才有；还没拿到时
       用文件体积占前半格（真机「1_外来音频」原来只剩一个「已转写」，像缺字段）。 */
    const size = Number(ep.size) || 0;
    const meta = [dur ? mpDur(dur) : (size ? fmtBytes(size) : ''), done ? '已转写' : '待转写'].filter(Boolean).join(' · ');
    const attrs = ep.kind === 'video'
      ? 'data-open-video="' + esc(ep.id) + '"'
      : 'data-play-episode data-key="local-files" data-ep="' + esc(ep.id) + '"';
    return '<div class="mp-row" ' + attrs + '>' +
      '<span class="mp-icbox">' + mtIcon(ep.kind === 'video' ? 'i-play' : 'i-radio') + '</span>' +
      '<div class="mp-row-main"><span class="mp-row-t">' + esc(ep.title || ep.name || '(无标题)') + '</span>' +
        '<span class="mp-row-s">' + esc(meta) + '</span></div>' +
      '<button type="button" class="mp-qx" data-del-local="' + esc(ep.id) + '" aria-label="移除">' +
        mtIcon('i-close') + '</button></div>';
  }).join('');
  host.hidden = false;
  host.innerHTML = '<div class="mp-podacts mp-local-acts">' +
      '<button type="button" class="mp-btn primary" data-mt-local-import>' + mtIcon('i-folder') + '导入音频</button>' +
      '<button type="button" class="mp-btn soft" data-local-batch>' + mtIcon('i-spark') + '批量转写</button></div>' +
    (items.length ? '<div class="mp-rows">' + rows + '</div>'
      : '<div class="mp-empty">还没有导入本地文件。点上面「导入音频」从本机挑一段。</div>') +
    '<div class="mp-qnote">' + mtIcon('i-info') +
      '<span>本地文件不经过服务器：转写在本机跑，模型在「设置 · 本地模型」里管。</span></div>';
}

/* ---------- 视频单集（原型 video()：16:9 舞台 + 标题/meta + 三芯片 + 字幕 + 说明） ----------
   宿主原来的 #page-video 是桌面壳：VIDEO EPISODE 小标题 + 红色「← 返回」按钮 + 一张
   card-pad 包着 <video>；手机上既不像原型，上次播放记录指向的本地文件被删后还会卡在
   「Studio Session / 文件不见了」。这里把真实 <video> 和 ASR 叠层搬进原型舞台，
   桌面那份 page-head/card 只在手机隐藏，不动桌面。 */
function ctVideoMeta(ep) {
  const show = ep.showName || (ep.showKey ? (showByKey(ep.showKey) || {}).name : '') || '本地视频';
  const ago = ep.date ? mpAgo(ep.date) : '';
  const dur = mpDur(ep.duration);
  return [show, ago, dur].filter(Boolean).join(' · ');
}

function ctVideoTranscript(ep) {
  const lines = Array.isArray(ep.lines) ? ep.lines
    : (ep.transcript && Array.isArray(ep.transcript.lines) ? ep.transcript.lines : []);
  if (!lines.length) {
    return '<div class="mp-empty vid-tx-empty">这一条还没带文字稿。开播后「边看边转写」会把句子按时间补进来。</div>';
  }
  return '<div class="mp-tx vid-tx">' + lines.slice(0, 3).map((line, index) => {
    const en = typeof line === 'string' ? line : (line.en || line.text || '');
    const zh = typeof line === 'string' ? '' : (line.zh || '');
    return '<div class="mp-txline" data-li="' + index + '">' +
      '<div class="mp-txq">' + esc(en) + '</div>' +
      (zh ? '<div class="mp-txzh">' + esc(zh) + '</div>' : '') + '</div>';
  }).join('') + '</div>';
}

function paintVideoMobile() {
  if (!isMobile()) return;
  const page = $('page-video');
  if (!page) return;
  page.classList.add('mt-native');
  let host = $('mtVideoBody');
  if (!host) {
    host = document.createElement('div');
    host.id = 'mtVideoBody';
    host.className = 'mt-home-body mt-video-body';
    host.innerHTML =
      '<div class="vid-stage" id="mtVidStage">' +
        '<button type="button" class="vid-play" data-mtvid-toggle aria-label="播放视频">' +
          mtIcon('i-play') + '</button>' +
        '<span class="vid-badge">' + mtIcon('i-play') + '视频单集</span>' +
      '</div>' +
      '<div class="video-asr" id="videoAsrStatus" hidden></div>' +
      '<h1 class="vid-title" id="mtVidTitle"></h1>' +
      '<div class="mp-epsub vid-sub" id="mtVidSub"></div>' +
      '<div class="mp-epchips vid-chips" id="mtVidChips"></div>' +
      '<section class="mp-sec vid-sec"><div class="mp-head"><h2>字幕</h2>' +
        '<span class="mp-sec-hint">跟视频同步</span></div><div id="mtVidTx"></div></section>' +
      '<div class="mp-qnote">' + mtIcon('i-info') +
        '<span>视频单集与音频共用同一份文字稿；切到后台会自动转成画中画。</span></div>';
    page.appendChild(host);
    /* 真 <video> 与两块宿主叠层搬进舞台：只移节点，不重建，已有 src / ASR 会话都不丢。 */
    const stage = host.querySelector('#mtVidStage');
    const video = $('localVideo');
    if (video) stage.prepend(video);
    const cues = $('videoCues');
    if (cues) stage.appendChild(cues);
    if (!video.dataset.mtVidBound) {
      video.dataset.mtVidBound = '1';
      const syncPlaying = () => {
        const box = $('mtVidStage');
        if (box) box.classList.toggle('is-playing', !video.paused && !video.ended);
        if (!video.paused) {
          /* 第一次播放后交给浏览器原生控制条：进度 / 音量 / 全屏都能用，
             舞台中央那枚 58pt 播放键随之收起，不再和原生按钮重复。 */
          video.dataset.mtStarted = '1';
          video.setAttribute('controls', '');
          const btn = $('mtVidStage') && $('mtVidStage').querySelector('.vid-play');
          if (btn) btn.hidden = true;
        }
      };
      video.addEventListener('play', syncPlaying);
      video.addEventListener('pause', syncPlaying);
      video.addEventListener('ended', syncPlaying);
      video.addEventListener('loadedmetadata', () => {
        try { paintVideoMobile(); } catch (err) {}
      });
    }
  }
  const ep = currentVideoEp();
  const title = $('mtVidTitle');
  const sub = $('mtVidSub');
  const chips = $('mtVidChips');
  const tx = $('mtVidTx');
  const stage = $('mtVidStage');
  const video = $('localVideo');
  const play = host.querySelector('[data-mtvid-toggle]');
  const badge = host.querySelector('.vid-badge');
  if (!ep) {
    if (title) title.textContent = '还没有可播放的视频';
    if (sub) sub.textContent = '去「本地文件」导入视频，或从带视频的单集页打开。';
    if (chips) chips.innerHTML = '';
    if (tx) tx.innerHTML = '<div class="mp-empty">有视频后这里显示文字稿。</div>';
    if (stage) stage.classList.add('is-empty');
    if (play) play.hidden = true;
    if (badge) badge.hidden = true;
    return;
  }
  if (stage) stage.classList.remove('is-empty');
  if (play) play.hidden = false;
  if (badge) badge.hidden = false;
  if (title) title.textContent = ep.title || ep.name || '视频单集';
  if (sub) sub.textContent = ctVideoMeta(ep);
  if (chips && !chips.dataset.mtVidBound) {
    chips.dataset.mtVidBound = '1';
    chips.innerHTML =
      '<button type="button" class="mp-chip" data-mtvid-share>' + mtIcon('i-share') + '分享</button>' +
      '<button type="button" class="mp-chip" data-mtvid-download>' + mtIcon('i-download') + '下载视频</button>' +
      '<button type="button" class="mp-chip" data-mtvid-reader>' + mtIcon('i-aa') + '字幕样式</button>';
    chips.addEventListener('click', event => {
      const ep2 = currentVideoEp();
      if (!ep2) return;
      if (event.target.closest('[data-mtvid-share]')) {
        if (ep2.videoUrl) mtCopyText(ep2.videoUrl, '视频链接已复制');
        else showToast('本地视频没有可分享的外链。', 2200);
        return;
      }
      if (event.target.closest('[data-mtvid-download]')) {
        if (ep2.localPath) { showToast('本地视频已经在设备里。', 2000); return; }
        const show = ep2.showKey ? showByKey(ep2.showKey) : null;
        if (show && ep2.videoUrl) downloadEpisode(show, ep2);
        else showToast('找不到原节目，暂时不能下载这条视频。', 3000);
        return;
      }
      if (event.target.closest('[data-mtvid-reader]')) mtRdSheetOpen('type');
    });
  }
  if (tx) tx.innerHTML = ctVideoTranscript(ep);
  if (play && !play.dataset.mtVidBound) {
    play.dataset.mtVidBound = '1';
    play.addEventListener('click', () => {
      const video2 = $('localVideo');
      if (!video2) return;
      if (video2.paused) video2.play().catch(() => showToast('视频还没加载好，稍后再试。', 2500));
      else video2.pause();
    });
  }
  if (video) {
    if (video.parentElement !== stage) stage.prepend(video);
    if (video.dataset.mtVidFor !== ep.id) {
      video.dataset.mtVidFor = ep.id;
      delete video.dataset.mtStarted;
    }
    const started = video.dataset.mtStarted === '1' || (!video.paused && !video.ended) || Number(video.currentTime) > 0;
    if (started) {
      video.dataset.mtStarted = '1';
      video.setAttribute('controls', '');
      if (play) play.hidden = true;
    } else {
      video.removeAttribute('controls');
      if (play) play.hidden = false;
    }
    stage.classList.toggle('is-playing', !video.paused && !video.ended);
  }
}
let notesChip = 'all';

function paintNotesMobile() {
  if (!isMobile()) return;
  const page = $('page-notes');
  if (!page) return;
  page.classList.add('mt-native');
  let host = $('mtNotesBody');
  if (!host) {
    host = document.createElement('div');
    host.id = 'mtNotesBody';
    host.className = 'mt-home-body';
    page.appendChild(host);
  }
  host.hidden = false;

  const curKey = state.show ? state.show.slug : '';
  const notes = (Array.isArray(app.notes) ? app.notes : []).slice().sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0));
  const shown = notes.filter(note => {
    if (notesChip === 'ep') return !!(curKey && (note.showKey === curKey || note.key === curKey || note.show === state.show?.name));
    if (notesChip === 'marked') return !!(note.body || '').trim();
    return true;
  });

  const cards = shown.map(note => {
    const title = note.title || (note.body || '').split('\n')[0] || '(无标题)';
    const body = (note.body || '').replace(title, '').trim();
    const when = note.at ? mtDayLabel(Number(note.at)) : '';
    return mtNoteCard('data-note-id="' + esc(note.id || '') + '"', title,
      [body ? body.slice(0, 120) : ''],
      mtIcon('i-note'),
      [note.show || '', when].filter(Boolean).join(' · '));
  }).join('');

  mtTopAction('notes', '', 'mtNoteNew', mtIcon('i-plus'), '新建笔记');
  // 原型 notesScreen()：只有引用卡列表，没有分段筛选（原型的 chip 是后加的宿主层）。
  host.innerHTML = cards || '<div class="mp-empty">' + (notes.length ? '还没有笔记。' : '还没有笔记。点右上角「+」记下这一句。') + '</div>';
}

/* 新建笔记面板：手机上自己画一层，不再把桌面的 #noteForm 滑上来。
   原来 `page.classList.add('mt-note-open')` 只是把桌面那份表单顶上来：实测标题输入框
   top=-144、关联节目和正文全在视口上方，屏幕里只剩一块空字段和「保存笔记」——文案写着
   「点右上「+」记一句」，点开却写不了字。这里按 mt-chart-sheet 同一套面板自己做，
   并且默认把「关联节目」选成当前这一集，空态那句「会自动关联节目」才对得上。 */
function mtNoteSheet(open) {
  const page = $('page-notes');
  if (!page) return;
  let sheet = $('mtNoteSheet');
  if (!open) {
    if (!sheet) return;
    sheet.classList.remove('on');
    setTimeout(() => { if (sheet && !sheet.classList.contains('on')) sheet.remove(); }, 240);
    return;
  }
  if (sheet) return;
  const curKey = state.show ? state.show.slug : '';
  const subs = Array.isArray(app.subs) ? app.subs : [];
  sheet = document.createElement('div');
  sheet.id = 'mtNoteSheet';
  sheet.className = 'mt-chart-sheet mt-note-sheet';
  sheet.innerHTML =
    '<div class="mt-chart-scrim" data-mtnote-close></div>' +
    '<div class="mt-chart-panel mt-note-panel" role="dialog" aria-label="新建笔记">' +
      '<span class="mt-chart-grab"></span>' +
      '<div class="mt-chart-head"><h3>新建笔记</h3>' +
        '<button type="button" class="mt-chart-x" data-mtnote-close aria-label="关闭">✕</button></div>' +
      '<div class="mt-note-fields">' +
        '<label class="mt-note-field"><span>标题</span>' +
          '<input id="mtNoteTitle" type="text" placeholder="一句话标题"></label>' +
        '<label class="mt-note-field"><span>内容</span>' +
          '<textarea id="mtNoteBody" rows="5" placeholder="记下没听懂的地方、想回看的一句…"></textarea></label>' +
        '<label class="mt-note-field"><span>关联节目</span><select id="mtNoteShow">' +
          '<option value="">不关联节目</option>' +
          subs.map(sub => '<option value="' + esc(sub.key) + '"' + (sub.key === curKey ? ' selected' : '') + '>' +
            esc(showByKey(sub.key)?.name || sub.name || sub.key) + '</option>').join('') +
        '</select></label>' +
      '</div>' +
      '<div class="mt-note-actions">' +
        '<button type="button" class="btn ghost" data-mtnote-close>取消</button>' +
        '<button type="button" class="btn primary" id="mtNoteSave">保存笔记</button>' +
      '</div>' +
    '</div>';
  document.body.appendChild(sheet);
  sheet.addEventListener('click', event => {
    const target = event.target;
    if (!target || !target.closest) return;
    if (target.closest('[data-mtnote-close]')) { mtNoteSheet(false); return; }
    if (target.closest('#mtNoteSave')) {
      const title = ($('mtNoteTitle')?.value || '').trim();
      const body = ($('mtNoteBody')?.value || '').trim();
      if (!title || !body) { showToast('标题和内容都要写一点。'); return; }
      const key = $('mtNoteShow')?.value || '';
      const show = key ? showByKey(key) : null;
      app.notes.unshift({
        id: 'n' + Date.now() + Math.random().toString(36).slice(2, 6), title, body,
        show: show?.name || '', key,
        t: key && key === (state.show || {}).slug ? Math.round(Number(audio.currentTime) || 0) : 0,
        at: Date.now(),
      });
      writeJSON(NOTE_KEY, app.notes);
      showToast('笔记已保存。');
      mtNoteSheet(false);
      paintNotesMobile();
      return;
    }
  });
  requestAnimationFrame(() => sheet.classList.add('on'));
  setTimeout(() => { const input = $('mtNoteTitle'); if (input) input.focus(); }, 220);
}

/* ---------- 书签（原型 bookmarks()：引用卡列表 + 分享图标） ---------- */
function paintBookmarksMobile() {
  if (!isMobile()) return;
  const page = $('page-bookmarks');
  if (!page) return;
  page.classList.add('mt-native');
  let host = $('mtBookmarksBody');
  if (!host) {
    host = document.createElement('div');
    host.id = 'mtBookmarksBody';
    host.className = 'mt-home-body';
    page.appendChild(host);
  }
  host.hidden = false;

  const items = Array.isArray(app.bookmarks) ? app.bookmarks.slice().reverse() : [];
  mtTopAction('bookmarks', '');
  /* 桌面 `.page-head` 在手机整块 display:none（实测 0×0），所以骨架里那句
     「播放器里点 ☆ 收藏当前句」手机上根本不显示——不用在手机端改写它。
     用户在手机上看到的唯二提示是下面这两个空态：必须写阅读页的真实入口。 */
  /* 书签整本来自文字稿的句子；模块关着时新书签不会再产生。但**已经存下来的书签
     仍然要列出**——「我的」页角标写着「书签 1」，点进来却是「启用文字稿模块」，
     用户只会以为数据丢了（2026-12-06 扫描发现：me 显示 1 条、书签页是空态）。 */
  const subsOn = mtSubtitlesOn();
  host.innerHTML = items.length
    ? items.map(item => mtNoteCard(
      'data-resume data-key="' + esc(item.key) + '" data-ep="' + esc(item.ep) + '" data-t="' + Number(item.t || 0) + '"',
      '“' + (item.en || '') + '”',
      [],
      mtIcon('i-bookmark'),
      [item.show || '', fmt ? fmt(Number(item.t) || 0) : ''].filter(Boolean).join(' · '))).join('')
    : (subsOn
      ? '<div class="mp-empty mp-empty-center">还没有书签。阅读页点右上「⋯」→「收藏当前句」，之后从这里跳回去。' +
        '<div class="mp-empty-act"><button type="button" class="btn ghost" data-route="library">去播客库挑一集</button></div></div>'
      : '<div class="mp-empty mp-empty-center">书签来自文字稿：阅读页点右上「⋯」→「收藏当前句」才会出现在这里。' +
        '<div class="mp-empty-act"><button type="button" class="btn ghost" data-mt-pane="modules">启用文字稿模块</button></div></div>');
}

/* 字幕（文字稿）模块开没开：书签、文字稿库这些入口都要按它决定「显示 / 说明」。 */
function mtSubtitlesOn() {
  try {
    const fn = lazyFn('04-local-audio-plugin-host', 'subtitlePluginOn');
    return !!(fn && fn());
  } catch (err) { return true; }
}

/* 落到设置页的某一组：设置页是刚切过去的异步渲染，点一次常常还没长出芯片，
   所以按「直到 .settings-pane.active 真的是这一组」重试，而不是写死一次延时。 */
function mtGotoSettingsPane(key) {
  /* 已经在设置页就别再 navigate：applyRoute 会把列表重绘一遍、分组复位成第一组，
     和这里要切的组抢同一个 .settings-pane.active —— 实测「去开启插件」点完停在
     pane-play、分组视图退回了列表，看着像没反应。跨页进来（书签空态那种）才 navigate。 */
  const route = mtHashArgs()[0] || 'home';
  if (route !== 'settings') navigate('settings');
  const apply = () => {
    const page = $('page-settings');
    const active = page && page.querySelector('.settings-pane.active');
    if (active && active.id === 'pane-' + key) return true;
    try { lazyFn('17-mobile-nav', 'switchSettingsPane')(page, key); } catch (err) { console.error(err); }
    try { lazyFn('17-mobile-nav', 'setSettingsMode')(page, key); } catch (err) { console.error(err); }
    const chip = document.querySelector('[data-settings-anchor="' + key + '"]');
    if (chip) { try { chip.click(); } catch (err) { console.error(err); } }
    const now = page && page.querySelector('.settings-pane.active');
    return !!now && now.id === 'pane-' + key;
  };
  if (apply()) return;
  let tries = 0;
  const tick = () => { if (!apply() && ++tries < 8) setTimeout(tick, 100); };
  setTimeout(tick, 0);
}

/* --------------------------------------------------------------------------
 * 收听模式（#/listening）手机版 —— 对齐原型 modes()
 *
 * 原型那四张 .mode 卡就是「把一组设置打包」。但原型里的屏幕常亮 / 蓝牙键映射 /
 * 播客封面动效这个 App 根本没有，照搬一句就等于「文案说的事界面做不到」；这里只
 * 打包真实存在的三项：界面(appearance)、播完之后(cont)、睡眠定时(sleep)。
 * 卡片高亮由这三项状态反推（不新增存储键，老数据不用迁移），三项对不上任何一张卡
 * 就把四张全灭掉，并写明「现在是自定义组合」，不假装选中。
 * -------------------------------------------------------------------------- */
const MT_LISTEN_MODES = [
  { id: 'focus', icon: 'i-book', name: '专注',
    desc: '默认界面 + 播完即停：边听边读，听完这一集就收。',
    tags: ['默认界面', '播完即停'], set: { appearance: 'default', cont: 'single', sleep: 'off' } },
  { id: 'commute', icon: 'i-headphones', name: '通勤',
    desc: '简洁驾驶：封面和芯片收起、播放键加大，播完接着下一集。',
    tags: ['简洁驾驶', '连续播放'], set: { appearance: 'car', cont: 'continuous', sleep: 'off' } },
  { id: 'sleep', icon: 'i-sleep', name: '睡眠',
    desc: '默认界面 + 30 分钟定时：时间到自动暂停。',
    tags: ['默认界面', '30 分钟定时'], set: { appearance: 'default', cont: 'single', sleep: '30' } },
  { id: 'binge', icon: 'i-radio', name: '连听',
    desc: '节目电台 + 自动下一集：顺着这一档节目一路往下听。',
    tags: ['节目电台', '自动下一集'], set: { appearance: 'default', cont: 'radio', sleep: 'off' } },
];
const MT_SLEEP_CHIPS = [['15', '15 分钟'], ['30', '30 分钟'], ['45', '45 分钟'], ['60', '60 分钟'], ['end', '本集结束'], ['off', '关闭']];

const mtListenApMap = () => layerObject('07-routes-pages', 'LISTEN_APPEARANCE');
const mtListenCtMap = () => layerObject('07-routes-pages', 'LISTEN_CONTINUE');
const mtSetAppearance = lazyFn('10-desktop-bridge-tail', 'setAppearance');
const mtSetContinue = lazyFn('10-desktop-bridge-tail', 'setContinueMode');
const mtSetSleep = lazyFn('10-desktop-bridge-tail', 'setSleep');
const mtOfflineLabel = lazyFn('05-transport-transcript-nav', 'offlineLabel');
const mtShowForOffline = lazyFn('05-transport-transcript-nav', 'showForOfflineKey');

/* 当前三项 → 命中的那张卡；对不上返回 ''（自定义组合） */
function mtListenModeNow() {
  const sleepOn = !!(app.sleepUntil || app.sleepEnd);
  const ap = app.appearance || 'default';
  const ct = app.cont || 'single';
  if (sleepOn) return (ap === 'default' && ct === 'single' && !app.sleepEnd) ? 'sleep' : '';
  if (ap === 'car' && ct === 'continuous') return 'commute';
  if (ap === 'default' && ct === 'radio') return 'binge';
  if (ap === 'default' && ct === 'single') return 'focus';
  return '';
}

function mtListenSleepText() {
  if (app.sleepEnd) return '本集结束后暂停';
  if (app.sleepUntil) {
    return '将在 ' + new Date(app.sleepUntil).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) + ' 暂停';
  }
  return '未设置';
}

let mtListenTickTimer = 0;
/* 睡眠六档的选中态：和桌面 renderListening 同一口径（到分 ±1 才算「就是它」） */
function mtSleepChipOn(value, remainMin) {
  if (value === 'end') return !!app.sleepEnd;
  if (value === 'off') return !app.sleepUntil && !app.sleepEnd;
  return remainMin > 0 && Math.abs(remainMin - Number(value)) <= 1;
}

function mtListenSchedule() {
  clearTimeout(mtListenTickTimer);
  mtListenTickTimer = 0;
  if (!app.sleepUntil) return;
  mtListenTickTimer = setTimeout(mtListenTick, 20000);
}

/* 停在页上时睡眠倒计时只显示到分：每 20 秒只改状态文字与 chip 选中态，
   绝不整页重画 —— 重画会再调本函数，previous 版本就是这样把栈打爆的
   （paint → tick → paint，Uncaught RangeError: Maximum call stack size exceeded）。 */
function mtListenTick() {
  mtListenTickTimer = 0;
  const page = $('page-listening');
  if (!page || !page.classList.contains('active') || !app.sleepUntil) return;
  const remainMin = (app.sleepUntil - Date.now()) / 60000;
  if (remainMin <= 0) {
    // 到点：运行时会在 1 秒内清掉 sleepUntil，等它清完再整页重画一次（paint 只会排下一次 tick）
    setTimeout(() => { if (page.classList.contains('active')) paintListeningMobile(); }, 1500);
    return;
  }
  const hint = $('mtSleepHint');
  if (hint) hint.textContent = mtListenSleepText();
  document.querySelectorAll('#mtListeningBody [data-mtsleep]').forEach(btn => {
    const on = mtSleepChipOn(btn.dataset.mtsleep, remainMin);
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-pressed', String(on));
  });
  mtListenSchedule();
}

function paintListeningMobile() {
  if (!isMobile()) return;
  const page = $('page-listening');
  if (!page) return;
  page.classList.add('mt-native');
  let host = $('mtListeningBody');
  if (!host) {
    host = document.createElement('div');
    host.id = 'mtListeningBody';
    host.className = 'mt-home-body';
    page.appendChild(host);
  }
  host.hidden = false;
  /* 原型 listeningScreen() 只有一张说明卡 + 一枚「回到播客」：
     没有四张模式卡、没有「界面 / 播完之后 / 睡眠定时 / 播放列表」分区。
     模式相关的真实行为仍在设置「播放」与播放页芯片里，这里只复刻这一屏。 */
  host.innerHTML =
    '<div class="mp-qnote ct-listen-note">' + mtIcon('i-info') +
      '<span>收听模式：只留播放键与进度，其余界面收起，适合走路或通勤时听。</span></div>' +
    '<div class="ct-listen-acts"><button type="button" class="mp-btn primary" data-route="library">回到播客</button></div>';
  return;
  mtTopAction('listening', '');

  const now = mtListenModeNow();
  const apMap = mtListenApMap();
  const ctMap = mtListenCtMap();

  // 原型 .mode：图标块 + 名称 + 说明 + tag 组 + 右侧单选圈
  const modeHTML = MT_LISTEN_MODES.map(mode => {
    const on = now === mode.id;
    return '<button type="button" class="mp-mode' + (on ? ' on' : '') + '" role="radio" aria-checked="' + on +
      '" data-mtmode="' + mode.id + '">' +
      '<span class="mm-ic">' + mtIcon(mode.icon) + '</span>' +
      '<span class="mm-b"><span class="mm-n">' + esc(mode.name) + '</span>' +
      '<span class="mm-d">' + esc(mode.desc) + '</span>' +
      '<span class="mm-p">' + mode.tags.map(t => '<span>' + esc(t) + '</span>').join('') + '</span></span>' +
      '<span class="mm-r" aria-hidden="true"></span></button>';
  }).join('');

  const optHTML = (attr, key, meta, on) =>
    '<button type="button" class="mp-opt' + (on ? ' on' : '') + '" role="radio" aria-checked="' + on +
      '" data-' + attr + '="' + esc(key) + '">' +
      '<span class="mm-b"><span class="mm-n">' + esc(meta.name) + '</span>' +
      '<span class="mm-d">' + esc(meta.desc) + '</span></span>' +
      '<span class="mm-r" aria-hidden="true"></span></button>';

  const apActive = app.appearance || 'default';
  const ctActive = app.cont || 'single';
  // 「隐藏正文」是桌面说的事实（桌面正文就在同一屏）；手机上正文在阅读页，
  // 简洁驾驶收起的是封面与芯片、放大的是播放键，只有这一条说明得换成本屏幕真做的事。
  const apDesc = { car: '收起封面和功能芯片、放大播放键，开车或走路时一眼看清。' };
  const apRows = Object.keys(apMap).map(key => optHTML('mtappearance', key,
    { name: apMap[key].name, desc: apDesc[key] || apMap[key].desc }, apActive === key)).join('');
  const ctRows = Object.keys(ctMap).map(key => optHTML('mtcont', key, ctMap[key], ctActive === key)).join('');

  const remainMin = app.sleepUntil ? (app.sleepUntil - Date.now()) / 60000 : -1;
  const chips = MT_SLEEP_CHIPS.map(([value, label]) => {
    const on = mtSleepChipOn(value, remainMin);
    return '<button type="button" class="mp-chip' + (on ? ' on' : '') + '" data-mtsleep="' + value +
      '" aria-pressed="' + on + '">' + esc(label) + '</button>';
  }).join('');

  // 播放列表 / 离线单集：手机上这两页没有别的入口，继续挂在本页（点播走 10 层的既有委托）
  const playlists = Array.isArray(app.playlists) ? app.playlists : [];
  /* 播放列表行不用 mtListRow：那一行右端自带一个播放圆钮，再跟一颗删除 ✕ 就成了
     两个动作挤在右端。整行本身就是「播放」，右端只留 ✕。
     也不用 data-play-playlist —— 那条委托走 playPlaylist(id) 会弹 window.confirm
     （系统白底窗，手机上一按就卡住 WebView 的 JS 线程），这里自己调带 skipConfirm 的版本。 */
  const plHTML = playlists.length
    ? playlists.map(list => {
      const first = list.items && list.items[0];
      const show = first ? showByKeySafe(first.key) : null;
      const meta = (first ? '首集 ' + (first.title || '') : '空列表') + ' · ' + (list.items.length || 0) + ' 集';
      return '<div class="mp-plrow">' +
        '<button type="button" class="mp-lrow" data-mtplplay="' + esc(list.id) + '">' +
          coverHTML(show || {}, 'mp-lart', 96) +
          '<span class="mp-lmain"><span class="mp-lt">' + esc(list.name) + '</span>' +
          '<span class="mp-lm"><span>' + esc(meta) + '</span></span></span></button>' +
        '<button type="button" class="mp-plrow-del" data-del-playlist="' + esc(list.id) +
        '" aria-label="删除播放列表「' + esc(list.name) + '」">' + mtIcon('i-close') + '</button></div>';
    }).join('')
    : '<div class="mp-note">还没有播放列表。在单集页点「加入列表」就能建一个，这里会列出来。</div>';

  const offline = offlineEntries();
  const offHTML = offline.length
    ? offline.map(rec => mtListRow('data-play-offline="' + esc(rec.key) + '"', mtShowForOffline(rec.key) || null,
      mtOfflineLabel(rec.key), [fmtBytes(Number(rec.size) || 0), rec.hasTranscript ? '含文字稿' : '仅音频'])).join('')
    : '<div class="mp-note">还没有下载的单集。在单集页点「下载」，断网也能听。</div>';

  const customNote = now ? ''
    : '<div class="mp-note">现在这组设置不对应任何一种模式：界面、播完之后、睡眠定时可以单独改。</div>';

  try {
    host.innerHTML =
      // 顶栏返回条已经写着「收听模式」，这里不再重复一遍大标题（原型 modes() 也是直接进卡片）
      '<div class="mp-sec first">' + modeHTML + customNote + '</div>' +
      '<div class="mp-sec"><div class="mp-head"><h2>界面</h2><span class="mp-sec-hint">正文与底栏怎么显示</span></div>' +
        '<div class="mp-opts">' + apRows + '</div></div>' +
      '<div class="mp-sec"><div class="mp-head"><h2>播完之后</h2><span class="mp-sec-hint">自动续播到哪里</span></div>' +
        '<div class="mp-opts">' + ctRows + '</div></div>' +
      '<div class="mp-sec"><div class="mp-head"><h2>睡眠定时</h2><span class="mp-sec-hint" id="mtSleepHint">' +
        esc(mtListenSleepText()) + '</span></div>' +
        '<div class="mp-chips">' + chips + '</div></div>' +
      '<div class="mp-sec"><div class="mp-head"><h2>播放列表</h2><span class="mp-sec-hint">' +
        esc(playlists.length ? playlists.length + ' 个列表' : '保存在本机') + '</span></div>' + plHTML + '</div>' +
      '<div class="mp-sec"><div class="mp-head"><h2>离线单集</h2><span class="mp-sec-hint">' +
        esc(offline.length ? offline.length + ' 集 · 断网也能听' : '断网也能听') + '</span></div>' + offHTML + '</div>' +
      '<div class="mp-sec"><div class="mp-listen-note">模式只是把一组设置打包：切换时界面、播完之后、睡眠定时一起改，之后随时可以单独调。</div></div>';
  } catch (err) {
    mtPaintFailed(host, err, paintListeningMobile);
  }
  mtListenSchedule();
}

function mtListenApplyMode(id) {
  const mode = MT_LISTEN_MODES.find(item => item.id === id);
  if (!mode) return;
  // 点已经选中的那张：不重跑一遍设置（睡眠那张会把 30 分钟重新计起，等于偷偷又续了一段）
  if (mtListenModeNow() === id) { showToast('已经是「' + mode.name + '」模式，设置没变。'); return; }
  mtSetAppearance(mode.set.appearance);
  mtSetContinue(mode.set.cont);
  mtSetSleep(mode.set.sleep);
  // 三个 setter 各自会弹 toasts（同一个 toast 元素，后写的盖前一个），最后这条留下
  showToast('已切换到「' + mode.name + '」：界面、播完之后、睡眠定时一起改了。');
  paintListeningMobile();
}

/* 点「播放」后手机上什么都不动：桌面把这个动作交给侧栏/底栏，手机没有那层。
   与 16 层处理 data-play-episode 的做法一致，等真正切集完成再进播放页。 */
function mtGotoPlayerSoon(ms) {
  setTimeout(() => {
    if (String(location.hash || '').indexOf('#/player') === 0) return;
    const cur = mtPcCurrent() || {};
    if (!cur || !cur.slug || !cur.ep || !cur.ep.id) return;
    location.hash = '#/player/' + encodeURIComponent(cur.slug) + '/' + encodeURIComponent(cur.ep.id);
  }, ms || 650);
}

function bindListeningMobile(host) {
  host.addEventListener('click', event => {
    const modeBtn = event.target.closest('[data-mtmode]');
    if (modeBtn) { mtListenApplyMode(modeBtn.dataset.mtmode); return; }
    const apBtn = event.target.closest('[data-mtappearance]');
    if (apBtn) { mtSetAppearance(apBtn.dataset.mtappearance); paintListeningMobile(); return; }
    const ctBtn = event.target.closest('[data-mtcont]');
    if (ctBtn) { mtSetContinue(ctBtn.dataset.mtcont); paintListeningMobile(); return; }
    const sleepBtn = event.target.closest('[data-mtsleep]');
    if (sleepBtn) { mtSetSleep(sleepBtn.dataset.mtsleep); paintListeningMobile(); return; }
    // 这两个按钮的动作由 10 层的 document 委托执行，这里只负责「点完进播放页 / 重画」
    if (event.target.closest('[data-play-offline]')) { mtGotoPlayerSoon(650); return; }
    const plBtn = event.target.closest('[data-mtplplay]');
    if (plBtn) {
      try { lazyFn('05-transport-transcript-nav', 'playPlaylist')(plBtn.dataset.mtplplay, true); } catch (err) { console.error(err); }
      mtGotoPlayerSoon(900);
      return;
    }
    if (event.target.closest('[data-del-playlist]')) { setTimeout(() => paintListeningMobile(), 200); }
  });
}

function paintInboxMobile() {
  if (!isMobile()) return;
  const page = $('page-inbox');
  if (!page) return;
  page.classList.add('mt-native');
  let host = $('mtInboxBody');
  if (!host) {
    host = document.createElement('div');
    host.id = 'mtInboxBody';
    host.className = 'mt-home-body';
    page.appendChild(host);
  }
  host.hidden = false;

  /* 只认数组：`app.inbox` 已被 06 的 asArr 收敛，但这条兜底曾经直接 readJSON 再 `.map`，
     手改/同步写进来的 `5` 会让整页抛 `rows.map is not a function`（探针实测）。 */
  const rows = Array.isArray(app.inbox) ? app.inbox
    : (() => { try { const v = lazyFn('15-store', 'readJSON')('myt-inbox', []); return Array.isArray(v) ? v : []; } catch (err) { return []; } })();
  const prog = readAllProgress() || {};
  const prepared = rows.filter(item => item && typeof item === 'object').map(item => {
    const show = showByKeySafe(item.showKey || item.show) || (app.subs || []).find(s => s.name === item.show || s.slug === item.show) || {};
    const key = show.slug || item.show || '';
    const epId = item.ep || item.id || '';
    let ep = null;
    try { ep = episodesOf(show).find(e => e.id === epId) || null; } catch (err) {}
    const rec = prog[(key || '') + ':' + epId] || null;
    return { item, show, key, epId, ep, rec };
  });
  // 分段：全部 / 未听 / 有文字稿（对齐原型 inbox()）
  const shown = prepared.filter(row => {
    if (inboxChip === 'unread') return !row.rec || !row.rec.d || row.rec.t < row.rec.d - 30;
    if (inboxChip === 'text') return !!(row.ep && (row.ep.transcript?.url || (Array.isArray(row.ep.words) && row.ep.words.length)));
    return true;
  });

  const body = shown.length
    ? '<div class="mp-rows mp-inrows">' + shown.map(({ item, show, key, epId, ep, rec }) => {
      /* 原型收件箱的行不是「点一下起播」：右缘是「标已读 / 已读」+ ×，
         未读行带一颗绿点。两个动作沿用桌面那两个 data 键（10 层统一委托）。 */
      const unread = item.unread !== false && !(rec && rec.d && Number(rec.t) >= Number(rec.d) - 30);
      const when = item.date ? mpAgoWeek(item.date) : '';
      const meta = [item.show || show.name, when || (item.duration ? mpDur(item.duration) : (ep ? mpDur(ep.dur) : ''))]
        .filter(Boolean).map(m => '<span>' + esc(m) + '</span>').join('<i class="mp-dot"></i>');
      const html = '<div class="mp-row mp-irow"' + (unread ? ' data-unread="1"' : '') + '>' +
        coverHTML(show || {}, 'mp-art', 96) +
        '<div class="mp-row-main"><span class="mp-row-t">' + esc(item.title || (ep && ep.title) || '(无标题)') + '</span>' +
        '<span class="mp-row-s">' + meta + '</span></div>' +
        '<span class="mp-row-act">' +
          '<button type="button" class="mp-epbtn soft" data-inbox-played data-key="' + esc(key) + '" data-ep="' + esc(epId) + '">' +
            (unread ? '标已读' : '已读') + '</button>' +
          '<button type="button" class="mp-qx" data-inbox-remove="' + esc(item.key || '') + '" aria-label="忽略">✕</button>' +
        '</span></div>';
      return html;
    }).join('') + '</div>'
    : '<div class="mp-empty">' + (rows.length ? '这个分段没有待处理的单集。' : '收件箱是空的。开启订阅自动化并定时刷新后，新单集会自动进来。') + '</div>' +
      (rows.length ? '' : '<div class="mp-empty-act"><button type="button" class="btn ghost" data-route="settings">去设置</button></div>');

  // 原型 inboxScreen()：面包屑 + 一条裸列表；没有分段筛选、日期分组，也没有顶栏清空。
  mtTopAction('inbox', '', '');
  try {
    host.innerHTML = body;
  } catch (err) { mtPaintFailed(host, err, paintInboxMobile); }
}

function bindInboxMobile(host) {
  host.addEventListener('click', event => {
    const chip = event.target.closest('[data-mtchip="inbox"]');
    if (chip) { inboxChip = chip.dataset.val; paintInboxMobile(); return; }
    if (event.target.closest('#mtInboxClear')) {
      const legacy = $('inboxClearBtn');
      if (legacy) legacy.click();
      setTimeout(() => paintInboxMobile(), 120);
      return;
    }
    const act = event.target.closest('[data-inbox-played], [data-inbox-remove], [data-fav-episode], [data-queue-episode]');
    if (act) setTimeout(() => paintInboxMobile(), 160);
  });
}

/* ---------- 收听历史（瓦片 + 白卡行 + 进度线） ---------- */
function paintHistoryMobile() {
  if (!isMobile()) return;
  const page = $('page-history');
  if (!page) return;
  page.classList.add('mt-native');
  let host = $('mtHistoryBody');
  if (!host) {
    host = document.createElement('div');
    host.id = 'mtHistoryBody';
    host.className = 'mt-home-body';
    page.appendChild(host);
  }
  host.hidden = false;

  const all = readAllProgress() || {};
  /* 只认「有进度」的对象记录：手改/同步写进来的 `{"0": 2}` 会让排序里的 `b[1].at`
     抛错，或者画出一行标题是 `undefined` 的死条目；`{"t":"abc"}` 这种 t/d 都不是数字的
     也过滤掉（落在历史里只会是「听到 00:00」）。探针实测两类都出现过。 */
  const entries = Object.entries(all)
    .filter(([, rec]) => rec && typeof rec === 'object' && !Array.isArray(rec)
      && (Number(rec.t) > 0 || Number(rec.d) > 0))
    .sort((a, b) => (b[1].at || 0) - (a[1].at || 0));
  const finished = entries.filter(([, rec]) => rec.d && rec.t >= rec.d - 30).length;
  // 瓦片只有 100dp 宽，完整 "2026/12/5" 会溢出边框；同年只写 M/D，跨年才带年份
  const lastAt = entries[0]?.[1]?.at ? new Date(entries[0][1].at) : null;
  const last = lastAt
    ? (lastAt.getFullYear() === new Date().getFullYear()
      ? (lastAt.getMonth() + 1) + '/' + lastAt.getDate()
      : lastAt.getFullYear() + '/' + (lastAt.getMonth() + 1) + '/' + lastAt.getDate())
    : '—';

  // 分段筛选：对齐原型 history() 的 全部 / 今天 / 本周
  const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
  const weekStart = dayStart.getTime() - ((dayStart.getDay() + 6) % 7) * 864e5;
  const shown = entries.filter(([, rec]) => {
    const at = Number(rec.at) || 0;
    if (histChip === 'today') return at >= dayStart.getTime();
    if (histChip === 'week') return at >= weekStart;
    return true;
  });

  const cards = shown.map(([progressId, rec]) => {
    const key = rec.key || progressId.split(':')[0];
    const epId = progressId.slice(key.length + 1).replace(/^:/, '');
    let show = {};
    try { show = showByKey(key) || {}; } catch (err) { show = {}; }
    const attrs = 'data-resume data-key="' + esc(key) + '" data-ep="' + esc(epId) + '" data-t="' + Number(rec.t || 0) + '"';
    /* 副标题照原型：「节目 · 听到 12:25」/「节目 · 已听完」，不带相对时间。
       行也是原型的首页那行（48 封面 + 右缘箭头），不是列表页的 96 大行。 */
    const heard = rec.d && Number(rec.t) >= Number(rec.d) - 30 ? '已听完' : '听到 ' + fmt(Number(rec.t) || 0);
    const title = rec.title || show.name || '';
    // 既查不到节目、也没有标题的记录点了也去不了任何地方：不画这行死卡。
    if (!title) return '';
    const sub = [rec.show || show.name, heard].filter(Boolean).join(' · ');
    return '<div class="mp-row" ' + attrs + '>' + coverHTML(show, 'mp-art', 96) +
      '<div class="mp-row-main"><span class="mp-row-t">' + esc(title) + '</span>' +
      '<span class="mp-row-s">' + esc(sub) + '</span></div>' +
      '<span class="mp-rowsep">' + MP_CHEV + '</span></div>';
  }).filter(Boolean);

  const rows = cards.length
    ? '<div class="mp-rows">' + cards.join('') + '</div>'
    : '<div class="mp-empty">' + (entries.length ? '这个分段还没有记录。' : '还没有收听记录。播放任意一集，进度会自动记在这里。') + '</div>' +
      (entries.length ? '' : '<div class="mp-empty-act"><button type="button" class="btn ghost" data-route="library">去播客库挑一集</button></div>');

  // 原型 history()：面包屑 + 一条裸列表，没有分段筛选、统计瓦片，也没有顶栏清空。
  mtTopAction('history', '', '');
  try {
    host.innerHTML = rows;
  } catch (err) { mtPaintFailed(host, err, paintHistoryMobile); }
}

function bindHistoryMobile(host) {
  host.addEventListener('click', event => {
    const chip = event.target.closest('[data-mtchip="hist"]');
    if (chip) { histChip = chip.dataset.val; paintHistoryMobile(); return; }
    if (event.target.closest('#mtHistClear')) {
      const legacy = $('historyClearBtn');
      if (legacy) legacy.click();
    }
    setTimeout(() => paintHistoryMobile(), 160);
  });
}

/* ---------- 收藏（白卡行，右侧星标） ---------- */
function paintFavoritesMobile() {
  if (!isMobile()) return;
  const page = $('page-favorites');
  if (!page) return;
  page.classList.add('mt-native');
  let host = $('mtFavBody');
  if (!host) {
    host = document.createElement('div');
    host.id = 'mtFavBody';
    host.className = 'mt-home-body';
    page.appendChild(host);
  }
  host.hidden = false;

  const items = [];
  try {
    (app.favorites || new Set()).forEach(key => {
      const at = String(key).indexOf(':');
      if (at < 0) return;
      items.push({ showKey: key.slice(0, at), epId: key.slice(at + 1) });
    });
  } catch (err) {}

  const prog = readAllProgress() || {};
  /* 原型 favoritesScreen()：一条裸列表，行是首页那种 `.mp-row`（48 封面 / 两行标题 /
     右缘小 ×），和下载页同一套。这里原来用的是列表页的 `.mp-lrow`（96 大封面 + 整条
     删除钮）——同一份数据在「下载」和「收藏」两页长得不一样，收藏页还比原型胖一倍。 */
  const rows = items.length
    ? '<div class="mp-rows">' + items.map(item => {
      let show = {}, ep = null;
      try { show = showByKey(item.showKey) || {}; } catch (err) {}
      try { ep = episodesOf(show).find(e => e.id === item.epId) || null; } catch (err) {}
      const rec = prog[(item.showKey || '') + ':' + item.epId] || null;
      const title = (ep && ep.title) || (rec && rec.title) || item.epId;
      const attrs = 'data-play-episode data-key="' + esc(item.showKey) + '" data-ep="' + esc(item.epId) + '"';
      const delAttrs = 'data-fav-del data-key="' + esc(item.showKey) + '" data-ep="' + esc(item.epId) + '"';
      return '<div class="mp-row" ' + attrs + '>' +
        coverHTML(show, 'mp-art', 96) +
        '<div class="mp-row-main"><span class="mp-row-t">' + esc(title) + '</span>' +
        '<span class="mp-row-s">' + esc(show.name || item.showKey) + '</span></div>' +
        '<span class="mp-row-act"><button type="button" class="mp-qx" ' + delAttrs + ' aria-label="取消收藏">' +
        '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/></svg>' +
        '</button></span></div>';
    }).join('') + '</div>'
    : '<div class="mp-empty">还没有收藏的单集。在单集页点「收藏」。</div>' +
      '<div class="mp-empty-act"><button type="button" class="btn ghost" data-route="library">去播客库挑一集</button></div>';

  try {
    host.innerHTML = rows;
  } catch (err) { mtPaintFailed(host, err, paintFavoritesMobile); }
}

function bindFavoritesMobile(host) {
  host.addEventListener('click', event => {
    const chip = event.target.closest('[data-mtchip="fav"]');
    if (chip) { favChip = chip.dataset.val; paintFavoritesMobile(); return; }
    /* 行尾 × 是「取消收藏」：原来只有单集页的 ☆ 能取消，收藏页只能看不能删 */
    const del = event.target.closest('[data-fav-del]');
    if (del) {
      event.preventDefault();
      event.stopPropagation();
      const key = String(del.dataset.key || '') + ':' + String(del.dataset.ep || '');
      try {
        app.favorites.delete(key);
        /* 21 层没有 saveFavorites 的绑定（`isFavorite` 都是走 layerValue 拿的），
           直接写 myt-favorites 会撞 ReferenceError，行是删了但一重启又回来。 */
        lazyFn('05-transport-transcript-nav', 'saveFavorites')();
        showToast('已取消收藏', 1400);
      } catch (err) { try { console.warn('[fav-del]', err && err.message); } catch (e) {} }
      paintFavoritesMobile();
      return;
    }
    setTimeout(() => paintFavoritesMobile(), 160);
  });
}

/* ---------- 播放队列（1:1 对齐原型 queue()） ----------
   正在播放（accent 淡底卡）→ 接下来 N 集（拖拽把手 / 封面 / 两行标题 / ×）→ 说明卡。 */
function queueDur(seconds) {
  const n = mtSeconds(seconds);
  if (!n) return '';
  if (n >= 3600) {
    const h = Math.floor(n / 3600);
    const m = Math.round((n % 3600) / 60);
    return h + ' 小时' + (m ? ' ' + m + ' 分钟' : '');
  }
  return Math.max(1, Math.round(n / 60)) + ' 分钟';
}

function paintQueueMobile() {
  if (!isMobile()) return;
  const page = $('page-queue');
  if (!page) return;
  page.classList.add('mt-native');
  let host = $('mtQueueBody');
  if (!host) {
    host = document.createElement('div');
    host.id = 'mtQueueBody';
    host.className = 'mt-home-body';
    page.appendChild(host);
  }
  host.hidden = false;

  const cur = state.current;
  const curShow = state.show;
  const queue = Array.isArray(app.queue) ? app.queue : [];

  // 原型 queue()：正文只有「正在播放」卡 + 「接下来 N 集」透明行 + 无边框提示卡，顶栏没有清空。
  mtTopAction('queue', '', '');

  host.innerHTML =
    '<div class="mp-grp">正在播放</div>' +
    (cur ? '<div class="mp-qnow">' +
      coverHTML(curShow || { slug: '', name: '' }, 'mp-ql-now', 52) +
      '<div class="mp-qnow-text"><span class="mp-qnow-kicker">' + esc(curShow?.name || '') + '</span><b>' + esc(cur.title || '(无标题)') + '</b></div>' +
      '<button type="button" class="mp-qnow-play" data-play-episode data-key="' + esc(curShow?.slug || '') + '" data-ep="' + esc(cur.id || '') + '" aria-label="继续播放">' + MP_PLAY + '</button>' +
    '</div>' : '<div class="mp-empty">还没有正在播放的单集</div>') +
    '<div class="mp-grp">接下来 ' + queue.length + ' 集</div>' +
    '<div class="mp-lrows q-rows">' +
      (queue.length ? queue.map((item, index) =>
        '<div class="mp-swipe" data-qidx="' + index + '">' +
          '<button type="button" class="mt-swipe-act" data-remove-queue="' + index + '">移除</button>' +
          '<div class="mp-qrow" data-qidx="' + index + '">' +
            '<span class="mp-qdrag" role="button" tabindex="0" aria-label="拖动调整顺序">' + MP_SORT + '</span>' +
            coverHTML(showByKey(item.key) || { slug: item.key, name: item.show || item.key }, 'mp-ql-art', 48) +
            '<button type="button" class="mp-qtext" data-play-episode data-key="' + esc(item.key) + '" data-ep="' + esc(item.ep) + '">' +
              '<span class="mp-qname">' + esc(item.title || '(无标题)') + '</span>' +
              '<span class="mp-qmeta">' + esc(item.show || '') + (item.duration ? ' · ' + queueDur(item.duration) : '') + '</span>' +
            '</button>' +
            '<button type="button" class="mp-qx" data-remove-queue="' + index + '" aria-label="移出队列">' + mtIcon('i-close') + '</button>' +
          '</div>' +
        '</div>').join('') : '<div class="mp-empty">队列是空的。在单集页点「加入队列」，或在播客页的单集行点「队列」。</div>' +
          '<div class="mp-empty-act"><button type="button" class="btn ghost" data-route="library">去播客库</button></div>') +
    '</div>' +
    '<div class="mp-qnote">' + mtIcon('i-info') + '<span>队列播完后自动停止。拖动 <i class="mp-qnote-handle">' + MP_SORT + '</i> 可调整顺序。</span></div>';

  const clear = $('mtQueueClear');
  if (clear) {
    clear.onclick = () => {
      const legacy = $('queueClearBtn');
      if (legacy) legacy.click();
      else { app.queue = []; try { renderQueue(); } catch (err) {} paintQueueMobile(); }
    };
  }
}

function bindQueueMobile(host) {
  host.addEventListener('click', () => {
    setTimeout(paintQueueMobile, 60);
  });
}

/* 队列行左滑 → 右侧露出红色「移除」：拖过 56dp 就停在 -88dp，点红块删掉这一条。
   只认横向手势；竖向留给页面滚动，拖动排序手柄（.mp-qdrag）不参与。 */
function mtQueueSwipeBind() {
  if (window.__mtQueueSwipeBound) return;
  window.__mtQueueSwipeBound = '1';
  const SWIPE_W = 88, TRIGGER = 56;
  let row = null, startX = 0, startY = 0, dx = 0, axis = '';
  const reset = (el) => { delete el.dataset.swiped; el.style.translate = ''; };
  const closeOthers = (keep) => {
    document.querySelectorAll('#mtQueueBody .mp-qrow[data-swiped="1"]').forEach(el => { if (el !== keep) reset(el); });
  };
  document.addEventListener('pointerdown', event => {
    const target = event.target;
    if (!target || !target.closest) return;
    const hit = target.closest('#mtQueueBody .mp-qrow');
    if (!hit) return;
    if (target.closest('.mp-qdrag') || target.closest('[data-remove-queue]')) return;
    row = hit; startX = event.clientX; startY = event.clientY; dx = 0; axis = '';
  }, { passive: true });
  document.addEventListener('pointermove', event => {
    if (!row) return;
    const mx = event.clientX - startX, my = event.clientY - startY;
    if (!axis) {
      if (Math.abs(mx) < 8 && Math.abs(my) < 8) return;
      axis = Math.abs(mx) > Math.abs(my) ? 'x' : 'y';
      if (axis === 'y') { row = null; return; }
      closeOthers(row);
      row.classList.add('is-dragging');
    }
    if (axis !== 'x') return;
    dx = Math.max(-160, Math.min(0, mx));
    row.style.translate = dx + 'px';
    row.removeAttribute('data-swiped');
  }, { passive: true });
  const finish = (commit) => {
    if (!row) { dx = 0; return; }
    const el = row;
    row = null;
    el.classList.remove('is-dragging');
    if (commit && dx <= -TRIGGER) {
      el.dataset.swiped = '1';
      el.style.translate = '-' + SWIPE_W + 'px';
    } else {
      reset(el);
    }
    dx = 0;
  };
  document.addEventListener('pointerup', () => finish(true));
  document.addEventListener('pointercancel', () => finish(false));
  /* 点行里别处（播放、拖动、×）时把已经滑开的行收回去 */
  document.addEventListener('click', event => {
    if (!event.target || !event.target.closest) return;
    const act = event.target.closest('#mtQueueBody .mt-swipe-act');
    if (act) {
      /* 红块自己处理移除并重画：只靠 desktop 的 data-remove-queue 会改数据不重绘手机列表。 */
      event.preventDefault();
      event.stopPropagation();
      const idx = Number(act.dataset.removeQueue);
      if (Number.isFinite(idx) && Array.isArray(app.queue) && app.queue[idx]) {
        app.queue.splice(idx, 1);
        try { lazyFn('07-routes-pages', 'saveQueue')(); } catch (err) {}
        try { lazyFn('07-routes-pages', 'renderQueue')(); } catch (err) {}
        paintQueueMobile();
      }
      return;
    }
    if (!event.target.closest('#mtQueueBody')) return;
    const row2 = event.target.closest('.mp-qrow');
    if (row2 && row2.dataset.swiped === '1') return;
    closeOthers(null);
  }, true);
}

/* ---------- 电台（1:1 对齐原型 radioPage()） ----------
   正在直播 hero（圆台标 / 直播中·城市 / 节目名 / 时段条 / 收听）→ 我的电台 + chips → 圆台标行。 */
const radioLayer = () => layerObject('20-radio', 'radioStore');
let radioChip = 'all';

function radioTagsOf(station) {
  return (Array.isArray(station.tags) ? station.tags : []).map(tag => String(tag).toLowerCase());
}

const RADIO_COUNTRY_ZH = { Finland: '芬兰', 'United States': '美国', 'United Kingdom': '英国', Germany: '德国',
  France: '法国', Italy: '意大利', Spain: '西班牙', Netherlands: '荷兰', Sweden: '瑞典', Norway: '挪威',
  Denmark: '丹麦', Switzerland: '瑞士', Austria: '奥地利', Belgium: '比利时', Poland: '波兰',
  Russia: '俄罗斯', Ukraine: '乌克兰', Japan: '日本', China: '中国', 'Hong Kong': '香港', Taiwan: '台湾',
  Singapore: '新加坡', Korea: '韩国', 'South Korea': '韩国', Australia: '澳大利亚', Canada: '加拿大',
  Brazil: '巴西', Mexico: '墨西哥', India: '印度', Ireland: '爱尔兰', Portugal: '葡萄牙', Greece: '希腊',
  Turkey: '土耳其', Argentina: '阿根廷', Chile: '智利', Colombia: '哥伦比亚', Israel: '以色列' };
function radioCountry(station) {
  const raw = String(station.country || '').trim();
  if (/kingdom|britain|england|scotland|wales|ireland$/i.test(raw)) return /ireland$/i.test(raw) && !/kingdom|britain/i.test(raw) ? '爱尔兰' : '英国';
  if (/united states|u\.?s\.?a|america$/i.test(raw)) return '美国';
  if (/korea/i.test(raw)) return '韩国';
  const zh = RADIO_COUNTRY_ZH[raw];
  if (zh) return zh;
  // 目录里也有「The United Kingdom Of Great Britain And Northern Ireland」这类全称
  const head = raw.replace(/^the\s+/i, '').split(/\s+of\s+/i)[0];
  return RADIO_COUNTRY_ZH[head] || head || '在线';
}

function radioHue(station) {
  const name = String(station.name || '');
  let hash = 0;
  for (let i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) % 360;
  return hash;
}

function radioMetaLine(station) {
  const bits = [radioCountry(station), station.bitrate ? station.bitrate + ' kbps' : '', station.codec || '网络'].filter(Boolean);
  return bits.join(' · ');
}

/* 原型电台列表是三行：名称 15/600、当前节目 12、城市·频率 11。
   本地库里没有节目单和频率，第二/三行用分类与城市顶上，保证行结构与原型一致。 */
const RADIO_TAG_ZH = { news: '新闻', talk: '谈话', jazz: '爵士', classical: '古典', culture: '文化',
  pop: '流行', rock: '摇滚', dance: '舞曲', music: '音乐', sports: '体育', business: '财经', technology: '科技' };
function radioTagLine(station) {
  const tags = radioTagsOf(station).map(tag => RADIO_TAG_ZH[tag] || tag).filter(Boolean);
  return tags.length ? tags.slice(0, 2).join(' · ') : '直播';
}
function radioPlaceLine(station) {
  return [radioCountry(station), station.code || ''].filter(Boolean).join(' · ');
}

function radioHeroHTML(station) {
  if (!station) return '';
  const now = new Date();
  const from = String(now.getHours()).padStart(2, '0') + ':00';
  const to = String((now.getHours() + 1) % 24).padStart(2, '0') + ':00';
  const pct = Math.max(6, Math.round((now.getMinutes() / 60) * 100));
  const seq = (String(station.name || '?').match(/[A-Za-z]/g) || ['?']).slice(0, 3).join('').toUpperCase();
  /* 正在听这个台时按钮要变「正在听 / 暂停」（原型 `on ? '正在听' : '收听'`）。
     原来永远写「收听」，点了已经在播的台看起来毫无反应（实为暂停）。 */
  const on = !!(state.stream && state.stream.id === station.id);
  return '<article class="mp-live' + (on ? ' on' : '') + '">' +
    '<div class="mp-live-main" data-radio-open="' + esc(station.id) + '">' +
      '<div class="mp-live-logo" style="background:radial-gradient(circle at 32% 26%, hsl(' + radioHue(station) + ' 62% 46%), hsl(' + radioHue(station) + ' 68% 30%) 74%)"><b>' + esc(seq) + '</b></div>' +
      '<div class="mp-live-text">' +
        '<div class="mp-live-kicker"><i></i>直播中 · ' + esc(radioCountry(station)) + '</div>' +
        '<h3>' + esc(station.name || '') + '</h3>' +
        '<div class="mp-live-sub">' + esc(radioTagLine(station)) + '</div>' +
      '</div>' +
    '</div>' +
    '<div class="mp-live-bar"><span style="width:' + pct + '%"></span></div>' +
    '<div class="mp-live-foot"><span>' + from + ' – ' + to + '</span>' +
      '<button type="button" class="mp-live-btn' + (on ? ' on' : '') + '" data-radio-hero="' + esc(station.id) + '">' + (on ? MP_PAUSE : MP_PLAY) + (on ? '正在听' : '收听') + '</button></div>' +
  '</article>';
}

let radioWallRetry = 0;
let radioRetryTimer = 0;
function paintRadioMobile() {
  if (!isMobile()) return;
  const page = $('page-radio');
  if (!page) return;
  page.classList.add('mt-native');
  let host = $('mtRadioBody');
  if (!host) {
    host = document.createElement('div');
    host.id = 'mtRadioBody';
    host.className = 'mt-home-body';
    page.appendChild(host);
  }
  host.hidden = false;

  const store = radioLayer() || {};
  const rows = Array.isArray(store.rows) ? store.rows.slice() : [];
  const isFav = lazyFn('20-radio', 'radioIsFav');
  const favOnly = radioChip === 'fav';
  const list = rows.filter(station => {
    if (favOnly) return !!isFav(station.id);
    if (radioChip === 'news') return radioTagsOf(station).includes('news');
    if (radioChip === 'music') return radioTagsOf(station).some(tag => /jazz|classical|pop|rock|music|dance/.test(tag));
    if (radioChip === 'talk') return radioTagsOf(station).includes('talk');
    return true;
  });
  const hero = rows[0] || null;
  const favCount = rows.filter(station => !!isFav(station.id)).length;
  const chips = [['all', '全部'], ['fav', '收藏'], ['news', '新闻'], ['music', '音乐'], ['talk', '谈话']];
  /* 目录已经拉回来、但这个分类下没有台，和「目录还在路上」是两件事。
     原来只认 `!list.length` 就画「正在拉电台目录…」并重试，点「谈话」
     会永远停在转圈——看着像标签坏了。 */
  const dirLoaded = rows.length > 0;
  const emptyLabel = !list.length && dirLoaded
    ? (radioChip === 'fav' ? '还没有收藏的电台' : '这个分类下还没有电台')
    : '';
  /* 目录失败时 20-radio 会把公共台兜进 rows、同时把原因写进 store.error；桌面有
     #radioStatus 显示，手机壳原来什么都不画——用户看到几个公共台，却不知道
     「我选的分类没拉到」，也没有重试的入口。错误态必须有话说、有路走。 */
  const errHTML = store.error
    ? '<div class="mp-status" role="status"><span class="mp-status-t">' + esc(store.error) + '</span>' +
      '<button type="button" class="mp-status-btn" data-mt-radio-retry>重试</button></div>'
    : '';

  /* 封面染色主题：电台和播客一样是一面墙（原型 radioScreen 同构）。
     墙自己铺满整屏、吃拖拽与捏合；分类 chip 浮在封面上，台数收进副标题。 */
  const wallMode = ctOnWall('radio');
  if (wallMode) {
    host.innerHTML =
      '<div class="mp-chips mp-seg">' + chips.map(([key, label]) =>
        '<button type="button" class="mp-chip' + (radioChip === key ? ' on' : '') + '" data-radio-chip="' + key + '">' + label + '</button>').join('') +
      '</div>' +
      (emptyLabel
        ? errHTML + '<p class="mp-empty" style="padding:12px 20px">' + emptyLabel + '</p>'
        : '<div class="mp-wall' + (list.length ? '' : ' is-loading') + '" id="mtRadioWall" data-wallkind="radio"><div class="wall-cells"></div>' +
          (list.length ? '' : '<span class="ct-wall-loading" role="status">正在拉电台目录…</span>') + errHTML + '</div>');
    if (list.length) {
      radioWallRetry = 0;
      try {
        const mount = layerValue('23-cover-tint', 'mountWall');
        if (typeof mount === 'function') mount($('mtRadioWall'), 'radio', list);
      } catch (err) {}
    } else if (!dirLoaded && radioWallRetry < 12) {
      /* 目录是异步拉的（首次进入时 store.rows 还空）。墙不能停在空态，
         按 700ms 起步、1.6s 封顶退步重试，等 20-radio 写进 rows 后自己成墙。 */
      radioWallRetry += 1;
      clearTimeout(radioRetryTimer);
      radioRetryTimer = setTimeout(() => {
        if (isMobile() && mtHashArgs()[0] === 'radio') paintRadioMobile();
      }, Math.min(1600, 500 + 300 * radioWallRetry));
    }
    /* 墙态的副标题在 paintHomeHead 里按 `head.sub = ''` 收掉（原型 radioScreen 同款），
       这里不再自己写「N 个台 · M 个收藏」——写它会把分段条压到第三行。 */
    scheduleCoverTone();
    return;
  }

  host.innerHTML = errHTML +
    '<section class="mp-sec first"><div class="mp-head"><h2>正在直播</h2>' +
      '<div class="mp-sec-hint">点一下就听，不用选集</div></div>' +
      (hero ? radioHeroHTML(hero) : '<div class="mp-skel mp-live-skel"></div>') +
    '</section>' +
    '<section class="mp-sec"><div class="mp-head"><h2>我的电台</h2>' +
      '<button type="button" class="mp-more" data-radio-add>添加 ›</button></div>' +
      '<div class="mp-chips">' + chips.map(([key, label]) =>
        '<button type="button" class="mp-chip' + (radioChip === key ? ' on' : '') + '" data-radio-chip="' + key + '">' + label + '</button>').join('') +
      '</div>' +
      '<div class="mp-radio-list">' +
        (list.length ? list.slice(0, 20).map(station => {
          const seq = (String(station.name || '?').match(/[A-Za-z]/g) || ['?']).slice(0, 3).join('').toUpperCase();
          const playing = !!(state.stream && state.stream.id === station.id);
          return '<button type="button" class="mp-rrow' + (playing ? ' on' : '') + '" data-radio-row="' + esc(station.id) + '">' +
            '<span class="mp-rlogo" style="background:radial-gradient(circle at 32% 26%, hsl(' + radioHue(station) + ' 58% 50%), hsl(' + radioHue(station) + ' 64% 34%) 74%)"><b>' + esc(seq) + '</b></span>' +
            '<span class="mp-rtext"><span class="mp-rname">' + esc(station.name || '') +
              (playing ? '<i class="mp-rrow-dot" aria-hidden="true"></i>' : '') +
              (isFav(station.id) ? '<i class="mp-rstar">★</i>' : '') + '</span>' +
              '<span class="mp-rprog">' + esc(radioTagLine(station)) + '</span>' +
              '<span class="mp-rmeta">' + esc(radioPlaceLine(station)) + '</span></span>' +
            '<span class="mp-rchev">' + MP_CHEV + '</span></button>';
        }).join('') : '<div class="mp-empty">' + (emptyLabel || '正在拉电台目录…') + '</div>') +
      '</div></section>';

  const sub = $('mtHomeDate');
  if (sub) sub.textContent = rows.length + ' 个台 · ' + favCount + ' 个收藏';
}

/* ---------- 添加电台浮层（原型 addStation，app.js:782） ----------
   「添加 ›」原来调 radioOpen()——只是把本页重画一遍，既没有添加界面也没有 toast，
   hash 不变、看起来就是死键。原型这里是浮层：搜索 / 按城市浏览 / 粘贴直播流地址 /
   从 OPML 导入。真功能都在 20-radio（radioAddMine / radioImportMine / radioSavePrefs）。 */
function mtRadioAddSheet() {
  const old = $('mtRadioAdd');
  if (old) old.remove();
  const store = radioLayer() || {};
  const rows = Array.isArray(store.rows) ? store.rows : [];
  // 「按城市浏览」列出当前已加载电台里真实存在的国家，点了就切该国的榜单
  const cities = [];
  rows.forEach(station => {
    const code = String(station.code || '').toUpperCase();
    const name = String(station.country || '').trim();
    if (!code || !name || cities.length >= 6 || cities.some(it => it.code === code)) return;
    cities.push({ code, name });
  });
  const sheet = document.createElement('div');
  sheet.id = 'mtRadioAdd';
  sheet.className = 'mt-ras';
  sheet.innerHTML =
    '<div class="mt-ras-scrim" data-ras-close></div>' +
    '<div class="mt-ras-panel" role="dialog" aria-label="添加电台">' +
      '<div class="mt-ras-grab" aria-hidden="true"></div>' +
      '<div class="mt-ras-head"><h3>添加电台</h3>' +
        '<button type="button" class="mt-ras-x" data-ras-close aria-label="关闭">' + mtIcon('i-close') + '</button></div>' +
      '<div class="mt-ras-q"><div class="mp-field">' + MP_SEARCH +
        '<input id="mtRasQuery" placeholder="搜索电台名、城市或频率" autocomplete="off"></div></div>' +
      '<div class="mt-ras-results" id="mtRasResults" hidden></div>' +
      '<div class="mt-ras-acts" id="mtRasActs">' +
        '<button type="button" class="mt-ras-act" data-ras="stream"><span class="mt-ras-ic">' + mtIcon('i-link') + '</span>' +
          '<span class="mp-step-t"><b>粘贴直播流地址</b><small>m3u8 / Icecast / Shoutcast</small></span>' + MP_CHEV + '</button>' +
        '<button type="button" class="mt-ras-act" data-ras="city"><span class="mt-ras-ic">' + mtIcon('i-radio') + '</span>' +
          '<span class="mp-step-t"><b>按城市浏览</b><small>' + esc(cities.length ? cities.slice(0, 4).map(it => it.name).join(' · ') : '伦敦 · 纽约 · 巴黎 · 东京 · 悉尼') + '</small></span>' + MP_CHEV + '</button>' +
        '<button type="button" class="mt-ras-act" data-ras="opml"><span class="mt-ras-ic">' + mtIcon('i-db') + '</span>' +
          '<span class="mp-step-t"><b>从 OPML 导入</b><small>从其他播放器迁移电台列表</small></span>' + MP_CHEV + '</button>' +
      '</div>' +
      '<div class="mt-ras-form" id="mtRasForm" hidden>' +
        '<input id="mtRasName" placeholder="电台名称" autocomplete="off">' +
        '<input id="mtRasUrl" placeholder="直播流地址 https://…" inputmode="url" autocapitalize="off" autocomplete="off">' +
        '<button type="button" class="mt-ras-add" id="mtRasAdd">加入我的电台</button>' +
      '</div>' +
      '<div class="mt-ras-cities" id="mtRasCities" hidden></div>' +
      '<input type="file" id="mtRasFile" accept=".opml,.xml,application/xml,text/xml" hidden>' +
    '</div>';
  document.body.appendChild(sheet);
  const close = () => {
    if (sheet.classList.contains('mt-ras-out')) return;
    sheet.classList.add('mt-ras-out');
    setTimeout(() => sheet.remove(), 220);
  };
  const panel = sheet.querySelector('.mt-ras-panel');
  const query = sheet.querySelector('#mtRasQuery');
  const results = sheet.querySelector('#mtRasResults');
  const acts = sheet.querySelector('#mtRasActs');
  const form = sheet.querySelector('#mtRasForm');
  const cityBox = sheet.querySelector('#mtRasCities');
  const file = sheet.querySelector('#mtRasFile');

  const paintResults = () => {
    const q = String(query.value || '').trim().toLowerCase();
    if (!q) { results.hidden = true; results.innerHTML = ''; return; }
    const hit = rows.filter(station => (
      String(station.name || '').toLowerCase().includes(q) ||
      String(station.country || '').toLowerCase().includes(q) ||
      String(station.lang || '').toLowerCase().includes(q) ||
      (Array.isArray(station.tags) ? station.tags.join(' ') : '').toLowerCase().includes(q)
    )).slice(0, 8);
    results.hidden = false;
    results.innerHTML = hit.length
      ? hit.map((station, i) => '<button type="button" class="mt-ras-hit" data-ras-hit="' + i + '">' +
          '<span class="mt-ras-hitn">' + esc(station.name || '') + '</span>' +
          '<span class="mt-ras-hitm">' + esc([station.country, station.bitrate ? station.bitrate + ' kbps' : ''].filter(Boolean).join(' · ')) + '</span></button>').join('')
      : '<div class="mt-ras-empty">这一页里没有匹配的台。换「粘贴直播流地址」直接加。</div>';
    results.dataset.hit = JSON.stringify(hit.map(station => station.id));
  };

  sheet.addEventListener('click', event => {
    if (event.target.closest('[data-ras-close]')) { close(); return; }
    const hit = event.target.closest('[data-ras-hit]');
    if (hit) {
      let ids = [];
      try { ids = JSON.parse(results.dataset.hit || '[]'); } catch (err) {}
      const station = rows.find(item => item.id === ids[Number(hit.dataset.rasHit)]);
      if (station) {
        close();
        try { lazyFn('20-radio', 'radioPlay')(station); } catch (err) {}
        paintRadioMobile();
      }
      return;
    }
    const act = event.target.closest('[data-ras]');
    if (act) {
      const kind = act.dataset.ras;
      if (kind === 'stream') {
        acts.hidden = true;
        form.hidden = false;
        results.hidden = true;
        const name = sheet.querySelector('#mtRasName');
        if (name) name.focus();
        return;
      }
      if (kind === 'city') {
        if (!cities.length) { showToast('还没有加载到电台，先回列表刷新一下'); return; }
        acts.hidden = true;
        cityBox.hidden = false;
        cityBox.innerHTML = '<div class="mt-ras-cityhint">选一个国家，切到那个国家的榜单</div>' +
          cities.map(it => '<button type="button" class="mt-ras-city" data-ras-city="' + esc(it.code) + '">' + esc(it.name) + '</button>').join('');
        return;
      }
      if (kind === 'opml') { try { file.click(); } catch (err) {} }
      return;
    }
    const city = event.target.closest('[data-ras-city]');
    if (city) {
      try {
        lazyFn('20-radio', 'radioSavePrefs')({ country: city.dataset.rasCity, tab: 'top' });
        lazyFn('20-radio', 'radioLoad')();
      } catch (err) {}
      close();
      paintRadioMobile();
    }
  });

  if (query) query.addEventListener('input', paintResults);
  const addBtn = sheet.querySelector('#mtRasAdd');
  if (addBtn) {
    addBtn.addEventListener('click', () => {
      const name = sheet.querySelector('#mtRasName');
      const url = sheet.querySelector('#mtRasUrl');
      let ok = false;
      try { ok = !!lazyFn('20-radio', 'radioAddMine')(name ? name.value : '', url ? url.value : ''); } catch (err) {}
      if (!ok) return;
      showToast('已加入我的电台。');
      close();
      paintRadioMobile();
    });
  }
  if (file) {
    file.addEventListener('change', () => {
      const picked = file.files && file.files[0];
      if (!picked) return;
      const reader = new FileReader();
      reader.onload = () => {
        let added = 0;
        try { added = Number(lazyFn('20-radio', 'radioImportMine')(String(reader.result || ''))) || 0; } catch (err) {}
        file.value = '';
        if (added) { close(); paintRadioMobile(); }
      };
      reader.onerror = () => { showToast('读取文件失败。'); file.value = ''; };
      reader.readAsText(picked);
    });
  }
  void panel;
}

function bindRadioMobile(host) {
  /* 电台被停掉（含死链看门狗）时把这一页的状态擦掉，不然还挂着「正在听」 */
  if (!document.body.dataset.mtRadioStop) {
    document.body.dataset.mtRadioStop = '1';
    document.addEventListener('myt:radio-stop', () => {
      if (isMobile() && mtHashArgs()[0] === 'radio') paintRadioMobile();
    });
  }
  host.addEventListener('click', event => {
    const chip = event.target.closest('[data-radio-chip]');
    if (chip) { radioChip = chip.dataset.radioChip; paintRadioMobile(); return; }
    const hero = event.target.closest('[data-radio-hero]');
    if (hero) {
      try { lazyFn('20-radio', 'radioPlay')(lazyFn('20-radio', 'radioById')(hero.dataset.radioHero)); } catch (err) {}
      // 播/停之后重绘：按钮要变「正在听 / 暂停」，行要打上正在播的标记
      paintRadioMobile();
      return;
    }
    /* 点 hero 的台标 / 台名：正在放这个台就进直播页（原型点正在播的台进 live），
       否则进详情页。播放按钮本身仍走上一段（直接播/停）。 */
    const heroMain = event.target.closest('[data-radio-open]');
    if (heroMain) {
      const id = heroMain.dataset.radioOpen;
      const on = !!(state.stream && state.stream.id === id);
      if (on) ctLiveOpen(id); else ctStationOpen(id);
      return;
    }
    const row = event.target.closest('[data-radio-row]');
    if (row) {
      /* 封面染色主题里行是「进详情」（行尾有 chevron，原型同一条路）；
         其他主题保持原来「点一下就开始听」。 */
      if (ctOnWall('radio')) { ctStationOpen(row.dataset.radioRow); return; }
      try { lazyFn('20-radio', 'radioPlay')(lazyFn('20-radio', 'radioById')(row.dataset.radioRow)); } catch (err) {}
      paintRadioMobile();
      return;
    }
    if (event.target.closest('[data-radio-add]')) {
      try { mtRadioAddSheet(); } catch (err) { console.error(err); }
    }
  });
}

/* ---------- 电台详情 / 直播页（原型 stationScreen + liveScreen） ----------
   原型点一行台先落详情页（bleed 台标 + 名称 + 台信息 + 收听直播 / 收藏），
   「收听直播」之后才进全屏直播页（脉冲台标 + 直播中 + 上一台/播放/下一台）。
   本地电台目录只有 国家 / 语言 / 码率 / 编码 / 标签，没有 EPG——所以原型那块
   「今天节目单」换成真实的台站信息与同国其他台，不伪造播出时间。
   两屏都是覆盖层（append 到 body），不动 page 骨架与路由。 */
function ctRdInitials(station) {
  return (String(station.name || '?').match(/[A-Za-z]/g) || ['?']).slice(0, 3).join('').toUpperCase();
}
function ctRdLogoHTML(station, cls) {
  const hue = radioHue(station);
  const img = station.logo
    ? '<img src="' + esc(station.logo) + '" alt="" decoding="async" referrerpolicy="no-referrer" onerror="this.remove()">'
    : '';
  return '<span class="' + cls + '" style="background:radial-gradient(circle at 32% 26%, hsl(' + hue + ' 62% 46%), hsl(' + hue + ' 68% 30%) 74%)">' +
    '<b>' + esc(ctRdInitials(station)) + '</b>' + img + '</span>';
}
function ctRdTintOf(station) {
  return 'hsl(' + radioHue(station) + ' 52% 17%)';
}
function ctRdSiblings(station, limit) {
  const store = radioLayer() || {};
  const rows = Array.isArray(store.rows) ? store.rows : [];
  const country = String(station.country || '').trim();
  return rows.filter(item => item.id !== station.id && country && item.country === country)
    .concat(rows.filter(item => item.id !== station.id && (!country || item.country !== country)))
    .slice(0, limit || 4);
}

function ctStationOpen(id) {
  const byId = lazyFn('20-radio', 'radioById');
  const station = byId ? byId(id) : null;
  if (!station) return;
  ctStationClose();
  const isFav = lazyFn('20-radio', 'radioIsFav');
  const siblings = ctRdSiblings(station, 4);
  const layer = document.createElement('div');
  layer.id = 'mtStation';
  layer.className = 'ct-st';
  layer.style.setProperty('--ct-st-tint', ctRdTintOf(station));
  layer.innerHTML =
    '<div class="ct-st-bleed" aria-hidden="true">' + ctRdLogoHTML(station, 'ct-st-bleedart') + '</div>' +
    '<div class="ct-st-top">' +
      '<button type="button" class="ct-st-ib" data-st-close aria-label="返回">' +
        '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15.2 5.6 9.6 12l5.6 6.4"/></svg></button>' +
      '<button type="button" class="ct-st-ib" data-st-fav aria-label="收藏">' +
        '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4l2.4 5 5.6.8-4 3.9 1 5.5-5-2.7-5 2.7 1-5.5-4-3.9 5.6-.8z"/></svg></button>' +
    '</div>' +
    '<div class="ct-st-body">' +
      '<div class="ct-st-mark"><b>' + esc(ctRdInitials(station)) + '</b></div>' +
      '<h2 class="ct-st-name">' + esc(station.name || '') + '</h2>' +
      '<div class="ct-st-meta">' + esc(radioMetaLine(station)) + '</div>' +
      '<div class="ct-st-acts">' +
        '<button type="button" class="mp-btn primary" data-st-play>' + MP_PLAY + '收听直播</button>' +
        '<button type="button" class="mp-btn soft' + (isFav && isFav(station.id) ? ' on' : '') + '" data-st-fav>' +
          (isFav && isFav(station.id) ? '已收藏' : '收藏') + '</button>' +
      '</div>' +
      '<div class="mp-grp">台站信息</div>' +
      '<div class="ct-st-info">' +
        '<div class="ct-st-row"><span class="ct-st-c">国家</span><span class="ct-st-v">' + esc(radioCountry(station)) + (station.code ? ' · ' + esc(station.code) : '') + '</span></div>' +
        '<div class="ct-st-row"><span class="ct-st-c">语言</span><span class="ct-st-v">' + esc(station.lang || '未标注') + '</span></div>' +
        '<div class="ct-st-row"><span class="ct-st-c">码率</span><span class="ct-st-v">' + esc([station.bitrate ? station.bitrate + ' kbps' : '', station.codec || ''].filter(Boolean).join(' · ') || '未标注') + '</span></div>' +
        '<div class="ct-st-row"><span class="ct-st-c">分类</span><span class="ct-st-v">' + esc((station.tags || []).slice(0, 3).join(' · ') || '未标注') + '</span></div>' +
      '</div>' +
      (siblings.length ? '<div class="mp-grp">同地区其他台</div>' +
        '<div class="ct-st-more">' + siblings.map(item =>
          '<button type="button" class="mp-rrow" data-st-row="' + esc(item.id) + '">' +
            ctRdLogoHTML(item, 'mp-rlogo') +
            '<span class="mp-rtext"><span class="mp-rname">' + esc(item.name || '') + '</span>' +
              '<span class="mp-rprog">' + esc(radioTagLine(item)) + '</span></span>' +
            '<span class="mp-rchev">' + MP_CHEV + '</span></button>').join('') + '</div>' : '') +
    '</div>';
  document.body.appendChild(layer);
  requestAnimationFrame(() => layer.classList.add('open'));

  layer.addEventListener('click', event => {
    if (event.target.closest('[data-st-close]')) { ctStationClose(); return; }
    const fav = event.target.closest('[data-st-fav]');
    if (fav) {
      try {
        const toggle = lazyFn('20-radio', 'radioToggleFav');
        if (toggle) toggle(station);
        const on = !!(lazyFn('20-radio', 'radioIsFav') || (() => false))(station.id);
        layer.querySelectorAll('[data-st-fav]').forEach(btn => {
          if (btn.classList.contains('mp-btn')) { btn.classList.toggle('on', on); btn.textContent = on ? '已收藏' : '收藏'; }
        });
      } catch (err) {}
      return;
    }
    if (event.target.closest('[data-st-play]')) {
      try {
        const play = lazyFn('20-radio', 'radioPlay');
        if (play) play(station);
        ctLiveOpen(station.id);
      } catch (err) {}
      return;
    }
    const row = event.target.closest('[data-st-row]');
    if (row) { ctStationOpen(row.dataset.stRow); }
  });
}
function ctStationClose() {
  const layer = $('mtStation');
  if (!layer) return;
  layer.classList.remove('open');
  setTimeout(() => layer.remove(), 200);
}

let ctLiveTimer = 0;
function ctLivePaint(id) {
  const layer = $('mtLive');
  if (!layer) return;
  const byId = lazyFn('20-radio', 'radioById');
  const station = byId ? byId(id) : null;
  if (!station) return;
  const stream = state.stream || {};
  const started = Number(stream.startedAt) || Date.now();
  const elapsed = Math.max(0, Math.floor((Date.now() - started) / 1000));
  const now = new Date();
  const clock = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
  const playing = !!(state.stream && state.stream.id === station.id) && !audio.paused;
  layer.dataset.station = station.id;
  layer.style.setProperty('--ct-st-tint', ctRdTintOf(station));
  const siblings = ctRdSiblings(station, 3);
  layer.innerHTML =
    '<div class="ct-lv-bleed" aria-hidden="true"></div>' +
    '<button type="button" class="ct-lv-close" data-lv-close aria-label="收起">' +
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 10.5 12 15.5 17 10.5"/></svg></button>' +
    '<div class="ct-lv-art">' + ctRdLogoHTML(station, 'ct-lv-logo') +
      '<span class="ct-lv-pulse"></span><span class="ct-lv-pulse d2"></span></div>' +
    '<div class="ct-lv-kicker"><i></i>直播 · ' + esc(radioCountry(station)) + '</div>' +
    '<h2 class="ct-lv-title">' + esc(station.name || '') + '</h2>' +
    '<div class="ct-lv-sub">' + esc(radioTagLine(station)) + '</div>' +
    '<div class="ct-lv-bar"><span style="width:' + (elapsed % 120) / 1.2 + '%"></span></div>' +
    '<div class="ct-lv-times"><span class="num">' + fmt(elapsed) + '</span><span class="num">已收听 · 现在 ' + clock + '</span></div>' +
    '<div class="ct-lv-ctl">' +
      '<button type="button" class="ct-lv-btn" data-lv-prev aria-label="上一台">' +
        '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 5v14M18 6l-8 6 8 6z"/></svg></button>' +
      '<button type="button" class="ct-lv-play' + (playing ? ' playing' : '') + '" data-lv-toggle aria-label="播放/暂停">' +
        '<svg class="i-play" viewBox="0 0 24 24" aria-hidden="true"><path d="M8.4 5.8v12.4L19.2 12z"/></svg>' +
        '<svg class="i-pause" viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="5" width="3.4" height="14" rx="1.4"/><rect x="13.6" y="5" width="3.4" height="14" rx="1.4"/></svg></button>' +
      '<button type="button" class="ct-lv-btn" data-lv-next aria-label="下一台">' +
        '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 5v14M6 6l8 6-8 6z"/></svg></button>' +
    '</div>' +
    (siblings.length ? '<div class="ct-lv-grp">其他台</div>' +
      '<div class="ct-lv-sched">' + siblings.map(item =>
        '<button type="button" class="ct-lv-row" data-lv-row="' + esc(item.id) + '">' +
          '<span class="ct-lv-rowname">' + esc(item.name || '') + '</span>' +
          '<span class="ct-lv-rowmeta">' + esc(radioPlaceLine(item)) + '</span></button>').join('') + '</div>' : '');
}
function ctLiveOpen(id) {
  let layer = $('mtLive');
  if (!layer) {
    layer = document.createElement('div');
    layer.id = 'mtLive';
    layer.className = 'ct-lv';
    document.body.appendChild(layer);
    layer.addEventListener('click', event => {
      if (event.target.closest('[data-lv-close]')) { ctLiveClose(); return; }
      const rows = (radioLayer() || {}).rows || [];
      const cur = layer.dataset.station || '';
      const idx = rows.findIndex(item => item.id === cur);
      if (event.target.closest('[data-lv-toggle]')) {
        try { lazyFn('20-radio', 'radioPlay')(lazyFn('20-radio', 'radioById')(cur)); } catch (err) {}
        setTimeout(() => ctLivePaint(cur), 90);
        return;
      }
      const step = event.target.closest('[data-lv-prev]') ? -1 : (event.target.closest('[data-lv-next]') ? 1 : 0);
      if (step && idx >= 0 && rows.length) {
        const target = rows[(idx + step + rows.length) % rows.length];
        try { lazyFn('20-radio', 'radioPlay')(target); } catch (err) {}
        ctLivePaint(target.id);
        return;
      }
      const row = event.target.closest('[data-lv-row]');
      if (row) {
        try { lazyFn('20-radio', 'radioPlay')(lazyFn('20-radio', 'radioById')(row.dataset.lvRow)); } catch (err) {}
        ctLivePaint(row.dataset.lvRow);
      }
    });
  }
  layer.hidden = false;
  requestAnimationFrame(() => layer.classList.add('open'));
  ctLivePaint(id);
  clearInterval(ctLiveTimer);
  ctLiveTimer = setInterval(() => {
    if (!layer.classList.contains('open')) { clearInterval(ctLiveTimer); ctLiveTimer = 0; return; }
    const cur = layer.dataset.station || '';
    const stream = state.stream || {};
    if (!stream.id || stream.id !== cur) return;
    const elapsed = Math.max(0, Math.floor((Date.now() - (Number(stream.startedAt) || Date.now())) / 1000));
    const bar = layer.querySelector('.ct-lv-bar span');
    const time = layer.querySelector('.ct-lv-times .num');
    if (bar) bar.style.width = ((elapsed % 120) / 1.2) + '%';
    if (time) time.textContent = fmt(elapsed);
  }, 1000);
}
function ctLiveClose() {
  const layer = $('mtLive');
  if (!layer) return;
  clearInterval(ctLiveTimer);
  ctLiveTimer = 0;
  layer.classList.remove('open');
  setTimeout(() => { layer.hidden = true; }, 200);
}

/* Esc / 安卓返回：先收掉主题自己的浮层（原型 app.js 2640-2651 的顺序：
   底栏菜单 → 抽屉（sheet2）→ 浮层（sheet）→ 榜单），返回 true 表示这一下被浮层吃掉了。
   以前 17 的 OVERLAY_IDS 里只有宿主那批 id，这些浮层都不在表里：按返回会把页面退掉，
   浮层还挂在 body 上（电台详情 / 直播 / 笔记 / 分享实测都会留在屏幕上）。
   一次只收一层，和宿主浮层的行为一致。 */
function mtCloseTopSheet() {
  const menu = document.getElementById('mtCtMenu');
  if (menu && !menu.hidden) {
    const ct = window.__mtCoverTint;
    if (ct && typeof ct.closeDockMenu === 'function') ct.closeDockMenu();
    else menu.hidden = true;
    return true;
  }
  const drawer = document.querySelector('.mt-sht');
  if (drawer && !drawer.classList.contains('mt-sht-out')) {
    if (mtRdSheetEl) { mtRdSheetClose(); }
    else {
      /* 不是 mtRdSheetHost 建的那张（或内部引用已丢）：直接摘掉，
         别让返回键被一层空壳吃掉。 */
      document.body.classList.remove('mt-sht-open');
      drawer.classList.add('mt-sht-out');
      setTimeout(() => drawer.remove(), 260);
    }
    return true;
  }
  const note = $('mtNoteSheet');
  if (note && !note.hidden && note.classList.contains('on')) { mtNoteSheet(false); return true; }
  const ras = $('mtRadioAdd');
  if (ras) {
    const x = ras.querySelector('[data-ras-close]');
    if (x) { x.click(); return true; }
  }
  /* 直播叠在台详情之上：先收上层，再收详情。 */
  const live = $('mtLive');
  if (live && !live.hidden && live.classList.contains('open')) { ctLiveClose(); return true; }
  const station = $('mtStation');
  if (station && station.classList.contains('open')) { ctStationClose(); return true; }
  const chart = $('mtChartSheet');
  if (chart && chart.classList.contains('on')) { mtChartSheetOpen(false); return true; }
  const pcs = $('mtPcSheet');
  if (pcs && !pcs.classList.contains('mt-pcs-out')) {
    const x = pcs.querySelector('[data-pcs-close]');
    if (x) { x.click(); return true; }
  }
  return false;
}


/* ---------- 设置列表（1:1 对齐原型 settings()） ----------
   navbar + 搜索设置项 → 单张白卡 9 行（44 图标盒 / 名称 16 / 右侧值 13 / ›）→ 说明卡。 */
function mtSettingValue(id) {
  const storeRead = lazyFn('15-store', 'readJSON');
  try {
    if (id === 'play') {
      const prefs = storeRead('myt-prefs', {}) || {};
      const rate = Number(prefs.speed || prefs.rate || 1) || 1;
      return rate.toFixed(1) + '× · 睡眠关';
    }
    if (id === 'reader') {
      const reader = storeRead('myt-reader', {}) || {};
      return (reader.zh === 'off' ? '仅英文' : '双语并排') + ' · 衬线';
    }
    if (id === 'theme') {
      /* 手机专属主题包里 data-theme 还是底座「原型」，直接显示它就是内部名。
         有 data-theme-pack 时按包的显示名走。 */
      const packId = document.documentElement.dataset.themePack || '';
      if (packId) {
        const list = lazyFn('13-theme', 'themePacks');
        const hit = (typeof list === 'function' ? list() : []).find(p => p.id === packId);
        if (hit && hit.name) return String(hit.name).replace(/\s*·\s*手机\s*$/, '');
      }
      // 主题 id 挂在 <html data-theme>，不额外读盘。
      const theme = document.documentElement.dataset.theme || 'light';
      return THEME_NAMES[theme] || (theme === 'light' ? '浅色' : '跟随系统');
    }
  } catch (err) {}
  if (id === 'rss') return app.subs.length + ' 个节目';
  // 这一行是「下载与存储」：原型写 `0 集` / `N 集 · X.X GB`（只算已完成音频体积），
  // 不是宿主那句「已用 0 B」——后者和下载页的 GB 口径互相打脸。
  if (id === 'downloads') {
    const entries = offlineEntries();
    if (!entries.length) return '0 集';
    const bytes = entries.reduce((n, e) => n + (Number(e.size) || 0), 0);
    return entries.length + ' 集 · ' + (bytes / (1024 * 1024 * 1024)).toFixed(1) + ' GB';
  }
  if (id === 'study') return '已配置';
  if (id === 'plugins') return '内置插件';
  if (id === 'data') return '自动备份 开';
  return '1.2.0';
}

/* 设置二级页的原型版式：水芯片横条跳组 + 图标行 + 说明条。
   17 仍然负责「哪一组是活的」（switchSettingsPane / setSettingsMode），
   这里只补视觉：一级列表点进来后隐藏返回条，顶部给一排可横滑的水芯片，
   每一行前面补图标盒，末尾补一块说明。 */
const MT_SET_PANES = [
  /* 顺序照原型 settingsPaneScreen：最常用的三组（播放 / 文字稿 / 外观）在最左，
     其余分组往右排。芯片条本身横滑，11 组不是每一组都能同时露出来；
     nav / sidebar 是桌面侧栏，原型明确「手机端不进」，别放进芯片。 */
  ['play', '播放', 'i-play'],
  ['reader', '文字稿与字幕', 'i-book'],
  ['theme', '外观', 'i-sun'],
  ['modules', '模块开关', 'i-grid'],
  ['models', '本地模型', 'i-db'],
  ['study', 'AI 接口', 'i-spark'],
  ['plugins', '插件', 'i-plug'],
  ['auto', '自动刷新', 'i-clock'],
  ['rss', 'RSS', 'i-link'],
  ['data', '数据管理', 'i-download'],
  ['about', '关于', 'i-info'],
];
const MT_SET_PANE_NOTE = {
  play: '新单集开始播放时套用这些默认值；正在播的这一集在播放页直接调。',
  modules: '关掉的模块会连入口一起收起，底栏与侧栏都会跟着变。',
  nav: '底栏只放最常用的四个入口，其余都在「更多」面板里。',
  sidebar: '这里只排顺序与显隐；模块关掉时对应入口仍会隐藏。',
  study: 'AI 接口只在本机保存密钥，不写日志；不分析就不消耗 token。',
  models: '识别模型分实时流式与整集离线两套，可以分开换、分开删。',
  plugins: '插件拥有完整页面与网络权限，只装自己信得过的代码。',
  reader: '字号、行距与未读强度只影响阅读层，不改变播放器排版。',
  theme: '主题同时作用于桌面与手机；封面墙镜头档位只影响手机墙。',
  auto: '新单集先进入收件箱，自动清理不会动正在播放的单集。',
  rss: '站外 feed 直连失败时走这里的 CORS 代理。',
  data: '导出的是订阅、进度、书签、笔记与主题设置；只影响本机。',
  about: '站点数据来自非官方 transcript 增强 RSS，播放与订阅都在本机。',
};
/* 设置行左侧图标按「这一行在做什么」取，不是整组共用一个播放三角。
   原型每行图标都不同（速度表 / 耳机 / 时钟 / 循环…），同组 10 行全挂同一颗
   播放图标是最容易被一眼看出的「批量套模板」。 */
const MT_SET_ROW_ICONS = [
  [/速度|快进|快退|音量/, 'i-speed'],
  [/跳过片头|跳过片尾|无缝|音质|耳机/, 'i-headphones'],
  [/定时|记住|位置|自动刷新|时间/, 'i-clock'],
  [/连播|连续|播放|单集/, 'i-play'],
  [/队列|顺序|列表|底栏|侧栏/, 'i-list'],
  [/文字稿|字幕|语言|字号|行距|阅读/, 'i-book'],
  [/主题|外观|配色|深色|浅色/, 'i-sun'],
  [/AI|接口|模型|提示/, 'i-spark'],
  [/插件/, 'i-plug'],
  [/RSS|订阅|代理|链接/, 'i-link'],
  [/数据|存储|下载|备份|导入|导出/, 'i-download'],
  [/模块/, 'i-grid'],
  [/关于|版本/, 'i-info'],
];
function mtSetRowIcon(row) {
  const label = String((row.querySelector('.setting-label, .setting-name, label, strong') || {}).textContent || row.textContent || '');
  const hit = MT_SET_ROW_ICONS.find(pair => pair[0].test(label));
  return hit ? hit[1] : 'i-settings';
}

function mtSettingsPaneChrome(page, key) {
  if (!page) return;
  const layout = page.querySelector('.settings-layout');
  if (!layout) return;
  let chips = page.querySelector('#mtSetChips');
  let title = page.querySelector('#mtSetPaneTitle');
  if (!chips) {
    chips = document.createElement('div');
    chips.id = 'mtSetChips';
    chips.className = 'mp-setanchors';
    chips.setAttribute('role', 'tablist');
  }
  if (!title) {
    title = document.createElement('div');
    title.id = 'mtSetPaneTitle';
    title.className = 'mp-setpane-title';
  }
  /* 原型顺序是「水芯片 → 设置 · 分组名」，不是倒过来。 */
  layout.prepend(title);
  layout.prepend(chips);
  const bar = page.querySelector('.settings-backbar');
  if (bar) bar.hidden = true;
  if (!key) {
    chips.hidden = true;
    title.hidden = true;
    const crumb = $('crumbName');
    if (crumb) crumb.textContent = '设置';
    return;
  }
  chips.hidden = false;
  title.hidden = false;
  const item = MT_SET_PANES.find(row => row[0] === key) || ['', key, 'i-settings'];
  /* 原型顶栏标题是分组名（「播放」），不是「设置」；「设置 · 播放」是芯片条下面
     那行小字。手机顶栏共用 #crumbName，切组时一起改，回列表再还原。 */
  const crumb = $('crumbName');
  if (crumb) crumb.textContent = item[1] || key;
  chips.innerHTML = MT_SET_PANES.map(row =>
    '<button type="button" role="tab" class="mp-setanc' + (row[0] === key ? ' on' : '') + '"' +
    ' aria-selected="' + (row[0] === key ? 'true' : 'false') + '" data-mt-setkey="' + row[0] + '">' +
    mtIcon(row[2]) + '<span>' + esc(row[1]) + '</span></button>').join('');
  /* 13 组芯片一屏放不下，深分组（插件 / AI 接口 / 数据管理）原来只剩半个「模块开」，
     当前组自己还在右侧屏外，看起来像没有选中态。重建后把 on 那颗贴到左缘 14px，
     让前一组整颗退到遮罩外，不在屏幕左边留半个字。 */
  const activeChip = chips.querySelector('.mp-setanc.on');
  if (activeChip) {
    requestAnimationFrame(() => {
      try {
        chips.scrollLeft = Math.max(0, activeChip.offsetLeft - 14);
      } catch (err) {}
    });
  }
  title.textContent = '设置 · ' + (item[1] || key);
  chips.onclick = event => {
    const btn = event.target.closest('[data-mt-setkey]');
    if (!btn || btn.dataset.mtSetkey === key) return;
    const next = btn.dataset.mtSetkey;
    try {
      lazyFn('17-mobile-nav', 'switchSettingsPane')(page, next);
      lazyFn('17-mobile-nav', 'setSettingsMode')(page, next);
      mtPanePluginHint(page, next);
      mtThemePaneWallRow(page);
    } catch (err) {}
  };
  if (!chips.dataset.mtDrag) {
    chips.dataset.mtDrag = '1';
    let start = null;
    chips.addEventListener('touchstart', event => {
      if (event.touches.length !== 1) { start = null; return; }
      start = { x: event.touches[0].clientX, y: event.touches[0].clientY, left: chips.scrollLeft };
    }, { passive: true });
    chips.addEventListener('touchmove', event => {
      if (!start || event.touches.length !== 1) return;
      const dx = event.touches[0].clientX - start.x;
      const dy = event.touches[0].clientY - start.y;
      if (Math.abs(dx) > Math.abs(dy) + 4) {
        chips.scrollLeft = start.left - dx;
        event.preventDefault();
      }
    }, { passive: false });
    chips.addEventListener('touchend', () => { start = null; });
    chips.addEventListener('touchcancel', () => { start = null; });
  }
  const pane = page.querySelector('#pane-' + key);
  if (!pane) return;
  pane.querySelectorAll(':scope > .setting-row').forEach(row => {
    if (row.classList.contains('is-mt-ictop')) return;
    if (row.querySelector(':scope > .mt-set-ic')) return;
    row.classList.add('has-mt-ic');
    const box = document.createElement('span');
    box.className = 'mp-icbox mt-set-ic';
    box.innerHTML = mtIcon(mtSetRowIcon(row));
    row.insertBefore(box, row.firstChild);
  });
  let note = pane.querySelector(':scope > .mp-pane-note');
  if (!note) {
    note = document.createElement('div');
    note.className = 'mp-pane-note';
    pane.appendChild(note);
  }
  note.textContent = MT_SET_PANE_NOTE[key] || '';
}

function paintSettingsListMobile() {
  if (!isMobile()) return;
  const page = $('page-settings');
  if (!page) return;
  page.classList.add('mt-native');
  let host = $('mtSettingsBody');
  if (!host) {
    host = document.createElement('div');
    host.id = 'mtSettingsBody';
    host.className = 'mt-home-body';
    page.appendChild(host);
  }
  host.hidden = false;

  const rows = [
    { icon: 'i-play', name: '播放', val: mtSettingValue('play'), pane: 'play' },
    { icon: 'i-book', name: '文字稿与字幕', val: mtSettingValue('reader'), pane: 'reader' },
    { icon: 'i-sun', name: '外观', val: mtSettingValue('theme'), pane: 'theme' },
    { icon: 'i-link', name: '订阅与 RSS', val: mtSettingValue('rss'), pane: 'rss' },
    { icon: 'i-download', name: '下载与存储', val: mtSettingValue('downloads'), route: 'downloads' },
    { icon: 'i-spark', name: 'AI 接口', val: mtSettingValue('study'), pane: 'study' },
    { icon: 'i-plug', name: '插件', val: mtSettingValue('plugins'), pane: 'plugins' },
    { icon: 'i-db', name: '数据管理', val: mtSettingValue('data'), pane: 'data' },
    { icon: 'i-info', name: '关于', val: mtSettingValue('about'), pane: 'about' },
    /* 原型列表末尾这三个分组挂在「更多分组」里：9 行之外的面板从这儿进。 */
    { icon: 'i-settings', name: '模块开关', val: '更多分组', pane: 'modules' },
    { icon: 'i-settings', name: '本地模型', val: '更多分组', pane: 'models' },
    { icon: 'i-settings', name: '自动刷新', val: '更多分组', pane: 'auto' },
  ];

  host.innerHTML =
    '<div class="mlib-search"><div class="mp-field">' + MP_SEARCH +
      '<input id="mtSetQ" aria-label="搜索设置项" placeholder="搜索设置项" autocomplete="off"></div></div>' +
    '<div class="mp-setlist">' + rows.map(row =>
      '<button type="button" class="mp-setrow"' +
      (row.pane ? ' data-setpane="' + row.pane + '"' : ' data-route="' + row.route + '"') + '>' +
      '<span class="mp-icbox">' + mtIcon(row.icon) + '</span>' +
      '<span class="mp-setname">' + esc(row.name) + '</span>' +
      '<span class="mp-setval">' + esc(row.val) + '</span>' +
      '<span class="mp-setchev">' + MP_CHEV + '</span></button>').join('') + '</div>' +
    '<div class="mp-setnote">播放速度、睡眠定时、译文显示这些高频项，在播放页和阅读页可以直接改，不用进设置。</div>';

  const input = $('mtSetQ');
  if (input) {
    input.addEventListener('input', () => {
      const q = input.value.trim().toLowerCase();
      host.querySelectorAll('.mp-setrow').forEach(row => {
        row.hidden = !!q && !row.textContent.toLowerCase().includes(q);
      });
    });
  }
  host.onclick = event => {
    const row = event.target.closest('.mp-setrow');
    if (!row) return;
    if (row.dataset.route) {
      try { navigate(row.dataset.route); } catch (err) {}
      return;
    }
    const key = row.dataset.setpane;
    if (!key) return;
    try {
      lazyFn('17-mobile-nav', 'switchSettingsPane')(page, key);
      lazyFn('17-mobile-nav', 'setSettingsMode')(page, key);
      mtPanePluginHint(page, key);
      mtThemePaneWallRow(page);
      mtDecorateSettingSelects(page);
    } catch (err) {}
  };
  mtThemePaneWallRow(page);
  mtDecorateSettingSelects(page);
}

/* 设置分组里的所有「行内控件」：原型是「点行进二级详情」，不在行内摊 select / 输入框 /
   滑块 / 按钮组。这里保留原控件节点（所有既有保存逻辑与门禁都还认得它），只在手机端把它
   藏起来，行右端改画当前值 + 箭头；点行开抽屉，改完写回原控件并派发事件。 */
function mtSettingSelectValue(sel) {
  const opt = sel && sel.options && sel.options[sel.selectedIndex];
  return opt ? String(opt.textContent || '').trim() : '';
}
function mtSettingSide(row) {
  let side = row.querySelector(':scope > .mp-setside');
  if (!side) {
    side = document.createElement('span');
    side.className = 'mp-setside';
    side.innerHTML = '<span class="mp-setval"></span>' +
      '<span class="mp-setchev" aria-hidden="true">' + MP_CHEV + '</span>';
    row.appendChild(side);
  }
  return side;
}
function mtSettingSideText(row, text) {
  const side = mtSettingSide(row);
  const val = side.querySelector('.mp-setval');
  if (val) val.textContent = text;
  return side;
}
function mtSettingRowTitle(row) {
  return String(((row.querySelector(':scope > div > strong') || row.querySelector('strong') || {}).textContent || '设置')).trim();
}
function mtSettingRowDesc(row) {
  return String(((row.querySelector(':scope > div > p') || row.querySelector('p') || {}).textContent || '')).trim();
}
function mtSettingRangeText(row, input) {
  const out = row.querySelector(':scope > .smalltext');
  const text = out ? String(out.textContent || '').trim() : '';
  return text || String(input.value || '');
}
function mtDecorateSettingSelects(page) {
  if (!isMobile() || !page) return;
  page.querySelectorAll('.settings-pane .setting-row').forEach(row => {
    if (!row || row.hidden) return;
    if (row.querySelector(':scope > .switch')) return; /* 开关行仍就地拨，原型也是行尾开关 */
    const sel = row.querySelector(':scope > select');
    const ctl = row.querySelector(':scope > .study-model-ctl');
    const field = row.querySelector(':scope > input[type="text"], :scope > input[type="password"], :scope > input[type="number"]') ||
      (ctl && ctl.querySelector('input[type="text"], input[type="password"], input[type="number"]'));
    const range = row.querySelector(':scope > input[type="range"]');
    const btn = row.querySelector(':scope > button.btn');
    const actionGroup = Array.from(row.querySelectorAll(':scope > div'))
      .find(g => !g.querySelector('input, select') && g.querySelector('.btn'));
    const groupBtns = actionGroup ? Array.from(actionGroup.querySelectorAll('.btn')) : [];
    if (!sel && !field && !range && !btn && !groupBtns.length) return;
    row.classList.add('mt-set-link');
    if (sel) {
      mtSettingSideText(row, mtSettingSelectValue(sel));
      if (!sel.dataset.mtValBound) {
        sel.dataset.mtValBound = '1';
        sel.addEventListener('change', () => {
          mtSettingSideText(row, mtSettingSelectValue(sel));
        });
      }
      return;
    }
    if (field) {
      row.classList.add('mt-set-field');
      if (ctl) ctl.classList.add('mt-set-hidden');
      else field.classList.add('mt-set-hidden');
      const show = () => {
        const raw = String(field.value || '').trim();
        const ph = String(field.placeholder || '').trim();
        let text;
        if (field.type === 'password') text = raw ? '已保存' : (ph || '未设置');
        else {
          const source = raw || ph;
          if (/^https?:\/\//i.test(source)) {
            try { text = new URL(source).host || source; } catch (err) { text = source; }
          } else text = source || '未设置';
        }
        if (text.length > 22) text = text.slice(0, 20) + '…';
        mtSettingSideText(row, text);
      };
      show();
      if (!field.dataset.mtSideBound) {
        field.dataset.mtSideBound = '1';
        field.addEventListener('input', show);
        field.addEventListener('change', show);
      }
      return;
    }
    if (range) {
      row.classList.add('mt-set-range');
      range.classList.add('mt-set-hidden');
      const out = row.querySelector(':scope > .smalltext');
      if (out) out.classList.add('mt-set-hidden');
      const show = () => mtSettingSideText(row, mtSettingRangeText(row, range));
      show();
      if (!range.dataset.mtSideBound) {
        range.dataset.mtSideBound = '1';
        range.addEventListener('input', show);
        range.addEventListener('change', show);
      }
      return;
    }
    if (btn) {
      row.classList.add('mt-set-action');
      btn.classList.add('mt-set-hidden');
      mtSettingSideText(row, String(btn.textContent || '操作').trim());
      return;
    }
    if (groupBtns.length) {
      row.classList.add('mt-set-actions');
      actionGroup.classList.add('mt-set-hidden');
      mtSettingSideText(row, groupBtns.length + ' 项');
    }
  });
}
function mtSettingSelectSheet(row) {
  const sel = row && row.querySelector(':scope > select');
  if (!sel) return;
  const title = mtSettingRowTitle(row);
  const desc = mtSettingRowDesc(row);
  const current = sel.selectedIndex;
  const body = (desc ? '<p class="mt-sht-note">' + esc(desc) + '</p>' : '') +
    '<div class="mt-sht-list">' + Array.from(sel.options).map((opt, i) =>
      '<button type="button" class="mt-sht-row' + (i === current ? ' on' : '') +
      '" data-mt-set-opt="' + i + '">' +
      '<span class="mt-sht-grow"><span class="mt-sht-t">' + esc(opt.textContent || '') + '</span></span>' +
      (i === current ? '<span class="mt-sht-pick">' + MT_RD_CHECK + '</span>' : '') +
      '</button>').join('') + '</div>';
  const sheet = mtRdSheetHost(String(title).trim(), body, 'mt-sht-tight');
  sheet.addEventListener('click', event => {
    const btn = event.target.closest('[data-mt-set-opt]');
    if (!btn) return;
    const idx = Number(btn.dataset.mtSetOpt);
    if (!Number.isFinite(idx) || idx < 0 || idx >= sel.options.length) return;
    sel.selectedIndex = idx;
    try { sel.dispatchEvent(new Event('change', { bubbles: true })); } catch (err) {}
    mtDecorateSettingSelects($('page-settings'));
    mtRdSheetClose();
  });
}
/* 文本 / 数字字段：抽屉里给一个同样的输入框，保存时写回原控件。
   原控件不搬走，只藏起来——所有既有 change 监听、存储与门禁仍以它为真相源。 */
function mtSettingFieldSheet(row) {
  const ctl = row && row.querySelector(':scope > .study-model-ctl');
  const field = row && (row.querySelector(':scope > input[type="text"], :scope > input[type="password"], :scope > input[type="number"]') ||
    (ctl && ctl.querySelector('input[type="text"], input[type="password"], input[type="number"]')));
  if (!field) return;
  const act = ctl && ctl.querySelector('.btn');
  const title = mtSettingRowTitle(row);
  const desc = mtSettingRowDesc(row);
  const attrs = ['type="' + (field.type || 'text') + '"',
    'value="' + esc(field.value || '') + '"',
    field.placeholder ? 'placeholder="' + esc(field.placeholder) + '"' : '',
    field.min ? 'min="' + esc(field.min) + '"' : '',
    field.max ? 'max="' + esc(field.max) + '"' : '',
    field.step ? 'step="' + esc(field.step) + '"' : '',
    field.type === 'password' ? 'autocomplete="off"' : ''].filter(Boolean).join(' ');
  const body = (desc ? '<p class="mt-sht-note">' + esc(desc) + '</p>' : '') +
    '<div class="mt-sht-fieldbox"><input class="mt-sht-input" ' + attrs + '></div>' +
    (act ? '<div class="mt-sht-actions"><button type="button" class="mt-sht-btn ghost" data-mt-set-act>' +
      esc(String(act.textContent || '获取列表').trim()) + '</button></div>' : '') +
    '<div class="mt-sht-actions"><button type="button" class="mt-sht-btn ghost" data-mt-set-cancel>取消</button>' +
    '<button type="button" class="mt-sht-btn primary" data-mt-set-save>保存</button></div>';
  const sheet = mtRdSheetHost(String(title).trim(), body, 'mt-sht-tight');
  const copy = sheet.querySelector('.mt-sht-input');
  const push = () => {
    field.value = copy.value;
    try { field.dispatchEvent(new Event('input', { bubbles: true })); } catch (err) {}
  };
  const actBtn = sheet.querySelector('[data-mt-set-act]');
  if (actBtn && act && copy) actBtn.addEventListener('click', () => { push(); try { act.click(); } catch (err) {} });
  const save = sheet.querySelector('[data-mt-set-save]');
  if (save && copy) save.addEventListener('click', () => {
    push();
    try { field.dispatchEvent(new Event('change', { bubbles: true })); } catch (err) {}
    mtDecorateSettingSelects($('page-settings'));
    mtRdSheetClose();
  });
}
/* 滑块：抽屉里放同一档 range，拖动实时写回原滑块（阅读页预览也跟着变），
   底部只留「完成」，不再另存一次。 */
function mtSettingRangeSheet(row) {
  const range = row && row.querySelector(':scope > input[type="range"]');
  if (!range) return;
  const title = mtSettingRowTitle(row);
  const desc = mtSettingRowDesc(row);
  const body = (desc ? '<p class="mt-sht-note">' + esc(desc) + '</p>' : '') +
    '<div class="mt-sht-range-head"><span>拖动调整</span><b data-mt-range-out>' + esc(mtSettingRangeText(row, range)) + '</b></div>' +
    '<div class="mt-sht-rangebox"><input class="mt-sht-range" type="range" min="' + esc(range.min) +
      '" max="' + esc(range.max) + '" step="' + esc(range.step || '1') + '" value="' + esc(range.value) + '"></div>' +
    '<div class="mt-sht-range-ends"><span>' + esc(range.min) + '</span><span>' + esc(range.max) + '</span></div>' +
    '<div class="mt-sht-actions"><button type="button" class="mt-sht-btn primary" data-mt-set-done>完成</button></div>';
  const sheet = mtRdSheetHost(String(title).trim(), body, 'mt-sht-tight');
  const copy = sheet.querySelector('.mt-sht-range');
  const out = sheet.querySelector('[data-mt-range-out]');
  if (copy) copy.addEventListener('input', () => {
    range.value = copy.value;
    try { range.dispatchEvent(new Event('input', { bubbles: true })); } catch (err) {}
    if (out) out.textContent = mtSettingRangeText(row, range);
  });
  if (copy) copy.addEventListener('change', () => {
    try { range.dispatchEvent(new Event('change', { bubbles: true })); } catch (err) {}
    mtDecorateSettingSelects($('page-settings'));
  });
  const done = sheet.querySelector('[data-mt-set-done]');
  if (done) done.addEventListener('click', () => {
    mtDecorateSettingSelects($('page-settings'));
    mtRdSheetClose();
  });
}
/* 单个按钮 / 按钮组：抽屉里列出动作，点哪颗就转发到原控件（文件选择器等仍拿到用户手势），
   执行后收起抽屉。 */
function mtSettingActionSheet(row) {
  const btn = row && row.querySelector(':scope > button.btn');
  const actionGroup = row && Array.from(row.querySelectorAll(':scope > div'))
    .find(g => !g.querySelector('input, select') && g.querySelector('.btn'));
  const groupBtns = actionGroup ? Array.from(actionGroup.querySelectorAll('.btn')) : [];
  const items = btn ? [btn] : groupBtns;
  if (!items.length) return;
  const title = mtSettingRowTitle(row);
  const desc = mtSettingRowDesc(row);
  const body = (desc ? '<p class="mt-sht-note">' + esc(desc) + '</p>' : '') +
    '<div class="mt-sht-list">' + items.map((item, i) =>
      '<button type="button" class="mt-sht-row" data-mt-set-run="' + i + '">' +
      '<span class="mt-sht-grow"><span class="mt-sht-t">' + esc(String(item.textContent || '执行').trim()) + '</span></span>' +
      '<span class="mt-sht-chev">' + MP_CHEV + '</span></button>').join('') + '</div>';
  const sheet = mtRdSheetHost(String(title).trim(), body, 'mt-sht-tight');
  sheet.addEventListener('click', event => {
    const hit = event.target.closest('[data-mt-set-run]');
    if (!hit) return;
    const item = items[Number(hit.dataset.mtSetRun)];
    if (item) { try { item.click(); } catch (err) {} }
    mtRdSheetClose();
  });
}

/* 外观分组顶部的「封面墙镜头档位」：原型 app.js 把这行放在外观里，右边写「N 栏」，
   点开是六档抽屉（8/6/5/4/3/2 栏，每行右边给每格 pt）。本版原来只能在墙上双指缩放，
   设置页没有任何入口，档位也不落盘——重新进墙就退回 4 栏。 */
const MT_WALL_ZOOM_PTS = { 8: 49, 6: 65, 5: 78, 4: 98, 3: 130, 2: 195 };
function mtWallZoomCols() {
  try {
    const fn = lazyFn('23-cover-tint', 'wallColsOf');
    const n = Number(fn && fn());
    return MT_WALL_ZOOM_PTS[n] ? n : 4;
  } catch (err) { return 4; }
}
function mtWallZoomLabel(cols) {
  /* 原型这一行右侧写的是六个档位本身（「8 / 6 / 5 / 4 / 3 / 2 栏」），
     当前档在抽屉里打勾。这里用不带宽空格的短写，360pt 屏上才放得下 7 个字的名称。 */
  return [8, 6, 5, 4, 3, 2].join('/') + ' 栏';
}
function mtThemePaneWallRow(page) {
  if (!page) return;
  const pane = page.querySelector('#pane-theme');
  if (!pane) return;
  let row = pane.querySelector('[data-mt-wallzoom]');
  if (!ctOn()) { if (row) row.remove(); return; }
  if (row) {
    const val = row.querySelector('.mp-setval');
    if (val) val.textContent = mtWallZoomLabel(mtWallZoomCols());
    return;
  }
  row = document.createElement('div');
  row.className = 'mt-wallzoom mp-setlist';
  row.innerHTML = '<button type="button" class="mp-setrow" data-mt-wallzoom>' +
    '<span class="mp-icbox">' + mtIcon('i-grid') + '</span>' +
    '<span class="mp-setname">封面墙镜头档位</span>' +
    '<span class="mp-setval">' + esc(mtWallZoomLabel(mtWallZoomCols())) + '</span>' +
    '<span class="mp-setchev">' + MP_CHEV + '</span></button>';
  /* 这里主题是一整片卡片网格（原型是一行「主题」开抽屉），把档位行放在网格之后会被
     十几张卡压到第二屏，等于没有入口；所以贴在这片网格的最上面，读起来是「主题区第一行」。 */
  const grid = pane.querySelector('#themeGrid');
  if (grid && grid.parentNode === pane) pane.insertBefore(row, grid);
  else pane.prepend(row);
}
/* 六档抽屉：行是「N 栏 + 每格 pt」，当前档打勾；选完立即改墙并落盘。 */
function mtWallZoomSheet() {
  const cols = mtWallZoomCols();
  const order = [8, 6, 5, 4, 3, 2];
  const body = '<div class="mt-sht-list mt-wallcol-list">' + order.map(n =>
    '<button type="button" class="mt-sht-row' + (n === cols ? ' on' : '') + '" data-mt-wallcol="' + n + '">' +
      '<span class="mt-sht-grow"><span class="mt-sht-t">' + n + ' 栏</span></span>' +
      '<span class="mt-sht-v">' + MT_WALL_ZOOM_PTS[n] + 'pt / 格</span>' +
      (n === cols ? '<span class="mt-sht-pick">' + MT_RD_CHECK + '</span>' : '') +
    '</button>').join('') + '</div>';
  const sheet = mtRdSheetHost('封面墙镜头', body, 'mt-sht-tight');
  sheet.addEventListener('click', event => {
    const btn = event.target.closest('[data-mt-wallcol]');
    if (!btn) return;
    const n = Number(btn.dataset.mtWallcol);
    try {
      const fn = lazyFn('23-cover-tint', 'setWallCols');
      if (!fn || !fn(n)) { showToast('这个档位不可用', 1400); return; }
    } catch (err) { return; }
    mtRdSheetClose();
    mtThemePaneWallRow($('page-settings'));
  });
}

/* 字幕插件关着时，「文字稿与字幕 / AI 接口」这些分组里的开关改了不生效。
   桌面靠「静默改落到插件分组」提示，手机上那等于「点它却去了别处」——分组照常进，
   顶部挂一条说明 + 直达插件的出口（data-mt-pane 走 mtGotoSettingsPane）。 */
function mtPanePluginHint(page, key) {
  if (!page || !['reader', 'study', 'models'].includes(key)) return;
  const pane = page.querySelector('#pane-' + key);
  if (!pane) return;
  pane.querySelectorAll(':scope > .mt-pane-hint').forEach(el => el.remove());
  if (mtSubtitlesOn()) return;
  const hint = document.createElement('div');
  hint.className = 'mt-pane-hint';
  hint.innerHTML = '<span>这些设置要开启「文字稿」插件才会生效。</span>' +
    '<button type="button" class="mt-pane-hint-go" data-mt-pane="plugins">去开启插件</button>';
  pane.prepend(hint);
}

function paintMeCounts() {
  if (ctOn()) ensureMeBrowse();
  const progress = readAllProgress() || {};
  const listened = Object.keys(progress).length;
  putCount('meSubCount', app.subs.length);
  putCount('meListenedCount', listened);
  putCount('meQueueCount', app.queue.length);
  /* 「历史」数字必须和历史页同一个数据源：历史页列的是 progress（有播放位置的单集），
     原来这里读 app.played（听完标记集合），真实设备上会出现「我的 · 历史 0」而
     历史页里明明有 4 条 —— 用户点进去只会以为是丢了数据。 */
  putCount('meHistoryCount', listened);
  putCount('meFavCount', app.favorites.size);
  putCount('meNotesCount', app.notes.length);
  putCount('meInboxCount', app.inbox.length);
  putCount('meBookmarkCount', app.bookmarks.length);
  // 下载瓦片原来没人写值，角标永远是空的（原型「下载 2」）。
  putCount('meDownloadCount', offlineEntries().length);
  // 快捷瓦片上的角标只在有未读/有内容时出现（原型：0 不画圈）
  for (const id of ['meInboxCount', 'meQueueCount', 'meHistoryCount', 'meDownloadCount']) {
    const badge = $(id);
    if (!badge) continue;
    const value = Number(badge.textContent) || 0;
    badge.hidden = value <= 0;
    if (value > 99) badge.textContent = '99+';
  }
  paintMeMonth(progress);
}

/* ---------- 本月收听卡（原型 .me-card）：本月时长 + 7 日柱状 + 三项统计。真实数据，空则整卡隐藏。 ---------- */
function mtReadCount() {
  try {
    const readJSON = lazyFn('15-store', 'readJSON');
    const all = readJSON ? readJSON('myt-read', {}) : null;
    return all && typeof all === 'object' ? Object.keys(all).length : 0;
  } catch (err) { return 0; }
}
function paintMeMonth(progress) {
  const host = $('mtMeMonth');
  if (!host) return;
  const now = new Date();
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
  const records = Object.entries(progress || {}).map(([, rec]) => rec);
  const month = records.filter(rec => (Number(rec.at) || 0) >= monthStart);
  const total = month.reduce((sum, rec) => sum + Math.min(Number(rec.t) || 0, Number(rec.d) || Number(rec.t) || 0), 0);
  if (!month.length) { host.hidden = true; host.replaceChildren(); return; }
  const minutes = Math.round(total / 60);
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  const finished = month.filter(rec => rec.d && Number(rec.t) >= Number(rec.d) - 30).length;
  const dayKeys = new Set(month.map(rec => new Date(Number(rec.at) || 0).toDateString()));
  let streak = 0;
  const cursor = new Date();
  for (let i = 0; i < 60; i++) {
    if (!dayKeys.has(cursor.toDateString())) break;
    streak += 1;
    cursor.setDate(cursor.getDate() - 1);
  }
  const days = [];
  let maxDay = 1;
  for (let i = 6; i >= 0; i--) {
    const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - i);
    const next = new Date(d); next.setDate(next.getDate() + 1);
    const sec = month.filter(rec => Number(rec.at) >= d.getTime() && Number(rec.at) < next.getTime())
      .reduce((sum, rec) => sum + (Number(rec.t) || 0), 0);
    days.push({ sec, at: d.getTime(), today: i === 0 });
    maxDay = Math.max(maxDay, sec);
  }
  /* 柱色只认「这天有没有听」：原来 .on 是「是不是今天」，于是今天 0 秒也是一块红、
     真正听过的日子灰着；没听的那天交给 CSS 收成小圆点。
     每根柱带自己的星期字（原型 二/三/四/五/六/日/一），所以柱是列不是裸条。 */
  const barHTML = d => {
    const wd = String(WEEKDAY[new Date(d.at).getDay()] || '').replace('周', '');
    const cls = 'mm-bcol' + (d.sec ? ' on' : '') + (d.today ? ' today' : '');
    return '<div class="' + cls + '">' +
      '<i style="height:' + (d.sec ? Math.max(10, Math.round(d.sec / maxDay * 44)) : 4) + 'px"></i>' +
      '<small>' + wd + '</small></div>';
  };
  host.hidden = false;
  host.innerHTML =
    '<div class="mm-k">本月收听</div>' +
    '<div class="mm-big"><b>' + hours + '</b><small>小时</small><b>' + rest + '</b><small>分</small></div>' +
    '<div class="mm-bars">' + days.map(barHTML).join('') + '</div>' +
    '<div class="mm-stats">' +
      '<div><b>' + finished + '</b><span>听完的集</span></div>' +
      '<div><b>' + streak + '</b><span>连续天数</span></div>' +
      '<div><b>' + mtReadCount() + '</b><span>读过文字稿</span></div>' +
    '</div>';
}

/* 原型「我的」在四宫格和资料之间还有一组「浏览」：首页 / 播客库 / 发现。
   宿主骨架里没有这一组，主题包在 ctOn() 时按需插一条，别动基线壳。 */
function ensureMeBrowse() {
  const page = $('page-me');
  if (!page) return;
  let sec = page.querySelector('.ct-browse');
  if (!sec) {
    sec = document.createElement('div');
    sec.className = 'me-sec ct-browse';
    sec.innerHTML =
      '<h2>浏览</h2>' +
      '<button class="me-row" type="button" data-route="home"><svg viewBox="0 0 24 24" aria-hidden="true"><use href="#i-home"/></svg><span>首页</span><i aria-hidden="true">›</i></button>' +
      '<button class="me-row" type="button" data-route="library"><svg viewBox="0 0 24 24" aria-hidden="true"><use href="#i-library"/></svg><span>播客库</span><i aria-hidden="true">›</i></button>' +
      '<button class="me-row" type="button" data-route="discover"><svg viewBox="0 0 24 24" aria-hidden="true"><use href="#i-radio"/></svg><span>发现</span><i aria-hidden="true">›</i></button>';
    const firstSec = page.querySelector('.me-sec');
    page.insertBefore(sec, firstSec);
  }
}

/* 路由切完调用：定壳型、定返回键、顺手刷当前页的计数。 */
function syncMobileShell(page) {
  if (!isMobile()) return;
  /* 动效层先定方向：.page.active 刚切过、还没绘制，这里只改 <html data-mt-dir>，
     CSS 据此挑 push / pop / tab 的关键帧（见 22-mobile-motion）。 */
  mtRouteApplied(page);

  // 路由会用 className = '…' 整串重写 body，这里按标志位重新挂上，别只做删除。
  document.body.classList.toggle('reader-open', !!mtReaderOpen);
  const primary = PRIMARY.indexOf(page) > -1;
  document.documentElement.dataset.mtLayout = primary ? 'primary' : 'detail';
  hideTopAction(page);
  document.body.classList.toggle('mt-primary', primary);
  document.body.classList.toggle('mt-detail', !primary);
  const back = primary ? null : ensureBackButton();
  if (back) back.hidden = false;
  /* 节目页那颗分享圆钮只属于 podcast 一屏；别的路由一律收起，别让它跟着留到下一页。 */
  const shareBtn = $('mtShowShare');
  if (shareBtn && page !== 'podcast') shareBtn.hidden = true;
  const old = $('mtBack');
  if (old && primary) old.hidden = true;
  // 二级页顶栏显示的是「页面是什么」而不是节目名：原型 queue=队列、episode=单集。
  // 桌面路由给的标题和原型不一致（书签=收藏、下载=下载管理），这里统一按原型写。
  const DETAIL_TITLES = {
    episode: '单集', queue: '队列', history: '收听历史', inbox: '收件箱', favorites: '收藏',
    bookmarks: '书签', downloads: '下载', local: '本地文件', stats: '统计与回顾',
    search: '搜索', settings: '设置',
  };
  const crumb = $('crumbName');
  if (crumb && !primary) {
    if (DETAIL_TITLES[page]) crumb.textContent = DETAIL_TITLES[page];
  }
  const head = $('mtHomeHead');
  const headPages = ['home', 'library', 'radio', 'discover', 'me'];
  if (head) head.hidden = headPages.indexOf(page) === -1;
  if (headPages.indexOf(page) > -1) paintHomeHead(page);
  if (page === 'home') paintHomeMobile();
  if (page === 'library') paintLibraryMobile();
  if (page === 'radio') {
    paintRadioMobile();
    const radioHost = $('mtRadioBody');
    if (radioHost && !radioHost.dataset.mtBound) { radioHost.dataset.mtBound = '1'; bindRadioMobile(radioHost); }
  }
  if (page === 'discover') paintDiscoverMobile();
  if (page !== 'discover' && $('mtChartSheet')) mtChartSheetOpen(false);
  if (page === 'me') paintMeCounts();
  if (page === 'settings') paintSettingsListMobile();
  if (page !== 'podcast') ctPodcastBleedClear();
  if (page === 'podcast') paintPodcastMobile();
  if (page === 'episode') {
    requestAnimationFrame(() => paintEpisodeMobile());
    const epHost = $('mtEpisodeBody');
    if (epHost && !epHost.dataset.mtBound) { epHost.dataset.mtBound = '1'; bindEpisodeMobile(epHost); }
  }
  if (page === 'stats') paintStatsMobile();
  if (page === 'listening') {
    paintListeningMobile();
    const listenHost = $('mtListeningBody');
    if (listenHost && !listenHost.dataset.mtBound) { listenHost.dataset.mtBound = '1'; bindListeningMobile(listenHost); }
  }
  if (document.body.classList.contains('reader-open')) mtReaderPaint();
  if (page === 'favorites') {
    requestAnimationFrame(() => paintFavoritesMobile());
    const favList = $('favoriteList');
    if (favList && !favList.dataset.mtObs) {
      favList.dataset.mtObs = '1';
      new MutationObserver(() => paintFavoritesMobile()).observe(favList, { childList: true });
    }
    paintFavoritesMobile();
    const favHost = $('mtFavBody');
    if (favHost && !favHost.dataset.mtBound) { favHost.dataset.mtBound = '1'; bindFavoritesMobile(favHost); }
  }
  if (page === 'history') {
    requestAnimationFrame(() => paintHistoryMobile());
    const histList = $('historyList');
    if (histList && !histList.dataset.mtObs) {
      histList.dataset.mtObs = '1';
      new MutationObserver(() => paintHistoryMobile()).observe(histList, { childList: true });
    }
    paintHistoryMobile();
    const histHost = $('mtHistoryBody');
    if (histHost && !histHost.dataset.mtBound) { histHost.dataset.mtBound = '1'; bindHistoryMobile(histHost); }
  }
  if (page === 'inbox') {
    requestAnimationFrame(() => paintInboxMobile());
    const inboxList = $('inboxList');
    if (inboxList && !inboxList.dataset.mtObs) {
      inboxList.dataset.mtObs = '1';
      new MutationObserver(() => paintInboxMobile()).observe(inboxList, { childList: true });
    }
    paintInboxMobile();
    const inboxHost = $('mtInboxBody');
    if (inboxHost && !inboxHost.dataset.mtBound) { inboxHost.dataset.mtBound = '1'; bindInboxMobile(inboxHost); }
  }
  if (page !== 'search') document.body.classList.remove('mt-search-mode');
  if (page === 'search') {
    paintSearchMobile();
    const searchHost = $('mtSearchBody');
    if (searchHost && !searchHost.dataset.mtBound) { searchHost.dataset.mtBound = '1'; bindSearchMobile(searchHost); }
  }
  if (page === 'queue') {
    paintQueueMobile();
    mtQueueSwipeBind();
    const queueHost = $('mtQueueBody');
    if (queueHost && !queueHost.dataset.mtBound) { queueHost.dataset.mtBound = '1'; bindQueueMobile(queueHost); }
  }
  if (page === 'downloads') {
    paintDownloadsMobile();
    const dlList = $('downloadsGroups');
    if (dlList && !dlList.dataset.mtObs) {
      dlList.dataset.mtObs = '1';
      new MutationObserver(() => paintDownloadsMobile()).observe(dlList, { childList: true });
    }
  }
  if (page === 'local') {
    paintLocalMobile();
    const localList = $('localList');
    if (localList && !localList.dataset.mtObs) {
      localList.dataset.mtObs = '1';
      new MutationObserver(() => paintLocalMobile()).observe(localList, { childList: true });
    }
  }
  if (page === 'video') paintVideoMobile();
  if (page === 'notes') paintNotesMobile();
  if (page === 'bookmarks') {
    paintBookmarksMobile();
    const bmList = $('bookmarkList');
    if (bmList && !bmList.dataset.mtObs) {
      bmList.dataset.mtObs = '1';
      new MutationObserver(() => paintBookmarksMobile()).observe(bmList, { childList: true });
    }
  }
  if (page === 'player') {
    try { mtBindPlayerCover(); } catch (err) {}
    playSharedCover();
    paintPlayerAccent();
  } else {
    document.documentElement.style.removeProperty('--accent-runtime');
  }
  /* 封面染色：主题把整屏铺成「当前封面」。跟播放页的强调色分开算——
     强调色只在播放页生效，染色是全局的（首页 / 播客库 / 设置都要）。
     采样要等这一屏的封面布局完（img 还没尺寸时 screenCoverSrc 会跳过它），
     所以走一个 140ms 的合并定时器，而不是同步跑。 */
  scheduleCoverTone();
}

let toneTimer = 0;
function scheduleCoverTone() {
  clearTimeout(toneTimer);
  /* 320ms：路由转场约 300ms（进场 280 + 退场 200），采样落在转场之后，
     不跟动画抢帧（140ms 时采样会在转场中量出一帧空白）。 */
  toneTimer = setTimeout(() => {
    try { paintCoverTone(); } catch (err) {}
  }, 320);
}

function goBack() {
  const trail = Array.isArray(app.pageTrail) ? app.pageTrail : [];
  if (trail.length > 1) history.back();
  else navigate('home');
}

/* ---------- 播放页：封面取主色 ---------- */

/* 相对亮度（sRGB → 线性 → 0.2126R + 0.7152G + 0.0722B）。
   染色钳的是**这个值**，不是 HSL 的 l：同样 l=0.45，黄色的相对亮度是蓝紫的 5 倍，
   按 l 钳会把黄封面的那屏白字糊掉（cover-tint 原型第一版整页染成橄榄黄就是这个原因）。 */
function srgbLinear(v) {
  const c = v / 255;
  return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}
function relLum(r, g, b) {
  return 0.2126 * srgbLinear(r) + 0.7152 * srgbLinear(g) + 0.0722 * srgbLinear(b);
}
function rgbToHsl(r, g, b) {
  const R = r / 255, G = g / 255, B = b / 255;
  const max = Math.max(R, G, B), min = Math.min(R, G, B);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h;
  if (max === R) h = (G - B) / d + (G < B ? 6 : 0);
  else if (max === G) h = (B - R) / d + 2;
  else h = (R - G) / d + 4;
  return [h / 6, s, l];
}
function hslToRgb(h, s, l) {
  if (!s) { const v = l * 255; return [v, v, v]; }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const f = t => {
    let x = t;
    if (x < 0) x += 1;
    if (x > 1) x -= 1;
    if (x < 1 / 6) return p + (q - p) * 6 * x;
    if (x < 1 / 2) return q;
    if (x < 2 / 3) return p + (q - p) * (2 / 3 - x) * 6;
    return p;
  };
  return [f(h + 1 / 3) * 255, f(h) * 255, f(h - 1 / 3) * 255];
}
/* 固定色相与饱和度，二分 l 把相对亮度压到 target（亮度对 l 单调，22 次足够到 1/4096）。
   cover-tint 主题拿它当整屏染色底：纯 tint 上白字约 11:1，叠 6% 卡片、10% 玻璃、
   14% 选中白之后仍有 ≥5:1；原型第一版钳 0.11，叠层后只剩 3–4:1，审计里 394/812 不达标。 */
function clampLum(rgb, target) {
  const [h, s] = rgbToHsl(rgb[0], rgb[1], rgb[2]);
  let lo = 0, hi = 0.7;
  for (let i = 0; i < 22; i++) {
    const mid = (lo + hi) / 2;
    const c = hslToRgb(h, s, mid);
    if (relLum(c[0], c[1], c[2]) > target) hi = mid; else lo = mid;
  }
  return hslToRgb(h, s, lo);
}
const hexOf = rgb => '#' + rgb.map(v => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, '0')).join('');

// 封面采样：缩到 24×24，按「够饱和 + 中亮度」加权，取出现最多的那簇色相。
// 一次采样给两个值：accent（原色，播放页强调用）与 tint（钳过亮度的染色底，主题整屏用）。
// 跨域封面读不到像素（画布被污染、getImageData 抛 SecurityError）时两个都回 null，上层保持主题色，不许抛。
// 刻意不设 crossOrigin：CDN 封面不返 ACAO，设了会多一次必然失败的请求 + 两条控制台报错；
// 不设则走缓存里的同一张图，被污染也只是这里 catch 回落，结果一样。
function sampleCover(url) {
  return new Promise(resolve => {
    const none = { accent: null, tint: null };
    if (!url || !/^(http|https|data|blob|\/)/i.test(String(url))) { resolve(none); return; }
    const img = new Image();
    img.onerror = () => resolve(none);
    img.onload = () => {
      try {
        const n = 24;
        const canvas = document.createElement('canvas');
        canvas.width = n;
        canvas.height = n;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(img, 0, 0, n, n);
        const data = ctx.getImageData(0, 0, n, n).data;
        const buckets = new Map();
        for (let i = 0; i < data.length; i += 4) {
          if (data[i + 3] < 160) continue;
          const max = Math.max(data[i], data[i + 1], data[i + 2]);
          const min = Math.min(data[i], data[i + 1], data[i + 2]);
          const light = (max + min) / 2;
          if (light < 36 || light > 232) continue;      // 近黑/近白压掉
          if (max - min < 26) continue;                  // 灰阶压掉
          const key = (data[i] >> 4) + '-' + (data[i + 1] >> 4) + '-' + (data[i + 2] >> 4);
          const hit = buckets.get(key) || { n: 0, r: 0, g: 0, b: 0 };
          hit.n += 1; hit.r += data[i]; hit.g += data[i + 1]; hit.b += data[i + 2];
          buckets.set(key, hit);
        }
        let best = null;
        buckets.forEach(hit => { if (!best || hit.n > best.n) best = hit; });
        if (!best) { resolve(none); return; }
        const rgb = [best.r / best.n, best.g / best.n, best.b / best.n];
        resolve({ accent: hexOf(rgb), tint: hexOf(clampLum(rgb, 0.045)) });
      } catch (err) { resolve(none); }
    };
    img.src = url;
  });
}

// 只要原色（插件与探针用的是这个签名，别改）
function coverAccent(url) {
  return sampleCover(url).then(tone => tone.accent);
}

let accentSeq = 0;
async function paintPlayerAccent() {
  const root = document.documentElement;
  const seq = ++accentSeq;
  const src = ($('pillCover') && $('pillCover').getAttribute('src')) ||
    ($('miniCover') && ($('miniCover').getAttribute('src') || '')) || '';
  if (!src) { root.style.removeProperty('--accent-runtime'); return; }
  const tone = await sampleCover(src);
  if (seq !== accentSeq) return;      // 期间又换了一集，丢掉旧结果
  if (tone.accent) root.style.setProperty('--accent-runtime', tone.accent);
  else root.style.removeProperty('--accent-runtime');
}

/* 封面染色（cover-tint 主题读这个）：--cover-tint 是当前屏的主色，--cover-art 是
   当前封面本身（只作调试/门禁用，主题不再拿它糊整屏——原型整屏是节目主色，
   糊封面会把色相洗掉，见 themes/cover-tint.css 第 2 节与第 10 节）。
   主色优先用内置节目规格值；外站封面才采样，因为**跨域封面拿不到像素**——
   CDN 不返 ACAO，canvas 被污染、getImageData 抛 SecurityError（实测 simplecast 就是）。 */
let tintSeq = 0;
/* 当前屏的「锚点封面」：原型每屏都用这一屏的 hero 封面染色（首页是继续收听那张、
   播客库是墙中心那张、节目页是节目封面），不是「正在播的那张」。
   真机上取当前页里面积最大的封面图，没有就退回迷你播放条的封面。 */
function screenCoverSrc() {
  const page = document.querySelector('.page.active');
  if (page) {
    /* 只认「封面」这几个类：以前遍历当前页全部 <img> 再按面积排序，一屏 87 张图
       逐个 getBoundingClientRect()，转场里跑一次就是 17ms 长帧（门禁「每帧都有可见页面」红）。
       封面类的第一张就是这一屏的锚点，取到即走。 */
    const cover = page.querySelector('.mp-cell-art, .mp-art, .mp-hero-art, .mt-player-cover, #mtPlayerCover');
    if (cover) {
      const img = cover.tagName === 'IMG' ? cover : cover.querySelector('img');
      const src = img && (img.getAttribute('src') || '');
      if (src && !src.startsWith('data:image/svg')) return src;
    }
  }
  return ($('pillCover') && $('pillCover').getAttribute('src')) ||
    ($('miniCover') && ($('miniCover').getAttribute('src') || '')) || '';
}
/* 内置 14 个节目的染色：原型 `data.js` 的 `c1`（已是钳过亮度的深色）。
   跨域封面读不到像素时（CDN 不返 ACAO，真机 The Daily 实测 fallback 成 #0e1a22），
   只靠采样会整屏只剩近黑；这层映射让内置节目仍保持原型的花色。
   外站/本地节目没有映射，继续走采样或主题兜底。 */
const CT_BUILTIN_TINT = {
  'how-we-made-your-mother': '#1E3E59',
  'office-ladies': '#523621',
  'smartless': '#58340F',
  '99%-invisible': '#433D0B',
  'hidden-brain': '#24396F',
  'the-rest-is-history': '#682438',
  'speaking-of-psychology': '#423D0B',
  'programming-throwdown': '#0C460B',
  'the-psychology-of-your-20s': '#533522',
  'casefile-true-crime': '#243E58',
  'algorithms-data-structures-programs': '#6E1F28',
  'the-taproot-podcast': '#632931',
  'the-daily': '#0F3F5D',
  /* 封面是米白底 + 大面积青绿（sample 主簇 #10B0B0），钳暗后取深青。 */
  'the-aspiring-psychologist-podcast': '#0C4A4A',
};
/* 原型 data.js 里每个节目都写好了 c2（底部渐变终点）：它不是 c1 乘一个统一系数，
   而是成对设计的（hwmym 30→11 是 0.37，hidden 36→14 是 0.39，office 33→12 是 0.36；
   绿通道普遍在 0.45–0.50）。有规格值就用规格值，底部才和原型逐通道对齐；
   外站节目没有规格值时才退回 ctShade()。 */
const CT_BUILTIN_DEEP = {
  'how-we-made-your-mother': '#0B1F2E',
  'office-ladies': '#29190C',
  'smartless': '#2C1905',
  '99%-invisible': '#201D04',
  'hidden-brain': '#0E1B3C',
  'the-rest-is-history': '#370E19',
  'speaking-of-psychology': '#201E04',
  'programming-throwdown': '#042204',
  'the-psychology-of-your-20s': '#2B190D',
  'casefile-true-crime': '#0E1E2E',
  'algorithms-data-structures-programs': '#3B0B10',
  'the-taproot-podcast': '#351016',
  'the-daily': '#051F2E',
};
/* 编辑卡用的品牌色：原型编辑卡没有封面，底色是 `linear-gradient(155deg, c1, c2)`。
   内置节目的 c1 已在表里，c2 由 c1 提亮一档（原型 c2 就是这个关系）；外站节目按
   slug 取稳定色相，同一节目在墙上永远同一族颜色，不随采样漂移。 */
function ctRgb(hex) {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(hex || ''));
  if (!m) return null;
  return [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)];
}
function ctLift(hex, amount) {
  const rgb = ctRgb(hex);
  if (!rgb) return hex;
  const to = px => Math.max(0, Math.min(255, Math.round(px + (255 - px) * amount)));
  const out = rgb.map(to).map(v => v.toString(16).padStart(2, '0')).join('');
  return '#' + out.toUpperCase();
}
/* 原型 data.js 的 c2 与 c1 是同一族：c1 每个通道压到约 45%
   （hwmym #1E3E59 → #0B1F2E 实测 0.37/0.50/0.52，办公/喜剧几档在 0.45 上下）。
   主题的 `.main::before` 用它当底部渐变终点；不是黑色蒙层，否则底部蓝通道会被吃掉。 */
function ctShade(hex, k) {
  const rgb = ctRgb(hex);
  if (!rgb) return '';
  const to = px => Math.max(0, Math.min(255, Math.round(px * (k == null ? 0.45 : k))));
  return '#' + rgb.map(to).map(v => v.toString(16).padStart(2, '0')).join('').toUpperCase();
}
function ctCardTint(show) {
  const key = String((show && (show.slug || show.key || show.id)) || '');
  const curated = CT_BUILTIN_TINT[key];
  if (curated) return { c1: curated, c2: ctLift(curated, 0.26) };
  let hash = 0;
  for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) % 360;
  const hue = (hash + 210) % 360;
  return {
    c1: 'hsl(' + hue + ' 44% 22%)',
    c2: 'hsl(' + ((hue + 26) % 360) + ' 52% 38%)',
  };
}
function ctTintSlug() {
  const m = /^#\/(?:podcast|episode|player)\/([^/?#]+)/.exec(location.hash || '');
  if (m) return decodeURIComponent(m[1]);
  const hero = document.querySelector('.page.active .mp-hero');
  if (hero && hero.dataset.key) return decodeURIComponent(hero.dataset.key);
  if (document.getElementById('page-library') && document.getElementById('page-library').classList.contains('active')) {
    const cells = document.querySelector('#page-library .wall-cells');
    if (cells && cells.dataset.center) return cells.dataset.center;
  }
  if (state && state.show) {
    const key = state.show.slug || state.show.id;
    if (key) return String(key).split(':')[0];
  }
  return '';
}
function ctCuratedTint() {
  if (document.documentElement.dataset.themePack !== 'ct-pack-cover-tint') return '';
  return CT_BUILTIN_TINT[ctTintSlug()] || '';
}
function ctCuratedDeep() {
  if (document.documentElement.dataset.themePack !== 'ct-pack-cover-tint') return '';
  return CT_BUILTIN_DEEP[ctTintSlug()] || '';
}
async function paintCoverTone() {
  const root = document.documentElement;
  const seq = ++tintSeq;
  const src = screenCoverSrc();
  /* c1 与 c2 必须成对写：主题的整屏是 c1 平铺 + 底部渐变到 c2。
     只写 c1 会让 c2 落回半透明黑（底部发灰），只写 c2 会留下上一个节目的色。 */
  const setTint = (hex, deepHex) => {
    if (hex) root.style.setProperty('--cover-tint', hex);
    else root.style.removeProperty('--cover-tint');
    /* 没封面也不能让 c2 落回「半透明黑」：主题底部渐变终点如果是黑色，
       整页中下段会比原型暗一档（2026-12-12 浏览器实测 settings 底部少 15 个蓝通道）。
       c1 取主题解析后的 --ct-tint（没设 --cover-tint 时就是主题的默认主色）；
       主题没启用时 --ct-tint 为空，这时才把 --accent-runtime-deep 摘掉。 */
    const base = hex || getComputedStyle(root).getPropertyValue('--ct-tint').trim();
    const deep = deepHex || (base ? ctShade(base, 0.45) : '');
    if (deep) root.style.setProperty('--accent-runtime-deep', deep);
    else root.style.removeProperty('--accent-runtime-deep');
  };
  if (!src) {
    root.style.removeProperty('--cover-art');
    setTint(ctCuratedTint(), ctCuratedDeep());
    return;
  }
  root.style.setProperty('--cover-art', 'url(' + JSON.stringify(src) + ')');
  /* 内置节目直接用原型 c1：采样对海报（The Daily 的蓝黄渐变）会取到不同簇，
     同一集在不同 ROM 上还会闪色；规格源优先。 */
  const curated = ctCuratedTint();
  if (curated) { setTint(curated, ctCuratedDeep()); return; }
  const tone = await sampleCover(src);
  if (seq !== tintSeq) return;
  setTint(tone.tint);
}

/* 播放页顶栏加一张封面缩略：位置沿用 #readerTop，不新开一层。 */
function ensurePlayerCover() {
  const top = document.querySelector('#readerTop .reader-top-left');
  if (!top) return null;
  let img = $('mtPlayerCover');
  if (!img) {
    img = document.createElement('img');
    img.id = 'mtPlayerCover';
    img.className = 'mt-player-cover';
    img.alt = '';
    top.insertBefore(img, top.firstChild);
  }
  const src = ($('pillCover') && $('pillCover').getAttribute('src')) || '';
  if (src && img.getAttribute('src') !== src) img.src = src;
  img.hidden = !src;
  return img;
}

function openThemeSettings() {
  mtGotoSettingsPane('theme');
}

/* ---------- 离线条 ----------
   手机断网时页面看起来「有内容但点哪都不动」，先在最上面压一条 32dp 的说明，
   不挡住标题（用 body.mt-offline 给内容区让位）。 */
function ensureNetBar() {
  let bar = $('mtNetBar');
  if (bar) return bar;
  bar = document.createElement('div');
  bar.id = 'mtNetBar';
  bar.className = 'mt-netbar';
  bar.setAttribute('role', 'status');
  bar.innerHTML = '<span>当前没有网络，只能听已下载的内容</span>';
  document.body.appendChild(bar);
  return bar;
}

function syncNetBar(force) {
  if (!isMobile()) return;
  // 事件回调会把 Event 传进来，只有显式 true/false 才当强制值（验收要能模拟断网）。
  const off = typeof force === 'boolean' ? force : navigator.onLine === false;
  const bar = ensureNetBar();
  bar.hidden = !off;
  document.body.classList.toggle('mt-offline', off);
  window.__mtOffline = off;
}

/* ---------- 封面共享元素 ----------
   点单集 → 进播放页，封面从列表里那张图「长」到顶栏缩略的位置。
   只在同一屏内点进来的 0.9 秒内生效；深链直接进播放页没有源图，就不做。 */
let coverOrigin = null;

function markCoverOrigin(target) {
  const row = target && target.closest && target.closest('[data-play-episode]');
  if (!row) return;
  // 没有封面图（episodeCover 只画渐变 + 首字母）时，就用那块 .ep-art 的框。
  const art = row.querySelector('.ep-art') || row.querySelector('img');
  if (!art) return;
  const r = art.getBoundingClientRect();
  if (r.width < 8 || r.height < 8) return;
  coverOrigin = { left: r.left, top: r.top, width: r.width, height: r.height, at: Date.now() };
}

function reduceMotion() {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function playSharedCover() {
  const img = ensurePlayerCover();
  if (!img || img.hidden || !coverOrigin) return;
  const from = coverOrigin;
  coverOrigin = null;
  if (reduceMotion() || Date.now() - from.at > 900) return;
  if (typeof img.animate !== 'function') return;
  const to = img.getBoundingClientRect();
  if (!to.width || !to.height) return;
  const scale = from.width / to.width;
  img.animate([
    {
      transformOrigin: 'top left',
      transform: 'translate(' + (from.left - to.left) + 'px,' + (from.top - to.top) + 'px) scale(' + scale + ')',
      borderRadius: '12px',
    },
    { transformOrigin: 'top left', transform: 'none', borderRadius: '8px' },
  ], { duration: 420, easing: 'cubic-bezier(.2,.8,.2,1)' });
}

function bindOnce(el, key, handler) {
  if (!el || el.dataset[key]) return;
  el.dataset[key] = '1';
  el.addEventListener('click', handler);
}

/* 触屏端不画焦点环：安卓 WebView 与桌面浏览器的 :focus-visible 判定不一样——文本输入
   一获得焦点就命中、关闭浮层时脚本 .focus() 还原焦点也可能命中，于是手指点过的搜索框 /
   按钮外面会留一圈 2px 白描边（安卓应用没有这种「焦点框」）。这里只记录「最近一次输入
   是键盘导航」，CSS（player-mobile.css 第 54 节）据此才画环；指针 / 触摸一按下就摘掉。
   判据只认导航键，不认字符键：软键盘打字同样会发 keydown，拿它当键盘态会让「输入完
   关浮层」又闪回白框。 */
function mtBindFocusModality() {
  const root = document.documentElement;
  if (root.dataset.mtKbdBound) return;
  root.dataset.mtKbdBound = '1';
  const NAV_KEY = /^(Tab|Escape|Home|End|PageUp|PageDown|ArrowUp|ArrowDown|ArrowLeft|ArrowRight)$/;
  document.addEventListener('keydown', event => {
    if (NAV_KEY.test(event.key || '')) root.dataset.mtKbd = '1';
  }, true);
  const touchMode = () => { if (root.dataset.mtKbd) delete root.dataset.mtKbd; };
  document.addEventListener('pointerdown', touchMode, true);
  document.addEventListener('touchstart', touchMode, { capture: true, passive: true });
}

function initMobileShell() {
  mtBindSectionDelegates();
  if (!isMobile()) return;
  mtBindFocusModality();
  document.addEventListener('myt:settings-mode', event => {
    const key = event && event.detail ? event.detail.key : '';
    mtSettingsPaneChrome($('page-settings'), key);
  });
  ensureBackButton();
  bindOnce($('mtBack'), 'mtBound', goBack);
  bindOnce($('meThemeBtn'), 'mtBound', openThemeSettings);
  bindOnce($('meAllBtn'), 'mtBound', () => openMoreSheet());
  // 原型迷你条是「回退 15 秒 + 播放/暂停」两颗键，不带上一集/下一集。
  bindOnce($('miniBack15'), 'mtBound', () => { try { seekBy(-15); } catch (err) {} });

  // 二级页滚过一屏就补一条分隔线（桌面 topbar）。
  // 一级页的 `body.mt-scrolled` 不再挂：那一档会把共用大标题收成 0 高、只留一条
  // 没有标题的 52 条（`#mtHomeBarTitle` 在手机形态是 display:none），顶栏一 sticky
  // 就成了空底片。原型 `.hdr` 永远是「标题 + 副标题 + 圆钮」，这里照原型保留。
  const sc = document.querySelector('.shell-main');
  if (sc && !sc.dataset.mtBound) {
    sc.dataset.mtBound = '1';
    sc.addEventListener('scroll', () => {
      const stuck = sc.scrollTop > 4;
      document.querySelector('.topbar')?.classList.toggle('is-stuck', stuck);
    }, { passive: true });
  }

  paintHomeHead();
  syncNetBar();
  window.addEventListener('offline', syncNetBar);
  window.addEventListener('online', syncNetBar);
  // 阅读层不进路由（hash 仍是 #/player/<slug>/<ep>）：别的入口把 hash 改走之后，
  // 阅读层会一直盖在上面——深链、通知、脚本跳转都会撞上，看着像页面卡死。
  // 只要离开播放路由就收起阅读层。
  if (!window.__mtReaderHashGuard) {
    window.__mtReaderHashGuard = '1';
    window.addEventListener('hashchange', () => {
      if (!mtReaderOpen) return;
      if (String(location.hash || '').indexOf('#/player/') !== 0) mtSetReaderMode(false);
    });
  }
  // 浮层不能跟着路由走：播放页抽屉与阅读页抽屉都挂 body（为了不被 transform 的封面层
  // 当成包含块），换页时若不摘，会留在新页面上当一块假面板挡住内容。
  if (!window.__mtSheetRouteGuard) {
    window.__mtSheetRouteGuard = '1';
    window.addEventListener('hashchange', () => {
      const pcs = $('mtPcSheet');
      if (pcs) pcs.remove();
      const rd = document.querySelector('.mt-sht');
      if (rd) rd.remove();
      if (mtRdSheetEl) mtRdSheetEl = null;
      document.body.classList.remove('mt-sht-open');
    });
  }
  // 设置页的两级：离开设置路由就退回一级列表，下次进来不会停在上次那个分组里。
  if (!window.__mtSettingsModeGuard) {
    window.__mtSettingsModeGuard = '1';
    window.addEventListener('hashchange', () => {
      if (String(location.hash || '').indexOf('#/settings') === 0) return;
      const setMode = lazyFn('17-mobile-nav', 'setSettingsMode');
      const settingsPage = $('page-settings');
      if (setMode && settingsPage && settingsPage.dataset.mtPane) {
        try { setMode(settingsPage, ''); } catch (err) {}
      }
    });
  }
  // 状态变化（订阅/退订、收藏、加队列、删除本地文件…）之后 05 会派发 myt:state-change，
  // 手机这一套页面自己重画一次；不然按钮文案和计数会停在旧值。
  if (!window.__mtStateChangeGuard) {
    window.__mtStateChangeGuard = '1';
    document.addEventListener('myt:state-change', event => {
      const page = (event && event.detail && event.detail.page) ||
        (String(location.hash || '').replace(/^#\/?/, '').split('/')[0] || 'home');
      try { syncMobileShell(page); } catch (err) { console.error(err); }
    });
  }
  // 进播放页前先记住列表里那张封面在哪，进页后从那个位置长过来。
  document.addEventListener('pointerdown', event => markCoverOrigin(event.target), { capture: true, passive: true });
  document.addEventListener('click', event => markCoverOrigin(event.target), { capture: true });
  const page = String(location.hash || '').replace(/^#\/?/, '').split('/')[0] || 'home';
  try { syncMobileShell(page); } catch (err) { console.error(err); document.title = 'ERR:' + (err && err.message); }
  // 首页内容是按数据现算的：桌面那套渲染每次改完都会重写 .ledger-home，
  // 这里跟着它的变化重算一次（订阅、播放、加队列都会走到这条路）。
  const legacy = document.querySelector('#page-home .ledger-home');
  if (legacy && typeof MutationObserver === 'function' && !legacy.dataset.mtWatch) {
    legacy.dataset.mtWatch = '1';
    let queued = false;
    new MutationObserver(() => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => { queued = false; paintHomeMobile(); });
    }).observe(legacy, { childList: true, subtree: true, characterData: true });
  }
  // 「换一批」只渲染了按钮、没人接点击：点一次游标后移 5 个再重绘（到末尾自动绕回）。
  if (!window.__mtRecRefreshBound) {
    window.__mtRecRefreshBound = '1';
    document.addEventListener('click', event => {
      const btn = event.target && event.target.closest ? event.target.closest('.mp-refresh') : null;
      if (!btn) return;
      homeRecOffset += 5;
      const page = btn.closest('.page');
      try {
        if (page && page.id === 'page-podcast') paintPodcastMobile();
        else paintHomeMobile();
      } catch (err) { console.error(err); }
    });
  }
  // 顶栏右侧动作（.mt-topact）由这里统一分发：按钮挂在 .topbar 上，不在页面 host 里，
  // 页面自己的委托收不到。
  if (!window.__mtTopactBound) {
    window.__mtTopactBound = '1';
    document.addEventListener('click', event => {
      const btn = event.target.closest ? event.target.closest('.mt-topact') : null;
      if (!btn || btn.hidden) return;
      const which = btn.dataset.mtTopact;
      event.preventDefault();
      if (which === 'queue') {
        const legacy = $('queueClearBtn');
        if (legacy) legacy.click();
        else { app.queue = []; try { renderQueue(); } catch (err) {} }
        setTimeout(paintQueueMobile, 120);
        return;
      }
      if (which === 'inbox') {
        const legacy = $('inboxClearBtn');
        if (legacy) legacy.click();
        setTimeout(paintInboxMobile, 140);
        return;
      }
      if (which === 'history') {
        const legacy = $('historyClearBtn');
        if (legacy) legacy.click();
        setTimeout(paintHistoryMobile, 140);
        return;
      }
      if (which === 'downloads') {
        /* 桌面那颗刷新只是 `refreshOffline()`（异步读本机文件），没有任何反馈：
           手机上押下去如果列表没变，看起来就是死键。这里等读完再画，并报一下结果。 */
        const refresh = lazyFn('05-transport-transcript-nav', 'refreshOffline');
        Promise.resolve(refresh ? refresh() : null).catch(() => null).then(() => {
          try { paintDownloadsMobile(); } catch (err) { console.error(err); }
          let n = 0;
          try { n = (offlineEntries() || []).length; } catch (err) { n = 0; }
          showToast(n ? '已刷新 · 本机有 ' + n + ' 集下载' : '还没有下载到本机的单集。', 1800);
        });
        return;
      }
      if (which === 'local') {
        const legacy = $('localImportBtn');
        if (legacy) legacy.click();
        return;
      }
      if (which === 'notes') { mtNoteSheet(true); return; }
    });
    // 笔记页的 chip / 卡片 / 空态导入按钮 / 底部表单遮罩
    document.addEventListener('click', event => {
      const chip = event.target.closest ? event.target.closest('[data-mtchip="notes"]') : null;
      if (chip) { notesChip = chip.dataset.val; paintNotesMobile(); return; }
      if (event.target.closest('#mtLocalImport2') || event.target.closest('#mtLocalImport') ||
          event.target.closest('[data-mt-local-import]')) {
        mtImportAudioSheet();
        return;
      }
      /* 「批量转写」：原型那颗 chip。真能力在 05 层，跑起来后每 2 秒重画进度。 */
      if (event.target.closest('[data-local-batch]')) {
        const run = lazyFn('05-transport-transcript-nav', 'transcribeLocalBatch');
        if (typeof run === 'function') {
          Promise.resolve(run()).then(() => { setTimeout(() => paintLocalMobile(), 300); }).catch(() => {});
        }
        return;
      }
      if (event.target.closest('[data-del-local]')) setTimeout(() => paintLocalMobile(), 220);
      if (event.target.closest('#noteSave')) setTimeout(() => { mtNoteSheet(false); paintNotesMobile(); }, 60);
    });
  }
  // 单集页同节目页：07 写入后再补画。
  const epView = $('episodeView');
  if (epView && typeof MutationObserver === 'function' && !epView.dataset.mtWatch) {
    epView.dataset.mtWatch = '1';
    new MutationObserver(() => {
      if (!$('mtEpisodeBody')) paintEpisodeMobile();
    }).observe(epView, { childList: true });
  }
  // 节目页正文会在路由渲染时整块重写，重写后把我们的版本再补回去。
  const podView = $('podcastView');
  if (podView && typeof MutationObserver === 'function' && !podView.dataset.mtWatch) {
    podView.dataset.mtWatch = '1';
    new MutationObserver(() => {
      if (!$('mtPodcastBody')) paintPodcastMobile();
    }).observe(podView, { childList: true });
  }
  // 电台目录是异步拉回来的（20-radio 自己写 #radioGrid），这边跟着重画一次。
  const rgrid = $('radioGrid');
  if (rgrid && typeof MutationObserver === 'function' && !rgrid.dataset.mtWatch) {
    rgrid.dataset.mtWatch = '1';
    let queued = false;
    new MutationObserver(() => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => { queued = false; paintRadioMobile(); });
    }).observe(rgrid, { childList: true });
  }
  // 调试/验收钩子：检查脚本要能单独喂一张图验封面取色，不想为了它去伪造一整集播放状态。
  mtBindReader();
  window.__mtShell = { app, coverAccent, markCoverOrigin, mtSetReaderMode, paintHomeMobile, paintPlayerAccent, syncMobileShell, syncNetBar };
}

export { coverAccent, initMobileShell, mtSetReaderMode, paintHomeHead, paintHomeMobile, paintMeCounts, paintPlayerAccent, syncMobileShell, paintLibraryMobile, paintRadioMobile, mtPcAction, mtChartSheetOpen, mtUnread, mtShowMeta, mtShowCats, mpDur, radioHue, radioTagLine, ctCardTint, mtRecentSearches, mtClearRecentSearches, ctStationOpen, ctLiveOpen, mtCloseTopSheet };

registerLayer('21-mobile-shell', { coverAccent, initMobileShell, mtSetReaderMode, paintHomeHead, paintHomeMobile, paintMeCounts, paintPlayerAccent, syncMobileShell, paintLibraryMobile, paintRadioMobile, mtPcAction, mtChartSheetOpen, mtUnread, mtShowMeta, radioHue, radioTagLine, mtRecentSearches, mtClearRecentSearches, ctStationOpen, ctLiveOpen, mtCloseTopSheet });



// 手机端动效层：移植自 prototypes/android-redesign-2026/motion.{css,js}
//
// 原型每次 paint() 整体替换 #phone 的 innerHTML，元素被重建，CSS transition 不会跨状态触发，
// 所以动效靠「关键帧 + FLIP + 退场克隆层」。真机的页面是常驻 .page + 运行时填 host，
// 机制换成：
//   · 页面 push / pop：旧页 .anim-page-leave 加速退场（07 负责计时），新页挂进场关键帧，
//     方向由本模块按路由深度写在 <html data-mt-dir> 上，CSS 只按方向挑 animation-name；
//   · 逐项进场：给新页里前 8 个卡片 / 行写 --i，错峰 26ms（原型 .m-stagger）；
//   · 底栏：选中胶囊 200ms FLIP（原型 navpill，唯一保留的 tab 动效）；
//   · 播放器：整页滑入 420ms / 滑出 240ms + 药丸封面 ↔ 播放页封面 420ms FLIP（原型 cover:*）；
//   · 底栏 tab 切换**不播页面动画**：平级目的地没有方向感，只留胶囊滑动。
//
// 开关：?motion=0 或系统「减弱动效」命中 → html.m-off，
// CSS 把动画与过渡压到 1ms（保留状态变化，去掉位移与回弹）。
import { $, state } from './00-runtime.js';

const MQ = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;

/* 路由深度：只用来判断 push / pop / tab，和原型 DEPTH 一致 */
const DEPTH = {
  home: 0, library: 0, radio: 0, discover: 0, me: 0,
  search: 1, podcast: 1, station: 1, inbox: 1, queue: 1, history: 1,
  favorites: 1, bookmarks: 1, notes: 1, vocab: 1, downloads: 1,
  local: 1, stats: 1, listening: 1, modes: 1, settings: 1, plugin: 1,
  episode: 2, player: 2, reader: 2,
};

const EASE = {
  std: 'cubic-bezier(.2,0,0,1)',
  decel: 'cubic-bezier(.05,.7,.1,1)',
  accel: 'cubic-bezier(.3,0,.8,.15)',
};
const DUR = { page: 420, base: 240, pill: 200 };

let off = false;
let prevPage = '';
let dir = 'none';
let openingRect = null;
/* 打开播放器时脚下那一页的 hash（#/podcast/xxx、#/episode/... 或 #/home）。
   播放器是全屏覆盖层，不是「页面」：收起时应该回到它盖住的那一页，而不是盲退一格历史——
   实测「播客页 → 播放 → ⋯ 进单集 → 系统返回 → 收起」会退到首页（goBack 的 pageTrail 已空）。
   见 21 的 [data-mtpc-close] 处理。 */
let playerOrigin = '';
const stats = { flips: 0, layers: 0, enters: 0, staggers: 0, pops: 0 };
const lastKeys = [];

function mtIsMobile() {
  return document.documentElement.dataset.ui === 'mobile';
}

function syncOff() {
  document.documentElement.classList.toggle('m-off', !!off);
}

function motionOn() {
  return !off && mtIsMobile();
}

function rectOf(n) {
  const r = n.getBoundingClientRect();
  return { left: r.left, top: r.top, width: r.width, height: r.height };
}

function depthOf(page) {
  return DEPTH[page] != null ? DEPTH[page] : 0;
}

/* ---------- 页面：定方向 ----------
   applyRoute() 在挂 .anim-page-leave 之前调用（07），因为「旧页该不该退场」本身
   由方向决定：tab 切换是平级目的地，旧页不退、新页不进，只留底栏胶囊滑动。 */
export function mtRouteDirection(prevName, nextName) {
  if (!mtIsMobile()) return 'none';
  const prev = String(prevName || '');
  const next = String(nextName || '');
  let nextDir = 'none';
  if (prev && next && prev !== next) {
    const dp = depthOf(prev);
    const dn = depthOf(next);
    if (dp === 0 && dn === 0) nextDir = 'tab';
    else if (dn > dp) nextDir = 'push';
    else if (dn < dp) nextDir = 'pop';
    else nextDir = 'push';
  }
  dir = nextDir;
  const root = document.documentElement;
  if (nextDir === 'none') root.removeAttribute('data-mt-dir');
  else root.dataset.mtDir = nextDir;
  prevPage = next;
  return nextDir;
}

/* 进播放器时记住脚下那页（07 的 applyRoute 调，prevHash 是切换前的 hash）。
   只认「非播放器页 → 播放器」，因为从单集页按返回回到播放器不算重新打开。 */
export function mtNotePlayerOrigin(prevName, nextName, prevHash) {
  if (!mtIsMobile()) return;
  if (String(nextName || '') !== 'player') return;
  if (String(prevName || '') === 'player') return;
  if (!prevHash || !/^#\//.test(prevHash)) return;
  /* applyRoute 对同一跳会跑两次（退场动画那一支先 return，200ms 后再落 applyRouteNow），
     第二次的 prevHash 已经是 #/player/… 了，记下来就会变成「收起回播放器」自己。 */
  if (/^#\/player\//.test(prevHash)) return;
  playerOrigin = prevHash;
}

export function mtTakePlayerOrigin() {
  const v = playerOrigin;
  playerOrigin = '';
  return v;
}

/* 路由落地后（syncMobileShell 里）挂进场与逐项错峰；方向已由 mtRouteDirection 定好 */
export function mtRouteApplied(page) {
  if (!mtIsMobile()) return;
  if (dir === 'none') dir = mtRouteDirection(prevPage, String(page || '')) || dir;
  if (!motionOn() || dir === 'none') return;
  /* tab：页面内容直接换，不播进场、不逐项进场 */
  if (dir === 'tab') return;
  stats.enters += 1;
  /* 内容由 renderPage / paintXxxMobile 填，可能晚于 syncMobileShell 一两拍：
     找不到可错峰的节点就再等一拍（最多 5 拍），避免「类挂上了、DOM 又被换掉」。 */
  staggerSoon(0);
}

function pickStaggerItems() {
  const page = document.querySelector('.page.active');
  if (!page) return [];
  let items = [...page.querySelectorAll('.mp-lrow, .mp-row, .mp-pcell, .mp-cell, .mp-pgrid > *, .st-day, .mp-chap')];
  if (!items.length) items = [...page.children].filter(n => !n.classList.contains('page-head'));
  return items.slice(0, 8);
}

function staggerSoon(tries) {
  const items = pickStaggerItems();
  if (!items.length && tries < 5) { setTimeout(() => staggerSoon(tries + 1), 80); return; }
  if (!items.length || !motionOn()) return;
  stats.staggers += 1;
  items.forEach((n, i) => {
    n.style.setProperty('--i', i);
    n.classList.add('mt-item-in');
    const done = () => {
      n.classList.remove('mt-item-in');
      n.style.removeProperty('--i');
      n.removeEventListener('animationend', done);
    };
    n.addEventListener('animationend', done);
    setTimeout(done, 360 + i * 26 + 240);
  });
}

/* ---------- 底栏选中胶囊：200ms FLIP ----------
   真机底栏没有独立的胶囊节点：选中态是按钮里的图标胶囊（34 → 42 宽）。
   位移由 FLIP 补：拿上一个选中胶囊的矩形，让新胶囊从旧位置滑到位。 */
function initNavPill() {
  const nav = $('mobileNav');
  if (!nav) return;
  let last = null;
  const activeSpan = () => nav.querySelector('button.active > span:first-child');
  const sync = animate => {
    const now = activeSpan();
    if (!now) { last = null; return; }
    const r = rectOf(now);
    if (animate && last && motionOn()) {
      const dx = last.left - r.left;
      const dy = last.top - r.top;
      if ((Math.abs(dx) > 1 || Math.abs(dy) > 1) && now.animate) {
        now.animate([
          { transform: 'translate(' + dx + 'px,' + dy + 'px)' },
          { transform: 'none' },
        ], { duration: DUR.pill, easing: EASE.decel });
        stats.flips += 1;
        lastKeys.push('navpill');
      }
    }
    last = r;
  };
  sync(false);
  new MutationObserver(() => sync(true)).observe(nav, {
    subtree: true, childList: true, attributes: true, attributeFilter: ['class'],
  });
}

/* ---------- 播放器：药丸封面 → 大封面 ---------- */
export function mtMarkCoverSource(el) {
  const img = el || $('pillCover');
  if (!img) return;
  const r = rectOf(img);
  openingRect = r.width > 4 && r.height > 4 ? r : null;
}

function pillCoverRect() {
  const img = $('pillCover');
  if (img) {
    const r = rectOf(img);
    if (r.width > 4 && r.height > 4) return r;
  }
  /* 药丸本身（封面没设 src / 被隐藏时）也可以当起点 */
  const pill = $('dockPill');
  if (pill) {
    const r = rectOf(pill);
    if (r.width > 4 && r.height > 4) return r;
  }
  /* 药丸被 CSS 藏了（rect 全 0）：按右下角悬浮位给一个合理起点，动画照样成立 */
  if (typeof window !== 'undefined' && window.innerWidth) {
    const w = 44;
    return { left: window.innerWidth - 20 - w, top: window.innerHeight - 96, width: w, height: w };
  }
  return null;
}

function coverKey() {
  return 'cover:' + (state.current?.id || state.show?.slug || 'now');
}

export function mtCoverIn(art) {
  const why = (msg) => { try { window.__mtCoverWhy = msg; } catch (err) {} };
  if (!art) { openingRect = null; return why('no art'); }
  if (!motionOn()) { openingRect = null; return why('motion off'); }
  const last = rectOf(art);
  const first = openingRect || pillCoverRect();
  if (!first) return why('no source rect');
  if (!last.width || !last.height) {
    /* 封面内容由 mtPlayerSync 稍后才填进 artbox，第一帧量到 0 高：
       等一帧再量（最多 3 次），否则 FLIP 会被当成「元素不存在」静默跳过。
       这里的 openingRect 要留到量到真盒子才清，否则重试会退回药丸起点。 */
    const tries = (art.__mtFlipTries || 0) + 1;
    art.__mtFlipTries = tries;
    if (tries <= 3) requestAnimationFrame(() => mtCoverIn(art));
    else openingRect = null;
    return why('art has no box ' + last.width + 'x' + last.height + ' try=' + tries);
  }
  openingRect = null;
  art.__mtFlipTries = 0;
  if (!art.animate) return why('no animate api');
  const dx = first.left - last.left;
  const dy = first.top - last.top;
  const sx = first.width / last.width;
  const sy = first.height / last.height;
  if (Math.abs(dx) < 8 && Math.abs(dy) < 8 && Math.abs(sx - 1) < .05) return why('too small dx=' + dx + ' sx=' + sx);
  art.animate([
    { transform: 'translate(' + dx + 'px,' + dy + 'px) scale(' + sx + ',' + sy + ')', transformOrigin: 'top left' },
    { transform: 'none', transformOrigin: 'top left' },
  ], { duration: DUR.page, easing: EASE.std });
  stats.flips += 1;
  lastKeys.push(coverKey());
  why('played dx=' + Math.round(dx) + ' dy=' + Math.round(dy) + ' scale=' + sx.toFixed(2));
}

export function mtCoverOut(art) {
  if (!art || !motionOn()) return;
  const from = rectOf(art);
  const to = pillCoverRect();
  if (!to || !from.width || !art.animate) return;
  const dx = to.left - from.left;
  const dy = to.top - from.top;
  const sx = to.width / from.width;
  const sy = to.height / from.height;
  if (Math.abs(dx) < 8 && Math.abs(dy) < 8 && Math.abs(sx - 1) < .05) return;
  art.animate([
    { transform: 'none', transformOrigin: 'top left' },
    { transform: 'translate(' + dx + 'px,' + dy + 'px) scale(' + sx + ',' + sy + ')', transformOrigin: 'top left' },
  ], { duration: DUR.page, easing: EASE.std });
  stats.flips += 1;
  lastKeys.push(coverKey());
}

/* ---------- 初始化 ---------- */
export function initMobileMotion() {
  if (!mtIsMobile()) return;
  const qs = new URLSearchParams(location.search);
  off = !!(MQ && MQ.matches) || qs.get('motion') === '0';
  syncOff();
  if (MQ && MQ.addEventListener) {
    MQ.addEventListener('change', () => {
      off = MQ.matches;
      syncOff();
    });
  }
  initNavPill();
  /* 药丸在 body.player-open 之后会被 CSS 藏掉，矩形必须在按下的那一刻量。
     海报墙 hero 的封面同理：点 hero（或里面播放键）就用那张 84 封面当 FLIP 起点，
     别去用药丸的右下角——那块封面根本不在屏幕画面上。键盘 Enter 触发的 click
     没有 pointerdown，所以两条都挂。 */
  const markSourceAt = target => {
    if (!target || !target.closest) return;
    if (target.closest('#dockPill')) { mtMarkCoverSource(); return; }
    const hero = target.closest('.mp-pt-hero');
    if (hero) mtMarkCoverSource(hero.querySelector('.mp-pt-hero-art') || hero);
  };
  document.addEventListener('pointerdown', event => markSourceAt(event.target), true);
  document.addEventListener('click', event => markSourceAt(event.target), true);
  window.MYT_MOTION = {
    stats: () => Object.assign({}, stats),
    lastKeys: () => lastKeys.slice(),
    get off() { return off; },
    setOff(v) { off = !!v; syncOff(); },
    dir: () => dir,
    reset() { prevPage = ''; for (const k in stats) stats[k] = 0; lastKeys.length = 0; },
  };
}

export function setMobileMotionOff(v) {
  off = !!v;
  syncOff();
}

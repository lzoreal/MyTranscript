// 19-motion-physics.js —— 物理动效内核：弹簧、甩动判据、错峰入场。
//
// 11-motion 负责「有外形、时长固定」的过渡（enter / leave / flip：CSS 过渡 + 定时器兜底）。
// 这一层补它做不到的三件事，且不改 11 的任何签名：
//   1. 中途改目标要能续上（拖到一半松手、面板被再次拉起，不该从 0 重放）；
//   2. 松手要带上手指速度（只按距离阈值，判不出「轻轻一甩」和「慢慢拖到底」）；
//   3. 列表要能错峰（现在整屏同时出现）。
// 纯计算 + 一个 rAF 驱动：import 时不碰 DOM，node 里可以直接单测。

import { registerLayer } from './00-layers.js';
import { motionFlip, motionKeyOf, motionReduced } from './11-motion.js';

// 预设名字对齐 tokens：settle ≈ --motion-slow，press ≈ --motion-instant。
export const SPRING = {
  settle: { stiffness: 210, damping: 24, mass: 1 },
  sheet: { stiffness: 200, damping: 22, mass: 0.9 },
  press: { stiffness: 380, damping: 30, mass: 1 },
};

const SUB_STEP = 1 / 240; // 固定小步长：rAF 抖一下轨迹也不会发散
const MAX_DT = 0.04; // 掉帧超过 40ms 按 40ms 算，免得一步跨过终点
const REST_X = 0.5; // px
const REST_V = 6; // px/s

/* ---------- 积分 ---------- */

// 半隐式欧拉：先更新速度再更新位置，低阻尼下也不会炸。
export function springStep(state, target, dtSeconds, config = SPRING.settle) {
  const k = config.stiffness;
  const c = config.damping;
  const m = config.mass || 1;
  const dt = Math.min(Math.max(dtSeconds, 0), MAX_DT);
  const steps = Math.max(1, Math.ceil(dt / SUB_STEP));
  const h = dt / steps;
  let { x, v } = state;
  for (let i = 0; i < steps; i += 1) {
    const a = (-k * (x - target) - c * v) / m;
    v += a * h;
    x += v * h;
  }
  const rest = Math.abs(x - target) < REST_X && Math.abs(v) < REST_V;
  return { x: rest ? target : x, v: rest ? 0 : v, rest };
}

/* ---------- 弹簧游标 ---------- */

// driver 可注入（{ now, raf, cancel }），测试里换成假时钟就能确定性地跑。
export function createSpring(options = {}) {
  const config = options.config || SPRING.settle;
  const pos = { x: Number(options.from) || 0, v: Number(options.velocity) || 0 };
  const driver = options.driver || {};
  const clock = driver.now || (() => performance.now());
  const schedule = driver.raf || (fn => requestAnimationFrame(fn));
  const unschedule = driver.cancel || (id => cancelAnimationFrame(id));

  let target = Number(options.to) || 0;
  let stopped = false;
  let frame = null;
  let last = null;
  let settle;
  const done = new Promise(resolve => { settle = resolve; });

  const finish = () => {
    if (stopped) return;
    stopped = true;
    if (frame != null) unschedule(frame);
    frame = null;
    if (typeof options.onDone === 'function') options.onDone(pos.x, pos.v);
    settle();
  };

  const tick = time => {
    if (stopped) return;
    const now = typeof time === 'number' ? time : clock();
    const dt = last == null ? SUB_STEP : (now - last) / 1000;
    last = now;
    const next = springStep(pos, target, dt, config);
    pos.x = next.x;
    pos.v = next.v;
    if (typeof options.onUpdate === 'function') options.onUpdate(pos.x, pos.v);
    if (next.rest) { finish(); return; }
    frame = schedule(tick);
  };

  frame = schedule(tick);

  return {
    done,
    value: () => pos.x,
    velocity: () => pos.v,
    // 中途改目标：位置和速度都沿用当前值，所以是「续上」而不是「重放」。
    setTarget(nextTarget, opts = {}) {
      target = Number(nextTarget) || 0;
      if (typeof opts.velocity === 'number') pos.v = opts.velocity;
      return this;
    },
    stop() {
      if (stopped) return;
      stopped = true;
      if (frame != null) unschedule(frame);
      frame = null;
      settle();
    },
  };
}

/* ---------- 手势速度 ---------- */

// samples: [{ y, t }]，t 为毫秒时间戳。只取最近 windowMs，避免把慢拖的开头算成速度。
export function fingerVelocity(samples, windowMs = 120) {
  if (!Array.isArray(samples) || samples.length < 2) return 0;
  const last = samples[samples.length - 1];
  let first = samples[samples.length - 1];
  for (let i = samples.length - 1; i >= 0; i -= 1) {
    first = samples[i];
    if (last.t - samples[i].t >= windowMs) break;
  }
  const dt = last.t - first.t;
  if (dt <= 0) return 0;
  return (last.y - first.y) / dt; // px/ms，正 = 往下（关闭方向）
}

// 距离到了就关；距离不够但甩得够快也关。往上滑（velocity < 0）永不关。
export function dragClosesSheet(options = {}) {
  const distance = Number(options.distance) || 0;
  const velocity = Number(options.velocity) || 0;
  const distanceLimit = options.distanceLimit == null ? 90 : options.distanceLimit;
  const velocityLimit = options.velocityLimit == null ? 0.55 : options.velocityLimit;
  if (distance <= 0) return false;
  if (distance >= distanceLimit) return true;
  return velocity > 0 && velocity >= velocityLimit;
}

/* ---------- DOM 适配 ---------- */

const SPRING_KEY = '__motionSpring';

function translateOf(axis, px) {
  return axis === 'x' ? px + 'px 0' : '0 ' + px + 'px';
}

export function motionSpringStop(el) {
  if (!el) return;
  const running = el[SPRING_KEY];
  if (running) { running.stop(); el[SPRING_KEY] = null; }
}

// 用 CSS 的独立属性 translate 承载位移：样式表里过渡的是 transform，两套属性互不覆盖，
// 所以拖拽期间既不用压制过渡，也不会和 11-motion 的 FLIP 抢同一个值。
export function motionTranslateSpring(el, options = {}) {
  if (!el || !el.style) return Promise.resolve();
  const axis = options.axis === 'x' ? 'x' : 'y';
  const config = options.config || SPRING.sheet;
  const from = Number(options.from) || 0;
  const to = Number(options.to) || 0;
  const velocity = Number(options.velocity) || 0;
  const driver = options.driver || null;

  motionSpringStop(el);

  // 没有驱动（node、或渲染环境还没有 rAF）时直接落到终态，不能把界面卡在半路。
  if (motionReduced() || (!driver && typeof requestAnimationFrame !== 'function')) {
    el.style.translate = to ? translateOf(axis, to) : '';
    return Promise.resolve();
  }

  el.style.translate = translateOf(axis, from);
  const spring = createSpring({
    from,
    to,
    velocity,
    config,
    driver,
    onUpdate: x => { el.style.translate = translateOf(axis, x); },
  });
  el[SPRING_KEY] = spring;
  return spring.done.then(() => {
    if (el[SPRING_KEY] === spring) el[SPRING_KEY] = null;
    el.style.translate = to ? translateOf(axis, to) : '';
  });
}

/* ---------- 时长 ---------- */

// CSS 里写 240ms / .24s / 0.24s 都认；认不出来就退回调用方给的兜底，不能把定时器定成 NaN。
export function parseDurationMs(raw, fallback = 240) {
  const text = String(raw == null ? '' : raw).trim();
  const num = parseFloat(text);
  if (!Number.isFinite(num) || num < 0) return fallback;
  if (text.endsWith('ms')) return num;
  if (text.endsWith('s')) return num * 1000;
  return fallback;
}

// 从样式表读一个时长 token：拿不到环境（node / 无 getComputedStyle）就退回兜底。
export function cssDurationMs(name, fallback = 240, el) {
  let probe = el;
  if (!probe && typeof document !== 'undefined') probe = document.documentElement;
  if (!probe || typeof getComputedStyle !== 'function') return fallback;
  try {
    return parseDurationMs(getComputedStyle(probe).getPropertyValue(name), fallback);
  } catch (err) {
    return fallback;
  }
}

/* ---------- 错峰入场 ---------- */

// 列表入场：位移仍由 11 的 FLIP 接管（已有的行从旧位置滑到新位置），
// 这一层只给「这一次新出现的行」错峰播一条 CSS 动画。两条动画各占一个属性：
// FLIP 写 translate，入场写 opacity + scale（独立属性），所以互不覆盖。
//
// 只认得出稳定钥匙（motionKeyOf）的行才错峰：没有钥匙的列表每次重渲染都是全新节点，
// 逐个播动画会变成整屏闪，宁可不做。
export function motionFlipEnter(container, selector, mutate, options = {}) {
  const known = new Set();
  if (container) {
    for (const el of container.querySelectorAll(selector)) {
      const key = motionKeyOf(el);
      if (key) known.add(key);
    }
  }
  const flip = motionFlip(container, selector, mutate, options);
  if (!container || motionReduced()) return flip;
  const gap = Number(options.enterGap) || 28;
  const limit = Math.max(1, Number(options.enterLimit) || 12);
  let index = 0;
  for (const el of container.querySelectorAll(selector)) {
    const key = motionKeyOf(el);
    if (!key || known.has(key)) continue;
    const delay = Math.min(index, limit - 1) * gap;
    index += 1;
    el.classList.remove('list-in');
    el.style.setProperty('--in-delay', delay + 'ms');
    void el.offsetWidth;
    el.classList.add('list-in');
    el.addEventListener('animationend', () => {
      el.classList.remove('list-in');
      el.style.removeProperty('--in-delay');
    }, { once: true });
  }
  return flip;
}

registerLayer('19-motion-physics', {
  SPRING, springStep, createSpring, fingerVelocity, dragClosesSheet,
  motionTranslateSpring, motionSpringStop, motionFlipEnter,
  parseDurationMs, cssDurationMs,
});

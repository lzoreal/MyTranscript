import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).parents[1]
PARTS = ROOT / "src" / "player-js"
SHARD = PARTS / "19-motion-physics.js"

PROBE = r"""
import { springStep, createSpring, fingerVelocity, dragClosesSheet, motionSpringStop, motionTranslateSpring, motionFlipEnter, parseDurationMs, SPRING } from __MODULE__;

const fail = msg => { console.error('FAIL: ' + msg); process.exit(1); };

// 1) 积分收敛：默认 settle 预设应在 1s 内停在目标上
let state = { x: 0, v: 0 };
let steps = 0;
while (steps < 2400) {
  const next = springStep(state, 100, 1 / 60, SPRING.settle);
  state = { x: next.x, v: next.v };
  steps += 1;
  if (next.rest) break;
}
if (Math.abs(state.x - 100) > 0.5) fail('弹簧没有停在目标：' + state.x);
if (steps * (1000 / 60) > 1000) fail('收敛太慢：' + (steps * 16.6) + 'ms');

// 2) 过冲不超 5%：M3 的手感是轻微有余韵，不是弹跳
let peak = 0;
state = { x: 0, v: 0 };
for (let i = 0; i < 2400; i += 1) {
  const next = springStep(state, 100, 1 / 60, SPRING.settle);
  state = { x: next.x, v: next.v };
  peak = Math.max(peak, next.x);
  if (next.rest) break;
}
if (peak > 105) fail('过冲过大：' + peak);
if (peak < 100) fail('没有过冲，阻尼比配错了：' + peak);

// 3) 中途改目标：位置连续、不回零重放
let clock = 0;
const frames = [];
const driver = {
  now: () => clock,
  raf: fn => { frames.push(fn); return frames.length; },
  cancel: () => {},
};
const spring = createSpring({ from: 0, to: 100, driver });
const run = ms => {
  for (let t = 0; t < ms; t += 16) {
    clock += 16;
    const fn = frames.pop();
    if (fn) fn(clock);
  }
};
run(80);
const mid = spring.value();
if (!(mid > 1 && mid < 100)) fail('中途位置不在区间内：' + mid);
const before = spring.value();
spring.setTarget(0);
run(16);
const after = spring.value();
if (Math.abs(after - before) > 20) fail('改目标时位置跳变：' + before + ' -> ' + after);
run(1200);
if (Math.abs(spring.value()) > 0.5) fail('改目标后没停在新的目标上：' + spring.value());

// 4) 手指速度：只取最近窗口，慢拖不算甩
const fast = [{ y: 0, t: 0 }, { y: 8, t: 8 }, { y: 16, t: 16 }, { y: 24, t: 24 }];
if (Math.abs(fingerVelocity(fast) - 1) > 0.05) fail('快甩速度估错：' + fingerVelocity(fast));
const slow = [{ y: 0, t: 0 }, { y: 4, t: 200 }, { y: 8, t: 400 }];
if (Math.abs(fingerVelocity(slow) - 0.02) > 0.005) fail('慢拖速度估错：' + fingerVelocity(slow));
if (fingerVelocity([{ y: 0, t: 0 }]) !== 0) fail('单点样本应为 0');

// 5) 关闭判据
const cases = [
  [{ distance: 120, velocity: 0 }, true, '拖到底应关闭'],
  [{ distance: 40, velocity: 0.8 }, true, '距离不够但甩得快应关闭'],
  [{ distance: 40, velocity: 0.1 }, false, '距离和速度都不够应回弹'],
  [{ distance: 0, velocity: 1.2 }, false, '没拖动不应关闭'],
  [{ distance: 40, velocity: -0.9 }, false, '往上滑不应关闭'],
];
for (const [input, want, label] of cases) {
  const got = dragClosesSheet(input);
  if (got !== want) fail(label + '：期望 ' + want + '，实际 ' + got);
}

// 6) DOM 适配：位移落在独立 translate 上，收尾把属性清干净
const el = { style: {} };
const domFrames = [];
const domDriver = {
  now: () => clock,
  raf: fn => { domFrames.push(fn); return domFrames.length; },
  cancel: () => {},
};
const settled = motionTranslateSpring(el, { from: 120, to: 0, driver: domDriver });
if (el.style.translate !== '0 120px') fail('起手没落在起始位移上：' + el.style.translate);
const pump = ms => {
  for (let t = 0; t < ms; t += 16) {
    clock += 16;
    const fn = domFrames.pop();
    if (fn) fn(clock);
  }
};
pump(16);
if (!/^0 [-0-9.]+px$/.test(el.style.translate)) fail('动画中途的 translate 形态不对：' + el.style.translate);
pump(1200);
await settled;
if (el.style.translate !== '') fail('收尾没清掉 translate，下次打开会带残影：' + el.style.translate);
if (el.__motionSpring) fail('收尾没解绑弹簧游标');

// 7) 打断：拖拽中再抓一次，弹簧要能被停掉
motionTranslateSpring(el, { from: 40, to: 0, driver: domDriver });
motionSpringStop(el);
if (el.__motionSpring) fail('motionSpringStop 没解绑游标');

// 8) 时长解析：CSS 里 240ms / .24s / 0.24s 都要认，认不出退回兜底
const durations = [['240ms', 240], ['300ms', 300], ['.24s', 240], ['0.3s', 300],
  ['bogus', 240], [null, 240], ['-5ms', 240]];
for (const [raw, want] of durations) {
  const got = parseDurationMs(raw, 240);
  if (Math.abs(got - want) > 0.001) fail('时长解析错：' + raw + ' -> ' + got);
}

// 9) 列表入场：没有容器时也必须把 mutate 跑掉，不能因为动效把页面渲染吞了
let mutated = false;
await motionFlipEnter(null, '.ep-row', () => { mutated = true; });
if (!mutated) fail('motionFlipEnter 没执行 mutate');

console.log('OK');
"""


class MotionPhysicsOwnershipTests(unittest.TestCase):
    """物理内核只住在 19；导航层只消费，不自己算弹簧。"""

    def setUp(self):
        self.shard = SHARD.read_text(encoding="utf-8")
        self.entry = (PARTS / "player.js").read_text(encoding="utf-8")
        self.nav = (PARTS / "17-mobile-nav.js").read_text(encoding="utf-8")

    def test_shard_is_real_and_registered(self):
        self.assertTrue(SHARD.is_file(), "缺少 19-motion-physics.js")
        self.assertIn("registerLayer('19-motion-physics'", self.shard)
        self.assertIn("import './19-motion-physics.js';", self.entry,
                      "入口必须把新分片挂进模块图，否则站点产物里它是死代码")

    def test_nav_consumes_the_kernel(self):
        self.assertIn("from './19-motion-physics.js'", self.nav)
        for name in ("dragClosesSheet", "fingerVelocity", "motionSpringStop", "motionTranslateSpring"):
            self.assertIn(name, self.nav, f"17 应通过 {name} 处理 sheet 拖拽")

    def test_spring_math_has_one_owner(self):
        for word in ("stiffness", "damping"):
            self.assertNotIn(word, self.nav, "弹簧参数不该在导航层里出现第二份")
            self.assertIn(word, self.shard)

    def test_drag_uses_independent_translate(self):
        self.assertIn("panel.style.translate", self.nav,
                      "拖拽位移走独立 translate，才不会和样式表里的 transform 过渡互掐")
        self.assertNotIn("panel.style.transform = 'translateY('", self.nav,
                         "拖拽期间不要再写 transform")


class ListEntryTests(unittest.TestCase):
    """剧集列表入场：所有 `.ep-row` 列表都换成错峰进，样式与调用点对得上。"""

    def setUp(self):
        self.routes = (PARTS / "07-routes-pages.js").read_text(encoding="utf-8")
        self.nav = (PARTS / "17-mobile-nav.js").read_text(encoding="utf-8")
        self.css = (ROOT / "site" / "player.css").read_text(encoding="utf-8")

    def test_every_episode_list_staggers(self):
        self.assertEqual(self.routes.count("motionFlipEnter("), 7,
                         "7 个 .ep-row 列表（搜索/本地/收件箱/收藏/队列/历史/书签）都要接入场")
        self.assertIn("from './19-motion-physics.js'", self.routes)

    def test_entry_animation_is_self_finishing(self):
        self.assertIn(".list-in{", self.css)
        self.assertIn("@keyframes listIn{", self.css)
        self.assertIn("animation:listIn", self.css)
        self.assertIn("prefers-reduced-motion:reduce){.list-in{animation:none}}", self.css,
                      "降级环境下入场动画必须关掉")

    def test_sheet_close_timer_comes_from_token(self):
        self.assertNotIn("}, 320)", self.nav, "320 那个拍脑袋的数字要下线")
        self.assertIn("cssDurationMs('--dur-2'", self.nav)
        self.assertIn("addEventListener('transitionend'", self.nav,
                      "能拿到过渡结束事件时不该靠定时器猜")

    def test_single_stagger_implementation(self):
        self.assertNotIn("export function motionStagger", SHARD.read_text(encoding="utf-8"),
                         "错峰只留 CSS 的 --in-delay 一套；再挂一份 Promise 版就是两套时序模型")


class MotionPhysicsBehaviourTests(unittest.TestCase):
    """真跑一遍积分与判据：静态断言看不出轨迹会不会发散或跳变。"""

    def test_spring_behaviour(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("node 不在 PATH，跳过弹簧行为测试")
        with tempfile.TemporaryDirectory() as temp_dir:
            probe = Path(temp_dir) / "probe.mjs"
            probe.write_text(PROBE.replace("__MODULE__", json.dumps(SHARD.as_uri())),
                             encoding="utf-8")
            proc = subprocess.run([node, str(probe)], capture_output=True, text=True, encoding="utf-8")
            self.assertEqual(proc.returncode, 0, (proc.stdout or "") + (proc.stderr or ""))
            self.assertIn("OK", proc.stdout or "")


if __name__ == "__main__":
    unittest.main()

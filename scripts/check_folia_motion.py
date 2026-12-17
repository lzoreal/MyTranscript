"""运行 python scripts/check_folia_motion.py。依赖与 theme_audit.py 相同的 Edge 和 Playwright。"""
import sys
from pathlib import Path
from urllib.parse import unquote, urlsplit

from playwright.sync_api import sync_playwright

SITE = Path(__file__).resolve().parents[1] / "site"


# 只读本地成品，断网时走首字母封面。每个上下文使用独立的主题设置。
def serve(route):
    url = urlsplit(route.request.url)
    path = (SITE / unquote(url.path.lstrip("/"))).resolve()
    if url.hostname == "localhost" and SITE in path.parents and path.is_file():
        route.fulfill(path=path)
    else:
        route.abort()


WATCH = """(() => {
  localStorage.setItem('myt-theme', 'ct-pack-folia-poster');
  window.tiles = () => [...document.querySelectorAll('.folia-wall-plane .pod-card')];
  window.intro = { count: 0, delays: 0 };
  const observe = () => {
    const cards = tiles();
    const active = cards.flatMap(c => c.getAnimations()).filter(a => !(a instanceof CSSTransition));
    if (active.length > intro.count) {
      intro.count = active.length;
      intro.delays = new Set(active.map(a => a.effect.getTiming().delay)).size;
    }
    if (!window.stopIntro) requestAnimationFrame(observe);
  };
  requestAnimationFrame(observe);
})()"""

PICK = """() => {
  window.stopIntro = true;
  const card = tiles().find(c => {
    const r = c.getBoundingClientRect();
    return r.width < innerWidth * .3 && r.top >= 0 && r.bottom < innerHeight && r.left >= 0 && r.right < innerWidth;
  });
  card.dataset.probe = '1';
  const r = card.getBoundingClientRect();
  return [r.x + r.width / 2, r.y + r.height / 2, card.querySelector('strong').getBoundingClientRect().y - r.y];
}"""

PROBE = """async baseline => {
  const frame = () => new Promise(requestAnimationFrame);
  const rect = el => el.getBoundingClientRect();
  const jump = (a, b) => Math.round(Math.max(...['x','y','width','height'].map(k => Math.abs(a[k]-b[k]))));
  const stale = tiles().filter(c => c.getAnimations().some(a => a.playState === 'finished')).length;
  const card = document.querySelector('[data-probe]');
  const lift = Math.round(baseline - (rect(card.querySelector('strong')).y - rect(card).y));
  const layers = tiles().filter(c => getComputedStyle(c).willChange === 'transform').length;
  const click = () => card.querySelector('.pod-card-main').click();
  const before = rect(card);
  click();
  const first = jump(before, rect(card));
  const peek = card.querySelector('.tile-peek');
  const hidden = getComputedStyle(peek).opacity === '0' && getComputedStyle(peek).pointerEvents === 'none';
  const distorted = tiles().some(c => {
    const m = new DOMMatrix(getComputedStyle(c).transform);
    return Math.abs(m.a - m.d) > .001;
  });
  const widths = new Set();
  const start = performance.now();
  while (card.classList.contains('is-tile-flight') && performance.now() - start < 1200) {
    widths.add(Math.round(rect(card).width));
    await frame();
  }
  const end = rect(card);
  const offset = Math.round(Math.hypot(end.x + end.width/2 - innerWidth/2, end.y + end.height/2 - innerHeight/2));
  await new Promise(r => setTimeout(r, 350));
  const ready = getComputedStyle(peek).opacity === '1' && getComputedStyle(peek).pointerEvents === 'auto';
  click();
  await new Promise(r => setTimeout(r, 100));
  const mid = rect(card);
  click();
  const reverse = jump(mid, rect(card));
  return { ...intro, stale, lift, layers, first, hidden, distorted, steps: widths.size, offset, ready, reverse };
}"""


def main():
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel="msedge")
        errors = []
        for reduced in (False, True):
            page = browser.new_page(viewport={"width": 1180, "height": 880},
                                    reduced_motion="reduce" if reduced else "no-preference")
            page.on("pageerror", lambda error: errors.append(str(error)))
            page.route("**/*", serve)
            page.add_init_script(WATCH)
            page.goto("http://localhost/player.html#/home")
            page.wait_for_selector(".folia-wall-plane .pod-card")
            page.wait_for_timeout(1000)
            x, y, baseline = page.evaluate(PICK)
            page.mouse.move(x, y)
            page.wait_for_timeout(430)
            r = page.evaluate(PROBE, baseline)
            print("减少动态效果" if reduced else "常规动效", r)
            if r["stale"] or r["offset"] > 2 or not r["ready"] or r["distorted"]:
                errors.append("落位、控件可用性或邻卡比例异常")
            if reduced:
                if r["count"] or r["steps"] or r["lift"] or r["layers"]:
                    errors.append("减少动态效果时仍有位移动画")
            else:
                if not (3 <= r["delays"] <= r["count"] < 30 and 1 <= r["layers"] < 30 and r["lift"] > 0):
                    errors.append("首屏分批入场、可见层数或悬停反馈异常")
                if r["steps"] < 8 or r["first"] > 2 or r["reverse"] > 2 or not r["hidden"]:
                    errors.append("展开或反向切换时跳帧，或控件提前出现")
            # 反向展开途中缩放窗口，等最晚 560ms 的取景锚点恢复也跑完。
            page.set_viewport_size({"width": 1366, "height": 768})
            page.wait_for_timeout(850)
            if not page.evaluate("""() => {
                const r = document.querySelector('[data-probe]').getBoundingClientRect();
                const shade = getComputedStyle(document.querySelector('.folia-wall-plane'), '::after');
                return Math.hypot(r.x+r.width/2-innerWidth/2, r.y+r.height/2-innerHeight/2) < 3 &&
                  Number(shade.opacity) > 0;
            }"""):
                errors.append("缩放后预览偏离中心或暗幕丢失")
            if not reduced:
                page.evaluate("""() => {
                    const sc = document.querySelector('.main');
                    sc.scrollTop = sc.scrollTop < sc.scrollHeight/2 ? sc.scrollHeight : 0;
                }""")
                page.wait_for_timeout(550)
                if page.evaluate("""() => Number(getComputedStyle(
                    document.querySelector('.folia-wall-plane'), '::after').opacity) > 0"""):
                    errors.append("预览移出视口后仍有暗幕")
            page.keyboard.press("Escape")
            page.wait_for_timeout(900)
            if page.evaluate("""() => document.querySelector('.is-peek,.is-tile-swap,.is-tile-flight,.is-tile-ready,.folia-outgoing') !== null ||
                tiles().some(c => c.style.transform || c.style.width || c.style.height || c.style.zIndex) ||
                Number(getComputedStyle(document.querySelector('.folia-wall-plane'), '::after').opacity) !== 0"""):
                errors.append("Esc 收起后残留动画、临时图层或内联样式")
            page.close()
        browser.close()
        if errors:
            raise SystemExit("\n".join(errors))


if __name__ == "__main__":
    main()

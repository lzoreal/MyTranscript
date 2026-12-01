"""壁纸模式进出的过渡：帘子、窗口底色、重排顺序。

背景：全屏切换那一下窗口会改尺寸，旧实现先把 `wallpaper-mode` 挂上再进全屏，
于是截屏里出现「旧尺寸的字幕 + 白边」半帧，退出时又把壁纸版式挤进小窗口再硬切回 reader，
录屏看就是掉帧、不流畅。

现在的约束：
  1. 先铺一块主题底色的帘子（#wpCurtain），再改窗口尺寸；
  2. 壁纸只按最终视口排一次版，重排全在帘子后面；
  3. WebView2 的默认底色是白的，切换期间把窗口底色换成壁纸色，退出再换回主题色，
     否则新露出来的那条边会被刷成白色。
"""

import json
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).parents[1]
SITE = ROOT / "site"
SRC = ROOT / "src"
TAURI = ROOT / "apps" / "windows" / "src-tauri"


def read(path: Path) -> str:
    return path.read_text(encoding="utf-8")


def player_css() -> str:
    css = read(SITE / "player.css")
    mob = SITE / "player-mobile.css"
    if mob.is_file():
        css += "\n" + re.sub(r"@import[^;]*;", "", read(mob))
    return css


def shell() -> str:
    return read(SITE / "player" / "01-theme-reader-shell.js")


def skeleton() -> str:
    return read(SRC / "skeletons" / "base.html")


class WallpaperCurtainTests(unittest.TestCase):
    """帘子是遮住窗口改尺寸与整页重排的那块实心色块。"""

    def test_curtain_element_rides_above_the_wallpaper_layer(self):
        self.assertIn('id="wpCurtain"', skeleton())
        css = player_css()
        rule = re.search(r"\.wp-curtain\{([^}]*)\}", css)
        self.assertIsNotNone(rule, "必须有 .wp-curtain 规则")
        body = rule.group(1)
        self.assertIn("position:fixed", body)
        self.assertIn("inset:0", body)
        z = int(re.search(r"z-index:(\d+)", body).group(1))
        wallpaper_z = int(re.search(r"\.wallpaper\{[^}]*z-index:(\d+)", css, re.S).group(1))
        self.assertGreater(z, wallpaper_z, "帘子必须盖住 #wallpaper")
        self.assertIn("opacity", body, "淡入淡出靠透明度，不能直接 display")

    def test_curtain_fades_instead_of_popping(self):
        css = player_css()
        self.assertRegex(css, r"\.wp-curtain\{[^}]*transition:opacity[^}]*\}")
        on = re.search(r"\.wp-curtain\.on\{([^}]*)\}", css)
        self.assertIsNotNone(on)
        self.assertIn("opacity:1", on.group(1))

    def test_curtain_takes_the_wallpaper_tone(self):
        src = shell()
        self.assertIn("function wallpaperTone", src)
        self.assertIn("--wp-plain-bg", src, "帘子底色要取壁纸自己的 --wp-plain-bg")
        self.assertIn("function wallpaperCurtain", src)
        self.assertIn("$('wpCurtain')", src)


class WallpaperOrderTests(unittest.TestCase):
    """进和退的阶段顺序：帘子 → 改尺寸 → 重排 → 揭帘。"""

    def setUp(self):
        self.src = shell()
        self.enter = self.src[self.src.index("async function setWallpaper"):]

    def idx(self, needle: str, start: int = 0) -> int:
        i = self.enter.find(needle, start)
        self.assertNotEqual(i, -1, "找不到：" + needle)
        return i

    def test_entering_covers_the_viewport_before_resizing(self):
        curtain_on = self.idx("wallpaperCurtain(true, tone)")
        bg = self.idx("await setWindowBackground(tone)")
        full = self.idx("await wallpaperFullscreen(true)")
        mode = self.idx("document.body.classList.add('wallpaper-mode')")
        reveal = self.idx("wallpaperCurtain(false, tone)")
        self.assertLess(curtain_on, bg, "先盖帘子，再改窗口底色")
        self.assertLess(bg, full, "窗口底色要在改尺寸之前换好，否则会露白")
        self.assertLess(full, mode, "壁纸版式必须等全屏稳定后再排")
        self.assertLess(mode, reveal, "排版完成才揭帘")
        refresh = self.idx("wallpaperRefresh();")
        self.assertLess(mode, refresh)
        self.assertLess(refresh, reveal)

    def test_leaving_keeps_the_curtain_until_the_reader_is_relaid(self):
        start = self.enter.index("// 退出：")
        leave = self.enter[start:]
        curtain_on = leave.index("wallpaperCurtain(true, tone)")
        full = leave.index("await wallpaperFullscreen(false);")
        remove = leave.index("document.body.classList.remove('wallpaper-mode');")
        bg = leave.index("await setWindowBackground(readerTone())")
        reveal = leave.index("wallpaperCurtain(false, tone)")
        self.assertLess(curtain_on, full, "先盖帘子再退全屏")
        self.assertLess(full, remove, "视口稳定后 reader 才回到布局")
        self.assertLess(remove, bg, "reader 排完版再换窗口底色")
        self.assertLess(bg, reveal, "最后才揭帘")

    def test_both_phases_yield_to_a_newer_toggle(self):
        self.assertIn("if (seq !== wallpaperSeq) return;", self.enter)
        self.assertGreaterEqual(self.enter.count("if (seq !== wallpaperSeq) return;"), 6)

    def test_wait_is_long_enough_to_see_the_curtain(self):
        m = re.search(r"const WP_FADE_MS = (\d+);", self.src)
        self.assertIsNotNone(m)
        self.assertGreaterEqual(int(m.group(1)), 120, "帘子淡入至少要 120ms，否则还是硬切")


class WallpaperWindowBackgroundTests(unittest.TestCase):
    """窗口底色：WebView2 默认白底，改尺寸时露出来的那条边就是它。"""

    def test_runtime_background_command_is_allowed(self):
        caps = json.loads(read(TAURI / "capabilities" / "default.json"))
        self.assertIn("core:window:allow-set-background-color", caps["permissions"])

    def test_window_starts_with_a_dark_brush(self):
        conf = json.loads(read(TAURI / "tauri.conf.json"))
        win = conf["app"]["windows"][0]
        self.assertIn("backgroundColor", win)
        self.assertRegex(win["backgroundColor"], r"^#[0-9a-fA-F]{6}$")

    def test_transition_sets_and_restores_the_brush(self):
        src = shell()
        self.assertIn("function setWindowBackground", src)
        self.assertIn("win.setBackgroundColor(color)", src)
        self.assertIn("function readerTone", src)
        self.assertIn("getPropertyValue('--bg')", src)
        self.assertIn("Promise.resolve(win.setBackgroundColor(color)).then(() => true, () => false)", src,
                      "老 exe 没有这条权限，必须静默降级")


class WallpaperGeneratedSyncTests(unittest.TestCase):
    """site/player 是 src/player-js 的产物，改完要重建。"""

    def test_site_shell_carries_the_curtain(self):
        built = read(SITE / "player" / "01-theme-reader-shell.js")
        self.assertIn("function wallpaperCurtain", built)
        self.assertIn("await setWindowBackground(tone)", built)


if __name__ == "__main__":
    unittest.main()

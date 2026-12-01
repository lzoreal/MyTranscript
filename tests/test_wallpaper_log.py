"""壁纸模式的「终端日志」版式：文字铺满屏幕，读过的留着，正在读的贴底。

背景：监控美学（surveillance）这套主题的壁纸模式原本是「一句大歌词 + 几句回声」，
和 CRT 监视器那套视觉不搭——真实监控画面是满屏的滚动输出。
现在主题在自己 CSS 里写 `--wp-layout: log`，壁纸模式就切到日志版式：

  1. 行数不写死，按视口高度自动留（`.wp-log` 溢出就从最上面扔）；
  2. 正在读的一行用 `.wp-line.active` 固定在底部，行首带监控时间码；
  3. 上面的 `.wp-line.past` 是读过的句子，一直留在屏幕上；
  4. 当前行逐词点亮，行尾一个方块光标，像终端正在往外吐字。
"""

import re
import unittest
from pathlib import Path

ROOT = Path(__file__).parents[1]
SITE = ROOT / "site"
SRC = ROOT / "src"
THEMES = ROOT / "themes"


def read(path: Path) -> str:
    return path.read_text(encoding="utf-8")


def skeleton() -> str:
    return read(SRC / "skeletons" / "base.html")


def css() -> str:
    return read(SITE / "player.css")


def shell() -> str:
    return read(SITE / "player" / "01-theme-reader-shell.js")


class WallpaperLogDomTests(unittest.TestCase):
    def test_log_lives_inside_the_wallpaper_body(self):
        html = skeleton()
        body = re.search(r'<div class="wp-body">(.+)</div>\n  </div>', html, re.S)
        self.assertIsNotNone(body, "找不到壁纸的 wp-body")
        self.assertIn('id="wpLog"', body.group(1))
        self.assertIn('id="wpLogInner"', body.group(1))
        self.assertIn('id="wpLines"', body.group(1), "歌词版式不能被替换掉，两套并存")
        self.assertRegex(body.group(1), r'id="wpLog" hidden', "默认要藏起来，只有日志主题才显示")

    def test_log_is_bottom_anchored_and_clipped(self):
        body = re.search(r"\.wp-log\{([^}]*)\}", css())
        self.assertIsNotNone(body)
        self.assertIn("overflow:hidden", body.group(1), "超出的行必须被裁掉")
        inner = re.search(r"\.wp-log-inner\{([^}]*)\}", css())
        self.assertIsNotNone(inner)
        self.assertIn("position:absolute", inner.group(1))
        self.assertIn("bottom:0", inner.group(1), "整块输出贴底，新行从下面进来")
        self.assertIn("flex-direction:column", inner.group(1))

    def test_log_only_shows_for_log_layout_themes(self):
        self.assertIn('.wallpaper[data-wplayout="log"] .wp-log{display:block}', css())
        self.assertIn('.wallpaper[data-wplayout="log"] .wp-lines{display:none}', css())
        self.assertIn('.wallpaper[data-wplayout="log"] .wp-title{display:none}', css(),
                      "日志版式把大标题拿掉，屏幕上只留输出")

    def test_active_line_has_a_block_caret(self):
        rule = re.search(r"\.wp-line\.active \.wp-en::after\{([^}]*)\}", css())
        self.assertIsNotNone(rule)
        self.assertIn("▌", rule.group(1))
        self.assertIn("wpCaret", rule.group(1))


class WallpaperLogRuntimeTests(unittest.TestCase):
    def setUp(self):
        self.src = shell()
        i = self.src.index("function renderWallpaperLog")
        self.fn = self.src[i:self.src.index("function wallpaperRefresh", i)]

    def test_theme_opts_in_through_a_css_variable(self):
        self.assertIn("function wallpaperLayout", self.src)
        self.assertIn("--wp-layout", self.src, "主题靠 CSS 变量声明版式，不能写死主题 id")
        self.assertIn("layer.dataset.wplayout = wallpaperLayout()", self.src)

    def test_log_renders_past_lines_and_one_active_line(self):
        self.assertIn("wp-line ", self.fn)
        self.assertIn("'active' : 'past'", self.fn)
        self.assertIn("data-ci=", self.fn)
        self.assertIn("wpStamp(cues[i].start)", self.fn, "行首要有监控时间码")

    def test_active_line_reuses_the_word_painter(self):
        self.assertIn("wallpaperEnMarkup(cues[i])", self.fn)
        self.assertIn("wpWordSpans =", self.fn)
        self.assertIn("wallpaperWordPaint", self.fn)

    def test_line_count_follows_the_viewport(self):
        self.assertIn("function fitWallpaperLog", self.src)
        fit = self.src[self.src.index("function fitWallpaperLog"):]
        fit = fit[:fit.index("function renderWallpaperLog")]
        self.assertIn("inner.offsetHeight > box.clientHeight", fit)
        self.assertIn("removeChild(inner.firstElementChild)", fit,
                      "放不下的时候从最上面扔，保证正在读的一行始终在屏上")
        self.assertIn("fitWallpaperLog();", self.fn)

    def test_layout_can_change_while_the_wallpaper_is_open(self):
        self.assertIn("attributeFilter: ['data-theme']", self.src)
        self.assertIn("if (state.wallpaper) wallpaperRefresh(false);", self.src)
        self.assertIn("window.addEventListener('resize'", self.src)

    def test_flashcard_mode_still_hides_the_log(self):
        self.assertIn("if (logBox) logBox.hidden = true;", self.src)


class WallpaperLogThemeTests(unittest.TestCase):
    def test_surveillance_declares_the_log_layout(self):
        theme = read(THEMES / "surveillance.css")
        self.assertIn("--wp-layout: log", theme)

    def test_surveillance_tunes_the_log_for_crt(self):
        theme = read(THEMES / "surveillance.css")
        self.assertIn(".wp-line.active .wp-en::after", theme)
        self.assertIn("mask-image", theme, "顶部的旧行要淡出，不能硬切一条边")
        self.assertIn(".wp-line .wp-word.pending", theme)


class WallpaperLogBuildSyncTests(unittest.TestCase):
    def test_theme_pack_carries_the_log_layout(self):
        packs = read(SITE / "themes-defaults.js")
        self.assertIn("--wp-layout: log", packs, "theme pack 是生成物，改完 CSS 要重建")

    def test_skeleton_build_carries_the_log_nodes(self):
        built = read(SITE / "skeletons-defaults.js")
        self.assertIn("wpLog", built)
        self.assertIn("wpLogInner", built)

    def test_player_build_carries_the_log_renderer(self):
        built = read(SITE / "player" / "01-theme-reader-shell.js")
        self.assertIn("function renderWallpaperLog", built)
        self.assertIn("function fitWallpaperLog", built)


if __name__ == "__main__":
    unittest.main()

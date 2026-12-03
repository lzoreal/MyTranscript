"""迷你窗 / 字幕浮层的主题桥：两条独立窗口不加载 player.js，颜色必须自己跟上主题。"""
import json
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).parents[1]
BRIDGE = ROOT / "site" / "theme-bridge.js"
MINI = ROOT / "site" / "mini.html"
OVERLAY = ROOT / "site" / "overlay.html"
MAIN = ROOT / "src" / "player-js" / "10-desktop-bridge-tail.js"


class WindowThemeWiringTests(unittest.TestCase):
    def test_both_windows_load_the_bridge(self):
        self.assertTrue(BRIDGE.exists(), "缺少 site/theme-bridge.js")
        for page in (MINI, OVERLAY):
            text = page.read_text(encoding="utf-8")
            self.assertIn('<script src="theme-bridge.js"></script>', text,
                          page.name + " 没接入主题桥")

    def test_overlay_has_no_hardcoded_palette(self):
        text = OVERLAY.read_text(encoding="utf-8")
        style = text[text.index("<style>"):text.index("</style>")]
        for lit in ("#eceef3", "#8d96a8", "#a9b6cc", "#56b6ff", "rgba(255, 255, 255, 0.06)"):
            self.assertNotIn(lit, style, "字幕浮层还写死了颜色 " + lit)
        for token in ("var(--bg)", "var(--ink)", "var(--muted)", "var(--line)", "var(--accent)"):
            self.assertIn(token, style, "字幕浮层没接令牌 " + token)
        self.assertIn("color-mix(in srgb, var(--bg)", style, "半透明底色没跟着 --bg 走")

    def test_mini_requests_state_and_main_pushes_theme(self):
        mini = MINI.read_text(encoding="utf-8")
        self.assertIn("myt://mini-sync", mini, "迷你窗开窗没向主窗要一次状态")
        main = MAIN.read_text(encoding="utf-8")
        self.assertIn("myt://mini-sync", main, "主窗没响应迷你窗的补推请求")
        self.assertIn("myt:theme-change", main, "换主题后没有补推迷你窗")

    def test_bridge_parses_theme_blocks(self):
        js = BRIDGE.read_text(encoding="utf-8")
        names = js[js.index("var NAMES"):js.index("var FALLBACK")]
        tokens = js[js.index("function tokensFromCss"):js.index("function readCfg")]
        block = js[js.index("function themeBlock"):js.index("function rootTokens")]
        sample = (
            ':root{--bg:#0a0e15;--ink:#f2eadb;--accent:#e0bd92}\n'
            '[data-theme="news"]{color-scheme:light;--bg:#faf8f3;--ink:#14130f}\n'
            'html[data-theme="news"] .wallpaper{--bg:#000000}\n'
            'html[data-theme="news"]{--accent:#8a5a15}'
        )
        script = names + "\n" + tokens + "\n" + block + "\n" + (
            "const t = themeBlock(" + json.dumps(sample) + ", 'news');\n"
            "console.log(JSON.stringify(t));\n"
        )
        with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False, encoding="utf-8") as fh:
            fh.write(script)
            path = fh.name
        out = subprocess.run(["node", path], capture_output=True, text=True, encoding="utf-8")
        self.assertEqual(out.returncode, 0, out.stderr)
        data = json.loads(out.stdout)
        self.assertEqual(data.get("bg"), "#faf8f3", "取错了主题块：后代规则不该当令牌")
        self.assertEqual(data.get("accent"), "#8a5a15", "同一主题的第二段令牌没并进来")
        self.assertEqual(data.get("__light"), "1", "没识别 color-scheme:light")

    def test_mini_window_background_follows_theme(self):
        mini = MINI.read_text(encoding="utf-8")
        self.assertIn("mini_tint", mini, "迷你窗没把 --bg 同步给窗口底色")
        self.assertIn("toHex", mini, "传给 Rust 的颜色没归一成 #rrggbb")
        js = BRIDGE.read_text(encoding="utf-8")
        self.assertIn("myt:theme-applied", js, "主题桥没广播应用完成事件")
        self.assertIn("bubbles: true", js, "事件不冒泡，document 收不到")
        lib = (ROOT / "apps" / "windows" / "src-tauri" / "src" / "lib.rs").read_text(encoding="utf-8")
        self.assertIn("async fn mini_tint", lib, "Rust 侧缺少 mini_tint 命令")
        self.assertIn("set_background_color", lib, "mini_tint 没有改窗口底色")
        self.assertIn("mini_tint,", lib, "mini_tint 没注册进 invoke_handler")


if __name__ == "__main__":
    unittest.main()

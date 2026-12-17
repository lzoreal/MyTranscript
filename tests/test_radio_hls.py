import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src" / "player-js"
SITE = ROOT / "site"


class RadioHlsTests(unittest.TestCase):
    def test_vendor_bundle_is_present_and_before_player_module(self):
        bundle = SITE / "vendor" / "hls.light.min.js"
        self.assertTrue(bundle.is_file(), "缺少 hls.js 本地 bundle")
        self.assertGreater(bundle.stat().st_size, 200_000, "hls.js bundle 太小，可能下载失败")
        html = (SITE / "player.html").read_text(encoding="utf-8")
        self.assertIn('src="vendor/hls.light.min.js"', html)
        self.assertLess(
            html.index('vendor/hls.light.min.js'),
            html.index('src="player.js"'),
            "hls.js 必须在入口模块之前加载",
        )

    def test_radio_delegates_hls_and_keeps_direct_stream_fallback(self):
        radio = (SRC / "20-radio.js").read_text(encoding="utf-8")
        self.assertIn("from './24-radio-hls.js'", radio)
        self.assertIn("radioHlsPlay(station, () => {", radio)
        self.assertIn("const hls = isHlsUrl(station.url);", radio)
        self.assertIn("if (!started) {", radio)
        # 非 HLS 仍走原来的直链分支，避免把普通 mp3/icecast 改坏
        self.assertIn("audio.src = station.url;", radio)

    def test_hls_loader_uses_host_side_fetch(self):
        hls = (SRC / "24-radio-hls.js").read_text(encoding="utf-8")
        self.assertIn("httpText(url)", hls)
        self.assertIn("fetchRange(url, from, to)", hls)
        self.assertIn("context.rangeStart", hls)
        self.assertIn("H.Events.MANIFEST_PARSED", hls)
        self.assertIn("window.Hls", hls)

    def test_hls_loader_matches_hlsjs_loader_contract(self):
        hls = (SRC / "24-radio-hls.js").read_text(encoding="utf-8")
        # hls.js 在 load() 前就读 loader.stats；构造时必须有统计对象。
        self.assertIn("this.stats = radioHlsStats(Date.now());", hls)
        # hls.js resetLoader 会直接调 loader.destroy()。
        self.assertIn("destroy() { this.aborted = true; }", hls)
        # 普通分片也会带 rangeStart=0 / rangeEnd=0，不能当 byte-range 请求。
        self.assertIn("to > from", hls)
        self.assertNotIn("!context.type", hls, "缺少 context.type 时不能默认按文本读，分片会被当 m3u8 解析")

    def test_built_player_contains_hls_layer(self):
        built = SITE / "player" / "24-radio-hls.js"
        self.assertTrue(built.is_file(), "site/player 缺少 24-radio-hls.js 产物")
        self.assertIn("radioHlsPlay", built.read_text(encoding="utf-8"))
        entry = (SITE / "player" / "20-radio.js").read_text(encoding="utf-8")
        self.assertIn("24-radio-hls.js", entry)

    def test_audio_error_guard_does_not_retry_live_stream(self):
        shell = (SRC / "01-theme-reader-shell.js").read_text(encoding="utf-8")
        start = shell.index("async function onAudioError()")
        self.assertLess(shell.index("if (state.stream) return;", start), start + 400)


if __name__ == "__main__":
    unittest.main()

"""电台模块：目录、路由入口、直播态与主题令牌。

这一层锁的是「模块挂上去了」而不是「接口返回什么」：目录是外网服务，
测试不打网络；真的播放由 check_ui / CDP 探针在实机上验。
"""
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).parents[1]
SRC = ROOT / "src" / "player-js"
RADIO = SRC / "20-radio.js"
BASE = ROOT / "src" / "skeletons" / "base.html"
SHELL_A = ROOT / "src" / "skeletons" / "a" / "shell.html"
SHELL_C = ROOT / "src" / "skeletons" / "c" / "shell.html"
NAV = SRC / "05-transport-transcript-nav.js"
MOBILE_NAV = SRC / "17-mobile-nav.js"
ENTRY = SRC / "player.js"
CSS = ROOT / "site" / "radio.css"
PLAYER = ROOT / "site" / "player.html"


class RadioModuleTests(unittest.TestCase):
    def test_module_is_in_the_entry_graph(self):
        entry = ENTRY.read_text(encoding="utf-8")
        self.assertIn("import './20-radio.js';", entry, "player.js 没引入电台模块")
        self.assertIn("initRadio();", entry, "电台模块没有启动调用")
        self.assertLess(entry.index("initPlayer();"), entry.index("initRadio();"),
                        "电台要排在插件宿主之后初始化")

    def test_page_container_and_dock_live_tag(self):
        base = BASE.read_text(encoding="utf-8")
        self.assertIn('id="page-radio"', base, "骨架里没有电台页容器")
        for anchor in ('id="radioGrid"', 'id="radioQuery"', 'id="radioTabs"', 'id="radioNow"',
                       'id="liveTag"', 'id="radioMineForm"'):
            self.assertIn(anchor, base, "电台页缺少 " + anchor)
        self.assertIn('data-route="radio"', base, "侧栏没有电台入口")
        self.assertIn('data-module="radio"', base, "设置页没有电台模块开关")

    def test_theme_shell_variants_keep_the_entry(self):
        for shell in (SHELL_A, SHELL_C):
            text = shell.read_text(encoding="utf-8")
            self.assertIn('data-route="radio"', text, shell.name + " 换骨架后侧栏丢了电台")
            self.assertIn('#i-radio', text, shell.name + " 没接电台图标")
        self.assertIn('id="i-radio"', PLAYER.read_text(encoding="utf-8"), "图标精灵里没有 i-radio")

    def test_route_tables(self):
        nav = NAV.read_text(encoding="utf-8")
        self.assertRegex(nav, r"radio: '电台'", "PAGE_NAMES 缺电台")
        self.assertIn("'radio'", nav[nav.index("const BACK_PAGES"):nav.index("const SIDEBAR_META")],
                      "BACK_PAGES / SIDEBAR_TOP 没收电台")
        self.assertRegex(nav, r"radio: \['[^']+', '电台'\]", "SIDEBAR_META 缺电台")
        self.assertRegex(nav, r"radio: 'radio'", "MODULE_ROUTES 缺电台，模块开关会失效")
        mobile = MOBILE_NAV.read_text(encoding="utf-8")
        self.assertIn("id: 'radio'", mobile, "手机底栏/抽屉的目的地表里没有电台")

    def test_live_stream_guards_stay_out_of_episode_logic(self):
        nav = NAV.read_text(encoding="utf-8")
        for fn in ("function applySkipRules", "function skipSilenceTick", "function markCurrentPlayed"):
            start = nav.index(fn)
            body = nav[start:start + 400]
            self.assertIn("state.stream", body, fn + " 没有让开直播流")

    def test_stream_playback_uses_the_shared_audio_element(self):
        js = RADIO.read_text(encoding="utf-8")
        self.assertIn("audio.src = station.url", js, "直播没走宿主那一个 <audio>")
        self.assertIn("setState('current', pseudo)", js, "没有伪 current，底栏/迷你窗不会跟")
        self.assertIn("kind: 'radio'", js, "伪 current 没标 kind: radio")
        self.assertIn("audio.dataset.ep = pseudo.id", js, "没设 dataset.ep，进度写入会把直播当单集")
        self.assertIn("loadstart", js, "换音源时没摘掉直播态")
        self.assertIn("radioStore.watchdog", js, "死链没有兜底超时")

    def test_directory_has_mirrors_cache_and_offline_fallback(self):
        js = RADIO.read_text(encoding="utf-8")
        self.assertGreaterEqual(js.count("api.radio-browser.info"), 2, "目录只有一个镜像，挂了就没有回退")
        self.assertIn("RADIO_CACHE_TTL", js, "目录没有缓存")
        self.assertIn("RADIO_FALLBACK", js, "目录失败时没有内置台兜底")
        self.assertNotIn("localStorage", js, "新存储要走 15-store，不要直连 localStorage")

    def test_style_sheet_rides_theme_tokens(self):
        css = CSS.read_text(encoding="utf-8")
        for token in ("var(--panel)", "var(--panel2)", "var(--line)", "var(--ink)", "var(--muted)", "var(--accent)"):
            self.assertIn(token, css, "电台样式没接令牌 " + token)
        self.assertIsNone(re.search(r"#[0-9a-fA-F]{6}\b", css), "电台样式里写死了六位色值")
        self.assertIn("body.live-stream", css, "底栏没有直播态样式")
        self.assertIn('href="radio.css"', PLAYER.read_text(encoding="utf-8"), "player.html 没加载电台样式")

    def test_now_playing_reads_icy_on_the_native_side(self):
        js = RADIO.read_text(encoding="utf-8")
        self.assertIn("radioIcy", js, "电台没接「台上在播」")
        self.assertIn("radioPollSong", js, "台上在播没有轮询")
        self.assertIn("radioSyncMediaSession", js, "在播的歌没写进系统媒体面板")
        runtime = (ROOT / "src/player-js/00-runtime.js").read_text(encoding="utf-8")
        self.assertIn("radio_icy_now", runtime, "宿主命令表里没有 radio_icy_now")
        rust = (ROOT / "apps/windows/src-tauri/src/radio.rs").read_text(encoding="utf-8")
        self.assertIn("Icy-MetaData", rust, "Rust 侧没带 Icy-MetaData 请求头")
        self.assertIn("icy-metaint", rust, "Rust 侧没读 icy-metaint")
        self.assertIn("StreamTitle=", rust, "Rust 侧没解析 StreamTitle")
        lib = (ROOT / "apps/windows/src-tauri/src/lib.rs").read_text(encoding="utf-8")
        self.assertIn("radio::radio_icy_now", lib, "命令没注册进 invoke_handler")

    def test_mine_stations_are_unlimited_and_transferable(self):
        js = RADIO.read_text(encoding="utf-8")
        self.assertNotIn("slice(0, 50)", js, "自建电台还卡着 50 条")
        self.assertIn("radioExportMine", js, "自建电台没有导出")
        self.assertIn("radioImportMine", js, "自建电台没有导入")
        base = (ROOT / "src/skeletons/base.html").read_text(encoding="utf-8")
        for anchor in ('id="radioMineExport"', 'id="radioMineImport"', 'id="radioMineFile"', 'id="radioMineCount"'):
            self.assertIn(anchor, base, "自建电台面板缺 " + anchor)
        self.assertIn("已经在我的电台里", js, "自建电台没按地址去重")
        self.assertIn('data-radio-remove=', js, "自建电台卡片没有删除按钮")

    def test_live_captions_reuse_the_native_loopback(self):
        js = RADIO.read_text(encoding="utf-8")
        self.assertIn("data-radio-captions", js, "直播条没有实时字幕入口")
        self.assertIn("radioCaptionsToggle", js, "字幕入口没有开关逻辑")
        self.assertIn("cap('systemAudioCapture')", js, "字幕入口没按平台能力收敛")
        runtime = (ROOT / "src/player-js/00-runtime.js").read_text(encoding="utf-8")
        self.assertIn("captions_start", runtime, "宿主命令表里没有 captions_start")
        self.assertIn("captionsSetZh", runtime, "电台字幕没打开中文翻译")
        self.assertIn("captionsZhState", runtime, "电台字幕没记录原来的翻译开关")
        self.assertIn("captionZhPrev", js, "关字幕时没还原用户原来的翻译开关")
        lib = (ROOT / "apps/windows/src-tauri/src/lib.rs").read_text(encoding="utf-8")
        self.assertIn("fn captions_zh_state", lib, "Rust 侧没有读 zh 状态的命令")
        self.assertIn("captions_zh_state,", lib, "captions_zh_state 没注册进 invoke_handler")
        platform = (ROOT / "apps/windows/src-tauri/src/platform.rs").read_text(encoding="utf-8")
        self.assertIn('"systemAudioCapture": cfg!(target_os = "windows")', platform,
                      "安卓还没做系统内录，不能跟着 nativeAsr 虚报")


if __name__ == "__main__":
    unittest.main()

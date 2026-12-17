"""手机壳的静态守卫：拦住「点了没反应但不报错」的那几类写法。

这些 bug 的共同点是**静默降级**——不抛异常、不报错、console 干净，
只有真去点一下才发现没反应。源代码字符串匹配拦不住「行为」，
但能拦住「指向不存在/被隐藏的节点」这种结构性错误，成本极低：

1. `$('audio')` —— audio 元素是 00-runtime 里 createElement 出来的，**不在 DOM**，
   `$` 恒为 null；配合 `if (audio && ...)` 的 null 守卫，整段逻辑会安静地不执行。
   真机表现就是「播放页所有按钮都无效」。
2. 播放页芯片 `click('dock*')` —— 那是桌面 dock 的按钮，手机端整块被 CSS 藏掉，
   `click()` 对隐藏元素完全合法、不报错，只是没人接。
3. 芯片画了但 `mtPcAction` 没有对应分支 —— 点了走空。
"""

import json
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).parents[1]
SHELL = ROOT / "src" / "player-js" / "21-mobile-shell.js"
PARTS = sorted((ROOT / "src" / "player-js").glob("*.js"))


def strip_comments(text: str) -> str:
    """去掉注释再扫：这些错误的写法常常就写在「为什么不能这么写」的注释里。"""
    text = re.sub(r"/\*.*?\*/", "", text, flags=re.S)
    out = []
    quote = ""
    i = 0
    while i < len(text):
        ch = text[i]
        if quote:
            out.append(ch)
            if ch == "\\" and i + 1 < len(text):
                out.append(text[i + 1])
                i += 2
                continue
            if ch == quote:
                quote = ""
        elif ch in "'\"`":
            quote = ch
            out.append(ch)
        elif ch == "/" and i + 1 < len(text) and text[i + 1] == "/":
            while i < len(text) and text[i] != "\n":
                i += 1
            continue
        else:
            out.append(ch)
        i += 1
    return "".join(out)


class AudioElementGuardTests(unittest.TestCase):
    def test_no_dollar_lookup_of_audio(self):
        """audio 不在 DOM 里：`$('audio')` 恒为 null，必须用运行时导出的 audio。"""
        offenders = []
        for part in PARTS:
            body = strip_comments(part.read_text(encoding="utf-8"))
            for no, line in enumerate(body.splitlines(), 1):
                if re.search(r"""\$\(\s*['"]audio['"]\s*\)""", line):
                    offenders.append(f"{part.name}:{no}: {line.strip()}")
        self.assertEqual(offenders, [], "audio 不在 DOM 里，$('audio') 永远是 null：\n" + "\n".join(offenders))

    def test_mobile_shell_imports_runtime_audio(self):
        """手机壳如果要用 audio，只能从 00-runtime 拿。"""
        text = strip_comments(SHELL.read_text(encoding="utf-8"))
        if re.search(r"\baudio\s*[.)]|\baudio\s*&&", text):
            self.assertRegex(
                text,
                r"import\s*\{[^}]*\baudio\b[^}]*\}\s*from\s*'\./00-runtime\.js'",
                "21-mobile-shell.js 用了 audio，但没有从 00-runtime 导入它",
            )


class DockButtonGuardTests(unittest.TestCase):
    DOCK_BUTTONS = (
        "dockToolsBtn", "dockRateBtn", "dockLangBtn", "dockSleepBtn",
        "dockVolumeBtn", "dockMuteBtn", "dockSleepLabel",
    )

    def test_mobile_shell_never_clicks_desktop_dock(self):
        """桌面 dock 在手机端被 CSS 藏起来，click() 它只会空响。"""
        text = strip_comments(SHELL.read_text(encoding="utf-8"))
        offenders = []
        for name in self.DOCK_BUTTONS:
            for m in re.finditer(r"click\(\s*['\"]" + name + r"['\"]\s*\)", text):
                line = text.count("\n", 0, m.start()) + 1
                offenders.append(f"21-mobile-shell.js:{line}: click('{name}')")
        self.assertEqual(offenders, [], "手机端不能点桌面 dock 的按钮：\n" + "\n".join(offenders))


class PlayerChipWiringTests(unittest.TestCase):
    """每颗芯片都必须有 mtPcAction 的分支，否则点了走空。"""

    def _chip_keys(self, text):
        block = re.search(r"\[\['rate'.*?\]\]", text, re.S)
        self.assertIsNotNone(block, "播放页芯片清单（[['rate', ...]]）没找到")
        return re.findall(r"\['([a-z]+)'", block.group(0))

    def test_every_chip_has_a_branch(self):
        text = strip_comments(SHELL.read_text(encoding="utf-8"))
        keys = self._chip_keys(text)
        self.assertGreaterEqual(len(keys), 6, f"芯片清单太短：{keys}")
        action = re.search(r"function mtPcAction\(kind\)\s*\{(.*?)\n\}", text, re.S)
        self.assertIsNotNone(action, "mtPcAction 没找到")
        body = action.group(1)
        missing = [k for k in keys if f"'{k}'" not in body]
        self.assertEqual(missing, [], f"这些芯片在 mtPcAction 里没有分支，点了走空：{missing}")


class PlayerChipTouchTargetTests(unittest.TestCase):
    """芯片行在手机上必须能横向滚到每一颗，否则 8 颗里有几颗永远点不到。"""

    def test_chip_row_is_horizontally_scrollable(self):
        css = (ROOT / "site" / "player-mobile.css").read_text(encoding="utf-8")
        rules = re.findall(r"html\[data-ui=\"mobile\"\][^{]*\.mt-pc-chips[^{]*\{([^}]*)\}", css)
        self.assertTrue(rules, "找不到 .mt-pc-chips 的手机样式")
        joined = "\n".join(rules)
        self.assertRegex(joined, r"overflow-x\s*:\s*auto", "芯片行必须能横向滚动")


class RenderedButUnwiredTests(unittest.TestCase):
    """画出来的控件必须有消费方。

    第七轮清单里 8 个死键全是这个形态：状态变量有、渲染有、**就是没有监听**，
    点下去毫无反应又没有任何报错。这里只盯「渲染点存在 → 必须能找到读取方」，
    多一个词就多一道锁，成本几乎为零。
    """

    SHELL = ROOT / "src" / "player-js" / "21-mobile-shell.js"

    def test_chip_and_view_toggles_have_consumers(self):
        body = strip_comments(self.SHELL.read_text(encoding="utf-8"))
        for attr in ("data-libchip", "data-libview", "data-discchip"):
            self.assertIn(f"{attr}=", body, f"{attr} 的渲染点不见了，守卫本身要更新")
            self.assertGreaterEqual(
                body.count(f"'[{attr}]'"), 1,
                f"{attr} 只有渲染没有读取方（点了不会动，第七轮死键就是这个形态）",
            )

    def test_chapter_rows_are_real_buttons(self):
        body = strip_comments(self.SHELL.read_text(encoding="utf-8"))
        self.assertNotRegex(
            body, r"<div class=\\?\"mp-chap\\?\"",
            "章节行必须是 <button data-mtchap-start>，<div> 点不动（第七轮死键）",
        )
        self.assertIn("data-mtchap-start", body, "章节行必须带起始秒，seek 才有依据")

    def test_stats_days_are_buttons(self):
        body = strip_comments(self.SHELL.read_text(encoding="utf-8"))
        self.assertIn('data-stday="', body, "统计柱子必须是可点按钮，并带当天时间戳")
        self.assertIn("function mtStatsDay", body, "点柱子的处理器不见了")


class ShellNotificationGuardTests(unittest.TestCase):
    """壳（Tauri）里不能碰 Web Notification API。

    安卓 WebView 把 window.Notification 接到 Tauri 的 notification 插件上，读一次
    `Notification.permission` 就会 invoke `is_permission_granted`。能力清单只放行了
    「查权限 / 申请权限」两项，`new Notification(...)` 仍然被拒，而插件内部是
    `await invoke(...)`，拒绝就变成一条**无人处理的 rejection**：界面毫无反应，
    只有 CDP 里看得见。真通知走 Rust 的 `notify` 命令（host().notify），不经 ACL。
    """

    BRIDGE = ROOT / "src" / "player-js" / "10-desktop-bridge-tail.js"

    def test_web_notification_only_outside_shell(self):
        body = strip_comments(self.BRIDGE.read_text(encoding="utf-8"))
        lines = body.splitlines()
        self.assertIn("canWebNotify", body, "桌面桥应该有 canWebNotify 这一道闸")
        offenders = []
        for no, line in enumerate(lines, 1):
            if not re.search(r"""['"]Notification['"]\s+in\s+window""", line):
                continue
            if "canWebNotify =" in line:  # 定义这一行本身
                continue
            offenders.append(f"{no}: {line.strip()}")
        self.assertEqual(
            offenders, [],
            "壳里直接用 'Notification' in window 会走到 Tauri 插件的 shim，改成 canWebNotify()：" + "; ".join(offenders),
        )
        # 碰 Notification 的那几行，前面 6 行内必须有 canWebNotify() 这道闸
        unguarded = []
        for no, line in enumerate(lines):
            if not re.search(r"Notification\.permission|new\s+Notification\s*\(", line):
                continue
            window = "\n".join(lines[max(0, no - 6):no + 1])
            if "canWebNotify()" not in window:
                unguarded.append(f"{no + 1}: {line.strip()}")
        self.assertEqual(unguarded, [], "这些地方碰 Notification 前没走 canWebNotify()：" + "; ".join(unguarded))


class SwipeLayerGoneTests(unittest.TestCase):
    """左滑删除层整段删掉了，别再偷偷长回来。

    它只认 `.ep-row, .me-row`，手机壳的行是 `.mp-lrow / .mp-ncard / .mp-qrow`，一个都命中不了；
    动作按钮 `[data-bookmark-remove]` / `[data-dl-remove]` 全仓库也没有渲染方。留着就是死代码：
    看着能左滑，滑了没反应，还让人以为下载/书签页有删除入口。
    """

    GESTURES = ROOT / "src" / "player-js" / "16-mobile-gestures.js"

    def test_no_left_swipe_layer(self):
        body = strip_comments(self.GESTURES.read_text(encoding="utf-8"))
        for token in ("SWIPE_ACTIONS", "mt-swipe-act", "mt-swiping", "swipeGuard"):
            self.assertNotIn(token, body, f"左滑层已删（{token}），要恢复得先把手机行类接上、并给动作按钮找渲染方")
        self.assertNotRegex(body, r"closest\(\s*['\"]\.ep-row", "16 不该再按桌面行类做手势")

    def test_no_vertical_pointer_gesture(self):
        """竖向手势用 pointerup 收尾是行不通的：一滚动浏览器就发 pointercancel。

        真机实测 up-swipe 从底栏起手、down-swipe 从顶栏起手，两次都是
        `down=1 / move=1 / cancel=1 / up=0`——手势代码看着齐全，永远等不到 pointerup。
        要恢复只能换成 touchmove + `passive:false` 自己 preventDefault，别再用 pointerup。
        """
        body = strip_comments(self.GESTURES.read_text(encoding="utf-8"))
        self.assertNotRegex(
            body, r"addEventListener\(\s*['\"]pointerup['\"]",
            "pointerup 收不了竖向手势（滚动会先发 pointercancel），要恢复请改成 touch 事件 + preventDefault",
        )
        self.assertNotIn("pointercancel", body, "竖向手势已删，pointercancel 的清理逻辑也该一起走")

    def test_swipe_action_attrs_have_no_dead_selectors(self):
        """没有渲染方的动作选择器不许留着当幌子。"""
        dead = ("data-bookmark-remove", "data-dl-remove")
        offenders = []
        for part in PARTS:
            body = strip_comments(part.read_text(encoding="utf-8"))
            for token in dead:
                if token in body:
                    offenders.append(f"{part.name}: {token}")
        self.assertEqual(offenders, [], "这些属性没有任何渲染方，别在代码里引用：" + "; ".join(offenders))


class EntryPointMatchesCopyTests(unittest.TestCase):
    """空态文案 / 入口动作必须和界面上真实存在的按钮一致。

    这一类 bug 全都静默：空态写「在播客或单集页点「＋ 队列」」，可单集页那颗 chip
    叫「加入队列」、播客页行内叫「队列」，界面上根本没有「＋ 队列」；下载空态写
    「点「⤓ 整集下载」」，实际按钮叫「下载」。电台「添加 ›」调 radioOpen()，等于
    把本页重画一遍——没有添加界面、没有 toast，看着就是死键。只有真点一下才发现。
    """

    def test_empty_state_copy_names_real_buttons(self):
        body = strip_comments(SHELL.read_text(encoding="utf-8"))
        for ghost in ("＋ 队列", "⤓ 整集下载", "⤓整集下载", "整集下载"):
            self.assertNotIn(ghost, body, f"空态文案写了界面上不存在的按钮「{ghost}」")
        self.assertIn("「加入队列」", body, "队列空态要指向单集页真实存在的「加入队列」")
        self.assertIn("在单集页点「下载」", body, "下载空态要指向单集页真实存在的「下载」")

    def test_radio_add_opens_a_real_sheet(self):
        body = strip_comments(SHELL.read_text(encoding="utf-8"))
        self.assertIn("function mtRadioAddSheet", body, "「添加 ›」要有自己的浮层，不能借 radioOpen 重画本页")
        self.assertIn("mtRadioAddSheet()", body, "「添加 ›」的委托要真的打开浮层")
        self.assertNotRegex(
            body, r"\[data-radio-add\][^}]{0,160}radioOpen\(",
            "「添加 ›」又调回 radioOpen() 了：那只是重开本页，点了像没反应",
        )

    def test_settings_pane_not_redirected_on_mobile(self):
        """手机端不能把 reader / study / models 静默改落到「插件」。

        桌面这么改是合理的（分组基本是空的，落过去引导开启插件），手机上 pane 里
        字号 / 行距 / 阅读宽度 / 接口配置都能用，改道就成了「点它却去了别处」。
        """
        study = strip_comments((ROOT / "src" / "player-js" / "08-study-ai.js").read_text(encoding="utf-8"))
        self.assertIn(
            "document.documentElement.dataset.ui !== 'mobile'", study,
            "openSettingsPane 的分组改道必须排除手机端",
        )
        shell = strip_comments(SHELL.read_text(encoding="utf-8"))
        self.assertIn("function mtPanePluginHint", shell, "手机端进这几个分组要给「需开插件」的说明条")
        self.assertIn("data-mt-pane=\"plugins\"", shell, "说明条要能直达插件分组")


    def test_settings_backbar_is_clickable_anywhere(self):
        """「‹ 返回设置列表」整条都能点。

        按钮是 inline-flex，只有文字那么宽；条带右侧是 padding 空白。设备实测点
        (180, 111) 命中的是 .settings-backbar 本身，`closest('[data-settings-back]')`
        为 null → 直接 return，用户以为返回键坏了。
        """
        nav = strip_comments((ROOT / "src" / "player-js" / "17-mobile-nav.js").read_text(encoding="utf-8"))
        self.assertIn("bar.onclick = () => setSettingsMode(page, '')", nav,
                      "返回条要整条可点，别再按 [data-settings-back] 判命中")
        css = (ROOT / "site" / "player-mobile.css").read_text(encoding="utf-8")
        rule = re.search(r"html\[data-ui=\"mobile\"\] \.settings-backbar button \{([^}]*)\}", css)
        self.assertIsNotNone(rule, "找不到 .settings-backbar button 的手机样式")
        self.assertRegex(rule.group(1), r"width\s*:\s*100%", "返回条按钮要撑满整条，点击范围才对得上视觉")


    def test_bookmarks_copy_names_the_reader_entry(self):
        """书签页在手机上唯一看得见的提示（两处空态）必须指向阅读页「⋯」。

        骨架里的 `.page-head .subtitle` 写的是「播放器里点 ☆ 收藏当前句」，
        但 `html[data-ui="mobile"]` 下整个 `.page-head` 是 display:none（设备实测
        0×0），所以那句话手机用户看不到；真正可见的是 paintBookmarksMobile 的
        空态，它们只能写手机上真有的入口。
        """
        shell = strip_comments(SHELL.read_text(encoding="utf-8"))
        self.assertIn("阅读页点右上「⋯」→「收藏当前句」", shell,
                      "书签空态要指向阅读页真实入口")
        self.assertIn("书签来自文字稿：阅读页点右上「⋯」", shell,
                      "文字稿模块关着时也要说清入口来源")


class EntryPointGoesSomewhereTests(unittest.TestCase):
    """「点了有反应」之外还要「反应对得上」。

    2026-12-06 全站扫描（近 300 次真触摸 + 命中校验）抓到的两类：
    ① 书签页 / 历史行是 `data-resume`，桌面只把播放器换成那一集、面板在侧栏里；
       手机没有侧栏，点完 hash 不变、屏幕上什么都没动 —— 看着就是死键。
    ② 「我的 · 历史」读 `app.played`（听完集合），历史页列的是 progress，真实设备上
       出现「历史 0」而历史页 4 条；书签页则在 subsOff 时一律显示「启用文字稿模块」，
       而角标写着「书签 1」—— 点进去像数据丢了。
    """

    def test_resume_rows_open_the_player_on_mobile(self):
        gestures = strip_comments(
            (ROOT / "src" / "player-js" / "16-mobile-gestures.js").read_text(encoding="utf-8")
        )
        self.assertIn("'[data-play-episode],[data-resume]'", gestures,
                      "手机点击层必须同时接 data-resume，否则书签卡 / 历史行点了没反应")

    def test_me_history_count_uses_the_history_source(self):
        shell = strip_comments(SHELL.read_text(encoding="utf-8"))
        self.assertIn("putCount('meHistoryCount', listened)", shell,
                      "「我的 · 历史」要用 progress 条数（历史页的数据源），不是 app.played")
        self.assertNotIn("Object.keys(app.played", shell,
                         "别再把 app.played（听完集合）当成历史条数")

    def test_bookmarks_list_beats_the_plugin_hint(self):
        shell = strip_comments(SHELL.read_text(encoding="utf-8"))
        self.assertRegex(
            shell, r"host\.innerHTML\s*=\s*items\.length",
            "书签页要先看有没有数据：有书签就必须列卡，不能先判 subsOn 去显示「启用文字稿模块」",
        )


class ListeningModeMobileTests(unittest.TestCase):
    """收听模式 / 榜单空态 / 按压反馈 这一批的三类静默错。

    ① `#/listening` 在手机上根本没有手机绘制：applyRoute 里没有 listening 分支，
       页面上摆的还是桌面那五张卡（paint=0 mp=0）。
    ② 原型 modes() 的卡片里有一半设置这个 App 根本没有（屏幕常亮 / 蓝牙键映射 /
       播客封面动效），照抄就是「文案说的事界面做不到」；卡片高亮也不能新存一个键，
       否则老用户升级后要先迁移一遍。
    ③ 「简洁驾驶」的说明写着「隐藏正文、放大核心播放按钮」，可桌面那版 car-mode
       只改 .reader / .dock，手机上播放器是 .mt-pcover 另一套结构 —— 一点变化都没有。
    """

    CSS = ROOT / "site" / "player-mobile.css"

    def test_listening_has_a_mobile_paint(self):
        body = strip_comments(SHELL.read_text(encoding="utf-8"))
        self.assertIn("function paintListeningMobile", body, "收听模式要有手机绘制，不能直接摆桌面卡")
        self.assertIn("page === 'listening'", body, "applyRoute 的手机分发里要有 listening 分支")
        self.assertIn("'mtListeningBody'", body, "手机版正文要挂在 #mtListeningBody 上")
        css = self.CSS.read_text(encoding="utf-8")
        self.assertIn(
            '#page-listening.mt-native > .card { display: none !important',
            css, "桌面那几张设置卡在手机壳里要整块收起",
        )

    def test_mode_cards_only_package_real_settings(self):
        body = strip_comments(SHELL.read_text(encoding="utf-8"))
        for ghost in ("屏幕常亮", "蓝牙键", "封面动效", "定时关闭整机"):
            self.assertNotIn(ghost, body, f"模式卡写了 App 没有的旋钮「{ghost}」")
        # 每张卡只打包真实存在的三项
        self.assertRegex(body, r"set:\s*\{\s*appearance:\s*'[^']+',\s*cont:\s*'[^']+',\s*sleep:\s*'[^']+'\s*\}",
                         "模式卡打包的必须只有界面 / 播完之后 / 睡眠定时三项")
        self.assertEqual(len(re.findall(r"set:\s*\{", body)), 4, "四张模式卡各要有一份 set")

    def test_mode_highlight_is_derived_not_stored(self):
        body = strip_comments(SHELL.read_text(encoding="utf-8"))
        self.assertIn("function mtListenModeNow", body, "卡片高亮要由 appearance/cont/睡眠 反推")
        for key in ("myt-listen-mode", "myt-mode", "myt-listen"):
            self.assertNotIn(key, body, f"不要为模式卡新存键（{key}）：新增持久化字段要登记版本、还要迁移")

    def test_car_mode_reaches_the_mobile_player(self):
        """简洁驾驶要在手机播放器上真生效，但**封面不许整块删掉**。

        `display:none` 之后「正在播放」页只剩标题，用户当场反馈「怎么把封面搞没了」，
        而且开车时也认不出是哪一集。正确做法是缩到 96 左右、芯片收起、播放键放大。
        """
        css = self.CSS.read_text(encoding="utf-8")
        for cls in (".mt-pc-art", ".mt-pc-chips", ".mt-pc-play"):
            self.assertRegex(
                css, r'html\[data-ui="mobile"\] body\.car-mode ' + re.escape(cls) + r' \{',
                f"简洁驾驶要在手机播放器上真的改到 {cls}，否则「界面」里说的和屏幕对不上",
            )
        self.assertNotRegex(
            css, r'body\.car-mode \.mt-pc-artbox \{ display: none',
            "简洁驾驶不能把封面整块藏掉：只剩标题像坏页，也认不出是哪一集",
        )
        box = re.search(r'body\.car-mode \.mt-pc-art \{\s*width:\s*(\d+)px', css)
        self.assertIsNotNone(box, "简洁驾驶下要有一个显式的封面尺寸")
        self.assertTrue(80 <= int(box.group(1)) <= 110, "简洁驾驶的封面要缩到 96 左右，不能又变回 236")

    def test_playlist_copy_points_at_a_button_that_exists(self):
        """「播放列表」空态写「在单集页点「＋ 列表」建一个」——手机上根本没有那颗按钮。

        桌面的 `＋ 列表` 是 `#page-episode .btn.ghost`，手机壳里单集页是另一套 chips
        （加入队列 / 加入列表 / 下载 / 收藏 / 分享），照抄桌面文案就是文案说的事界面上做不到。
        """
        body = strip_comments(SHELL.read_text(encoding="utf-8"))
        self.assertIn("'加入列表</button>'", body.replace('"', "'"),
                      "单集页 chips 要有「加入列表」这颗真按钮")
        self.assertIn('data-list-episode', body,
                      "「加入列表」要挂 data-list-episode（10 层委托 → addToPlaylistDialog）")
        self.assertIn("在单集页点「加入列表」", body, "空态文案要指向这颗真按钮")
        self.assertNotIn("「＋ 列表」", body, "手机壳里没有「＋ 列表」，别再拿它当入口")

    def test_note_sheet_is_its_own_panel(self):
        """笔记页「+」要开自己画的面板，不能把桌面 #noteForm 顶上来。

        原来 `mt-note-open` 只是把桌面那份表单滑到屏幕上：实测标题输入框 top=-144、
        关联节目和正文全在视口外，只剩「保存笔记」露出来 —— 空态文案说「点右上「+」
        记一句」，点开根本写不了字。面板还必须默认选中当前节目，空态那句「会自动关联
        节目」才成立（原来 select 默认停在「不关联节目」，存下来的笔记 show 是空串）。
        """
        body = strip_comments(SHELL.read_text(encoding="utf-8"))
        self.assertIn("'mtNoteSheet'", body, "笔记面板要有自己的容器 id")
        self.assertIn("mt-note-panel", body, "面板要有自己的字段区")
        self.assertIn("mtNoteShow", body, "面板里要有关联节目选择")
        self.assertIn("sub.key === curKey ? ' selected'", body, "关联节目要默认选当前这一集")
        self.assertNotIn("classList.toggle('mt-note-open'", body,
                         "别再靠 mt-note-open 把桌面表单顶上来：手机上标题和正文都在视口外")

    def test_press_feedback_exists_and_respects_reduced_motion(self):
        css = self.CSS.read_text(encoding="utf-8")
        self.assertRegex(
            css, r'html\[data-ui="mobile"\] button:active:not\(:disabled\)[^}]*transform: scale\(',
            "可点元素按下要有缩放回应（手机没有 hover）",
        )
        quiet = re.search(r"@media \(prefers-reduced-motion: reduce\) \{.*?transform: none !important", css, flags=re.S)
        self.assertIsNotNone(quiet, "按压动画必须在 prefers-reduced-motion 下关掉")

    def test_chart_empty_state_shows_the_same_local_rank(self):
        body = strip_comments(SHELL.read_text(encoding="utf-8"))
        self.assertIn("function mtLocalChartRows", body, "浮层没有榜单数据时要列与页面同一批 8 档")
        self.assertIn("mt-chart-subhead", body, "浮层里要有「下面是本站按集数排的…」小标题")
        self.assertNotIn("这个榜单还没有数据", body, "空态不能只说「还没有数据」而页面明明摆着 8 张卡")

    def test_list_row_delete_buttons_are_wired_and_persist(self):
        """收藏 / 下载两屏行尾的 ×（以及下载页「全部删除」）要真的能删、真的落盘。

        收藏页原来调 `saveFavorites()`，但 21 层没有这个绑定：`app.favorites.delete`
        成功、行当场消失、`showToast` 却被同一个 try 吞掉，一重启收藏又全回来。
        现在走 lazyFn 拿 05 层的 saveFavorites；下载页走 removeOffline + 全部删除。
        下载的删除回环要在 Tauri 壳里才有真实文件，浏览器门禁只能守收藏，这里静态守两屏。
        """
        shell = strip_comments(SHELL.read_text(encoding="utf-8"))
        self.assertIn("data-fav-del data-key=", shell, "收藏行尾 × 要带 data-fav-del")
        # 收藏行和下载行是同一套 `.mp-row`（原型 favoritesScreen / downloadsScreen 都是首页
        # 那行：48 封面 + 两行标题 + 右缘小 ×），不要再用列表页的 `.mp-lrow`（96 大封面）。
        favs = shell.split("function paintFavoritesMobile", 1)[1][:2600]
        self.assertIn('<div class="mp-row" ', favs,
                      "收藏行要用首页的 .mp-row，不是列表页 96 封面的 .mp-lrow")
        self.assertNotIn("mp-lrow", favs, "收藏行不要再退回 .mp-lrow")
        self.assertNotIn("mtListRowDel", shell, "带 × 的列表行拼装已下线，别再留着死代码")
        self.assertIn("[data-fav-del]", shell, "收藏页要有 × 的点击处理")
        self.assertIn("lazyFn('05-transport-transcript-nav', 'saveFavorites')()", shell,
                      "收藏取消后必须落盘：21 层直接调 saveFavorites 会 ReferenceError")
        self.assertIn("data-dl-del data-key=", shell, "下载行尾 × 要带 data-dl-del")
        self.assertIn("[data-dl-del]", shell, "下载页要有 × 的点击处理")
        self.assertIn("[data-dl-clear]", shell, "下载页要有「全部删除」的处理")
        self.assertIn("'removeOffline'", shell, "下载删除要走 05 层的 removeOffline")

    def test_history_rows_match_the_prototype(self):
        """原型 history() 的行也是首页那行（48 封面 + 右缘箭头），不是列表页的
        日期分组大行（`.mp-lrows` + 96 封面）。换行结构后「我的 · 历史」的角标
        仍要与历史页条数同源，所以门禁里那条计数要同时认两种行。"""
        shell = strip_comments(SHELL.read_text(encoding="utf-8"))
        hist = shell.split("function paintHistoryMobile", 1)[1][:2600]
        self.assertIn('<div class="mp-row" ', hist, "历史行要用首页的 .mp-row")
        self.assertNotIn("mp-lrows", hist, "历史页不要再退回日期分组大行")
        self.assertIn("mp-rowsep", hist, "历史行右缘是箭头，不是按钮")

    def test_downloads_empty_matches_the_prototype(self):
        """原型 downloads() 的汇总卡、空态与信息卡和宿主旧文案都不一样。

        宿主旧空态是「还没有下载到本机的单集。在单集页点「下载」，离线也能听。」，
        汇总写「0 B / 0 个单集 · 0 个节目 · 上限 8 GB」，且没有底部说明卡。
        """
        shell = strip_comments(SHELL.read_text(encoding="utf-8"))
        self.assertIn("'0 MB'", shell, "空下载汇总大字必须是 0 MB，不是 0 B")
        self.assertIn(" 集 · 文字稿随单集一起存", shell, "副行只报集数与文字稿，不塞节目数/上限")
        self.assertIn("还没有下载。在单集页点「下载」把单集存到本地。", shell,
                      "空态文案要对齐原型 downloads()")
        self.assertIn("下载的单集会连文字稿一起存下来，离线也能读。", shell,
                      "空态也要保留底部信息卡")
        self.assertIn("全部删除</button></div>", shell, "「全部删除」不要带回集数后缀")
        self.assertIn('class="mp-row" data-open-episode', shell,
                      "下载行要用首页的 48 封面 .mp-row，不是列表页 96 封面的 .mp-lrow")
        self.assertIn("'已下载' + size", shell, "已完成行副行只写「已下载 · 大小」")
        self.assertIn("const cur = mtPcCurrent() || {}", shell,
                      "空装载入时 mtPcCurrent() 返回 null，不能直接读 cur.ep（会让整页空白）")
        self.assertIn("app.downloadProgress ? app.downloadProgress.values()", shell,
                      "下载中行要读 05 层的 downloadProgress，不能只列离线完成项")
        self.assertIn("下载中 ", shell, "进度行副行要写「下载中 N%」")
        self.assertIn("bytes += Number(rec.size) || 0;", shell,
                      "汇总容量只算音频体积；文字稿随单集一起存不等于把文字稿体积计进已用")
        self.assertIn("if (!entries.length) return '0 集';", shell,
                      "设置页「下载与存储」空态要跟原型一样写 0 集，不写「已用 0 B」")
        self.assertIn("return entries.length + ' 集 · '", shell,
                      "设置页下载值要写「N 集 · X.X GB」")
        theme = (ROOT / "themes" / "cover-tint.css").read_text(encoding="utf-8")
        self.assertIn("justify-content: flex-start", theme, "「全部删除」要左对齐")
        self.assertIn("padding: 16px 20px 6px", theme, "「全部删除」容器左右各留 20")
        self.assertIn(".mp-dl-foot .mp-btn", theme, "宿主 .mp-btn.soft 的 flex:1 要被压回 auto")

    def test_playlist_play_skips_the_native_confirm(self):
        shell = strip_comments(SHELL.read_text(encoding="utf-8"))
        nav = strip_comments((ROOT / "src" / "player-js" / "05-transport-transcript-nav.js").read_text(encoding="utf-8"))
        self.assertIn("function playPlaylist(id, skipConfirm)", nav, "playPlaylist 要给手机一个不弹 confirm 的入口")
        self.assertIn("'playPlaylist')(plBtn.dataset.mtplplay, true)", shell, "手机点播放列表要走 skipConfirm")
        self.assertNotIn("data-play-playlist", shell,
                         "手机层别再用 data-play-playlist：那条委托会弹系统 confirm，卡住 WebView 的 JS 线程")


class CoverTintWallArtGuardTests(unittest.TestCase):
    """封面墙的图：以前 2×2 大格只按 9px 向 CDN 要图，1080p 真机上整格糊。

    这里守两条结构：① 按格子 CSS 宽 ×3 要图（带上下限）；② 节目没有
    show.artwork 时回落到最新一集的 img，而不是退回首字母大色块。
    """

    def test_big_cells_request_artwork_by_cell_pixels(self):
        src = strip_comments((ROOT / "src" / "player-js" / "23-cover-tint.js").read_text(encoding="utf-8"))
        self.assertIn("Math.min(1200, Math.max(96, Math.round(w * 3)))", src,
                      "大格要图尺寸必须按格子 CSS 宽 ×3，并夹在 96–1200 之间")
        self.assertIn("wallArt(item, artPx)", src,
                      "pcell 格子要按 artPx 要图，不能留 9/17px 的死尺寸")
        self.assertIn("wallArt(hero.show, artPx)", src,
                      "hero 格也要按 artPx 要图（编辑卡按原型是纯品牌色块，不再铺封面）")
        self.assertNotIn("wallArt(item, sp === 2 ? 9 : 17)", src,
                         "9px/17px 是糊图的根因，不许再出现")

    def test_wall_falls_back_to_episode_artwork(self):
        src = strip_comments((ROOT / "src" / "player-js" / "23-cover-tint.js").read_text(encoding="utf-8"))
        self.assertIn("episodesOf(base)", src, "show.artwork 为空时要看单集图")
        self.assertIn(".find(e => e && e.img)", src, "回落要取最新一集带图的 img")

    def test_wall_drag_moves_the_layer_instead_of_repainting(self):
        """封面墙拖动不能每帧重写 innerHTML。

        真机现象：手指一动整面墙就卡住。根因是 touchmove → wallSchedule → wallPaint，
        每帧都把上百个格子和 <img> 重新建一遍。现在拖动只改 .wall-cells 的 transform，
        跑出预铺缓冲才重铺一次；捏合也只缩放，松手吸附时才按新镜头重建。
        """
        src = strip_comments((ROOT / "src" / "player-js" / "23-cover-tint.js").read_text(encoding="utf-8"))
        self.assertIn("function wallOffset(scale, originX, originY)", src, "拖动必须有独立的容器平移函数")
        self.assertIn("if (wallNeedsReflow()) wallPaint();", src, "只有跑出缓冲才允许重铺")
        move = src.split("root.addEventListener('touchmove'", 1)[1].split("}, { passive: false });", 1)[0]
        self.assertNotIn("wallSchedule()", move, "touchmove 里再排整墙重绘就会回到每帧掉帧")
        self.assertNotIn("wall.z = next;", src, "捏合期间不要改 z 触发重铺，应该只缩放已铺好的格子")
        theme = (ROOT / "themes" / "cover-tint.css").read_text(encoding="utf-8")
        self.assertIn("will-change: transform", theme, "平移层要提前提成合成层")

    def test_player_cover_is_eager_and_falls_back(self):
        shell = strip_comments(SHELL.read_text(encoding="utf-8"))
        self.assertIn("art.querySelectorAll('img').forEach(img => { img.loading = 'eager'; })", shell,
                      "播放页整屏封面用 lazy 永远不触发，必须改 eager")
        self.assertIn("episodesOf(cat || base)", shell,
                      "播放页 state.show 没封面时要回落到当前单集/目录节目")
        self.assertIn("coverHTML(Object.assign({}, base, { artwork: base.artwork || fallback })", shell,
                      "回落结果要交给 coverHTML，不能直接渲染 base")

    def test_podcast_page_falls_back_to_builtin_catalog(self):
        """未订阅的本站节目从搜索点进去不能停在空白页。

        真机实测：#/podcast/the-daily 只画了页面底色——showByKey 只认已订阅/当前目录，
        返回 null 时 paintPodcastMobile 直接 return。
        """
        shell = strip_comments(SHELL.read_text(encoding="utf-8"))
        self.assertIn("const show = showByKey(slug) ||", shell, "没有内置目录回落")
        self.assertIn("app.builtinShows.find(item => item && item.slug === slug)", shell,
                      "回落应查内置目录的 slug")
        self.assertIn("app.catalog.find(item => item && item.slug === slug)", shell,
                      "本站目录里未订阅的节目也要能进页面")

    def test_episode_card_survives_without_current_episode(self):
        """没有正在播放的集时 mtPcCurrent() 返回 null，单集卡不能读 cur.slug。

        真机实测：未订阅的本站节目整页空白，异常是
        `ctEpisodeCardHTML` 里 `Cannot read properties of null (reading 'slug')`。
        """
        shell = strip_comments(SHELL.read_text(encoding="utf-8"))
        self.assertIn("const cur = mtPcCurrent() || {};", shell,
                      "当前播放态可能为空，必须兜底成对象")
        self.assertIn("cur.ep && cur.ep.id === ep.id", shell, "空态下要短路，不能直接读 cur.ep.id")

    def test_duration_accepts_rss_time_strings(self):
        """目录 / RSS 的时长是 `01:03:29` 字符串，Number() 会变 NaN。

        真机实测 SmartLess 单集页只剩「SmartLess · 26 天前」，没有「63 分钟」，
        因为 mpDur 走的是 Number(sec)。
        """
        shell = strip_comments(SHELL.read_text(encoding="utf-8"))
        self.assertIn("function mtSeconds(value)", shell, "缺少时间串 → 秒的解析")
        self.assertIn("const n = mtSeconds(sec);", shell, "mpDur 必须走 mtSeconds")
        self.assertIn("const n = mtSeconds(seconds);", shell, "queueDur 也必须走 mtSeconds")
        self.assertIn("function mpClock(value)", shell, "首页行右缘要有时钟格式解析")
        self.assertIn("mpClock(item.duration)", shell, "首页斜杠行不能用中文分钟（原型是 54:00）")
        feed = strip_comments((ROOT / "src" / "player-js" / "01-theme-reader-shell.js")
                              .read_text(encoding="utf-8"))
        self.assertIn("function parseDurationText(raw)", feed, "RSS 解析缺少时长字段")
        self.assertIn("duration: parseDurationText(", feed, "parseFeed 没有把 itunes:duration 写进单集")

    def test_short_duration_is_not_rounded_to_zero_minutes(self):
        """短视频单集（00:20）在单集页 / 视频页不能显示「0 分钟」。

        真机实测 HTTPS 20 秒视频：`mpDur(20)` 走 `Math.round(20/60)` 得 0，
        页面写「9 小时前 · 0 分钟」，看起来像没读到时长。
        """
        shell = strip_comments(SHELL.read_text(encoding="utf-8"))
        self.assertIn("if (n < 60) return n + ' 秒';", shell,
                      "不足一分钟要直接报秒，不能舍入成 0 分钟")

    def test_episode_page_cover_falls_back_to_episode_art(self):
        """单集页大封面不能只读 show.artwork。

        预览实测 demo 的 SmartLess：节目记录没有 artwork、单集有 img，
        播放页显示完整封面，单集页却退成首字母 S。
        """
        shell = strip_comments(SHELL.read_text(encoding="utf-8"))
        self.assertIn(
            "const epArt = (ep && ep.img) || show.artwork ||",
            shell,
            "单集页封面要先取这一集的 img，再退节目图",
        )
        self.assertIn(
            "coverHTML(Object.assign({}, show, { artwork: epArt }), 'mp-epart', 132)",
            shell,
            "回落结果要喂回 coverHTML，尺寸保持 132",
        )
        self.assertIn(
            "host.querySelectorAll('.mp-epart img').forEach(img => { img.loading = 'eager'; })",
            shell,
            "首屏主图不能停在 lazy 的首字母帧",
        )

    def test_mobile_search_runs_the_route_directly(self):
        """手机搜索不能借桌面隐藏的 searchBtn，真机上点了只填字不搜。"""
        shell = strip_comments(SHELL.read_text(encoding="utf-8"))
        self.assertIn("navigate('search', [q])", shell, "输入框回车/防抖要直接走搜索路由")
        self.assertIn("navigate('search', [run.dataset.msRun])", shell,
                      "最近搜索 / 试试搜索点了也要真的跳结果")
        self.assertIn("host.dataset.q === initialQ", shell,
                      "搜索壳必须跟着 hash 关键词重画，否则结果永远停在初始态")
        self.assertIn("attachResults()", shell, "已有结果要挂到手机结果容器")

    def test_artwork_rendition_follows_requested_pixels(self):
        src = strip_comments((ROOT / "src" / "player-js" / "04-local-audio-plugin-host.js").read_text(encoding="utf-8"))
        self.assertIn("function smallArtwork(url, px)", src, "smallArtwork 要接受目标像素")
        self.assertIn("Math.min(1400, Math.max(300, Number(px) || 300))", src,
                      "目标像素夹在 300–1400")
        self.assertIn("[300, 480, 640, 1400].find(s => want <= s)", src,
                      "simplecast 必须吸附到 300/480/640/1400 这几档（任意宽高会 404）")
        self.assertIn("smallArtwork(url, px) || url", src, "coverSrc 必须把 px 传下去")


class BuiltinShowFallbackMetaTests(unittest.TestCase):
    """完整目录没取到时，节目清单自己也要能说出分类。"""

    def test_manifest_every_builtin_has_categories_and_language(self):
        shows = json.loads((ROOT / "site" / "shows.json").read_text(encoding="utf-8"))
        self.assertEqual(len(shows), 15, "内置清单是 15 条（14 条有 feed + Pragmatic Engineer 占位）")
        missing = [s["slug"] for s in shows if not s.get("categories")]
        self.assertEqual(missing, [], "shows.json 的节目缺 categories，发现页兜底会退回「播客」")
        no_lang = [s["slug"] for s in shows if not s.get("language")]
        self.assertEqual(no_lang, [], "shows.json 的节目缺 language")

    def test_loader_keeps_manifest_categories(self):
        """04 不能再用空数组把清单自带的分类盖掉。"""
        src = strip_comments(
            (ROOT / "src" / "player-js" / "04-local-audio-plugin-host.js").read_text(encoding="utf-8")
        )
        self.assertRegex(
            src,
            r"categories:\s*Array\.isArray\(s\.categories\)\s*\?\s*s\.categories\.slice\(\)\s*:\s*\[\]",
            "app.builtinShows 初始化必须保留 shows.json 的 categories",
        )
        self.assertRegex(
            src,
            r"language:\s*s\.language\s*\|\|\s*''",
            "app.builtinShows 初始化必须保留 shows.json 的 language",
        )


class VideoChipRouteTests(unittest.TestCase):
    """单集页的「视频」芯片必须把当前这一集带进视频页。"""

    def test_video_chip_carries_the_episode(self):
        shell = strip_comments(SHELL.read_text(encoding="utf-8"))
        self.assertRegex(
            shell,
            r"data-open-video-ep data-key=.*esc\(show\.slug\).*data-ep=.*esc\(ep\.id\)",
            "视频芯片要走 data-open-video-ep，不能只 navigate('video')",
        )
        self.assertNotIn('data-route="video"', shell,
                         "只写 data-route=video 会让视频页拿不到当前单集，真机显示「还没有可播放的视频」")


class SegmentedBarTests(unittest.TestCase):
    """两墙的「节目/单集/主播」与「全部/收藏/新闻/音乐/谈话」是同一条分段条。

    墙容器(`:has(.mp-wall)`)只在有封面时存在：收藏空态、整库没订阅、某个分类没台时
    它不在，旧 CSS 把整排退回宿主的小胶囊（选中白胶囊 + 其余蓝胶囊，宽度/间距全换）。
    用户逐项点过去看到的就是「点一下标签换一副长相」。分段条的视觉必须挂在 `.mp-seg`。
    """

    def test_segment_visuals_are_not_gated_on_the_wall(self):
        css = (ROOT / "themes" / "cover-tint.css").read_text(encoding="utf-8")
        self.assertIn(".mt-home-body > .mp-chips.mp-seg .mp-chip", css,
                      "分段条内格子的等宽/底色规则要按 .mp-seg 生效")
        self.assertNotRegex(
            css,
            r"\.mt-home-body:has\(\.mp-wall\) > \.mp-chips\s+\.mp-chip",
            "分段条内格子的视觉不能再挂在 :has(.mp-wall) 上——无墙时会退回宿主胶囊",
        )
        self.assertIn("margin: 0 16px;", css, "无墙时分段条自己留 16 外边距")
        self.assertIn("background: var(--ct-a-22);", css, "选中项是 22% 白底")

    def test_radio_empty_category_is_not_a_perpetual_spinner(self):
        shell = strip_comments(SHELL.read_text(encoding="utf-8"))
        self.assertIn("const emptyLabel = !list.length && dirLoaded", shell,
                      "目录已回来但分类没台，要走空态而不是「目录还在路上」")
        self.assertIn("这个分类下还没有电台", shell, "谈话/新闻等空分类要有明确空态")
        self.assertIn("!dirLoaded && radioWallRetry < 12", shell,
                      "只有目录真没回来才重试，空分类不能一直转圈")

    def test_both_walls_render_mp_seg_in_wall_mode(self):
        shell = strip_comments(SHELL.read_text(encoding="utf-8"))
        self.assertGreaterEqual(shell.count("mp-chips mp-seg"), 2,
                                "播客墙与电台墙都要打上 mp-seg 标记")
        self.assertIn("这些节目还没有可播放的单集。", shell,
                      "单集分段为空时不能写「还没有订阅」——墙里明明有节目")


class WallCoverOnlyTests(unittest.TestCase):
    """封面墙只画「节目」段，且只铺封面（2026-12-11）。

    两条原型规则，都因为「看着像坏图」被踩过：
    1. 编辑卡：以前每 5 格按坐标取模（`mod(r·3+b·7+k·11, 5)===0`）插一张纯品牌色
       文字卡，同一档节目的卡和封面格紧挨着排 → 「同样的节目有的有封面、有的没」。
    2. 单集 / 主播 / 新 N 不是墙：原型 wallScreen 里只有 `S.seg === 'shows'` 走
       wallHTML，其余三段是同一顶栏下的 epRows / showRows 行列表（app.js:678 原话
       「单集 / 主播是同一顶栏下的纵向列表，不是墙，也就不浮」）。把单集塞进墙里，
       同一档节目的几集铺的是同一张封面，只能靠底部标题区分——原型没这么画。
    """

    def setUp(self):
        self.wall = strip_comments(
            (ROOT / "src" / "player-js" / "23-cover-tint.js").read_text(encoding="utf-8"))
        self.shell = strip_comments(SHELL.read_text(encoding="utf-8"))

    def test_no_editorial_cards_on_the_cover_wall(self):
        for banned in ("mp-pcard", "wallCardOf", "mp-card-kicker", 'data-card="1"'):
            self.assertNotIn(banned, self.wall, f"编辑卡已下线，不能再画 {banned}")
        self.assertNotIn("ctCardTint", self.wall,
                         "卡下线后品牌色渐变没人用，别留死引用骗读代码的人")

    def test_cover_cells_still_ask_for_cell_sized_images(self):
        self.assertIn("Math.min(1200, Math.max(96, Math.round(w * 3)))", self.wall,
                      "格子仍按「格宽×3」要图，别顺手退回固定小图")

    def test_only_the_shows_segment_is_a_wall(self):
        """三段里只有「节目」段挂墙；单集 / 主播 / 新 N 走行列表。"""
        self.assertIn("function mtWallIsListSeg", self.shell)
        self.assertIn("function mtWallListHTML", self.shell)
        self.assertIn("data-wallkind=\"shows\"", self.shell,
                      "墙只该被挂成节目段，别再按 seg 换内容池")
        # 旧写法：把单集/主播做成 __forceCard 的假节目塞进墙
        self.assertNotIn("__forceCard", self.wall, "单集/主播不再是墙格")
        self.assertNotIn("__forceCard", self.shell, "池子里不该再伪造墙条目")
        # 行列表两种：单集（data-open-episode）与节目（data-open-podcast）
        self.assertIn("data-open-episode data-key=", self.shell)
        self.assertIn("function mtEpRowsHTML", self.shell)
        self.assertIn("function mtShowRowsHTML", self.shell)

    def test_head_glass_only_over_the_wall(self):
        """顶栏玻璃只在真的画墙时挂：列表段照原型是不浮的普通顶栏。"""
        self.assertIn("mtWallIsListSeg(segNow)", self.shell,
                      "paintHomeHead 要按段决定 data-ct-wall，否则单集列表被玻璃压住")

    def test_hosts_segment_lists_the_whole_catalog(self):
        """主播段照原型 showRows(SHOWS) 列**目录全部节目**，不是只列订阅。

        只列订阅时这一段永远只有 4 行（订阅数），和原型 14 行对不上；
        真实数据取 app.builtinShows（mergeCatalog 之后带封面与 author），
        没有 itunes:author 的源退回分类，别退回 mtShowMeta 的「N 集 · 已听完」。
        """
        self.assertIn("function mtHostPool", self.shell)
        self.assertIn("app.builtinShows", self.shell)
        for block in ("paintHomeWall", "paintLibraryMobile"):
            body = self.shell.split("function " + block, 1)[1][:2600]
            self.assertIn("mtHostPool", body, f"{block} 的主播段要取全目录")
        hosts_line = self.shell.split("const hostLine = show =>", 1)[1][:500]
        self.assertNotIn("mtShowMeta", hosts_line,
                         "主播段副行是「主播 · 频率」，别退回订阅侧进度")

    def test_list_segments_keep_the_header_still(self):
        """原型 shell 是 `.hdr`（静态）+ `.body`（自己滚）：顶栏不能跟着列表走。

        实现上由 paintHomeHead 挂 data-ct-list，CSS 把 .shell-main 切成 flex 列、
        页面 flex 1、body overflow-y:auto；切回墙态必须把墙撑出来的行内
        min-height 收掉（releaseWall），否则 844px 的行内样式把 flex 分配压死。
        """
        self.assertIn("dataset.ctList", self.shell, "列表段要挂 data-ct-list")
        self.assertIn("releaseWall", self.shell, "切回行列表要收掉墙撑出的 min-height")
        css = strip_comments((ROOT / "site" / "player-mobile.css").read_text(encoding="utf-8"))
        self.assertIn('[data-ct-list="1"] .mt-home-body', css)
        self.assertIn("overflow-y: auto", css.split('[data-ct-list="1"] .mt-home-body', 1)[1][:400])
        wall = strip_comments((ROOT / "src" / "player-js" / "23-cover-tint.js").read_text(encoding="utf-8"))
        self.assertIn("function releaseWall", wall)
        self.assertIn("releaseWall", wall.split("registerLayer('23-cover-tint'", 1)[1][:400])

    def test_header_is_sticky_on_every_page(self):
        """原型每一屏 `.hdr` 都静止在 `.body` 之上，内容从顶栏下面滚过去。

        底色必须画在 `#mtHomeHead` 自身 background 上：写在 `::before{z-index:-1}`
        里会被部分内核提到内容之上，标题整块被盖掉（实测只剩一颗齿轮）。
        `body.mt-scrolled` 那套折叠也必须停用——`#mtHomeBarTitle` 手机形态是
        display:none，大标题一收就是一条空底片。
        """
        css = strip_comments((ROOT / "site" / "player-mobile.css").read_text(encoding="utf-8"))
        head = css.split('html[data-ui="mobile"] #mtHomeHead {', 1)
        self.assertEqual(len(head), 2, "缺第 53 节顶栏规则")
        block = head[1][:600]
        self.assertIn("position: sticky", block, "顶栏要 sticky 在 top:0")
        self.assertIn("top: 0", block)
        self.assertIn("linear-gradient(180deg", block, "底色画在元素自身（::before 会盖标题）")
        self.assertNotIn("#mtHomeHead::before", css, "别再给顶栏加 ::before 底")
        self.assertNotIn("classList.toggle('mt-scrolled'", self.shell,
                         "mt-scrolled 折叠会把大标题收成空条，不能挂")

    def test_catalog_desc_prints_as_plain_text(self):
        """目录简介来自 feed 原文，带 `<p>`/`&amp;`；esc 只转义不剥标签，
        「本站目录」那行实测印出 `<p>A programming podcast hoste`。"""
        self.assertIn("function mtPlainText", self.shell)
        body = self.shell.split("function mtPlainText", 1)[1][:700]
        self.assertIn("replace(/<[^>]*>/g", body)
        self.assertIn("mtPlainText(show.description)", self.shell)

    def test_discover_default_chip_follows_the_catalog(self):
        """原型发现页首屏预选「科技」：白胶囊是这一屏唯一的视觉锚点。
        旧阈值要求这一档至少两档才预选，真机目录里「科技」恰好只有一档，
        于是首屏八枚灰胶囊一片——和原型右上那张白块完全不是一回事。
        现在只要这一档有节目就预选；真的一档都没有才不选（选了也什么都没变）。"""
        self.assertIn("let discChip = null;", self.shell)
        self.assertIn("const activeChip = discChip != null", self.shell)
        self.assertIn("length >= 1 ? '科技' : ''", self.shell)
        self.assertIn("activeChip === c ? ' on'", self.shell, "chip 高亮要跟着实际生效的那一档")


class CoverTintPaletteTests(unittest.TestCase):
    """内置节目必须都有原型 c1，不能因为漏一条就整屏回落到主题蓝。"""

    def test_every_published_show_has_a_curated_tint(self):
        feeds = json.loads((ROOT / "feeds.json").read_text(encoding="utf-8"))
        published = {f["slug"] for f in feeds if f.get("publish")}
        shell = strip_comments(SHELL.read_text(encoding="utf-8"))
        block = shell.split("const CT_BUILTIN_TINT = {", 1)[1].split("};", 1)[0]
        tints = dict(re.findall(r"'([^']+)':\s*'(#[0-9A-Fa-f]{6})'", block))
        self.assertEqual(published - set(tints), set(),
                         "已发布节目缺 c1 会采样失败、整屏回落到主题默认蓝")
        for slug, hex_value in tints.items():
            if slug not in published:
                continue
            rgb = tuple(int(hex_value[i:i + 2], 16) for i in (1, 3, 5))
            self.assertLessEqual(max(rgb), 0x7A, f"{slug} 的 c1 太亮，暗色主题会发灰")


class CoverTintTokenTests(unittest.TestCase):
    """主题 CSS 里引用的 --ct-a-* 必须真有定义。

    2026-12-12：`.mt-sht-field:focus-within` 与 `.mt-share-art` 写了
    `var(--ct-a-30)`，原型只有 .04/.06/.10/.14/.22/.28 六档，整条声明在计算期
    静默作废（控制台零报错），聚焦框和分享卡封面块都少一层。
    """

    def test_alpha_tokens_used_are_defined(self):
        css = strip_comments((ROOT / "themes" / "cover-tint.css").read_text(encoding="utf-8"))
        defined = set(re.findall(r"(--ct-a-\d+)\s*:", css))
        used = set(re.findall(r"var\((--ct-a-\d+)", css))
        self.assertEqual(sorted(used - defined), [],
                         "引用了未定义的 --ct-a-*，整条声明会静默失效")

    def test_player_cover_has_no_blurred_cover_layer(self):
        """原型播放封面页只有「染色 + 屏幕渐变 + 黑纱」三层，没有封面图。

        旧版在这里把 --cover-art 糊成整屏底，实测顶部从 (21,44,63) 偏成 (30,39,29)。
        再加回来会在门禁量到 filter 不是 none。
        """
        css = (ROOT / "themes" / "cover-tint.css").read_text(encoding="utf-8")
        block = re.search(r"\.mt-pcover::before\s*\{([^}]*)\}", css)
        self.assertIsNotNone(block, "播放封面页应有独立的 ::before 层")
        body = block.group(1)
        self.assertNotIn("--cover-art", body, "播放封面页不许再铺封面原图")
        self.assertNotIn("blur(", body, "播放封面页不许再糊封面（原型没有这一层）")


class TouchFocusRingTests(unittest.TestCase):
    """触屏不画焦点环：安卓 WebView 会把点按 / 脚本还原焦点也算成 :focus-visible，
    2px 白描边落在搜索框外就是「一只白框」，安卓应用没有这种焦点框（2026-12-12 反馈）。

    做法是 21 层 mtBindFocusModality() 只在键盘导航后写 `<html data-mt-kbd="1">`，
    player-mobile.css 第 54 节在它缺席时 `outline: none`。
    """

    def test_modality_flag_only_comes_from_navigation_keys(self):
        shell = strip_comments(SHELL.read_text(encoding="utf-8"))
        self.assertIn("function mtBindFocusModality()", shell)
        block = shell.split("function mtBindFocusModality()", 1)[1].split("\n}", 1)[0]
        self.assertIn("mtKbdBound", block, "只绑一次，重复调用会叠监听")
        self.assertIn("dataset.mtKbd = '1'", block, "键盘导航要能把焦点环放回来")
        self.assertIn("delete root.dataset.mtKbd", block, "指针 / 触摸一按下就要摘掉键盘态")
        self.assertIn("pointerdown", block)
        self.assertIn("touchstart", block)
        nav = re.search(r"const NAV_KEY = /([^/]+)/;", block)
        self.assertIsNotNone(nav, "缺少键盘导航判据")
        pattern = nav.group(1)
        self.assertIn("Tab", pattern)
        self.assertIn("ArrowLeft", pattern)
        self.assertNotIn("Enter", pattern, "Enter / Space 是激活键，不是导航键")
        self.assertNotIn("KeyA", pattern, "字符键不能点亮键盘态（软键盘打字会发 keydown）")

    def test_rule_suppresses_ring_without_keyboard_flag(self):
        css = strip_comments((ROOT / "site" / "player-mobile.css").read_text(encoding="utf-8"))
        match = re.search(
            r'html\[data-ui="mobile"\]:not\(\[data-mt-kbd="1"\]\)[^{]*\{([^}]*)\}',
            css,
        )
        self.assertIsNotNone(match, "缺少「触摸态收焦点环」规则（第 54 节）")
        self.assertIn("outline: none", match.group(1))
        self.assertIn(":focus-visible", match.group(0), "必须只压 :focus-visible，别动普通 :focus")

    def test_theme_ring_is_not_important(self):
        """主题里那圈纯白一旦写成 !important，第 54 节的收环会被压掉、白框在触屏上复现。"""
        theme = strip_comments((ROOT / "themes" / "cover-tint.css").read_text(encoding="utf-8"))
        match = re.search(
            r"html\[data-theme\]\[data-ui=\"mobile\"\] button:focus-visible[^{]*\{([^}]*)\}",
            theme,
        )
        self.assertIsNotNone(match, "主题的可见焦点环规则被删了？")
        self.assertNotIn("!important", match.group(1), "焦点环不许用 !important，否则触摸态收不回来")


class CoverTintDockContractTests(unittest.TestCase):
    """cover-tint 三段底栏的回归（2026-12-13 真机两轮反馈）：

    1. 宿主骨架的 #dockPill 没有 data-dockkey，长按判定 closest('[data-dockkey]')
       永远命不中 → 「没法长按出菜单」；
    2. 展开态三格（播客 / 电台 / 搜索）各自也要能长按出对应菜单；
    3. 不给「下箭头」收起钮：展开后过 5 秒没操作自动回到 compact；
    4. 顶栏 .mt-tb-actions 没有间距，两枚 38 的圆钮贴成 0 gap；
    5. 长按胶囊时 WebView 会选中标题、叠一条原生「复制/全选」选择条。
    """

    def test_host_pill_gets_dockkey_and_contextmenu_path(self):
        js = strip_comments((ROOT / "src" / "player-js" / "23-cover-tint.js").read_text(encoding="utf-8"))
        self.assertIn("pill.setAttribute('data-dockkey', 'pill')", js,
                      "宿主 #dockPill 没有 data-dockkey，长按判定永远命不中")
        self.assertIn("addEventListener('contextmenu'", js,
                      "安卓长按会先发 contextmenu，缺这条路真机时灵时不灵")

    def test_expanded_tabs_expose_each_menu(self):
        """三格必须各带 data-dockkey（原型 keyOf：wall→library / radio / search），
        否则展开态只有胶囊能长按，三格长按毫无反应。"""
        js = strip_comments((ROOT / "src" / "player-js" / "23-cover-tint.js").read_text(encoding="utf-8"))
        block = js.split("function ctTabsHTML()", 1)[1].split("\n}", 1)[0]
        self.assertIn("data-dockkey=\"' + menu + '\"", block,
                      "三格没有 data-dockkey，长按判定命不中")
        for pair in ("['wall', '播客', 'i-library', 'library']",
                     "['radio', '电台', 'i-radio', 'radio']",
                     "['search', '搜索', 'i-search', 'search']"):
            self.assertIn(pair, block, "三格到菜单键的映射变了：%s" % pair)

    def test_expanded_dock_autocollapses_without_chevron(self):
        """用户明确要求：不要下箭头按钮，过一段时间没操作自动收回。"""
        js = strip_comments((ROOT / "src" / "player-js" / "23-cover-tint.js").read_text(encoding="utf-8"))
        sync = js.split("function syncDock()", 1)[1].split("\n}", 1)[0]
        self.assertNotIn("#i-chev-d", sync, "展开态不许再换下箭头收起图标")
        self.assertNotIn("收起底栏", sync, "展开态不许再有「收起底栏」按钮语义")
        self.assertIn("armDockIdle()", sync, "展开态没有启动闲置收起计时")
        self.assertIn("DOCK_AUTOCOLLAPSE_MS", js, "缺少自动收回时长常量")
        idle = js.split("function armDockIdle()", 1)[1].split("\n}", 1)[0]
        self.assertIn("setTimeout", idle)
        self.assertIn("'compact'", idle, "到点必须真的落回 compact")
        theme = strip_comments((ROOT / "themes" / "cover-tint.css").read_text(encoding="utf-8"))
        self.assertIn('[data-dock="tabs"] > .mt-ib {', theme,
                      "展开态两枚圆钮都应收起（收回交给闲置计时，不是圆钮）")

    def test_header_actions_have_gap(self):
        css = strip_comments((ROOT / "site" / "player-mobile.css").read_text(encoding="utf-8"))
        match = re.search(r'html\[data-ui="mobile"\] \.mt-tb-actions \{[^}]*\}', css)
        self.assertIsNotNone(match, "缺少 .mt-tb-actions 的移动端规则")
        self.assertIn("gap: 8px", match.group(0), "两枚圆钮原来 gap 是 normal，贴在一起")

    def test_dock_text_is_not_selectable(self):
        """长按胶囊弹菜单时，WebView 会先把标题当文本选中，再叠一条原生「复制/全选」
        选择条；contextmenu 的 preventDefault 管不到原生 action mode，只能禁选中。"""
        theme = strip_comments((ROOT / "themes" / "cover-tint.css").read_text(encoding="utf-8"))
        match = re.search(r'html\[data-theme\]\[data-ui="mobile"\] \.dock\[data-mtct\] \{[^}]*\}', theme)
        self.assertIsNotNone(match, "缺少 cover-tint 底栏基础规则")
        self.assertIn("user-select: none", match.group(0),
                      "底栏文字可选中 → 长按胶囊会多出「复制/全选」原生选择条")
        self.assertIn("-webkit-touch-callout: none", match.group(0),
                      "iOS/WebView 长按菜单要走 touch-callout 关掉")


class CoverTintDockMenuBehaviorTests(unittest.TestCase):
    """底栏二级菜单的交互规则（2026-12-13 浏览器取证，原型 app.js 2542-2554 / 1917 / 2640）：

    1. 菜单开着时，菜单外任何点击只收菜单 + 吞掉点击：点卡片不该顺手跳页，
       点底栏自己不该切页 / 收起；
    2. Esc / 安卓返回先收菜单，不退回上一页；
    3. 底栏「搜索」只导航，不改播客库形态（原型 data-route="search"）；
    4. aria-expanded 跟着菜单开合；胶囊菜单的行是真功能；
    5. 单集页封面即入口（.mp-eph）。
    """

    def setUp(self):
        self.js = strip_comments(
            (ROOT / "src" / "player-js" / "23-cover-tint.js").read_text(encoding="utf-8"))

    def test_menu_outside_click_only_closes_the_menu(self):
        outside = self.js.split("if (dockMenuOpen()) {", 1)[1].split("return;", 1)[0]
        self.assertIn("closeDockMenu()", outside,
                      "菜单外点击没有先收菜单：会带着悬着的菜单继续跳页")
        self.assertIn("stopImmediatePropagation()", outside,
                      "菜单外点击没被吞掉：同一 document 上的其他委托（视图切换 / 卡片跳页）照样会响应")
        self.assertIn("preventDefault()", outside,
                      "菜单外点击没被吞掉：卡片 / 底栏会顺手响应这次点击")

    def test_search_button_does_not_touch_the_library_view(self):
        branch = self.js.split('const search = el.closest(\'[data-mtct-dock="search"]\');', 1)[1].split("return;", 1)[0]
        self.assertIn("navigate('search')", branch, "搜索圆钮必须导航到搜索页")
        self.assertNotIn("setLibView", branch, "搜索圆钮不许顺手改播客库形态")
        self.assertNotIn("libView =", branch, "搜索圆钮不许顺手把 libView 弹回封面墙")

    def test_menu_rows_are_real_actions(self):
        block = self.js.split("function runMenuRow(row)", 1)[1].split("\n}", 1)[0]
        self.assertIn("mtPcAction(row.dataset.dmPcs)", block,
                      "睡眠 / 倍速行没有走播放页那张浮层")
        self.assertIn("mtPcAction('share')", block, "分享行没有打开分享抽屉")
        self.assertIn("mtClearRecentSearches()", block, "清空最近搜索没有走真实现")
        self.assertIn("toggleFavorite(", block, "收藏行没有直接翻转收藏")
        for path in (ROOT / "src" / "player-js").glob("*.js"):
            code = strip_comments(path.read_text(encoding="utf-8"))
            self.assertNotIn("myt-recent-search", code,
                             "清空最近搜索写错键（真键是 myt-search-recent）：%s" % path.name)

    def test_pill_body_opens_the_player(self):
        """原型胶囊 data-act="openPlayer"；宿主只把焦点丢给桌面 #play，
        手机上看不见任何变化——收起播放页后就没有入口能回去了。"""
        click = self.js.split("if (el.closest('#dockPill')", 1)[1].split(
            "if (el.closest('[data-mtct-next]')", 1)[0]
        self.assertIn("navigate('player'", click, "胶囊本体没有导航到播放页")
        self.assertIn("currentEpisode()", click, "胶囊导航必须带当前这一集")
        # 原型 openPlayer 的 isLive 分支：在听直播时进直播页，而不是某一集的播放页。
        self.assertIn("ctLiveOpen(", click, "直播态点胶囊没有进直播页（原型 isLive 分支）")

    def test_live_pill_menu_swaps_rows(self):
        """原型 dockMenuHTML 的 isLive 分支：正在听直播时胶囊菜单换成
        「正在直播 / 电台详情 / 排行榜 / 分享」；睡眠 / 倍速 / 收藏是单集播放页的动作。"""
        rows = self.js.split("if (key === 'pill')", 1)[1].split("if (key === 'radio')", 1)[0]
        live = rows.split("const cur = currentEpisode()", 1)[0]
        self.assertIn("liveStation()", live, "胶囊组没有判直播态")
        self.assertIn("'电台详情'", live, "直播态缺少「电台详情」行")
        self.assertIn("'分享'", live, "直播态缺少「分享」行")
        self.assertNotIn("'睡眠定时'", live, "直播态不该再出现睡眠定时")
        self.assertNotIn("'收藏这一集'", live, "直播态不该再出现收藏")
        self.assertIn("'正在直播'", self.js, "直播态菜单标题没有写「正在直播」")
        act = self.js.split("if (act === 'station')", 1)[1].split("if (act === 'pcs')", 1)[0]
        self.assertIn("ctStationOpen(", act, "「电台详情」行没有进电台详情页")

    def test_share_in_live_points_at_the_radio_page(self):
        """直播时「正在播放」是伪 current（show.slug='radio'、id='radio:<台>'）：
        照单集拼出来是 #/episode/radio/radio%3A…，点开是空页。空值守卫也不能写成
        `mtPcCurrent() || {}`——它让 `if (!cur)` 永远不成立，会直接抛 TypeError。"""
        shell = strip_comments(SHELL.read_text(encoding="utf-8"))
        fn = shell.split("function mtShareContext()", 1)[1].split("function mtCopyText", 1)[0]
        self.assertIn("state.stream", fn, "分享上下文没有认直播态")
        self.assertIn("'#/radio'", fn, "直播分享没有指向电台页（会拼出 #/episode/radio/radio%3A…）")
        self.assertIn("const cur = mtPcCurrent();", fn,
                      "空值守卫被 || {} 短路了：没有当前单集时会抛 TypeError")
        self.assertNotIn("mtPcCurrent() || {}", fn)

    def test_menu_tracks_aria_expanded(self):
        fn = self.js.split("function setDockMenuAria(key)", 1)[1].split("\n}", 1)[0]
        self.assertIn("aria-expanded", fn)
        self.assertIn("el.dataset.dockkey === key", fn,
                      "aria-expanded 必须只落在按住的那颗上")
        self.assertIn("setDockMenuAria(key)", self.js, "打开菜单时没有同步 aria-expanded")
        self.assertIn("setDockMenuAria('')", self.js, "收起菜单时没有清掉 aria-expanded")

    def test_menu_has_menu_semantics(self):
        """二级菜单是 role=menu + role=menuitem，标题同时写进 aria-label：
        读屏用户长按后听到的是「正在播放，菜单」，而不是一串裸按钮。"""
        self.assertIn('id="mtCtMenu" role="menu"', self.js,
                      "底栏菜单容器缺 role=menu")
        self.assertIn('aria-label="底栏菜单"', self.js,
                      "底栏菜单容器缺默认 aria-label")
        self.assertIn('aria-label\', dockMenuTitle(key)', self.js,
                      "打开菜单时没有把标题同步到 aria-label（读屏听不到组名）")
        self.assertIn('role="menuitem"', self.js, "菜单行缺 role=menuitem")
        self.assertIn("function dockMenuTitle(key)", self.js)
        title = self.js.split("function dockMenuTitle(key)", 1)[1].split("\n}", 1)[0]
        self.assertIn("'浏览'", title, "播客组标题应为「浏览」")
        self.assertIn("'正在直播'", title, "直播态标题应为「正在直播」")

    def test_android_back_closes_the_menu_before_routing(self):
        nav = strip_comments(
            (ROOT / "src" / "player-js" / "17-mobile-nav.js").read_text(encoding="utf-8"))
        fn = nav.split("function closeTopOverlay()", 1)[1].split("const ids = overlayOpen();", 1)[0]
        self.assertIn("mtCtMenu", fn, "返回键没有把底栏菜单当成一层浮层")
        self.assertIn("closeDockMenu", fn, "返回键没有先收底栏菜单")
        self.assertIn("return true", fn)

    def test_episode_header_cover_opens_the_show(self):
        shell = strip_comments(
            (ROOT / "src" / "player-js" / "21-mobile-shell.js").read_text(encoding="utf-8"))
        self.assertIn('<div class="mp-eph" data-open-podcast=', shell,
                      "单集页封面还是静态图（原型：封面即入口 → 节目页）")


class MobileShellOverlayBackTests(unittest.TestCase):
    """Esc / 安卓返回先收主题浮层（2026-12-13 浏览器取证：分享 / 睡眠 / 榜单 / 台详情 /
    直播 / 笔记五个浮层按返回都会把整页退掉、浮层留在 body 上）。

    契约：17 的 closeTopOverlay 在宿主 OVERLAY_IDS 之前先问 21 的 mtCloseTopSheet；
    21 那一层按原型顺序一次收一层；Esc 与返回键走同一条路。
    """

    def setUp(self):
        self.nav = strip_comments((ROOT / "src" / "player-js" / "17-mobile-nav.js").read_text(encoding="utf-8"))
        self.shell = strip_comments(SHELL.read_text(encoding="utf-8"))

    def test_android_back_closes_shell_sheets_before_routing(self):
        self.assertIn("lazyFn('21-mobile-shell', 'mtCloseTopSheet')", self.nav,
                      "17 没有把 21 的浮层收口接进返回链路")
        fn = self.nav.split("function closeTopOverlay()", 1)[1].split("const ids = overlayOpen();", 1)[0]
        self.assertIn("lazyCloseShellSheet()", fn,
                      "返回键没有先问主题浮层：会直接退页，浮层留在屏幕上")
        self.assertIn("return true", fn)
        esc = self.nav.split("if (event.key !== 'Escape') return;", 1)[1].split("});", 1)[0]
        self.assertIn("closeTopOverlay()", esc,
                      "Esc 没有走「先收浮层」那条路（外接键盘用户没法关掉浮层）")

    def test_every_shell_sheet_has_a_close_path(self):
        fn = self.shell.split("function mtCloseTopSheet()", 1)[1].split("\n}", 1)[0]
        for piece in ("mtCtMenu", "mtRdSheetClose()", "mtNoteSheet(false)", "mtRadioAdd",
                      "ctLiveClose()", "ctStationClose()", "mtChartSheetOpen(false)", "mtPcSheet"):
            self.assertIn(piece, fn, "mtCloseTopSheet 漏了 %s：按返回收不掉这一层" % piece)
        self.assertEqual(self.shell.count("mtCloseTopSheet }"), 2,
                         "mtCloseTopSheet 必须同时出现在 export 与 registerLayer 里，lazyFn 才拿得到")

    def test_sub_toggle_skips_confirm_on_mobile(self):
        bridge = strip_comments(
            (ROOT / "src" / "player-js" / "10-desktop-bridge-tail.js").read_text(encoding="utf-8"))
        branch = bridge.split("if (el.dataset.subToggle) {", 1)[1].split("if (el.dataset.removeSub)", 1)[0]
        self.assertIn("dataset.ui !== 'mobile'", branch,
                      "退订在手机上仍会弹原生 confirm：WebView 会冻住渲染线程，原型是点一下立刻切换")
        self.assertIn("ask && !confirm(", branch,
                      "confirm 没有挂在 ask 上：手机分支照样会弹")
        self.assertIn("showToast('已取消订阅", branch)

    def test_radio_add_button_opens_the_station_sheet(self):
        handler = self.shell.split("if (!event.target.closest('[data-mtadd]')) return;", 1)[1].split("});", 1)[0]
        self.assertIn("'radio'", handler, "电台页的「＋（添加电台）」没有按路由分流")
        self.assertIn("mtRadioAddSheet()", handler,
                      "「添加电台」打开了播客的添加订阅抽屉（标签与落点对不上）")

    def test_downloads_refresh_reports_a_result(self):
        branch = self.shell.split("if (which === 'downloads') {", 1)[1].split("if (which === 'local')", 1)[0]
        self.assertIn("refreshOffline", branch, "刷新下载没有走真实现")
        self.assertIn("paintDownloadsMobile()", branch, "刷新完没有重画列表")
        self.assertIn("showToast(", branch,
                      "刷新下载没有任何反馈：列表没变时用户看到的是「点了没反应」")
        self.assertIn("canDl ? '' : ' disabled'", self.shell,
                      "「下载当前单集」在无在播单集时应置灰（原型同款），不是静默死键")


class ReaderLyricFollowTests(unittest.TestCase):
    """歌词视图的当前句必须回到视线；当前句跑出屏幕等于「播到哪了不知道」。"""

    def test_active_cue_is_scrolled_only_when_it_changes(self):
        shell = strip_comments(SHELL.read_text(encoding="utf-8"))
        block = shell.split("function mtRdSyncLyric()", 1)[1].split("\n}", 1)[0]
        self.assertIn("mtRdLastActive", block, "缺少「当前句变了才滚」的去重变量，逐词 class 会让页面抖")
        self.assertIn("lazyFn('12-subtitle', 'scrollCue')", block,
                      "当前句没有调用既有 scrollCue，阅读层不会跟着播放走")
        self.assertIn("if (index !== mtRdLastActive)", block,
                      "必须只在 active index 改变时滚动，不能每次 MutationObserver 回调都滚")
        open_block = shell.split("function mtSetReaderMode(open)", 1)[1].split("\n}", 1)[0]
        self.assertIn("mtRdLastActive = -1", open_block,
                      "重新打开阅读层要允许再滚一次，否则上次的位置会锁死")


class SettingsDetailAndRadioFallbackTests(unittest.TestCase):
    """设置行必须走「点行 → 二级详情」（下拉 / 文本 / 滑块 / 按钮 / 按钮组）；
    电台台标 403 必须有首字母兜底。"""

    def test_setting_select_rows_open_a_detail_sheet(self):
        shell = strip_comments(SHELL.read_text(encoding="utf-8"))
        self.assertIn("function mtDecorateSettingSelects(page)", shell)
        self.assertIn("function mtSettingSelectSheet(row)", shell)
        self.assertIn("mt-sht-row", shell, "详情必须复用设置抽屉的列表行，而不是另造一套")
        self.assertIn("sel.selectedIndex = idx", shell, "抽屉选项要写回原 select")
        css = (ROOT / "site" / "player-mobile.css").read_text(encoding="utf-8")
        self.assertIn("setting-row.mt-set-link > select", css)
        self.assertIn("display: none;", css, "行内 select 在手机端必须收起，改成点行开详情")

    def test_all_setting_control_rows_open_a_detail_sheet(self):
        shell = strip_comments(SHELL.read_text(encoding="utf-8"))
        for fn in ("mtSettingFieldSheet", "mtSettingRangeSheet", "mtSettingActionSheet"):
            self.assertIn("function " + fn + "(row)", shell)
        # 五类控件都要被识别；开关仍就地拨，不进详情
        for needle in ('input[type="text"]', 'input[type="password"]', 'input[type="number"]',
                       'input[type="range"]', 'button.btn', ".btn"):
            self.assertIn(needle, shell)
        self.assertIn("mt-set-hidden", shell, "原控件在手机端必须收起，保存真相源仍是它")
        self.assertIn("sel.selectedIndex = idx", shell)
        css = (ROOT / "site" / "player-mobile.css").read_text(encoding="utf-8")
        self.assertIn(".mt-set-hidden", css)
        self.assertIn("display: none !important", css)
        # 文本右值不能把长 URL 原样摊在标题旁边
        self.assertIn("new URL(source).host", shell)
        self.assertIn("已保存", shell)

    def test_radio_logo_403_falls_back_to_initials(self):
        shell = strip_comments(SHELL.read_text(encoding="utf-8"))
        tint = strip_comments((ROOT / "src" / "player-js" / "23-cover-tint.js").read_text(encoding="utf-8"))
        self.assertIn('onerror="this.remove()"', shell,
                      "电台详情/直播台标 onerror 必须摘掉破图，底下的首字母台花还在")
        self.assertIn("function wallRadioArt(station)", tint)
        self.assertIn("mp-cell-art-gen mp-rchan", tint,
                      "电台墙必须画生成台花，不能依赖远端台标；403 时墙仍是完整的")
        radio = strip_comments((ROOT / "src" / "player-js" / "20-radio.js").read_text(encoding="utf-8"))
        self.assertIn("img.addEventListener('error'", radio,
                      "列表/正在播条的台标也要有 error 摘除")


class EmptyAndErrorStateTests(unittest.TestCase):
    """空态 / 错误态：没有数据时不能只剩一句话，失败时要能看见、能重试。

    这一类的共同点是「静态代码看起来没错」：空态确实画了一句文案、错误确实写进了
    store，只是手机壳没读、或者出口指向界面上不存在的按钮。2026-12-13 实测：
    cover-tint 首页/播客库空态只有一行 14px 灰字（y=116 h=46 w=375，0 个按钮）；
    电台断网后 17 秒一直停在「正在拉电台目录…」，之后静默换成公共台，既不说原因
    也没有重试入口。
    """

    def test_subscription_empty_state_has_two_real_exits(self):
        shell = strip_comments(SHELL.read_text(encoding="utf-8"))
        self.assertIn("function mtEmptySubsHTML()", shell)
        self.assertIn('data-route="discover"', shell, "空态要去得了发现页")
        self.assertIn('data-mt-onboard="rss"', shell, "空态要能直接添加订阅")
        self.assertGreaterEqual(
            shell.count("mtEmptySubsHTML()"), 3,
            "首页墙 / 播客库墙 / 播客库筛选空态都要用它，别再各写一句灰字",
        )

    def test_stats_and_history_empty_states_offer_a_way_out(self):
        shell = strip_comments(SHELL.read_text(encoding="utf-8"))
        self.assertRegex(
            shell, r"还没有足够的收听记录[\s\S]{0,240}?data-route=\"library\"",
            "统计空态要有「去播客库」出口",
        )
        self.assertRegex(
            shell, r"还没有收听记录。播放任意一集[\s\S]{0,240}?data-route=\"library\"",
            "历史空态要有「去播客库」出口",
        )

    def test_radio_error_is_visible_and_retryable(self):
        shell = strip_comments(SHELL.read_text(encoding="utf-8"))
        self.assertIn("const errHTML = store.error", shell,
                      "手机壳必须读 radioStore.error（以前完全不读，断网看着像加载完了）")
        self.assertIn("data-mt-radio-retry", shell, "错误条要给重试入口")
        self.assertRegex(
            shell, r"data-mt-radio-retry[\s\S]{0,500}?radioLoad",
            "「重试」必须真的重拉目录，不能只给一句 toast",
        )
        radio = strip_comments((ROOT / "src" / "player-js" / "20-radio.js").read_text(encoding="utf-8"))
        self.assertNotIn("先放内置公共台：' +", radio,
                         "错误文案不能拼 err.message：那是 Failed to fetch / error sending request 这类英文原文")
        self.assertIn("console.warn('[radio] 目录加载失败'", radio,
                      "原始错误要给控制台留证据")

    def test_render_failure_shows_chinese_retry_instead_of_dev_error(self):
        """渲染抛异常时不能把 `ERR TypeError: …` 直接写到屏幕上。

        2026-12-14 静态扫出 4 处（收听模式 / 收件箱 / 历史 / 收藏）：
        `} catch (err) { host.textContent = 'ERR ' + err.message; }`——用户看到的是
        一屏英文和空页面，也没有任何重试入口。
        """
        shell = strip_comments(SHELL.read_text(encoding="utf-8"))
        self.assertNotIn("'ERR ' + err.message", shell, "界面上不许出现 ERR 英文原文")
        self.assertIn("function mtPaintFailed(host, err, again)", shell)
        self.assertIn("这一页没画出来，重试一下", shell, "失败页要用人话")
        self.assertIn("console.warn('[shell] 页面渲染失败'", shell, "原始堆栈留给控制台")
        self.assertGreaterEqual(
            shell.count("mtPaintFailed(host, err, paint"), 4,
            "四处宿主渲染都要走同一个兜底，别再各写一行 ERR",
        )

    def test_radio_list_empty_state_names_the_real_reason(self):
        """电台列表态的兜底文案不能一律写「还没有收藏的电台」。

        2026-12-14 实测：非墙态点「谈话」分类没有结果时，列表区写的是
        「还没有收藏的电台」——用户会以为收藏丢了，其实只是这个分类没台；
        目录还在路上时也写同一句，看起来像加载完了。
        """
        shell = strip_comments(SHELL.read_text(encoding="utf-8"))
        self.assertIn("'<div class=\"mp-empty\">' + (emptyLabel || '正在拉电台目录…')", shell,
                      "列表空态要按 emptyLabel 区分「分类为空 / 还没收藏 / 正在加载」")
        self.assertNotIn("'<div class=\"mp-empty\">还没有收藏的电台</div>'", shell,
                         "硬编码的「还没有收藏的电台」会让别的分类背错锅")

    def test_chart_errors_are_translated(self):
        catalog = strip_comments(
            (ROOT / "src" / "player-js" / "06-catalog-feeds-search.js").read_text(encoding="utf-8")
        )
        self.assertIn("function chartErrorText(err)", catalog)
        self.assertNotIn("'Apple 榜单：' +", catalog)
        self.assertNotIn("'Apple 分类榜：' +", catalog)
        self.assertIn("网络连不上，稍后再试", catalog)

    def test_favorites_copy_does_not_name_a_ghost_button(self):
        shell = strip_comments(SHELL.read_text(encoding="utf-8"))
        self.assertNotIn("☆ 收藏", shell, "手机单集页那颗芯片叫「收藏」，不是「☆ 收藏」")
        self.assertIn("在单集页点「收藏」", shell)
        self.assertRegex(
            shell, r"还没有书签。阅读页[\s\S]{0,240}?data-route=\"library\"",
            "书签有出口的那一支也要给真按钮（模块开着时原来只有一句说明）",
        )

    def test_idle_dock_pill_has_no_broken_image_or_episode_placeholder(self):
        player = strip_comments(
            (ROOT / "src" / "player-js" / "09-player-integration.js").read_text(encoding="utf-8")
        )
        self.assertIn("data:image/gif;base64", player,
                      "没有封面时要给透明像素：cover-tint 的 display:block!important 会画碎图")
        self.assertIn("还没有在播的单集", player,
                      "空闲胶囊不能抄骨架占位「从剧集列表选一集 / EPISODE —」")
        self.assertIn("去播客库挑一集", player)

    def test_local_file_rows_are_playable(self):
        """本地文件行必须真的带 data-play-episode。

        2026-12-13 实测：`const attrs = ...` 算出来了，return 却写死
        `'<div class="mp-row">'`——属性没落进 DOM，整行点了没反应，
        只剩下行尾 × 能删。静态看「渲染了列表」完全正常。
        """
        shell = strip_comments(SHELL.read_text(encoding="utf-8"))
        self.assertIn("'<div class=\"mp-row\" ' + attrs", shell,
                      "本地文件行的 attrs 必须拼进 DOM，否则整行是死键")
        self.assertRegex(
            shell, r"data-play-episode[^\n]{0,120}local-files",
            "本地音频行要指向 local-files 的播放链路",
        )

    def test_audio_failure_copy_is_actionable(self):
        """播放失败的提示要告诉用户做什么，而不是甩一个错误码。

        2026-12-14 探针实测：指向已删除文件的本地单集，toast 是
        「音频加载失败（错误码 4），点击提示可重试。」——错误码 4 是
        MEDIA_ERR_SRC_NOT_SUPPORTED，用户看不出该重新导入还是再试一次。
        2026-12-15 又实测：手机上整条 toast 是 `pointer-events:none`（盖住播放页芯片时
        点击要能穿透），「点这条提示重试」在手机上是句空话——必须给一颗真按钮。
        """
        reader = strip_comments(
            (ROOT / "src" / "player-js" / "01-theme-reader-shell.js").read_text(encoding="utf-8")
        )
        self.assertNotIn("'（错误码 ' + code + '）'", reader, "界面不要露错误码")
        self.assertIn("本机文件可能被移动或删除", reader, "本地文件失败要说清原因")
        self.assertIn("点「重试」再试一次", reader, "在线失败要指向界面上真有的那颗按钮")
        self.assertIn("console.warn('[audio] load failed'", reader, "错误码留给控制台")
        block = reader.split("function audioFail(code)", 1)[1].split("\n}", 1)[0]
        self.assertIn("label: '重试'", block, "失败提示要带可点的「重试」，不能只写「点这条提示」")
        self.assertIn("retryCurrentAudio()", block, "「重试」要真的重拉音频")

    def test_corrupt_local_storage_shape_does_not_crash_the_app(self):
        """形状不对的 `myt-notes` / `myt-favorites` 不能让启动或播放抛异常。

        2026-12-14 探针实测：`myt-notes` 是 `{}` 时，点本地文件那集得到
        「这一集打不开：(app.notes || []).filter is not a function」——文件本身没坏，
        是读取侧没做形状容错；`new Set({})` 还会在启动时直接抛（不可迭代）。
        """
        catalog = strip_comments(
            (ROOT / "src" / "player-js" / "06-catalog-feeds-search.js").read_text(encoding="utf-8")
        )
        self.assertIn("const asArr = value => Array.isArray(value) ? value : []", catalog)
        self.assertIn("const asObj = value => value && typeof value === 'object'", catalog)
        self.assertIn("app.notes = asArr(readJSON(NOTE_KEY, []))", catalog)
        self.assertIn("new Set(asArr(readJSON(FAV_KEY, [])).filter(key => typeof key === 'string'))", catalog)

    def test_body_bound_markers_do_not_collide_with_selectors(self):
        """`document.body.dataset.foo = '1'` 会落成 `data-foo`，被 `closest('[data-foo]')` 命中。

        2026-12-14 实测：电台「重试」的绑定标记写成 `dataset.mtRadioRetry`，body 上
        于是挂了 `data-mt-radio-retry="1"`；捕获阶段的
        `event.target.closest('[data-mt-radio-retry]')` 对**任何**点击都命中 body，
        每个 click 都被 stopPropagation 截住——首页/统计/播客库空态的按钮全部「可命中
        但点了没反应」，整轮只有捕获阶段的动作还能跑。
        """
        shell = strip_comments(SHELL.read_text(encoding="utf-8"))
        markers = set(re.findall(r"document\.body\.dataset\.([A-Za-z0-9_]+)\s*=", shell))
        self.assertTrue(markers, "找不到 body 上的绑定标记")
        for name in sorted(markers):
            kebab = "data-" + re.sub(r"([A-Z])", lambda m: "-" + m.group(1).lower(), name)
            self.assertNotIn(
                "'" + kebab + "'", shell,
                f"body 绑定标记 dataset.{name} 落成 {kebab}，会和 closest('[{kebab}]') 撞车，"
                "整站点击都停在这一层；标记名要加 -bound 后缀",
            )
            self.assertNotIn('"' + kebab + '"', shell,
                             f"body 绑定标记 {kebab} 与选择器同名，closest 会命中 body")


class BrokenStoredDataTests(unittest.TestCase):
    """坏掉的本地数据不能让页面崩、不能画出死行、不能把用户困在空播放器里。

    2026-12-14 用 `.tmp-audit/bad-data-probe.mjs` 逐键写坏 localStorage 实跑出来的：
    `myt-subs` 是对象 → 启动 `.map is not a function`；一条查不到的订阅 → 封面墙铺满
    305 个无主空封面；`myt-progress` 是数组 → 历史页一行标题 `undefined` 死条目；
    `myt-inbox` 是数字 → `rows.map is not a function`；本地文件记录丢了 localPath →
    点进去停在 00:00，没有任何提示。
    """

    def setUp(self):
        self.store = strip_comments((ROOT / "src" / "player-js" / "15-store.js").read_text(encoding="utf-8"))
        self.catalog = strip_comments(
            (ROOT / "src" / "player-js" / "06-catalog-feeds-search.js").read_text(encoding="utf-8"))
        self.nav = strip_comments(
            (ROOT / "src" / "player-js" / "05-transport-transcript-nav.js").read_text(encoding="utf-8"))
        self.shell = strip_comments(SHELL.read_text(encoding="utf-8"))
        self.reader = strip_comments(
            (ROOT / "src" / "player-js" / "01-theme-reader-shell.js").read_text(encoding="utf-8"))
        self.gestures = strip_comments(
            (ROOT / "src" / "player-js" / "16-mobile-gestures.js").read_text(encoding="utf-8"))

    def test_unresolvable_subscription_is_pruned(self):
        self.assertRegex(self.store, r"defineStore\('myt-subs',\s*\{\s*version:\s*2",
                         "订阅表的形状收敛留在 15-store：它不知道目录，按 key 删会丢掉"
                         "只有 feedUrl 的老订阅（store-migrations.test.mjs 钉着这条）")
        self.assertIn("const rawSubs = readJSON(SUBS_KEY, []);", self.catalog,
                      "订阅表被写成对象时不能再直接 .map")
        self.assertIn("asArr(rawSubs)", self.catalog)
        self.assertIn("String(rec.feed || rec.feedUrl || rec.url || '')", self.catalog,
                      "老记录可能只有 feedUrl：要按 feed 补出 key，别静默丢掉")
        self.assertIn("if (!key && feed) { key = extSlug(feed); repaired = true; }", self.catalog)
        self.assertIn("filter(rec => rec.key && (rec.builtin || rec.feed))", self.catalog,
                      "查不到节目、又没有 feed 的记录既不能刷新也不能播放，要剔掉")
        self.assertIn("if (repaired || app.subs.length !== rows.length) {", self.catalog,
                      "剔掉/修好的记录要落盘，否则每次启动重新算、计数和列表还不同源")
        self.assertIn("[subs] 已清理无法解析的订阅记录", self.catalog)

    def test_progress_table_shape_is_converged(self):
        self.assertRegex(self.store, r"defineStore\('myt-progress',\s*\{\s*version:\s*3")
        self.assertIn("if (!value || typeof value !== 'object' || Array.isArray(value)) return {};", self.store,
                      "数组不是进度表：历史页会把 0/1/2 当节目键")
        self.assertIn("t: num(item.t)", self.store, "t/d 要收敛成有限数字")
        self.assertIn("Array.isArray(parsed) ? parsed : {}", self.reader,
                      "progressAll 的内存缓存也要挡数组")
        self.assertIn("(Number(rec.t) > 0 || Number(rec.d) > 0)", self.shell,
                      "历史页只画有进度的记录，t/d 都没有的是死条目")
        self.assertNotIn("esc(rec.title)", self.shell, "标题缺字段时不能直接 esc(undefined)")

    def test_inbox_and_stats_tolerate_scalar_rows(self):
        self.assertIn("const rows = Array.isArray(app.inbox) ? app.inbox", self.shell)
        self.assertIn("rows.filter(item => item && typeof item === 'object').map(item =>", self.shell)
        self.assertIn("const records = Object.entries(all)\n    .filter(([, item]) => item && typeof item === 'object'", self.shell,
                      "统计页也不能对数字/数组记录做 spread")
        self.assertIn("const slug = String(key).split(':')[0]", self.shell,
                      "「听最多的节目」要查显示名，不能把 smartless:ep1 这种内部键印在榜上")
        self.assertIn("byShow.set(name, { name, seconds:", self.shell,
                      "榜单按节目聚合：拿整串进度键当 Map 键会把同一档的两集画成两行同名条目")

    def test_local_episode_without_a_source_is_not_a_silent_player(self):
        self.assertIn("if (show.local && !ep.localPath && !ep.url)", self.nav,
                      "本地记录有 id 不等于有可播放源：没有 src 就不会触发 error 事件")
        self.assertIn("offlineKeyOf(show.slug, ep.id)", self.nav)
        self.assertIn("这个本地文件已经打不开了（可能被移动或删除）", self.nav)
        self.assertIn("const target = playTarget(key, ep);", self.gestures,
                      "手机点击层要先确认能播，别把用户推进停在 00:00 的播放页")
        self.assertIn("if (target && target.ok === false) return;", self.gestures)


class ToastPresentationTests(unittest.TestCase):
    """提示条（snackbar）的三处实测缺陷：半屏宽度、点不动的动作按钮、语义色失效。

    2026-12-15 探针（`.tmp-audit/toast-probe.mjs`，375×834）：

    - `left:50%` + `translate(-50%)` 把收缩宽度卡在半屏，长文案正文只有 187.5px、
      挤成三行窄胶囊（圆角 999 变豆形、文字 `text-align:start`）；
    - 手机上整份 `player.css` 是 disabled 的，`.toast-text/.toast-act` 在
      `player-mobile.css` 里根本没有样式：撤销是 26×18 裸文字、换到第二行；容器又是
      `pointer-events:none`（盖住播放页芯片时要能穿透），合成触摸后回调 0 次；
    - `showToast(text,'warn')` 43 处把类型当毫秒数，`.toast.err/.warn` 从没生效。
    """

    MOBILE_CSS = ROOT / "site" / "player-mobile.css"
    READER = ROOT / "src" / "player-js" / "01-theme-reader-shell.js"

    def toast_rule(self, pattern=r"(?m)^\.toast \{(.*?)\}"):
        css = self.MOBILE_CSS.read_text(encoding="utf-8")
        m = re.search(pattern, css, re.S)
        self.assertIsNotNone(m, "player-mobile.css 里找不到 .toast 基础规则")
        return m.group(1)

    def test_mobile_toast_uses_the_whole_width(self):
        rule = self.toast_rule()
        self.assertNotIn("left: 50%", rule,
                         "left:50% 会把收缩宽度卡在半屏：长文案被挤成三行窄胶囊（实测 187.5px）")
        self.assertIn("left: 20px", rule)
        self.assertIn("right: 20px", rule)
        self.assertIn("width: fit-content", rule)
        self.assertIn("margin: 0 auto", rule)
        self.assertIn("overflow-wrap: anywhere",
                      self.MOBILE_CSS.read_text(encoding="utf-8"),
                      "长英文/长路径要能断行，否则会把提示条撑出屏幕")

    def test_mobile_toast_action_button_is_clickable(self):
        rule = self.toast_rule()
        self.assertIn("pointer-events: none", rule,
                      "提示条容器必须继续吃不到点击（曾盖住播放页芯片条）")
        act = self.toast_rule(r"(?m)^\.toast-act \{(.*?)\}")
        self.assertIn("pointer-events: auto", act,
                      "容器 none 时动作按钮必须单独放开命中，否则「撤销」是死键")
        self.assertIn("min-height: 30px", act, "动作按钮要够大，不能是 26×18 的裸文字")
        css = self.MOBILE_CSS.read_text(encoding="utf-8")
        self.assertIn(".toast-act::before", css, "用 ::before 把命中区补到 44px 左右")
        self.assertIn(".toast.multi", css, "换行后要补 multi（999 圆角会变豆形）")
        self.assertIn(".toast.has-act", css, "带按钮时文字靠左、按钮贴右")

    def test_show_toast_accepts_semantic_types(self):
        reader = strip_comments(self.READER.read_text(encoding="utf-8"))
        self.assertIn("const TOAST_MS", reader,
                      "语义色要走一张表（ok/warn/err 各自停留时长），不能把 'warn' 当毫秒")
        block = reader.split("function showToast(", 1)[1].split("\n}", 1)[0]
        self.assertIn("typeof typeOrMs === 'string'", block)
        self.assertIn("' ' + type", block, "类型要真的落到 className 上，.toast.err/.warn 才生效")
        self.assertNotIn("ms = 6500", block,
                         "旧的「非数字就按 6500」把 'warn' 当毫秒吞了，语义色一次都没加上")

    def test_show_toast_skips_empty_text(self):
        reader = strip_comments(self.READER.read_text(encoding="utf-8"))
        block = reader.split("function showToast(", 1)[1].split("\n}", 1)[0]
        self.assertIn("if (!body && !act) return;", block,
                      "空文案会画出一条 36×20 的空胶囊（模型/接口偶尔 throw 空 message）")
        self.assertIn("multi", block, "长文案换行要补 multi，否则 999 圆角变豆形")
        self.assertIn("has-act", block, "带动作时要有自己的布局（文字靠左、按钮贴右）")

    def test_expanded_dock_lifts_the_toast(self):
        """cover-tint 展开态底栏高 58px（实测 743–812 → 677–812），提示条会压住胶囊。"""
        tint = (ROOT / "themes" / "cover-tint.css").read_text(encoding="utf-8")
        self.assertIn('[data-ct-dock="tabs"] .toast', tint,
                      "展开态底栏下提示条要抬到胶囊上沿之上（toast 691–730 / 胶囊 677–746）")
        js = strip_comments(
            (ROOT / "src" / "player-js" / "23-cover-tint.js").read_text(encoding="utf-8"))
        self.assertIn("dataset.ctDock = mode", js,
                      "toast 与 .dock 不是兄弟节点（#shellMount vs #app），展开态要写到 <html> 上")
        self.assertIn("delete document.documentElement.dataset.ctDock", js,
                      "换主题 / 拆底栏时要摘掉，否则别的主题的提示条被抬到半空")


class UxQualityGuardTests(unittest.TestCase):
    """2026-12-16 UX 审计（`.tmp-audit/ux-quality-probe.mjs`，375/320 全 20 路由）：

    - `#miniCover` 无封面图时只剩灰底 `--surface-3`，白字首字母对比 1.14:1；
    - `--accent:#d9442b` 白字 4.36:1 / 压 `--bg` 4.18:1；强调文字类硬编码同一色；
    - 四个搜索框只有 placeholder，没有可读名称；
    - 新 N / 返回 / 取消 / 七日柱 / 直播键视觉尺寸不足 44 且不在 50 节命中区列表里。
    """

    MOBILE_CSS = ROOT / "site" / "player-mobile.css"
    PLAYER_JS = ROOT / "src" / "player-js" / "09-player-integration.js"
    CATALOG_JS = ROOT / "src" / "player-js" / "06-catalog-feeds-search.js"

    @staticmethod
    def _rgb(value: str):
        value = value.strip()
        if value.startswith("#"):
            h = value[1:]
            if len(h) == 3:
                h = "".join(c * 2 for c in h)
            return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))
        nums = re.findall(r"[\d.]+", value)
        return tuple(int(float(x)) for x in nums[:3])

    @classmethod
    def _contrast(cls, a, b):
        def lum(rgb):
            def f(v):
                v /= 255
                return v / 12.92 if v <= 0.03928 else ((v + 0.055) / 1.055) ** 2.4
            return 0.2126 * f(rgb[0]) + 0.7152 * f(rgb[1]) + 0.0722 * f(rgb[2])
        l1, l2 = lum(cls._rgb(a) if isinstance(a, str) else a), lum(cls._rgb(b) if isinstance(b, str) else b)
        return (max(l1, l2) + 0.05) / (min(l1, l2) + 0.05)

    def test_mini_cover_without_artwork_is_not_white_on_grey(self):
        css = strip_comments(self.MOBILE_CSS.read_text(encoding="utf-8"))
        rule = re.search(r"(?m)^\.mini-cover \{(.*?)\}", css, re.S)
        self.assertIsNotNone(rule, "找不到了 .mini-cover 基础规则")
        self.assertNotIn("var(--surface-3)", rule.group(1),
                         "无图时留 --surface-3 灰底，白字首字母只有 1.14:1")
        self.assertIn("linear-gradient", rule.group(1), "无图兜底要深色渐变")
        js = strip_comments(self.PLAYER_JS.read_text(encoding="utf-8"))
        self.assertIn("function syncMini()", js, "找不到 syncMini()")
        self.assertIn("coverGrad(", js.split("function syncMini()", 1)[1].split("\n}", 1)[0],
                      "syncMini 写 #miniCover 时要按节目 key 用 coverGrad 给渐变底")
        self.assertIn("miniCover.setAttribute('style', img ? '' : coverGrad(", js,
                      "有封面图清掉内联渐变，无图时写渐变；不能一直保留灰底")

    def test_accent_tokens_pass_aa_contrast(self):
        css = strip_comments(self.MOBILE_CSS.read_text(encoding="utf-8"))
        root = css.split(":root {", 1)[1].split("}", 1)[0]
        def token(name):
            m = re.search(rf"{re.escape(name)}:\s*([^;]+);", root)
            self.assertIsNotNone(m, f"根令牌缺 {name}")
            return m.group(1).strip()
        accent = token("--accent")
        bg = token("--bg")
        ink = token("--accent-ink")
        cont = token("--accent-container")
        onp = token("--on-primary")
        self.assertEqual(token("--primary"), accent, "--primary 与 --accent 要保持同一色值")
        self.assertGreaterEqual(self._contrast(onp, accent), 4.5,
                                f"白字压 --accent({accent}) 不足 4.5:1")
        self.assertGreaterEqual(self._contrast(accent, bg), 4.5,
                                f"--accent({accent}) 压 --bg({bg}) 不足 4.5:1")
        self.assertGreaterEqual(self._contrast(ink, bg), 4.5)
        self.assertGreaterEqual(self._contrast(ink, cont), 4.5)
        self.assertNotRegex(css, r"(?i)color:\s*#d9442b",
                            "强调文字类不要硬编码旧 --accent（4.18:1），应走 --accent-ink")

    def test_cover_gradients_keep_white_initials_readable(self):
        js = strip_comments(self.CATALOG_JS.read_text(encoding="utf-8"))
        block = js.split("const COVER_GRADS = [", 1)[1].split("];", 1)[0]
        pairs = re.findall(r"\[\s*'(#[0-9a-fA-F]{6})'\s*,\s*'(#[0-9a-fA-F]{6})'\s*\]", block)
        self.assertGreaterEqual(len(pairs), 8, "COVER_GRADS 解析失败")
        for a, b in pairs:
            for c in (a, b):
                self.assertGreaterEqual(self._contrast("#ffffff", c), 4.5,
                                        f"封面渐变 {c} 上的白字首字母不足 4.5:1")

    def test_four_search_inputs_have_accessible_names(self):
        js = strip_comments(SHELL.read_text(encoding="utf-8"))
        for ident in ("mtDiscQ", "mtLibQ", "mtSearchQ", "mtSetQ"):
            m = re.search(rf"<input id=\"{ident}\"[^>]*>", js)
            self.assertIsNotNone(m, f"找不到搜索框 #{ident}")
            self.assertRegex(m.group(0), r"aria-label=\"[^\"]+\"",
                             f"#{ident} 只有 placeholder，没有可读名称")

    def test_small_controls_are_in_hit_area_list(self):
        css = self.MOBILE_CSS.read_text(encoding="utf-8")
        self.assertIn("50. 触控命中区补到 44", css, "找不到第 50 节命中区补丁")
        section = css.split("50. 触控命中区补到 44", 1)[1].split("50.1 队列行", 1)[0]
        section = strip_comments(section)
        for sel in (".mp-newchip", ".ms-back", ".ms-cancel", ".st-day", ".mp-live-btn"):
            self.assertIn(sel, section,
                          f"{sel} 视觉尺寸不足 44，必须进 50 节 ::after 命中区补丁")


class ThemeContrastBridgeTests(unittest.TestCase):
    """2026-12-16 第七轮「全主题对比度」（`.tmp-audit/theme-sweep-probe.mjs`，10 主题 × 8 路由）：

    - `mobileTokenBridge` 只桥了 --bg/--ink/--muted/--accent/--line，漏了 --variant：
      暗色包整片回落到基线灰 rgb(111,108,103)，统计页 17 条、设置页 11 条只有 3.2–3.9:1；
    - `.nav-badge` 只认 `--on-accent`（十个包里只有 glass-record 给），白字压浅强调色
      liquid-glass 1.44 / mono-tech 1.18 / folia-poster 3.09；
    - 手机播放页 `.mt-pcover` 写死 `#FBFAF7`，暗色包下白底白字（标题 1.06:1）；
    - glass-record 手里写死的半透明白字低到 0.28（2.35:1）；
    - celadon 播放页在 body 上另起深色 M3，语义令牌没在同一层重解（标题 1.09:1）。
    """

    THEME_JS = ROOT / "src" / "player-js" / "13-theme.js"
    MOBILE_CSS = ROOT / "site" / "player-mobile.css"
    GLASS_RECORD = ROOT / "themes" / "glass-record.css"
    CELADON = ROOT / "themes" / "celadon.css"

    @staticmethod
    def _rule(css: str, selector: str):
        return re.search(rf"(?m)^{re.escape(selector)} \{{(.*?)\}}", css, re.S)

    @classmethod
    def _bridge(cls):
        js = strip_comments(cls.THEME_JS.read_text(encoding="utf-8"))
        return js.split("function mobileTokenBridge(", 1)[1].split("\nfunction ", 1)[0]

    def test_bridge_emits_variant(self):
        bridge = self._bridge()
        self.assertIn("--variant:", bridge,
                      "令牌桥必须产出 --variant，否则暗色包回落基线灰（3.2–3.9:1）")
        self.assertIn("contrast(", bridge, "桥里要真的算对比度，不能只看包给了什么")
        self.assertIn("ensure(", bridge, "不达标的文字要往 --ink 混到达标")

    def test_bridge_does_not_pass_variant_through_raw(self):
        bridge = self._bridge()
        self.assertNotIn("'--variant:' + variantSource", bridge, "--variant 不能原样透传")
        self.assertRegex(bridge, r"ensure\(variantSource,\s*4\.[6-9]",
                         "--variant 的达标线要在 4.6 以上")
        self.assertRegex(bridge, r"ensure\(muted,\s*5\.",
                         "--on-surface-variant 要在 AA 之上留一档")

    def test_accent_ink_is_contrast_checked(self):
        bridge = self._bridge()
        self.assertNotIn("'--accent-ink:' + accent,", bridge,
                         "--accent-ink 不能直接等于 --accent（glass2 压 16% 自身容器只有 3.71:1）")
        self.assertIn("accentInk", bridge, "找不到对比度校正后的 --accent-ink 变量")
        self.assertIn("mixNum(accent, 16)", bridge, "--accent-container 要进 accent-ink 的对比检查")

    def test_phone_player_cover_uses_theme_background(self):
        css = strip_comments(self.MOBILE_CSS.read_text(encoding="utf-8"))
        rule = self._rule(css, 'html[data-ui="mobile"] .mt-pcover')
        self.assertIsNotNone(rule, "找不到手机播放页 .mt-pcover 基础规则")
        self.assertIn("var(--bg)", rule.group(1), "播放页底色必须跟主题 --bg 走")
        self.assertNotRegex(rule.group(1), r"(?i)background:\s*#[0-9a-f]{3,8}",
                            "播放页不许写死浅色底色（暗色包下会白底白字）")

    def test_nav_badge_text_uses_on_primary(self):
        css = strip_comments(self.MOBILE_CSS.read_text(encoding="utf-8"))
        rule = self._rule(css, 'html[data-ui="mobile"] .mobile-bottom > button > .nav-badge')
        self.assertIsNotNone(rule, "找不到底栏未读角标规则")
        self.assertRegex(rule.group(1), r"color:\s*var\(--on-primary",
                         "角标是实心强调底上的前景，必须用 --on-primary 兜底")
        self.assertNotRegex(rule.group(1), r"color:\s*var\(--on-accent,\s*#fff\)",
                            "--on-accent 只有 glass-record 给，别的包会落到白字压浅强调色")

    def test_small_labels_are_at_least_11px(self):
        css = strip_comments(self.MOBILE_CSS.read_text(encoding="utf-8"))
        for selector in (
            'html[data-ui="mobile"] .mobile-bottom > button > .nav-badge',
            'html[data-ui="mobile"] .me-grid > button > b',
            'html[data-ui="mobile"] .mp-week-bars span',
            'html[data-ui="mobile"] .mobile-bottom > button > em',
        ):
            rule = self._rule(css, selector)
            self.assertIsNotNone(rule, f"找不到 {selector}")
            size = re.search(r"font-size:\s*([\d.]+)px", rule.group(1))
            self.assertIsNotNone(size, f"{selector} 没写 font-size")
            self.assertGreaterEqual(float(size.group(1)), 11,
                                    f"{selector} 的字号 {size.group(1)}px 太小（底栏/角标/柱标 ≥11px）")

    def test_glass_record_text_alpha_floor(self):
        css = strip_comments(self.GLASS_RECORD.read_text(encoding="utf-8"))
        alphas = [float(x) for x in re.findall(
            r"(?<![-\w])color:\s*rgba\(255,\s*255,\s*255,\s*([\d.]+)\)", css)]
        lows = sorted({a for a in alphas if a < 0.5})
        self.assertTrue(all(a >= 0.4 for a in lows),
                        f"glass-record 还有低于 0.4 的文字色 {lows}（0.28 只有 2.35:1）")
        token = re.search(r"--variant:\s*rgba\(255,\s*255,\s*255,\s*([\d.]+)\)", css)
        self.assertIsNotNone(token, "glass-record 要自己给 --variant")
        self.assertGreaterEqual(float(token.group(1)), 0.5,
                                "--variant 0.44 压 #06060a 只有 4.31:1")

    def test_theme_packs_keep_nav_labels_at_least_11px(self):
        """底栏标签在手机壳里是 11px（原型 design.css 的 .nav button）；
        主题包自己覆写时别又缩回 10px（375 宽下只剩 5–6 个像素高）。"""
        for path in sorted((ROOT / "themes").glob("*.css")):
            css = strip_comments(path.read_text(encoding="utf-8"))
            for m in re.finditer(r"(?m)^[^\n{]*\.mobile-bottom > button > em\s*\{([^}]*)\}", css, re.S):
                size = re.search(r"font-size:\s*([\d.]+)px", m.group(1))
                if not size:
                    continue
                self.assertGreaterEqual(
                    float(size.group(1)), 11,
                    f"{path.name} 把底栏标签缩到 {size.group(1)}px（手机壳保底 11px）")

    def test_celadon_player_page_remaps_semantic_tokens(self):
        css = strip_comments(self.CELADON.read_text(encoding="utf-8"))
        block = css.split("body.player-open {", 1)[1].split("\n}", 1)[0]
        for token in ("--on-surface:", "--on-surface-variant:", "--variant:",
                      "--surface-1:", "--surface-2:", "--surface-3:",
                      "--on-primary:", "--accent-container:"):
            self.assertIn(token, block,
                          f"播放页另起深色 M3，{token} 必须在同一层重解（否则沿用浅色值）")


class PosterHomeMobileTests(unittest.TestCase):
    """2026-12-16 第八轮「手机海报墙」（`themes/folia-poster-mobile.css` 第 60 节 +
    `21-mobile-shell.js` 的 paintPosterHome）：

    这档主题的手机层原来只有照桌面抄的 `#homeRecommended` / `.dock` / `.detail-hero`，
    手机上一条都不命中（`site/player.css` 整份被禁用、桌面首页被宿主藏掉），
    用户看到的是通用首页。所以 21 层自己画墙，这里钉住几条最容易回退的约定：

    - 判定只认 `dataset.theme === 'ct-pack-folia-poster'`（手机没有 data-theme-pack）；
    - 墙必须让位给首次启动的三步卡（一个订阅都没有时先给空态）；
    - 瓦片是 `<button>` + `coverHTML()`（内联渐变在它的 style 里，手拼会丢底图）；
    - 宽幅只落在行首（`i % 7 === 2`），否则右边留一块空黑；
    - 报头/宿主的 `data-mt-poster` 必须有摘除分支（换主题后墙要消失）；
    - 压字的暗纱、编号的薄底、正在播放的描边层级都在 CSS 里写明。
    """

    POSTER_CSS = ROOT / "themes" / "folia-poster-mobile.css"

    @classmethod
    def _shell(cls):
        return strip_comments(SHELL.read_text(encoding="utf-8"))

    @classmethod
    def _paint_home(cls):
        js = cls._shell()
        return js.split("function paintHomeMobile(", 1)[1].split("\nfunction ", 1)[0]

    @staticmethod
    def _fn(js, name):
        return js.split(f"function {name}(", 1)[1].split("\nfunction ", 1)[0]

    def test_poster_theme_check_only_reads_dataset_theme(self):
        body = self._fn(self._shell(), "mtPosterOn")
        self.assertIn("'ct-pack-folia-poster'", body,
                      "海报墙只认 dataset.theme 里的这个包（手机上 data-theme-pack 只有 mobileOnly 包会写）")
        self.assertIn("dataset.ui === 'mobile'", body, "只在手机壳接管")
        for bad in ("data-theme-pack", "kind ===", "navigator.userAgent", "Tauri"):
            self.assertNotIn(bad, body, f"mtPosterOn 里不许出现平台/壳判断（{bad}）；能力只认 18 的平台表")

    def test_poster_yields_to_first_run_onboarding(self):
        body = self._paint_home()
        poster = body.find("if (mtPosterOn())")
        onboard = body.find("if (!subs.length && !continuing.length)")
        self.assertGreater(poster, -1, "找不到海报墙分支")
        self.assertGreater(onboard, -1, "找不到首次启动空态的早返回")
        self.assertLess(poster, onboard,
                        "海报墙主题在零订阅时自己画精选墙预览（带真实添加/导入出口），"
                        "不让通用三步卡先早返回换掉主题首屏")
        paint = self._fn(self._shell(), "paintPosterHome")
        self.assertIn("mp-pt-preview-head", paint, "零订阅首屏要给精选墙预览头")
        self.assertIn('data-mt-onboard="rss"', paint, "预览要有真实的添加订阅出口")
        self.assertIn('data-mt-onboard="local"', paint, "预览要有导入本地音频出口")
        self.assertIn('data-route="discover"', paint, "预览要有去发现页出口")
        self.assertIn("catalog.slice(0, 5)", paint, "预览只取目录最新几档，不铺整墙 14 格")
        self.assertIn('class="mp-onboard"', body, "非海报墙主题零订阅仍保留通用三步卡")

    def test_week_stats_are_computed_once_and_shared(self):
        js = self._shell()
        self.assertEqual(js.count("function mtWeekStats("), 1, "周统计只留一份 mtWeekStats")
        self.assertNotIn("for (let i = 6; i >= 0; i--)", self._paint_home(),
                         "首页不许再写一份内联七日统计（海报墙与通用首页口径必须同源）")
        self.assertIn("mtWeekStats(progress)", self._paint_home(),
                      "通用首页要用共享周统计")
        self.assertIn("mtWeekStats(ctx.progress", self._fn(js, "paintPosterHome"),
                      "海报墙也要用同一份周统计")

    def test_tiles_reuse_cover_html_and_real_buttons(self):
        body = self._fn(self._shell(), "mtPosterTileHTML")
        self.assertIn("<button", body, "瓦片必须是真按钮（键盘/读屏可达）")
        self.assertIn("data-open-podcast=", body, "瓦片要带节目入口，靠 10 的委托跳转")
        self.assertIn("coverHTML(show, 'mp-pt-art'", body,
                      "封面必须走 coverHTML（内联渐变在 style 里，手拼 innerHTML 会丢底图）")
        self.assertNotRegex(body, r"class=\"mp-pt-art\"[^>]*><span",
                            "别手拼 .mp-pt-art 的 innerHTML")
        self.assertIn("aria-label=", body, "整块按钮要有可读名称")

    def test_wide_tiles_only_start_a_row(self):
        body = self._fn(self._shell(), "mtPosterTileHTML")
        self.assertIn("i % 7 === 2", body,
                      "宽幅必须落在行首（span 2 掉到第二格会把左边顶成一块空黑，实测 375 宽下明显）")

    def test_poster_flags_are_cleared_on_theme_switch(self):
        body = self._paint_home()
        self.assertIn("delete host.dataset.mtPoster", body, "换主题 / 重画时要摘掉宿主上的墙标记")
        head = self._shell().split("function paintHomeHead(", 1)[1].split("\nfunction ", 1)[0]
        self.assertIn("delete headEl.dataset.mtPoster", head, "报头的 data-mt-poster 必须有摘除分支")
        self.assertIn("mtPosterTight", head, "报头收起标记要在重画时报出当前滚动位置")

    def test_poster_repaints_on_theme_change(self):
        body = self._paint_home()
        self.assertIn("myt:theme-change", body,
                      "主题浮层里换包不会重新路由：墙与报头要跟着重画，否则标题停在「海报墙」")

    def test_empty_catalog_keeps_an_exit(self):
        """目录拉不到时不能只画一块黑墙：要有一句说明 + 一个能点的出口。"""
        body = self._fn(self._shell(), "paintPosterHome")
        self.assertIn("mp-pt-empty", body, "空目录要有空态文案")
        self.assertIn('data-route="discover"', body, "空态必须给出「去发现页」的出口（data-route 由 10 层委托）")
        css = strip_comments(self.POSTER_CSS.read_text(encoding="utf-8"))
        self.assertRegex(css, r"\.mp-pt-empty\s*\{", "空态需要自己的样式（否则贴边、无内边距）")

    def test_css_keeps_text_readable_and_ring_on_top(self):
        css = strip_comments(self.POSTER_CSS.read_text(encoding="utf-8"))
        # 压字：瓦片统一暗纱（封面底色不可控，不能靠令牌色）
        self.assertRegex(css, r"\.mp-pt-tile::after\s*\{[^}]*linear-gradient",
                         "瓦片底部要有暗纱，名字才能压在任何封面上")
        # 编号压在亮封面上：必须有薄底
        no_rule = re.search(r"(?m)^[^\n{]*\.mp-pt-no\s*\{([^}]*)\}", css, re.S)
        self.assertIsNotNone(no_rule)
        self.assertRegex(no_rule.group(1), r"background:\s*rgba",
                         "编号要给一层薄暗底（宽幅顶上是亮图时纯白字会消失）")
        # 正在播放：inset box-shadow 画在 ::before(z4)，outline 会被暗纱/子节点吃掉
        ring = re.search(r"(?m)^[^\n{]*\.mp-pt-tile\.is-playing::before\s*\{([^}]*)\}", css, re.S)
        self.assertIsNotNone(ring, "正在播放描边要画在 ::before 上")
        self.assertIn("z-index: 4", ring.group(1), "描边层要抬到暗纱与文字之上")
        self.assertIn("box-shadow", ring.group(1))
        # hero 的模糊底不许漏出首字母（实测左缘一截巨大「S」）
        self.assertRegex(css, r"\.mp-pt-hero-bg[^{]*\{[^}]*display:\s*none",
                         "hero 铺底里的首字母/同心圆必须隐藏")

    def test_css_scrim_is_steep_enough_for_white_covers(self):
        """第九轮：双行名首行落在 66% 处，旧曲线 α≈0.38 → 白封面 2.7:1；
        新的 62%→0.58 / 76%→0.78 给到 α≈0.64（6.6:1），宽幅 60%→0.6 也过 4.5。"""
        css = strip_comments(self.POSTER_CSS.read_text(encoding="utf-8"))
        tile = re.search(r"\.mp-pt-tile::after\s*\{([^}]*)\}", css, re.S)
        self.assertIsNotNone(tile)
        self.assertIn("0.58) 62%", tile.group(1), "瓦片暗纱 62% 处要抬到 0.58（66% 处 α≥0.55）")
        self.assertIn("0.78) 76%", tile.group(1), "瓦片暗纱 76% 处要 0.78")
        wide = re.search(r"\.mp-pt-tile\.is-wide::after\s*\{([^}]*)\}", css, re.S)
        self.assertIsNotNone(wide, "宽幅需要自己的暗纱曲线")
        self.assertIn("0.6) 60%", wide.group(1), "宽幅暗纱 60% 处要 0.6（首行 61.5% 处 α≥0.55）")

    def test_image_tiles_demote_caption_and_fallback_is_book_cover(self):
        """有封面 → 压字降成界面标签（13px/700 + 细线）；没有封面 → 书封式
        （藏掉水印首字母、加类别小字 + 强调细线 + 18px 标题）。"""
        tile = self._fn(self._shell(), "mtPosterTileHTML")
        self.assertIn("is-fallback", tile)
        self.assertIn("mp-pt-cat", tile)
        css = strip_comments(self.POSTER_CSS.read_text(encoding="utf-8"))
        label = re.search(r"\.mp-pt-tile:not\(\.is-fallback\) \.mp-pt-name\s*\{([^}]*)\}", css, re.S)
        self.assertIsNotNone(label, "有封面瓦片的压字要有独立规则")
        self.assertIn("font-size: 13px", label.group(1))
        self.assertIn("font-weight: 700", label.group(1))
        hairline = re.search(r"\.mp-pt-tile:not\(\.is-fallback\) \.mp-pt-meta\s*\{([^}]*)\}", css, re.S)
        self.assertIsNotNone(hairline, "有封面瓦片的 meta 上方要有 1px 细线分隔")
        self.assertIn("border-top:", hairline.group(1))
        hide = re.search(r"\.mp-pt-tile\.is-fallback \.mp-pt-art > span[^{]*\{([^}]*)\}", css, re.S)
        self.assertIsNotNone(hide, "无封面瓦片要藏掉水印首字母（改书封排版）")
        self.assertIn("display: none", hide.group(1))
        catline = re.search(r"\.mp-pt-cat::before\s*\{([^}]*)\}", css, re.S)
        self.assertIsNotNone(catline, "类别小字上要有一条强调细线")
        self.assertIn("var(--accent)", catline.group(1))

    def test_broken_cover_falls_back_to_book_cover(self):
        """真实目录 14 档全都有 `artwork`，书封兜底不能只认 `!show.artwork`：
        CDN 挂了 / 离线时 img 的 error 不冒泡，21 层要在宿主上捕获并切成
        `.is-fallback`（裂图藏掉、类别小字露出、台名升到 18px），恢复后切回标签。"""
        watch = self._fn(self._shell(), "mtPosterWatchCovers")
        self.assertIn("addEventListener('load'", watch, "图片恢复时要能切回标签")
        self.assertIn(", true)", watch, "load 不冒泡，必须用捕获阶段")
        self.assertIn("__mtCoverGiveUp", watch,
                      "最终失败由 04 的 coverOnError 回调（它会把 img 从 DOM 摘掉，只监听 error 会错过）")
        self.assertIn("return true", watch, "宿主接手后要留住 img（CSS 藏掉），别让 04 摘掉")
        cover_src = strip_comments(
            (ROOT / "src" / "player-js" / "04-local-audio-plugin-host.js").read_text(encoding="utf-8"))
        cover = self._fn(cover_src, "coverOnError")
        self.assertIn("__mtCoverGiveUp", cover, "04 层放弃前要先问宿主（海报墙要保留 img 切书封）")
        self.assertLess(cover.index("__mtCoverGiveUp"), cover.index("img.remove()"),
                        "回调必须在 remove() 之前，摘掉后 closest() 找不到瓦片")
        paint = self._fn(self._shell(), "paintPosterHome")
        self.assertIn("mtPosterWatchCovers(host)", paint, "画完墙要绑定一次失败兜底")
        self.assertIn("!img.naturalWidth", paint, "已经缓存成失败的图（complete 且无宽度）要补一刀")
        tile = self._fn(self._shell(), "mtPosterTileHTML")
        cat_line = next(line for line in tile.splitlines() if 'mp-pt-cat' in line)
        self.assertNotIn("hasArt ? '' :", cat_line,
                         "类别小字要始终渲染，由 CSS 按 .is-fallback 显示（否则坏图那格没字可露）")
        css = strip_comments(self.POSTER_CSS.read_text(encoding="utf-8"))
        cat = re.search(r"\.mp-pt-cat\s*\{([^}]*)\}", css, re.S)
        self.assertIsNotNone(cat)
        self.assertIn("display: none", cat.group(1), "有封面的瓦片不显示类别小字（只留 13px 标签）")
        show = re.search(r"\.mp-pt-tile\.is-fallback \.mp-pt-cat\s*\{([^}]*)\}", css, re.S)
        self.assertIsNotNone(show, "书封式要露出类别小字")
        self.assertIn("display: block", show.group(1))
        broken = re.search(r"\.mp-pt-tile\.is-fallback \.mp-pt-art img\s*\{([^}]*)\}", css, re.S)
        self.assertIsNotNone(broken, "书封上不能盖一枚裂图图标")
        self.assertIn("display: none", broken.group(1))
        set_fb = self._fn(self._shell(), "mtPosterSetFallback")
        self.assertIn("mtMetaDup", set_fb, "退成书封后 meta 若和类别小字相同要藏掉（否则「历史/名/历史」重复）")
        self.assertIn("delete tile.dataset.mtMetaDup", set_fb, "图片恢复后要把重复标记摘掉")
        dup_css = re.search(r"is-fallback\[data-mt-meta-dup=\"1\"\] \.mp-pt-meta\s*\{([^}]*)\}", css, re.S)
        self.assertIsNotNone(dup_css, "重复类别只在 .is-fallback 且带标记时藏")
        self.assertIn("display: none", dup_css.group(1))

    def test_tile_meta_has_no_duplicate_unread_or_stale_month_string(self):
        js = self._shell()
        tile = self._fn(js, "mtPosterTileHTML")
        meta_line = next(line for line in tile.splitlines() if "const meta =" in line)
        self.assertNotIn("unread", meta_line, "未读已在右上角角标里，meta 不再重复写「N 集未读」")
        self.assertNotIn("个月前", meta_line, "老节目不再满屏写「N 个月前更新」")
        self.assertIn("recent", meta_line)
        self.assertIn("hasArt ? cat", meta_line)
        recent = self._fn(js, "mtPosterRecent")
        self.assertIn("14 * 86400000", recent, "只有 14 天以内的更新才写具体时间")

    def test_poster_sort_is_freshness_first_and_tiles_show_progress(self):
        paint = self._fn(self._shell(), "paintPosterHome")
        self.assertIn("mtPosterLatestAt", paint, "编号 01…N 按最近更新排，不再按 slug 字母序")
        self.assertIn("mtPosterProgressByShow", paint)
        self.assertIn("mtPosterTileHTML(show, i, progByShow)", paint)
        self.assertNotIn("catalog.map(mtPosterTileHTML)", paint,
                         "裸 .map(mtPosterTileHTML) 会把 catalog 数组当成 progByShow 传进去")
        tile = self._fn(self._shell(), "mtPosterTileHTML")
        self.assertIn("mp-pt-prog", tile, "部分收听的瓦片要有底边进度线")
        self.assertIn("data-latest=", tile, "瓦片要暴露最新更新时间（门禁按它验排序）")
        css = strip_comments(self.POSTER_CSS.read_text(encoding="utf-8"))
        prog = re.search(r"\.mp-pt-prog\s*\{([^}]*)\}", css, re.S)
        self.assertIsNotNone(prog)
        self.assertIn("height: 2px", prog.group(1))
        self.assertIn("bottom: 0", prog.group(1))

    def test_poster_hierarchy_and_flat_footer(self):
        css = strip_comments(self.POSTER_CSS.read_text(encoding="utf-8"))
        hero = re.search(r"\.mp-pt-hero-txt > strong\s*\{([^}]*)\}", css, re.S)
        self.assertIn("font-size: 22px", hero.group(1), "hero 标题要压过宽幅瓦片名")
        wide = re.search(r"\.mp-pt-tile\.is-wide \.mp-pt-name\s*\{([^}]*)\}", css, re.S)
        self.assertIn("font-size: 18px", wide.group(1), "宽幅名降到 18px（原来 22px 比 hero 还大）")
        crop = re.search(r"\.mp-pt-tile\.is-wide:not\(\.is-fallback\) \.mp-pt-art img\s*\{([^}]*)\}", css, re.S)
        self.assertIsNotNone(crop, "宽幅方图裁切要取上段，别把封面顶部标题/人脸切掉")
        self.assertIn("object-position: 50% 26%", crop.group(1))
        bar = re.search(r"\.mp-pt-bar > i\s*\{([^}]*)\}", css, re.S)
        self.assertNotIn("var(--accent)", bar.group(1), "首屏红只留给播放键与未读角标，hero 进度条改白")
        foot = re.search(r"^[^\n{]*\.mp-pt-stat\s*\{([^}]*)\}", css, re.M | re.S)
        self.assertIsNotNone(foot)
        self.assertIn("border-radius: 0", foot.group(1), "脚注改成细线分栏平铺，不再是圆角卡")
        self.assertIn("background: none", foot.group(1))
        strong = re.search(r"\.mp-pt-stat > strong\s*\{([^}]*)\}", css, re.S)
        self.assertIn("var(--mono)", strong.group(1), "脚注数字用等宽字体")
        self.assertNotIn("['stats', '—'", self._fn(self._shell(), "mtPosterFootHTML"),
                         "本周 0 分钟写「0 分钟」，不写像报错占位的「—」")

    def test_press_feedback_does_not_scale_tile(self):
        """P0-1：按压不缩放整格（会把 2px 出血缝拉开）——只做封面微放大 1.04
        + ::after 暗纱 background-color 加深，全部收在 no-preference 动效块里。"""
        css = strip_comments(self.POSTER_CSS.read_text(encoding="utf-8"))
        active = re.search(r"\.mp-pt-tile:active\s*\{([^}]*)\}", css, re.S)
        self.assertIsNotNone(active)
        self.assertIn("transform: none", active.group(1))
        self.assertIn("opacity: 1", active.group(1))
        self.assertIn("filter: none", active.group(1))
        self.assertNotIn("scale(0.98)", css, "整格缩放会拉宽/拉开出血缝")
        motion = css.split("@media (prefers-reduced-motion: no-preference)", 1)[1]
        self.assertRegex(motion, r"\.mp-pt-tile:active \.mp-pt-art img\s*\{[^}]*scale\(1\.04\)")
        self.assertRegex(motion, r"\.mp-pt-tile::after\s*\{[^}]*transition:\s*background-color var\(--mt-dur-press\)")
        self.assertRegex(css, r"\.mp-pt-tile:active::after\s*\{[^}]*background-color:\s*rgba\(0, 0, 0, 0\.18\)")
        reduced = css.split("@media (prefers-reduced-motion: reduce)", 1)[1]
        self.assertRegex(reduced, r"\.mp-pt-tile:active \.mp-pt-art img\s*\{[^}]*transform:\s*none")

    def test_enter_and_reveal_motion_wired_only_when_motion_allowed(self):
        js = self._shell()
        enter = self._fn(js, "mtPosterEnter")
        self.assertIn("posterEnterPlayed", enter, "首次进场只播一次")
        self.assertIn("Math.min(row, 5) * 36", enter, "同屏瓦片按行 36ms 错峰，总长 ≤420ms")
        self.assertIn("--mt-enter-delay", enter)
        self.assertIn("is-entering", enter)
        self.assertIn("mtPosterReduced()", enter, "减弱动效直接到终态")
        reveal = self._fn(js, "mtPosterReveal")
        self.assertIn("IntersectionObserver", reveal)
        self.assertIn("root: shell", reveal, "观察根必须是滚动容器 #shellMain")
        self.assertIn("mp-pt-reveal", reveal)
        self.assertIn("is-revealed", reveal)
        self.assertIn("--mt-reveal-delay", reveal)
        paint = self._fn(js, "paintPosterHome")
        self.assertIn("mtPosterEnter(host)", paint)
        self.assertIn("mtPosterReveal(host)", paint)
        css = strip_comments(self.POSTER_CSS.read_text(encoding="utf-8"))
        no_pref = css.split("@media (prefers-reduced-motion: no-preference)", 1)[1].split("/* 动效关闭", 1)[0]
        self.assertIn("animation: mpPtEnter var(--mt-dur-enter) var(--mt-ease-enter) both", no_pref)
        self.assertRegex(no_pref, r"\.mp-pt-tile\.mp-pt-reveal\s*\{[^}]*transition:\s*opacity var\(--mt-dur-enter\)")
        self.assertRegex(css, r"\.mp-pt-tile\.mp-pt-reveal\s*\{[^}]*opacity:\s*0[^}]*translateY\(8px\)")
        self.assertRegex(css, r"\.mp-pt-tile\.mp-pt-reveal\.is-revealed\s*\{[^}]*opacity:\s*1[^}]*transform:\s*none")
        reduced = css.split("@media (prefers-reduced-motion: reduce)", 1)[1]
        self.assertRegex(reduced, r"\.mp-pt-tile\.mp-pt-reveal\s*\{[^}]*opacity:\s*1[^}]*transform:\s*none")

    def test_unified_motion_tokens_wrap_all_transitions(self):
        css = strip_comments(self.POSTER_CSS.read_text(encoding="utf-8"))
        tokens = re.search(r"#mtHomeBody\[data-mt-poster\]\s*\{([^}]*)\}", css, re.S)
        self.assertIsNotNone(tokens, "动效令牌挂在墙根上")
        for want in ("--mt-dur-press: 120ms", "--mt-dur-enter: 220ms", "--mt-dur-exit: 180ms",
                     "--mt-ease-press: cubic-bezier(.2, 0, 0, 1)",
                     "--mt-ease-enter: cubic-bezier(.05, .7, .1, 1)",
                     "--mt-ease-exit: cubic-bezier(.3, 0, .8, .15)"):
            self.assertIn(want, tokens.group(1))
        no_pref_at = css.index("@media (prefers-reduced-motion: no-preference)")
        before = css[:no_pref_at]
        self.assertNotIn("transition:", before, "过渡必须收在 no-preference 里，减弱动效直接到终态")
        self.assertNotIn("animation: mpPt", before)

    def test_tight_header_and_hero_parallax_wiring(self):
        """P0-3 / P1-5：大标题收起带 transform + 小标题淡入；hero 模糊底随滚动视差。"""
        css = strip_comments(self.POSTER_CSS.read_text(encoding="utf-8"))
        self.assertRegex(css, r"#mtHomeHead\[data-mt-poster\] \.mt-tb-title\s*\{[^}]*opacity:\s*0[^}]*translateY\(4px\)")
        self.assertRegex(css, r"data-mt-poster-tight=\"1\"\] \.mt-tb-big\s*\{[^}]*translateY\(-8px\) scale\(\.92\)")
        self.assertRegex(css, r"#mtHomeHead\[data-mt-poster\] \.mt-tb-big\s*\{[^}]*transform:\s*none")
        no_pref = css.split("@media (prefers-reduced-motion: no-preference)", 1)[1]
        self.assertRegex(no_pref, r"\.mt-tb-big\s*\{[^}]*transition:[^}]*transform var\(--mt-dur-exit\)")
        self.assertRegex(no_pref, r"\.mt-tb-title\s*\{[^}]*transition:[^}]*opacity var\(--mt-dur-exit\)")
        self.assertRegex(css, r"\.mp-pt-hero-bg\s*\{[^}]*inset:\s*-35% 0 -5%")
        js = self._shell()
        paint = self._paint_home()
        self.assertIn("mtPosterParallaxSoon()", paint, "滚动监听要驱动 hero 视差")
        par = self._fn(js, "mtPosterParallax")
        self.assertIn("0.35", par)
        self.assertIn("scale(", par)
        self.assertIn("removeProperty('transform')", par, "回顶 / 关动效 / 换主题要清掉内联 transform")
        self.assertIn("requestAnimationFrame", self._fn(js, "mtPosterParallaxSoon"))

    def test_cover_fade_in_and_hero_flip_source(self):
        """P1-7 / P1-8：封面加载淡入 .is-loaded；海报墙 hero 封面作为进播放页的 FLIP 起点。"""
        css = strip_comments(self.POSTER_CSS.read_text(encoding="utf-8"))
        self.assertRegex(css, r"\.mp-pt-art img\s*\{[^}]*opacity:\s*0")
        self.assertRegex(css, r"\.mp-pt-art img\.is-loaded\s*\{[^}]*opacity:\s*1")
        self.assertRegex(css, r"\.mp-pt-hero-art img\s*\{[^}]*opacity:\s*0")
        self.assertRegex(css, r"\.mp-pt-hero-art img\.is-loaded\s*\{[^}]*opacity:\s*1")
        no_pref = css.split("@media (prefers-reduced-motion: no-preference)", 1)[1]
        self.assertRegex(no_pref, r"\.mp-pt-art img,[^{]*\.mp-pt-hero-art img\s*\{[^}]*opacity 160ms linear")
        js = self._shell()
        watch = self._fn(js, "mtPosterWatchCovers")
        self.assertIn("classList.add('is-loaded')", watch, "load 事件要给封面挂 .is-loaded")
        self.assertIn(".mp-pt-art, .mp-pt-hero-art", watch)
        paint = self._fn(js, "paintPosterHome")
        self.assertIn(".mp-pt-art img, .mp-pt-hero-art img", paint)
        self.assertIn("img.classList.add('is-loaded')", paint, "缓存命中的图直接到终态")
        motion = strip_comments((ROOT / "src" / "player-js" / "22-mobile-motion.js").read_text(encoding="utf-8"))
        self.assertIn("target.closest('.mp-pt-hero')", motion)
        self.assertIn("mp-pt-hero-art", motion)
        self.assertRegex(motion, r"if \(!motionOn\(\)\)\s*\{\s*openingRect = null")
        self.assertRegex(motion, r"if \(!art\)\s*\{\s*openingRect = null")

    def test_new_badge_and_done_state(self):
        """P2：24h 内最多前两格挂 NEW；已听完（最新一集听完）有勾标 + 降饱和，不碰部分收听线。"""
        tile = self._fn(self._shell(), "mtPosterTileHTML")
        self.assertIn("i < 2", tile)
        self.assertIn("86400000", tile)
        self.assertIn("mp-pt-new", tile)
        self.assertIn("isPlayed(show.slug, latest.id)", tile)
        self.assertIn("is-done", tile)
        self.assertIn("mp-pt-done", tile)
        self.assertIn("wide ? 720 : 400", tile, "P0-4：封面按 2x 屏取 720/400，别只取 480/360")
        css = strip_comments(self.POSTER_CSS.read_text(encoding="utf-8"))
        new = re.search(r"\.mp-pt-new\s*\{([^}]*)\}", css, re.S)
        self.assertIsNotNone(new)
        self.assertIn("var(--accent)", new.group(1))
        self.assertIn("var(--on-primary)", new.group(1), "NEW 标白字要压实心强调底（对比度）")
        done = re.search(r"\.mp-pt-done::before\s*\{([^}]*)\}", css, re.S)
        self.assertIsNotNone(done)
        self.assertIn("✓", done.group(1))
        self.assertRegex(css, r"\.mp-pt-tile\.is-done \.mp-pt-art img\s*\{[^}]*saturate\(")

    def test_css_is_scoped_to_mobile_and_pack_stylesheet(self):
        """这份文件只在这档主题被选中时注入（cssMobile），所以规则不必再判包 id；
        但**必须**挂在 `html[data-theme][data-ui="mobile"]` 下：桌面端同样会加载
        `themes/folia-poster.css`，手机层漏了作用域会把桌面墙一起改掉。"""
        css = strip_comments(self.POSTER_CSS.read_text(encoding="utf-8"))
        section = css.split("60. 手机首页", 1)[-1]
        for line in section.splitlines():
            line = line.strip()
            if not line.endswith("{") or line.startswith(("@", "html[data-theme]")):
                continue
            self.assertFalse(line.startswith("."),
                             f"海报墙规则漏了手机/主题作用域：{line}")


if __name__ == "__main__":
    unittest.main()

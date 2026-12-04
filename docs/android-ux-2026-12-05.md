# 安卓端 UI/UX 优化点清单

- 盘点日期：2026-12-05
- 口径：**安卓端**（`data-ui="mobile"` → `site/player-mobile.css` + `src/player-js/16/17/18` + `android-overlay/kotlin`）
- 验证方式：`scripts/preview_mobile.mjs`（安卓 UA + 375×834@2x / 320×640 / 834×375 横屏）出图，
  加两个一次性探针量触控目标、横向溢出、字号、暗色对比度
- 状态：**只列点，未改任何代码**

## 复现命令

```bash
export MSYS_NO_PATHCONV=1          # Git Bash 会把 "#/home" 当路径转换，必须关掉
node scripts/preview_mobile.mjs "#/home"     D:/tmp/mt-ux/home.png     --wait 1500
node scripts/preview_mobile.mjs "#/settings" D:/tmp/mt-ux/settings-320.png --width 320 --height 640
node scripts/preview_mobile.mjs "#/home"     D:/tmp/mt-ux/home-land.png    --width 834 --height 375
node scripts/preview_mobile.mjs "#/home"     D:/tmp/mt-ux/more.png --eval "document.getElementById('mobileMoreBtn').click()"

# 量化探针（本次新建，在 .tmp-probe/，未入库）
node .tmp-probe/probe_touch.mjs "#/home" "#/library" "#/discover" "#/settings" "#/player" "#/stats"
node .tmp-probe/probe_dark.mjs  "#/home" D:/tmp/mt-ux/home-dark.png
```

局限：`data/` 与 `json/` 在 `data` 分支，本地稀疏检出没有节目数据，所有页面都是**空态**——
布局、间距、控件、主题照样能看，真实内容下的密度（长标题、长列表、逐字稿）没验到。

---

## P0 · 会直接伤到可用性

### 1. 系统返回键零处理（安卓最基础的预期）

`MainActivity.kt` 没有 `onBackPressed` / `OnBackPressedCallback`，`patch_android.py` 里也没有相关补丁，
全仓搜不到 `popstate` / `history.back` / `BackHandler`。当前行为是：**在任何页面按返回都直接退出应用**。

- 播客库 → 节目页 → 单集页，逐层进入后按返回直接杀进程，不是退回上一层；
- 「更多」sheet 开着时按返回，是退出应用而不是收起面板；
- 播放页（`body.player-open`）按返回退应用，音频随进程一起没。

建议：Kotlin 侧挂 `OnBackPressedDispatcher`，把按键转成 `evaluateJavascript` 交给页面；
页面按优先级消费：关弹层/sheet → 播放页退回来源页 → 路由后退（`history.back()` 语义）→ 到底才退应用。
这条做完，安卓端才谈得上"能用"。

### 2. 播放页顶栏控件全部低于 44dp

实测 `#/player`：

| 控件 | 实测尺寸 |
| --- | --- |
| `← 主页`（`.reader-back`） | 63×36 |
| `剧集` / `笔记`（`.reader-rail-btn`） | 51×34 |
| 顶栏右侧图标按钮 | 40×40 |

`player-mobile.css:1519` 的 `.reader-back` 写死 `height: 36px`，`:1534` 的 `.reader-rail-btn` 写死 `34px`。
播放页是使用时长最长的页面，控件却最小。抬到 44×44（MD3 最小触控目标）。

### 3. 迷你播放器控件 36/40dp，且手机上没有封面

`player-mobile.css:821` `.mini-step` 36×36、`:825` `.mini-play` 40×40；`:805` `.mini-cover { display: none }`
（手机端刻意不给封面，宽度全给标题）。上一集/下一集是 36px 的圆钮，误触率高；
没有封面也让"现在播的是哪一档"只能靠文字。

建议：三个控件统一 44dp；封面改成 40px 小方图放标题左侧（不是 60px 大图），标题行让出 48px 就够。

### 4. 传输条「上一集/播放/下一集」在非播放页也是 36/40dp

`#/stats` 实测：上一集 36×36、播放 40×40、下一集 36×36。
这是常驻在所有页面底部的控件，尺寸不足会天天被误触。

---

## P1 · 明确影响体验

### 5. 页面级横向溢出 4px（首页）

`#/home` 实测 `scrollWidth=375` 但有一个 `DIV right=379`——单页 4px 溢出，
会在边缘产生一条可拖动的空白或截断。需定位具体元素（大概率是某个负 margin 或 100% + padding 的容器）。

### 6. 字号低于 11px 的可读文本

| 位置 | 实测 |
| --- | --- |
| 播放页「−15″ / +30″」 | 10px |
| 设置页分组 chip（12 个） | 10.5px |
| 首页 eyebrow「LISTEN · READ」 | 10px |

10px 在 2x 屏上像素够，但安卓中低端机字体渲染偏细、用户常开大字号，10px 的中文标签容易发虚。
建议中文标签不低于 11px，数字/时间戳可留 10.5px。

### 7. 触控目标不足的清单（除播放页外）

`#/settings` 最严重，16 处低于 44dp：

- 12 个分组 chip 全是 **32px 高**（播放设置 / 模块开关 / 底栏 / AI 接口 / 模型管理 / 插件 /
  订阅自动化 / 文字稿与字幕 / 外观与主题 / RSS 与订阅 / 数据管理 / 关于）；
- 两个开关 `setAutoNext` / `setRemember` 是 52×32。

`#/library`：4 个导入/导出按钮 168×36。
`#/discover`：2 个添加按钮 168×36、分类 chip（technology / design / psychology / history / true crime）36px 高、
「搜索」57×40。
全局：顶栏「设置」图标按钮 40×40（每页都有）。

设置页的 chip 行是导航，不是装饰——32px 高 + 12 个挤三行，点错是常态。

### 8. 320dp 窄屏下设置页分组 chip 挤成三行

320×640 实测：12 个 chip 换成三行，占掉近 1/4 屏高，且「关于」孤零零掉到第三行。
建议 320 下改成横向滚动 + 右缘渐隐（与 `#readerTop` 的 `.reader-top-left` 同款），
或收成下拉选择器。

### 9. 横屏（834×375）首页几乎全空

横屏实测首页：只有标题 + 底栏，中间大片空白，底栏 64px + 顶栏 56px 吃掉 120px，
375px 高度里内容区只剩 255px。`player-mobile.css` 的横屏规则只处理了播放页（`:2160` 的
`@media (orientation: landscape) and (max-height: 520px)`），**首页/播客库/设置完全没适配**。

建议横屏把底栏换成左侧 navigation rail（MD3 横屏标准做法），内容区高度立刻多出 64px。

### 10. 「更多」面板高度偏矮，内容被截

`more.png` 实测：sheet 面板只占屏幕下半，「资料与工具」组的最后几项要滚动才看得到，
但面板本身没有滚动提示（无渐隐、无 handle 之外的可视线索）。
sheet 里塞了 12 个目的地 + 插件组 + 「添加 RSS」，建议：

- 面板默认高度抬到 70–75vh；
- 或把「收听」组 7 项收成 2 列网格，一屏放完。

---

## P2 · 打磨与一致性

### 11. 首页首屏被引导卡占满，主任务在折叠线以下

`home.png` / `home-dark.png` 实测：首屏 834px 里，「三步开始用 MyTranscript」引导卡占 360px，
「继续收听」被压到 540px 以下，「最近更新」完全在屏外。新用户第一眼看到的是三步引导，
老用户每天看到的是同一张卡（已完成 3/3 后是否消失需确认）。

建议：引导卡限制高度（如 `max-height: 30vh`），或完成后自动收起为一行「已完成 3/3 ✓」。

### 12. 空态卡里重复出现同一个主按钮

首页「继续收听」空态卡里有一个实心「去发现节目」，引导卡里也有一个实心「去发现节目」——
同屏两个相同主按钮，违反"一页一主按钮"。空态卡里的那个改成文字按钮或直接去掉。

### 13. 空态框偏大、边框多余

「最近更新」「继续收听」的空态都是带边框的大卡片，里面只有一行字。
与桌面端 2026-11-24 审计的 ⑲ 是同一个问题（桌面已修，手机端 `player-mobile.css` 没跟上）。

### 14. 主题在手机端的覆盖不完整

实测 `folia-poster` 主题（`themes/folia-poster-mobile.css` 存在）：
首页与设置页的**配色、卡片形状、字体全部和默认主题一样**，只有圆角和强调色略有差别——
手机端主题包基本没生效（`preview_mobile.mjs` 的 `--theme` 只改 `dataset.theme`，
不走 `13-theme.js` 的注入，所以这里**不能断言是线上 bug**，需要真机或走主题 API 再验一次）。

若真机上确实如此，8 套随包主题在手机上等于只有配色差异，是"主题"这个卖点的大幅缩水。
建议：先在真机验一次，再决定要不要给手机端补 `cssMobile`。

### 15. 顶栏「设置」入口在手机上承载过重

手机端顶栏隐藏了搜索、插件、主题、窗口控制（`player-mobile.css:601-604`），只剩「设置」一个图标按钮。
而设置页里又塞了 12 个分组——从任何页面改设置都要「顶栏图标 → 设置 → chip → 开关」四步。
高频项（播放速度、主题、下载）建议提到首页或底栏。

---

## 已确认没问题的（不用改）

- **暗色模式对比度**：强制 `prefers-color-scheme: dark` 后逐元素量，首页与设置页 **0 处**低于 WCAG AA
  （正文 4.5:1 / 大字 3:1）。之前桌面端审计的 `--dim` / `--accent` 问题在手机端没有复现。
- **状态栏安全区**：`--safe-t` 取 `max(env(safe-area-inset-top), 24px)` 兜底（`:32`），
  顶栏用等量负 margin 顶进状态栏（`:578-583`），`.app::before` 补同色块防接缝（`:548`）——
  浅色/暗色两档截图里状态栏区与顶栏同色，无黑带。
- **系统栏图标明暗**：`SystemBarSync` 每秒读页面实际 `--bg` 亮度，档位变了才切（`MainActivity.kt:69-107`），
  逻辑正确；代价是每秒一次 `evaluateJavascript`，可换成页面侧主动通知，但不影响体验。
- **WebView 原生滚动条**：`isVerticalScrollBarEnabled = false` + `OVER_SCROLL_NEVER`（`MainActivity.kt:75-78`），
  已避免左缘那条 1–2px 的缝。
- **底栏结构**：4 槽可配置 + 固定「更多」，`syncMoreActive()` 让二级页也能高亮「更多」，
  一级/二级目的地分得清。
- **手势**：上滑开播放器、下滑关播放页、换页回顶（`16-mobile-gestures.js`）逻辑完整。

---

## 建议动手顺序

| 批次 | 内容 | 理由 |
| --- | --- | --- |
| 1 | #1 返回键 | 缺了就是"安卓端不能用"，其余优化都建立在它之上 |
| 2 | #2 #3 #4 #7 触控目标 | 一条 CSS 变量（`--tap: 44px`）能扫掉 20+ 处，改动集中、风险低 |
| 3 | #5 #6 #8 #9 | 溢出、字号、窄屏、横屏——都是确定性的布局问题 |
| 4 | #11 #12 #13 | 首屏层级与空态，纯 `player-mobile.css` |
| 5 | #10 #14 #15 | 需要产品决策（面板放多少、主题投多少、设置怎么拆） |

按 AGENTS.md 的规矩，第 2–4 批是纯 CSS/布局改动，走 `scripts/preview_mobile.mjs` 秒级验证，
**不用出包**；第 1 批要动 Kotlin，必须跑 `scripts/patch_android.py` 落到 `gen/android` 后出包验收。

---

## 处理结果（2026-12-05 本轮，5 批全部落地）

浏览器预览脚本先修了一处测量口径：Edge 的 `--window-size` 有最小内容宽度，
以前传 375 实际开出 481 的视口，`preview_mobile.mjs` 现在用
`Emulation.setDeviceMetricsOverride` 覆盖，320 / 375 / 834 才是真尺寸。

| # | 结论 | 落地 |
| --- | --- | --- |
| 1 | 已修 | Kotlin `OnBackPressedCallback` → `window.__mtAndroidBack()`；页面按「弹层 → 剧集/笔记侧栏 → 播放页 → 路由栈」逐层退，栈空才退应用。顺序挂在 **window** 的 `hashchange` 上（`document` 上收不到，这是首轮的 bug）。 |
| 2 | 已修 | `.reader-back` / `.reader-rail-btn` 抬到 44；`--tap: 44px` 统一图标按钮。 |
| 3 | 已修 | 迷你播放器三键 44，补 40px 小方图封面（`#miniCover` 原本有空节点，只改 CSS）。 |
| 4 | 已修 | 同 #3：`#/stats` 量到的 36/40 就是迷你播放器那三个键。 |
| 5 | 已修 | `#homeContinue` 的负外边距 -20 与 `.page` 的 16 内边距不匹配 → 改 -16，溢出 0。 |
| 6 | 已修 | 中文小标签抬到 11px（分组标题、更多面板标题、主题小字、片段标签），数字/时间戳留 10.5。 |
| 7 | 已修 | 设置芯片 44×4 列网格；开关命中区用 `::before` 撑到 44；`.btn.small`/页头按钮/搜索键/chip 全部 44。 |
| 8 | 已修 | 320dp 改 3 列网格（四行排满、标签完整），375dp 起 4 列 11px 无截断。 |
| 9 | 已修 | 横屏（≤520 高）底栏竖成左侧 80dp navigation rail，内容右移、迷你播放器与底 sheet 同步让位。 |
| 10 | 已修 | 「更多」面板改两列网格 + `max-height: 90vh`，12 个目的地一屏放完，不再需要盲滚。 |
| 11 | 已修 | 引导卡三步改横排三格、内边距收紧：375×834 首屏能把「继续收听 / 最近更新 / 推荐播客」都露出来。 |
| 12 | 已修 | 「继续收听」空态的「去发现节目」降到文字按钮，一屏只留引导卡那个实心主按钮。 |
| 13 | 已修 | `.empty / .empty-line` 去边框、去 96px 最小高度；首页滚动容器里的空态改透明底。 |
| 14 | **不是 bug** | 真机切到 `ct-pack-folia-poster`：`#ctMobileStyle` 注入了 4099 字符的手机层，背景变黑、顶栏隐藏、海报网格生效。预览脚本只改 `dataset.theme` 才看不出差别。 |
| 15 | 部分落地 | 「更多」面板顶部加「播放速度 / 主题 / 下载」直达（四步变两步）；没动底栏槽位——底栏是目的地不是开关。 |

验收：`tests/` 全绿、`check_layers` / `check_arch` / `check_theme_specificity` / `check_ui --launch --diff` 全绿；
MuMu（1220×2712 @520 = 375dp）逐层退回、更多面板、竖屏/横屏、folia 主题均截图确认。

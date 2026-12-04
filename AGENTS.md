# AGENTS.md

给在本仓库里工作的 AI/人类协作者的作业说明。数据流与状态文件细节见 [docs/handover.md](docs/handover.md)。

本机工具链（Python/Rust/NDK/JDK 的绝对路径、MuMu adb 与 360dp 竖屏切法、本机出包与门禁命令）见 `LOCAL-TOOLCHAIN.md`（已在 `.gitignore` 里忽略，不随仓库分发）。

## 这个仓库做什么

两半：**数据管线**（Python + Actions）把 14 个英文播客做成"带字幕的增强版 RSS"，
产出双语词级 JSON 并发布到 GitHub Pages；**播放器应用**（Tauri v2 壳 + 原生 JS 前端）
读这些数据。管线断了页面是空态，应用坏了数据再好也没人看——两边都要能跑测试。

### 数据管线

- `feeds.json` 里 14 个节目**全部 `publish: true`**，走同一条管线：RSS → ASR 词流 → 双语词级 JSON，
  产物在 `data/<slug>/`，导出到 `json/<slug>/`；**这两处都在独立的 `data` 分支**（main 不存），
  由 raw.githubusercontent 提供、不进 Pages；本地可 sparse 检出跳过；
- 旧 VTT / 中文 VTT / `feed-zh.xml` 链路已下线（`translate_vtt.py`、`generate_zh_feed.py`、
  `translate.yml`、`align.yml` 均已删除），`site/` 里不再有 VTT 或 `timings/` 资源；
  `scripts/transcribe.py` 只作下载/代理工具库留用，不再有独立 workflow。

状态文件彼此独立：`progress.json`、`data/<slug>/state-*.json`。hwmym 的 `state.json` 是历史记录，
只在首次发布时由 `publish_site.merge_state_records` 读入，之后不再写，不要把它当活状态。

### 应用

同一份前端跑三端：桌面壳和安卓壳在 `apps/windows`（Tauri v2，Rust 后端 + 安卓侧 Kotlin
在 `android-overlay/kotlin`，**改完必须跑 `scripts/patch_android.py` 落到 `gen/android`**，
后者被 gitignore 且会被覆盖）；浏览器端直接开 `site/`，与 Pages 同源。

- 前端是 `site/` 下的原生 JS，无框架、无打包。`site/player.html` 是唯一入口，
  `player.js` 只 import `./player/player.js`；`site/player/**` 是由 `src/player-js/*.js`
  24 个分片复制的成品，改源不改成品会被 `tests/` 打回（`build_player_js.py` 重建）；
- 内核、路由、存储、传输、平台能力表都在 `site/player/` 分层排列，边界由
  `check_layers.py` + `check_arch.py` 守，别绕过；
- 主题 = CSS 变量 + `themes/*.css` 覆盖包。`site/player.css` 是基线，手机端差异只在
  `site/player-mobile.css`（同一份 HTML，靠 `data-ui=mobile` 切）；
- 插件在 `apps/windows/builtin-plugins/`，靠清单 + 宿主 `api` 授权，`check_plugin_manifest.mjs` 校验。

## 金科玉律

1. **提交策略**：用户说"提交"才提交；"提交并推送"才 push；不建 tag、不发 release，除非明确要求。
2. **密钥永不落日志**：只允许 `…末4位`。`scripts/gemini_keys.py` 的 `label()` 是唯一允许的展示形式。
3. **每个 job 只写自己的文件**（见下表）。并发 job 之间靠 pathspec 互斥，破坏它就会冲突。
4. **不猜**：状态文件结构、阈值都有实测依据，改动前先读 [docs/handover.md](docs/handover.md)。
5. **测试必须真跑**：本仓库没有 pytest 配置，逐个文件跑 `python tests/test_xxx.py`。
6. **构建产物不落系统盘根目录**：Android/Rust 构建的 `CARGO_TARGET_DIR` 指到仓库外临时盘
   （如 `D:\tmp\myt-android-target`）。**不要 `cargo clean`**——这台机器上任何删除都会进回收站
   （实测连 `[System.IO.File]::Delete` 删个 30MB 测试文件都 +30MB 到回收站），一次 Android 侧
   clean 实测 546 条 / 3.39GB 副本。磁盘紧了用 `Remove-Item` 直删 target 目录后重编，
   别用资源管理器删大目录。
7. **出包有两条路，别混**：
   - 真机验收：本地 `.\scripts\build_android.ps1 -Target aarch64 -Profile release|debug`，约 2 分钟，
     产物在 `apps/windows/src-tauri/gen/android/app/build/outputs/apk/arm64/<profile>/`；
   - 对外分发：`.github/workflows/android.yml`、`app-build.yml`（`workflow_dispatch` 或推 `android-v*` 标签）。

   **纯 CSS/布局改动不要走出包回路**——用 `scripts/preview_mobile.mjs`，3 秒出图。

## 架构约束（动代码前先读）

四条边界不许破，违反任何一条都不算做完：

1. **依赖方向**：`00-runtime → 基础服务（15-store / 14-transport / 18-platform）→ 功能域 → 页面`。
   页面不反向改底层服务；跨层只走显式 `import`，不再新增大段 `lazyFn` 兜底（`lazyFn` 只留给插件装配和一次性回调）。
2. **平台能力**：某个功能支不支持，只认 `18-platform.js` 的能力表（数据来自 Rust `platform_caps`）。
   禁止在页面里新增 `kind === 'tauri'`、UA、`cfg` 或系统名判断来开关功能；不支持的端不渲染入口，
   而不是等点击后才报错。新增平台能力要同时改 Rust 命令表、前端能力表和对应测试。
3. **本地数据**：`myt-*` 的读写走 `15-store.js`——`STORES` 注册表 + `myt-meta:` 里记的版本号。
   结构变更必须升 `version` 并给 `normalize(from, value)` 迁移；损坏数据移到 `myt-broken:` 保留证据，
   不静默清空；写失败要能查（`storageHealth()`）。
4. **插件边界**：新能力必须经宿主 `api` + 清单授权；不把内部对象、密钥、原始 `localStorage` 句柄交给插件。

每次动工先答三句：属于哪一层？Windows / Android / 浏览器分别什么行为？数据结构变不变？

## 报 bug 时：先有红的命令，再动代码

用户说"坏了 / 变慢了 / 又没了"，第一件事不是读代码想原因，是造一条**已经跑过、会红**的命令：

| 症状在哪 | 用哪条命令 |
| --- | --- |
| UI / 动效 / 主题 / 底栏（桌面） | `node scripts/check_ui.mjs --launch --diff`（真 exe + CDP） |
| UI / 布局 / 间距（手机形态） | `node scripts/preview_mobile.mjs "#/settings" D:/tmp/pv.png`（免出包，3 秒） |
| 管线 / 数据 / 导出 | 对应的 `python tests/test_xxx.py` |
| 两者都不覆盖 | 在 `.tmp-*` 下写一次性探针（CDP 或纯 Python），别拿"看代码"当替代 |

- 这条命令必须断言**用户描述的那个症状**，不是"没报错"。再把它拧紧：更快、更确定、更快。
- 红了以后**先最小化**，缩到"拿掉任何一项就不红"为止——它就是回归测试的雏形。
- 一次列 3–5 条可证伪的假设（"如果 X 是原因，那么改 Y 会让它消失"），别逮住第一条就改；一次只动一个变量。
- 临时日志加 `[DEBUG-xxxx]` 前缀，收尾一条 grep 清干净；修完重跑第一步那条命令，并把它留在仓库里当门禁。
- 真的造不出回路就说清楚试过什么，要用户给环境或抓包，别硬猜。

## 命令

本地克隆建议只取 main（默认 clone 会连 `data` 分支一起拉）：

```bash
git clone --single-branch --filter=blob:none --sparse https://github.com/lzoreal/MyTranscript.git
cd MyTranscript
git sparse-checkout set --no-cone '/*' '!/data/**' '!/json/**'
```

```bash
# 全部测试
for f in tests/test_*.py; do python "$f"; done

# 单文件
python tests/test_align_timings.py

# 语法/配置检查
python -c "import ast,pathlib; ast.parse(pathlib.Path('scripts/xxx.py').read_text(encoding='utf-8'))"
python -c "import yaml; yaml.safe_load(open('.github/workflows/xxx.yml', encoding='utf-8'))"

# 桌面壳：Rust 单测（插件清单解析、字幕分词等）
cd apps/windows/src-tauri && cargo test --bin mytranscript-desktop

# 播放器层边界（kernel 纯度 / 跨分片重名 / 平台检测点唯一）+ 分层依赖
python scripts/check_layers.py
python scripts/check_arch.py

# 播放器脚本分片在 src/player-js/，改完重建成品；测试会校验同步
python scripts/build_player_js.py

# 插件清单校验（单插件 / --set 集合 / --legacy 旧清单 / --json）
node scripts/check_plugin_manifest.mjs apps/windows/builtin-plugins/study

# UI 冒烟：直连真实 exe 的 CDP，断言加载期异常/主题种子/底栏几何与过渡、
# 跑完存截图并还原实例。改主题或底栏动效后跑它。
node scripts/check_ui.mjs --launch
node scripts/check_ui.mjs --launch --diff             # 与布局指纹基线比对
node scripts/check_ui.mjs --launch --update-baseline  # 接受当前布局为新基线

# 主题 CSS 的「状态样式能不能赢」：算权重，不让 .is-* / :hover 被基础规则盖掉
node scripts/check_theme_specificity.mjs            # 默认扫 themes/，失败退出码 1

# 手机形态预览：安卓 UA + 375×834 打开 site/player.html，3 秒出图，免重编 APK
# （自带静态服务器——file:// 会把 ES module 按 CORS 拦掉，整页 JS 不跑）
node scripts/preview_mobile.mjs "#/settings" D:/tmp/pv-settings.png
node scripts/preview_mobile.mjs "#/library"  D:/tmp/pv.png --wait 1500
node scripts/preview_mobile.mjs "#/settings" D:/tmp/pv.png --keep   # 常驻实例，后续直接复用

# 编译前后对比回收站条目：证明构建没往里扔东西（有新条目 → 退出码 1 并列出原始路径）
pwsh -File scripts/check_recycle_quiet.ps1 -Snapshot
pwsh -File scripts/check_recycle_quiet.ps1 -Check
```

本地跑真实转写要用 Python 3.10（3.14 上装不了 faster-whisper）：

```bash
WHISPER_MODEL="D:/tmp/tmlt-align/ct2-turbo" \
  "/c/Users/游梦/AppData/Local/Programs/Python/Python310/python.exe" your_script.py
```

## 文件归属（改代码前先看这张表）

| 路径 | 归属 job | 其他 job 不得写 |
| --- | --- | --- |
| `progress.json`、`site/index.html`、`site/podcasts.html` | Crawl（`crawl.yml`，周更抓英文字幕） | ✅ |
| `state.json`（历史只读，首次发布并入 progress） | 无自动写入 | ✅ |
| `data/**`（双语词级 JSON + 分片 state）、`json/<slug>/**`（**都在 `data` 分支**） | Transcript Pipeline（`transcripts.yml`） | ✅ |
| `feed.xml`、`progress.json`（main） | Transcript Pipeline（`transcripts.yml` 的 publish） | ✅ |
| 站点发布 | Deploy（main 上 `site/**` 变更触发，只读最新 main） | — |
| `site/player.js`（入口，只 import `./player/player.js`）、`site/player/**`（由 `src/player-js/*.js` 逐文件复制的模块成品） | 本地 `scripts/build_player_js.py` | 手改会被下次重建覆盖 |

## 已知坑（都踩过）

| 坑 | 规避 |
| --- | --- |
| Windows 控制台是 GBK，emoji/中文会让 stdout 崩 | 脚本里 `sys.stdout.reconfigure(encoding="utf-8", errors="replace")` |
| lxml 把含 `%` 的相对路径当 URI，Windows 上写 `feed.xml` 失败 | 用 `with open(tmp, "wb")` 再 `tree.write(handle)` |
| bash heredoc 里写 `\\n` 会被吞成真换行 | 用 `chr(10)` 拼字符串，或写脚本文件而不是 heredoc |
| GitHub 表达式里数字 `0` 是假值 | `matrix.shard == 0` 必须 `format('{0}', matrix.shard)` 再判 |
| `if: always()` 不覆盖 job **超时**（会被直接取消） | 预算必须 < `timeout-minutes`，shard 内结果要尽早落到 sidecar |
| 本地 `origin` URL 可能被脚本改坏（变成 `https://…@github.com/.git`） | 临时用完整 URL `git fetch https://github.com/lzoreal/MyTranscript.git main` |
| `git_push_retry.sh` 对不存在的 pathspec 会 `git add` 失败 | 动态只加"存在且非空"的目录 |
| `CARGO_TARGET_DIR` 指到盘符根目录（`C:\cargo-target-myt`），Android 多 ABI 一次产生几万个小文件；再用资源管理器清目录，会整批进回收站（2026-11-30 实测回收站 112,539 条，72% 来自该目录） | target 固定到仓库外临时盘；**不要 `cargo clean`**（同样会把整目录副本扔进回收站，见金科玉律 6）；磁盘紧了用 `Remove-Item` 直删 target 目录后重编 |
| 本地 `cargo build` 把 target 留在仓库内 `target/` 时，`proc-macro2` / `thiserror` / `anyhow` 的 build script 反复报 `Failed to clean up ...\out\probe: 目录不是空的 (os error 145)`，手动删得掉、编译期又长回来（目录被实时监听/杀软占用），降并发、重试都无效 | 本地验收编译把 `CARGO_TARGET_DIR` 放到仓库外临时盘（如 `%TEMP%\myt-target`）；用 `Remove-Item` 直删产物 |
| 改一行 `site/*.css` 就要等约 2 分钟出包：`tauri.conf.json` 的 `frontendDist` 指向 `../../../site`，前端资源被嵌进 `libmytranscript_desktop_lib.so`（APK 里没有 `assets/`），所以 CSS 一动就重编主 crate + gradle 全量 assemble + apksigner | 纯 CSS/布局改动先跑 `node scripts/preview_mobile.mjs`；只有改 Kotlin / Rust / `src/player-js` 分片、或交付前才出包。别拿「装包截图」当 CSS 的验证回路 |
| 只改 `site/**` 时重编 APK，gradle 几十秒就「BUILD SUCCESSFUL」，装上去却是旧页面：cargo 认为 Rust 没变、不重跑 `build.rs`，前端资源就没重新嵌进 `.so`（2026-12-04 实测：装完新 APK，改过的文案全是旧的） | 出包前 `(Get-Item apps\windows\src-tauri\build.rs).LastWriteTime = Get-Date` 强制重跑 build script；验完再看 `.so` 时间戳晚于 `site/` 改动时间 |
| 「编译完回收站一堆垃圾」：**在这台机器上任何删除都进回收站**，不是 Explorer 专属行为。实测 `[System.IO.File]::Delete()` 删一个 30MB 测试文件 → 回收站 +1 条 30MB（C/D 盘一样）；`Clear-RecycleBin -DriveLetter D` 能清掉 `$R` 数据但留下 `$I` 孤儿索引，Explorer 仍显示原大小；直接删 `/`$Recycle.Bin` 下的文件返回 `Access denied` | 别 clean、少全量重编（CSS/JS 改动只跑 `build_player_js.py` / `build_theme_packs.py`，交付前才动 exe）；`pwsh -File scripts/check_recycle_quiet.ps1` 看按来源分组的条目与实际占用，`-Snapshot` / `-Check` 夹住一次构建；清空只能由用户手动做 |
| 主题 CSS 里的状态规则（`.is-idle` / `:hover`）悄悄输给基础规则：`97a99f67` 把 `body.nav-auto-idle:not(.nav-collapsed) .sidebar`（4 class + 2 元素）改成 `.sidebar.is-idle`（3 class + 1 元素），整条被基础规则盖掉，侧栏静置不再收起——源码看着全对，计算样式纹丝不动 | 状态规则重复基础规则的前缀（同权重靠后出现才赢）；提交前跑 `node scripts/check_theme_specificity.mjs` |
| 想在主题 CSS 里用 `@layer` 分层解决权重：**不行**。`site/player.css` 的 `html[data-theme="…"] .sidebar` 是未分层样式，未分层永远压过分层，主题规则整体失效（实测：`@layer` 里的规则改了背景/内边距，计算样式一个字节都没变） | 层叠顺序只能靠「同前缀 + 顺序」，用上面的权重脚本兜住；真要分层得把站点 CSS 一起分层，属于大改 |
| agent 的 shell 对 `C:\` 根与 `C:\$Recycle.Bin` 没有写权限（ACL 上是 FullControl 也白搭），`Clear-RecycleBin -Force` 会「成功返回、一条没删」 | 清空回收站交给用户自己做；不要用计划任务/提权 COM 绕过写限制 |
| 目录上被加了 `Everyone:(DENY)(DC)` 这类 ACE 后，git 改 `refs`、`index` 会失败，并把这些文件丢进回收站，表现为「提交不了 + 回收站里一堆 `.git` 垃圾」 | `icacls <dir> /reset` 清掉显式 Deny；清完仍写不进就别继续调 ACL，去查卷状态（脏标记 / 只读 / 过滤驱动） |

## 改动完成后

1. 跑完 `tests/` 全部文件，确认 `OK`；
2. 跑 `python scripts/check_layers.py` 与 `python scripts/check_arch.py`；
3. **动了选择器结构（不只是数值）的，必须跑 `node scripts/check_ui.mjs --launch --diff`**；
   新增/改动状态样式，`node scripts/check_theme_specificity.mjs` 必须为 0；
4. 如果动了 workflow，`yaml.safe_load` 通过；
5. 涉及 Data 格式（JSON / sidecar / state / progress）的改动，必须同时更新 `docs/handover.md`；
6. 新增平台能力或改动存储结构，同步更新 `docs/handover.md`；
7. 不自行 push；等用户确认。

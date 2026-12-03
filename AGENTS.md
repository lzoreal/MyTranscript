# AGENTS.md

给在本仓库里工作的 AI/人类协作者的作业说明。背景与数据流细节见 [docs/handover.md](docs/handover.md)。

本机工具链（Python/Rust/NDK/JDK 的绝对路径、MuMu adb 与 360dp 竖屏切法、本机出包与门禁命令）见 `LOCAL-TOOLCHAIN.md`（已在 `.gitignore` 里忽略，不随仓库分发）。

## 这个仓库做什么

把 14 个英文播客做成"带字幕的增强版 RSS"，发布到 GitHub Pages：

- 13 个已发布节目全部走统一管线：RSS → ASR 词流 → 双语词级 JSON，
  存 `data/<slug>/`，导出 `json/<slug>/`；**两者在独立的 `data` 分支**（main 不存），
  由 raw.githubusercontent 提供、不进 Pages；本地可 sparse 检出跳过；
- how-we-made-your-mother（hwmym）也已并入统一管线（`feeds.json` 里同样 `publish: true`）；
  `transcribe.py` 只保留作下载/代理工具库与历史回填，不再有独立 workflow；
- 旧 VTT / 中文 VTT / `feed-zh.xml` 链路已下线（`translate_vtt.py`、`generate_zh_feed.py`、
  `translate.yml`、`align.yml` 已删除）；所有节目都已切到词级 JSON，`site/` 里不再有
  VTT 或 `timings/` 资源。

状态文件仍然彼此独立（`progress.json`、`data/<slug>/state-*.json`）；hwmym 的
`state.json` 是历史记录，只在首次发布时由 `publish_site.merge_state_records` 读入，
之后不再写，不要把它当成活状态。

## 金科玉律

1. **提交策略**：用户说"提交"才提交；"提交并推送"才 push；不建 tag、不发 release，除非明确要求。
2. **密钥永不落日志**：只允许 `…末4位`。`scripts/gemini_keys.py` 的 `label()` 是唯一允许的展示形式。
3. **每个 job 只写自己的文件**（见下表）。并发 job 之间靠 pathspec 互斥，破坏它就会冲突。
4. **不猜**：状态文件结构、VTT 形态、阈值都有实测依据，改动前先读 [docs/handover.md](docs/handover.md)。
5. **测试必须真跑**：本仓库没有 pytest 配置，逐个文件跑 `python tests/test_xxx.py`。
6. **构建产物不落系统盘根目录**：Rust/Android 构建统一 `D:\MyTranscript\target`（`.gitignore` 的 `/target/`）或专用临时盘，结束用 `cargo clean`；删目录后用 `Remove-Item` 并确认回收站已清空；Edge 验证 profile 放 `%TEMP%` 下并及时删；不在 `C:\` 根目录留 `C:\cargo-target-myt`。
7. **编译一律走 GitHub Actions**：桌面包装 `.github/workflows/app-build.yml`，安卓包装 `.github/workflows/android.yml`（`workflow_dispatch` 或推 `android-v*` 标签）。本地不跑 `cargo build`/`gradle` 出包，`scripts/build_android.ps1` 只留作诊断参考。

## 架构约束（动代码前先读）

四条边界不许破，违反任何一条都不算做完：

1. **依赖方向**：`00-runtime → 基础服务（15-store / 14-transport / 18-platform）→ 功能域 → 页面`。
   页面不反向改底层服务；跨层只走显式 `import`，不再新增大段 `lazyFn` 兜底（`lazyFn` 只留给插件装配和一次性回调）。
2. **平台能力**：某个功能支不支持，只认 `18-platform.js` 的能力表（数据来自 Rust `platform_caps`）。
   禁止在页面里新增 `kind === 'tauri'`、UA、`cfg` 或系统名判断来开关功能；不支持的端不渲染入口，
   而不是等点击后才报错。新增平台能力要同时改 Rust 命令表、前端能力表和对应测试。
3. **本地数据**：`myt-*` 的读写走 `15-store.js`；结构变更必须在 `BOOT_MIGRATIONS` 里登记版本与迁移，
   损坏数据移到 `myt-broken:*` 保留证据，不静默清空；写失败要能查（`storageHealth()`）。
4. **插件边界**：新能力必须经宿主 `api` + 清单授权；不把内部对象、密钥、原始 `localStorage` 句柄交给插件。

每次动工先答三句：属于哪一层？Windows / Android / 浏览器分别什么行为？数据结构变不变？

## 报 bug 时：先有红的命令，再动代码

用户说"坏了 / 变慢了 / 又没了"，第一件事不是读代码想原因，是造一条**已经跑过、会红**的命令：

| 症状在哪 | 用哪条命令 |
| --- | --- |
| UI / 动效 / 主题 / 底栏 | `node scripts/check_ui.mjs --launch --diff`（真 exe + CDP） |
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

# 播放器层边界（kernel 纯度 / 跨分片重名 / 平台检测点唯一）
python scripts/check_layers.py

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
| `progress.json`、站点根 `index.html`、`podcasts.html` | Crawl（只再抓 pragmatic-engineer 等未迁移节目） | ✅ |
| `state.json`（历史只读，首次发布并入 progress） | 无自动写入 | ✅ |
| `data/**`（双语词级 JSON + 分片 state）、`json/<slug>/**`（**都在 `data` 分支**） | Transcript Pipeline（`transcripts.yml`） | ✅ |
| `feed.xml`、`index.html`、`progress.json`（main） | Transcript Pipeline（`transcripts.yml` 的 publish） | ✅ |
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
| 分批迁移时 feed 整批消失 | `pipeline_site.merged_processed` 只在 JSON 已导出时才切标签，否则保留 VTT（有测试锁定） |
| `CARGO_TARGET_DIR` 指到盘符根目录（`C:\cargo-target-myt`），Android 多 ABI 一次产生几万个小文件；再用资源管理器清目录，会整批进回收站（2026-11-30 实测回收站 112,539 条，72% 来自该目录） | target 固定到仓库内 `target/`（`.gitignore` 的 `/target/`）或专用临时盘；结束后 `cargo clean`；用 `Remove-Item` 删目录后确认回收站已清空，不用资源管理器删大目录 |
| 本地 `cargo build` 把 target 留在仓库内 `target/` 时，`proc-macro2` / `thiserror` / `anyhow` 的 build script 反复报 `Failed to clean up ...\out\probe: 目录不是空的 (os error 145)`，手动删得掉、编译期又长回来（目录被实时监听/杀软占用），降并发、重试都无效 | 本地验收编译把 `CARGO_TARGET_DIR` 放到仓库外临时盘（如 `%TEMP%\myt-target`）；用 `Remove-Item` 直删产物，不进回收站；正式出包仍只走 Actions |
| 主题 CSS 里的状态规则（`.is-idle` / `:hover`）悄悄输给基础规则：`97a99f67` 把 `body.nav-auto-idle:not(.nav-collapsed) .sidebar`（4 class + 2 元素）改成 `.sidebar.is-idle`（3 class + 1 元素），整条被基础规则盖掉，侧栏静置不再收起——源码看着全对，计算样式纹丝不动 | 状态规则重复基础规则的前缀（同权重靠后出现才赢）；提交前跑 `node scripts/check_theme_specificity.mjs` |
| 想在主题 CSS 里用 `@layer` 分层解决权重：**不行**。`site/player.css` 的 `html[data-theme="…"] .sidebar` 是未分层样式，未分层永远压过分层，主题规则整体失效（实测：`@layer` 里的规则改了背景/内边距，计算样式一个字节都没变） | 层叠顺序只能靠「同前缀 + 顺序」，用上面的权重脚本兜住；真要分层得把站点 CSS 一起分层，属于大改 |
| 「编译完回收站一堆垃圾」：查证 2200 条元数据后确认与构建无关（大头是用户自己删的包 + OneAuth 每小时产生的 token 临时文件；`C:\cargo-target-myt` 只剩 250 个指纹小文件） | 用 `pwsh -File scripts/check_recycle_quiet.ps1 -Snapshot/-Check` 拿证据，别靠观感 |
| agent 的 shell 对 `C:\` 根与 `C:\$Recycle.Bin` 没有写权限（ACL 上是 FullControl 也白搭），`Clear-RecycleBin -Force` 会「成功返回、一条没删」 | 清空回收站交给用户自己做；不要用计划任务/提权 COM 绕过写限制 |

## 改动完成后

1. 跑完 `tests/` 全部文件，确认 `OK`；
2. 跑 `python scripts/check_layers.py` 与 `python scripts/check_arch.py`；
3. **动了选择器结构（不只是数值）的，必须跑 `node scripts/check_ui.mjs --launch --diff`**；
   新增/改动状态样式，`node scripts/check_theme_specificity.mjs` 必须为 0；
4. 如果动了 workflow，`yaml.safe_load` 通过；
5. 涉及 Data 格式（VTT/sidecar/state/progress）的改动，必须同时更新 `docs/handover.md`；
6. 新增平台能力或改动存储结构，同步更新 `docs/handover.md`；
7. 不自行 push；等用户确认。

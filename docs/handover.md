# MyTranscript 交接文档

最后更新：2026-11-18。面向接手者：先读本文件，再看 [AGENTS.md](../AGENTS.md) 的作业规则。

## 一、这个项目是什么

把播客做成**带字幕的增强版 RSS**，托管在 GitHub Pages：

| 站点 | 地址 |
| --- | --- |
| hwmym（自转录） | https://lzoreal.github.io/MyTranscript |
| 其余节目 | https://lzoreal.github.io/MyTranscript/podcasts.html |

Pages 站点清理旧字幕后约 **40 MB**（`site/`）；词级数据 `data/`、`json/` 放在独立的
**`data` 分支**（main 只有代码和 `site/`），由 raw.githubusercontent 提供，不进 Pages。

**字幕来源现在只有一条**：13 个已发布节目（含 hwmym）都走
`feeds.json` → `transcripts.yml`：RSS → ASR 词流 → Gemini → `data` 分支的 JSON →
publish job 写 feed/index。hwmym 的旧 `state.json` 只作为历史记录读取
（`publish_site.merge_state_records` 在首次发布时把它并入 `progress.json`），
`transcribe.py` 不再有独立 workflow。

旧 VTT 翻译 / 对齐链路（`translate_vtt.py`、`generate_zh_feed.py`、`translate.yml`、`align.yml`）
已于 2026-11-14 随全量迁移一起删除。13 个节目的 feed 现在全部是
`application/json`，`site/` 里已无 VTT 与 `timings/` 资源。

## 二、数据流

```
Crawl（周一 05:00 UTC / 手动）
  只处理 podcasts.json 里 migrated=false 的节目（目前已迁移的全部跳过）
  → progress.json → 根索引 index.html / podcasts.html
        └─→ Deploy Pages（任何 push 到 main）

Transcript Pipeline（手动 dispatch；分片数 = min(待办集数, 20)）
  RSS → ASR 词流 → Gemini 翻译 → data/<slug>/<guid>.json
        → publish job：只对内容有改动的节目导出 json/、重建 feed.xml + index.html → progress.json
  （13 个节目包括 hwmym 都走这条；没有单独的 transcribe 流程）

```

`transcribe.yml` 已删除；hwmym 的 3 集历史 VTT 与 `timings/` 在 2026-11-14 切到
JSON 后已删除，`state.json` 只作为历史记录保留。

各 workflow 有独立 concurrency group，可并行；提交一律走 `scripts/git_push_retry.sh`（只 `git add` 自己的 pathspec，push 被拒就 rebase 重试）。

## 三、脚本职责

| 文件 | 行数 | 职责 | 关键函数 |
| --- | --- | --- | --- |
| `scripts/scraper.py` | 959 | 生成增强版 Feed 与索引（publish 侧仍在用）；PodScripts 抓取只服务未迁移节目 | `process_podcast`、`generate_podcast_feed`、`parse_transcript` |
| `scripts/transcribe.py` | 2279 | 历史回填与下载/代理工具库（hwmym 已并入统一管线；不再有 workflow） | `whisper_transcribe`、`download_audio`、`run_backfill` |
| `scripts/align_timings.py` | 641 | 词流映射与测时工具；`map_stream`/`classify_cues`/`assign_times` 仍被 `pipeline_text.py` 使用（CLI 随 `align.yml` 下线，文件保留） | `map_stream`、`classify_cues`、`assign_times` |
| `scripts/run_pipeline.py` | 116 | 统一管线 CLI：分片、预算、`ONLY_SLUG`、`DATA_DIR` | `main` |
| `scripts/pipeline_site.py` | 81 | 已迁移节目发布：导出 JSON、建 feed/index | `publish_show`、`merged_processed`、`stem_for` |
| `scripts/publish_site.py` | 111 | publish job 入口：读 progress、写 `json/`、登记 progress；无改动的节目跳过重建 | `main`、`merge_progress` |
| `scripts/plan_shards.py` | 55 | 按待办集数决定分片数（≤20，一片一集为下限） | `effective_shards`、`pending_total` |
| `scripts/changed_shows.py` | 40 | 发布后从 `git status` 列出改动过的节目目录，供增量提交 | `show_dirs` |
| `scripts/word_transcript.py` | 97 | 内部 JSON → 公开词级 JSON（官方字段 + fork 扩展）与 raw URL | `build`、`export_show`、`public_url` |
| `scripts/export_word_json.py` | 69 | 手动补导出：`--progress` 或 `--state` | `stems_from_progress`、`stems_from_state` |
| `scripts/gemini_keys.py` | 149 | Gemini 配额桶（模型 × key）顺序轮换与错误分类（两条链路共用） | `GeminiKeyRing`、`gemini_models`、`is_quota_error`、`is_auth_error` |
| `scripts/git_push_retry.sh` | 57 | 并发安全的提交与推送 | — |

## 四、持久化与站点结构

### 两个状态文件

- `progress.json`：`{ "podcasts": { "<slug>": { "processed": { "<guid>": {vtt_filename, title, processed_at, skipped, reason, source_url, audio_master?} }, "total_processed", "updated_at", "audio_master_gate"? } } }`（Crawl / publish 写）
- `state.json`：`{ "version", "podcasts": { "<slug>": { "feed_url", "processed", "transcripts": [...], "total_processed", "last_run", "feed_title" } } }`（hwmym 历史记录，只读；首次发布时并入 `progress.json`）

两者的键都是 **GUID**，所以任何"改音频地址/改时间轴"都不会让缓存失效、不会触发重转。
`data/<slug>/state-*.json` 是统一管线的分片进度，与上面两个文件互不替代。

### 数据分支（`data`）

`data/`（内部双语 JSON + 分片 state）和 `json/`（对外词级 JSON）在 **`data` 分支**，
main 不存。CI 任务用两次 checkout 把 data 分支放到 `data-repo/`，再软链回根目录：

```bash
rm -rf data json
ln -s "$PWD/data-repo/data" data
ln -s "$PWD/data-repo/json" json
```

提交时用 `GIT_WORKTREE="$PWD/data-repo" scripts/git_push_retry.sh ...` 推 data 分支；
站点/状态文件仍推 main。feed 里的 transcript URL 指向 `.../MyTranscript/data/json/...`。
本地克隆可用 `--filter=blob:none --sparse` 跳过 `data/`、`json/`，需要时再按需拉取。

### 站点结构

```
data/ + json/                  ← 在 data 分支（词级母版与导出，raw.githubusercontent 提供）
site/
  index.html                 根索引（Crawl 生成）
  podcasts.html              节目索引（Crawl 生成）
  player.html                多节目播放器 + 站点外壳的标记（静态；读 shows.json / catalog.json + 各节目 feed）
  player.js                  播放器入口成品（只有 `import './player/player.js';`，勿手改）
  player/                    播放器模块成品（00-kernel / 00-runtime / 01…10 / player.js，逐文件复制，勿手改）
  player.css                 播放器全部样式（外置，player.html 用 <link> 引入）
  shows.json                 播放器节目清单（新增节目时同步更新；无 feed 的节目 feed 为 null）
  catalog.json               首屏轻量目录（build_catalog.py 生成：封面、简介、最近 20 集）
  <slug>/
    feed.xml                 ← 唯一的字幕 Feed（feed-zh.xml 已下线）
    index.html

src/player-js/               播放器 ES module 源码（入口 player.js 显式 import 00–10，不再按顺序拼接）
  00-kernel.js                      纯函数层（时间格式化、HTML 转义、括号判定、loader），`export const MYTK`
  00-runtime.js                     共享单例（$ / audio / state / LIVE / prefs / tauriHost），不 import 功能模块
  00-layers.js                      运行时就绪注册表：`registerLayer` / `lazyFn` / `layerObject` / `layerValue`
                                    后序模块未注册时调用先排队，注册后补执行；用于消除静态 import 环
  player.js                         模块入口：只导入全部分片并启动 `initPlayer()` 与 `initXai()`
  01-theme-reader-shell.js          主题、阅读器、导入、壁纸；显式 `import { MYTK }`
  02-live-caption-wasm.js           实时逐词字幕 + Moonshine/sherpa WASM 引擎；共享 LIVE/tauriHost 从 runtime 导入
  03-native-asr-service-worker.js   Tauri 原生推理（sherpa C API）、跨域隔离 Service Worker；实时按钮改由字幕插件绑定
  04-local-audio-plugin-host.js     本地预转写、精听、插件宿主（能力图/生命周期）；`api.subtitles` 暴露 liveEngine / registerLive / captions
  05-transport-transcript-nav.js    transport、进度/音量、文字稿交互、章节、点词、播放列表、离线下载、模型管理
  06-catalog-feeds-search.js        目录与本地状态、feed 缓存、OPML、封面、在线搜索
  07-routes-pages.js                路由、页面片段、首页/库/发现/搜索/节目/收件箱/设置/我的（me）
  08-study-ai.js                    学英语薄包装 + 设置页辅助（window.__xai 挂接）
  09-player-integration.js          播放器与页面集成入口
  10-desktop-bridge-tail.js         桌面壳桥（MediaSession/托盘/迷你窗）；XAI 入口收成 `initXai()`，由 player.js 启动
  21-mobile-shell.js                手机壳（2026-12）：一级/二级顶栏、首页大标题、我的页计数、返回键；
                                    桌面完全不参与（`html[data-ui="mobile"]` + `data-mt-layout`）
```

改分片后必须重建成品，否则站点加载的还是旧脚本（`player.html` 用 `<script type="module">` 加载）：

```bash
python scripts/build_player_js.py          # 逐份复制 00–10 到 site/player/，入口 site/player.js 只写一行 import
python scripts/build_player_js.py --check  # 逐文件校验成品是否与源码同步（tests/test_player_build.py 用）
python scripts/check_layers.py             # 入口只能 import+启动、所有模块从 player.js 可达；发现循环 import 直接失败
```


`catalog.json` 由 `scripts/build_catalog.py` 在 publish job 发布后重建；内容未变时不重写，
避免空提交。每个节目含封面、简介、语言、分类、总集数、有本站文字稿的集数、
最近更新时间、最近 20 集（标题、日期、时长、音频、字幕、400 字以内简介），
只服务首页、播客库、发现和节目页的首屏；完整单集仍按需解析 `feed.xml`。

- `episode_count` 是 feed 里的全部 item 数；`transcript_count` 只数真正带本站
  `podcast:transcript` 的 item，`latest_transcript_count` 只数最近 20 集里的相应数量。
- `language` 取 channel 的 `<language>`（小写），`categories` 收集 iTunes 主分类与子分类。
- `latest_published_at` 是最近一集的 UTC 时间（`YYYY-MM-DDTHH:MM:SSZ`），发现页“最新更新优先”用它排序。

根 `index.html` 现在是跳转到 `player.html#/home` 的入口页；逐节目清单保留在
`podcasts.html`。两者的生成器在 `scripts/transcribe.py` / `scripts/scraper.py`。

### 播放器外壳与本地状态（2026-11-16）

`site/player.html` 同时是应用外壳和播放器（样式在 `site/player.css`、脚本在 `site/player.js`，
HTML 只留标记与外链），hash 路由（`#/home`、`#/library`、
`#/discover`、`#/search`、`#/podcast/<key>`、`#/episode/<key>/<ep>`、
`#/player/<key>/<ep>`、`#/queue`、`#/history`、`#/bookmarks`、`#/notes`、
`#/listening`、`#/settings`）。旧的 `?show=&ep=` 深链仍可用。

浏览器本地键：

| 键 | 内容 |
| --- | --- |
| `myt-subs` | 订阅；不存在时为空（不再自动订阅内置源），通过「选择导入内置源」或单节目订阅显式导入。`15-store` 的 v2 只删非对象条目（它不知道目录，按 key 删会丢掉只有 `feedUrl` 的老订阅）；可用性由 `06` 在目录就绪后判断：`asArr` 兜形状、只有 `feedUrl` 的老记录按 feed 补出 key、剔除「查不到节目、又没有 feed」的死记录并落盘（这类记录不能刷新也不能播放，会在封面墙上铺满无主空封面） |
| `myt-progress` | 每集 `{t,d,at,show,title,img,key,feed}`；兼容旧 `{t,d,at}`。`15-store` 的 v3 收敛把数组收敛成空表、把 `t/d` 收敛成有限数字（数组会按 0/1/2 当节目键，历史页画出标题 `undefined` 的死行） |
| `myt-queue` / `myt-bookmarks` / `myt-notes` | 队列、句级书签、笔记 |
| `myt-prefs` | 默认倍速、自动连播、记住位置 |
| `myt-play-mode` / `myt-sleep` | 收听模式、睡眠定时 |
| `myt-theme*` / `myt-reader` | 主题与阅读排版 |
| `myt-cors-proxy` | 站外 feed 直连失败时的代理模板（`{url}` 占位） |
| `myt-mini-caption` | 悬浮底栏字幕展开状态（`1` / `0`，默认展开） |

站外 feed 先直连（Simplecast / Megaphone / Amperwave / Libsyn / Art19 等返回
`Access-Control-Allow-Origin: *`），失败后尝试 `myt-cors-proxy`，再失败可由用户粘贴
RSS 内容；原始 XML 缓存在 IndexedDB `myt-feeds`（6 小时），内存里的解析结果
（`app.feedCache`，值是 `{feed, at}`）同样按 6 小时过期，过期后重新请求，
避免长时间不刷新页面一直用旧 feed。站外节目只有音频，不提供增强字幕。

悬浮底栏（`#miniPlayer`）和实时字幕合成一个面板：字幕是面板顶行（`#miniCaption`），
下面一行是封面、标题、上一集/播放/下一集和进度。右侧箭头（`#miniExpand`）只在有 cue 时
出现，行为是展开/隐藏字幕（展开时朝下、收起时朝上，`aria-expanded` 同步），默认展开，
选择写入 `myt-mini-caption`；收起后面板回到单行高度。封面和标题仍打开完整播放器。
播放/暂停按钮使用几何居中的 SVG 图标（`▶` / `Ⅱ` 文本字形已不再使用）。

### 播放器启动顺序（2026-11-16）

`initPlayer()` 先读 `shows.json`（8 秒超时）和本地状态，然后立即 `bindShell()`、
`applyRoute()`；`catalog.json`（12 秒超时）在后台加载，成功后 `mergeCatalog()` 并重绘
首页、发现、播客库和搜索页，失败或超时则降级为 `shows.json` 的节目清单并在发现页提示。
`getJson()` 统一带 `AbortController` 超时，任何清单请求都不会无限挂起。

### 发现页目录（2026-11-16）

发现页在在线搜索下方提供本站目录：搜索框、分类、排序（目录顺序 / 最新更新 / 集数最多 /
名称）、订阅状态（全部 / 已订阅 / 未订阅）和“只看有增强文字稿”。筛选逻辑集中在
`filterCatalogShows()`，只处理有 feed 的内置节目。节目卡片拆成链接（`a.pod-card-main`）
和独立的订阅按钮，展示分类、语言、两行简介、文字稿覆盖率（`transcript_count/episode_count`）
和最新单集；顶部搜索结果也会额外列出未订阅的本站目录节目。

### 线上播客搜索（2026-11-16）

发现页的在线搜索并行请求 Apple Podcasts（iTunes Search API）与 Podcast Index，
按 feedUrl 去重并参考 AntennaPod 的排名权重合并。Podcast Index 使用 AntennaPod
`net/discovery/build.gradle` 里的公开默认凭据（会出现在网页源码里；不是机密），
请求失败、超时或 CORS 被拦时静默回退 Apple 结果，来源标注会写明实际来源。
Apple 搜索返回 `feedUrl/collectionName/artistName/artworkUrl600/trackCount`；
Podcast Index 返回 `feeds[].url/title/author/image/episodeCount`。结果按规范化后的
feed URL 去重（忽略大小写、默认端口和尾部斜杠），重复项的简介、封面、分类等非空字段
互相补齐；每次搜索先递增请求序号，空查询会清空结果并作废仍在路上的旧请求。
合并后默认显示 20 条，可点“加载更多”。搜索结果标题与内置节目名精确匹配时，
优先提供“打开增强版”（按产品决定保留标题优先；同名但 feed 不同的站外节目仍可能被
标成本站增强版）；手动添加 RSS / OPML 导入则按规范化 feed URL 识别本站节目。

`site/` 里不再有字幕文件：feed 只引用 data 分支的 JSON；播放器仍保留 VTT/侧车
导入能力，供本地实验用。

### 播放器（`site/player.html`）取字幕规则

- 只认 feed 里属于本项目的 `podcast:transcript`（host 为 `lzoreal.github.io/MyTranscript` 或
  `raw.githubusercontent.com/lzoreal/MyTranscript`），忽略 Buzzsprout 等外部字幕链接；
- `application/json` 直接按 `segments` 画词级并取 `body` 第二行中文；JSON 的 `words` 是 ASR
  原生时间，播放器不再做压缩词串平滑和首词重叠跳过（这两项修补只用于 VTT + `timings/` sidecar）；
- `text/vtt` / `timings/` 解析只保留给本地导入的实验数据；线上 feed 已不再有 VTT，
  `shows.json` 里也去掉了 `timings` 标记；
- 没有字幕的集仍然可以播放音频；
- 音频优先用 feed enclosure（多跳跟踪 URL）；播放出错时自动重试、解析最终 CDN 地址、退回
  `media:content` 直链，并在播放器上方显示可点击重试的提示；
- `audio_seconds` 与浏览器 `duration` 相差超过 1% 时不做整体缩放（通常是动态插播广告导致音频内容不同）；
- 播放进度存在 localStorage `myt-progress`（键 `show:episode`，值为 `{t,d,at}`）；播放中每 5 秒写一次，
  暂停/seek/页面隐藏时强制写入；加载音频元数据后，若上次停在 5 秒之后且离结尾超过 10 秒则自动恢复；
  播放结束清除该集记录；
- 详情面板的“对齐到当前句”进入选句模式：先锁定按下按钮时的播放位置，再点击任意一句作为该时刻
  应高亮的句子，按 `offset = 锁定时间 − 该句 speechStart` 更新偏移；Esc 或再次点按钮取消。

### VTT 导入格式（仅本地实验）

线上已不发布任何 VTT；播放器仍能导入 VTT/侧车做对比实验，旧形态规则保留在这里：

| 文件 | 形态 | 行/块 |
| --- | --- | --- |
| hwmym 风格 | **中英双语** | 4（序号/时间/英文/中文） |
| 抓取节目风格 | **英文单语** | 3（序号/时间/英文） |
| 中文轨 | **中英双语** | 4 |

> 2026-10-29 冒烟教训：早期设计假设"抓取节目的英文文件也是双语"，解析出 0 块。

### 词级时间 sidecar（与 TMLT 同构）

```json
{"episode":"<vtt stem>","audio_seconds":1479.11,"complete":true,"attempts":1,
 "segments":[{"start":1000,"end":2500,"speaker":null,"text":"Hello there",
              "words":[["Hello",1000,400],["there",1400,600]]}]}
```

- 紧凑 JSON；`start/end` 毫秒整数；`words` 元素 `[词, 起始ms, 时长ms]`；
- **断点即 sidecar**：`complete:true` 跳过；`attempts >= 2` 不再重试；
- hwmym 与抓取节目共用同一结构，`segments[i]` 对应**重写后**第 i 条 cue。

## 五、词级时间戳的两条路径

### hwmym（原生）

`transcribe.whisper_transcribe` 开 `word_timestamps=True`，词时间穿过二次切句（`resegment_whisper_segments` + `measured_cue_times`：合并续接词、按字数比例兜底），实测 100% 覆盖、0 越界。

### 抓取节目（映射式，2026-10-29 实现）

**不要试图用 PodScripts 的时间当锚点**——已证伪：

1. PodScripts 202 s 处声称的句子，与实际音频内容完全不同；其 cue 时间是均匀切出来的（约 34 秒一条）。
2. 原因：PodScripts 转写的是**带广告的版本**，我们下载的中国区版本没有插播，因此整体漂移约 30 秒。
3. 更早的"首词偏移中位 −2.2 秒"是 3 秒 pad 造成的假象。

正确做法：

```
下载音频（transcribe.download_audio，中国代理竞速）
  → 自己转写（turbo + 词时间）
  → PodScripts token ↔ 我们的词 token 全局序列映射（difflib）
  → 按覆盖率分流 → 重写 VTT + sidecar
```

**阈值（`scripts/align_timings.py` 顶部常量，改动需重新评估）**

| 常量 | 值 | 含义 |
| --- | --- | --- |
| `BODY_MIN_COVERAGE` | 0.70 | ≥70% → 正文：用真实词时间 |
| `PARTIAL_MIN_COVERAGE` | 0.30 | 30–70% → 保留文本但按字数插值定时，不写词 |
| （无常量） | <30% | 判为广告 → 整块删除 |
| `MIN_TOKENS_TO_DROP` | 5 | 少于 5 词不删（防误删碎片） |
| `MAX_DROP_RATIO` | 0.25 | 单集删除超 25% → 整集放弃（判为映射失败） |
| `MIN_TEXT_SIMILARITY` | 0.85 | 整篇相似度不足 → 整集放弃 |
| `MIN_BODY_RATIO` | 0.70 | 保留 cue 占比过低 → 整集放弃 |

实测依据：广告覆盖 0–63%、正文 97–100%，阈值 30/70 落在空档里。单集冒烟（2026-10-29）：相似度 0.961、删 2 条广告、4,571 词中 99.8% 有正时长。

**中文配对必须按原始块下标**，不能按"保留序号"——否则删掉一条广告后后面所有译文整体错位（这是踩过的真 bug）。

## 六、CI

| workflow | 触发 | 写什么 |
| --- | --- | --- |
| `crawl.yml` | 周一 05:00 UTC / 手动 | `progress.json`、未迁移节目的 VTT/feed、根索引 |
| `transcripts.yml` | 手动 dispatch | `data/`、`json/`（**推 data 分支**）、各节目 feed/index、`progress.json`（main） |
| `fix-zh.yml` | 手动 | 修正 data 里的中文（推 data 分支）并重新发布（main） |
| `deploy.yml` | push 到 main | Pages（从最新 main 重新 checkout） |

### 密钥

| Secret | 必需 | 说明 |
| --- | --- | --- |
| `MY_CUSTOM_PAT` | ✅ | 各 job 的 push；必须是 PAT，默认 `GITHUB_TOKEN` 的 push 不会触发下游 workflow |
| `GEMINI_API_KEYS` | 推荐 | 逗号分隔多把 key（**不同项目**才有意义），顺序轮换 |
| `GEMINI_API_KEY` | 可选 | 单 key 兼容写法；与上面任一存在即可 |

### 平台限制（个人账号 + 公共仓库）

- 标准 runner **分钟数免费无限**；
- **并发作业数 20（账号级，所有仓库共享）**，macOS 上限 5；
- 缓存 10 GB/仓库（turbo 模型 1.6 GB）；
- 单 job 超时上限 **6 小时**：`timeout-minutes: 360` 已顶格，预算 + 最坏单集必须 < 360；
- 公共仓库的定时 workflow **60 天无仓库活动会被禁用**。

### 音频下载代理池（2026-11-10 支持按地区切换）

| 来源 | 地址 | 规模（2026-11-10 本机实测） |
| --- | --- | --- |
| ProxyScrape | `api.proxyscrape.com/v4/...&country=<region>` | CI 里 33–47 个（CN） |
| JustFreeProxies | `justfreeproxies.com/free-proxy-list/<region>.json` | CN 约 380，AU 只有 3 |
| HProxy | `hproxy.com/api/proxy-list?format=json&country=<REGION>&limit=240` | CN 234，AU 12（带 `protocols`/`tls_intercepted`/`uptime_24h`） |
| Databay | `databay.com/free-proxy-list/<country-slug>` | 每个国家约 10 个（AU 10，出口是真 AU） |
| FreeProxyWorld | `www.freeproxy.world/?country=<REGION>&page=N` | CN 262，AU 245（HTML 表格，最多 6 页） |

- `PROXY_REGION`（dispatch 输入 `proxy_region`）是逗号分隔的两字母国家代码，默认 `cn`，
  例如 `au` 或 `cn,au`；GeoIP 出口必须落在所选地区集合里，否则该代理判死。
  换地区会改变拿到的音频版本（cn 是无插播的中国区音频）。
- 主来源（ProxyScrape/JustFreeProxies/HProxy/Databay）各自打乱后**轮流出队**，每个来源在 200 个名额里
  各占一份；FreeProxyWorld 是兜底来源，只在主来源不足 200 个时才补位。
- 下载前用 `GeoIP`（`ipwho.is`）确认出口地区；不是所选地区、连不上、下到 HTML 的代理都进 `BAD_PROXIES`。
  `MAX_PROXY_ATTEMPTS=200` 截断。
- Databay 的 `https://` 代理用**自签证书**：`is_tls_proxy()` 会对这类代理关掉证书校验
  （`verify=False`，GeoIP 探测和音频下载都一样），代价是这些代理下的目标 TLS 也不校验。
  这是接 AU 的唯一可用来源（AU 出口是真的），接受这点风险才用。
- 实测可用率（2026-11-10，真实音频、无 Range）：HProxy CN 在 megaphone 音频上 2/12，
  在 Simplecast 上 0/12（`fallback-audio-cdn.simplecast.com` 对这些机房 IP 直接 401
  `oauth_error`）；FreeProxyWorld CN 0/50、AU 0/120（只会 HTTP 转发的透明代理）；
  JustFreeProxies CN 约 1%；Databay AU 6/8（megaphone）。
- **AU 出口能下 CN 下不到的节目**：2026-11-10 实测 Databay AU 对 speaking-of-psychology、
  the-psychology-of-your-20s、casefile-true-crime、algorithms-data-structures-programs、
  the-taproot-podcast、the-aspiring-psychologist-podcast、programming-throwdown
  都是 5–6/6 成功（megaphone/omny/acast/buzzsprout/podbean/captivate/feedburner）。
- `scripts/probe_proxies.py` + `proxy-probe.yml`：只读探测某地区的池子大小、GeoIP 出口分布、
  音频成功率；换地区前先跑它。
- 站点 `protocol` 字段不可信：标的 `HTTP` 也可能是不能对 https 建 CONNECT 的代理。
  2026-11-09 全池实测 281 个里只有 4 个过 GeoIP，其中 1 个真能下音频；仍值得接入，
  因为竞速只等第一个成功。
- 缓存 `.proxy_cache.json` 里记 `regions`，地区不符直接重抓（不能拿 CN 的列表去跑 AU）；
  `PROXY_JSON_MAX_PAGES`（默认 5）/`PROXY_HTML_MAX_PAGES`（默认 6）限制翻页数。

## 七、测试与本地验证

```bash
for f in tests/test_*.py; do python "$f"; done     # 6 个文件、174 个用例
```

- 没有 pytest；测试都是 `unittest`，直接跑文件。
- `scripts/transcribe.py` 的重依赖（faster-whisper / google-genai / feedparser）在测试里用 `sys.modules` 桩替代；`align_timings.py` 复用 `transcribe` 的下载与 sidecar，所以测试文件顶部先打桩再 import。
- 真实转写只在 Python 3.10 上可跑（本机 `C:\Users\游梦\AppData\Local\Programs\Python\Python310\python.exe`），3.14 装不了 faster-whisper。

## 八、当前状态（2026-11-14）

**线上**：

- 13 个已发布节目的 transcript 标签全部指向 `json/` 词级 JSON；`data/`、`json/` 覆盖全部节目，
  旧 VTT 归档在 `data/<slug>/legacy-vtt/`；
- 旧翻译 / 对齐链路已删除：`translate.yml`、`align.yml`、`translate_vtt.py`、
  `generate_zh_feed.py`、`translations.json`、`podcasts_translate.json`；
- 站点资源已清理：`feed-zh.xml`、全部 VTT 与 `timings/` 已删除，`shows.json` 去掉了
  `timings` 标记，`site/` 约 32 MB；
- hwmym 也已迁到统一管线：`transcribe.yml` 删除，旧 `state.json` 首次发布时并入
  `progress.json`（124 条），feed 124 集全部为 JSON。

**未完成 / 注意**：

1. psych20s / algorithms 各有 1 集在中国代理池下载失败（attempts=3，已被判阻塞），
   需要 AU 出口重跑并先清 attempts；
2. crawl 仍每周运行，只服务 pragmatic-engineer（无已发布 feed）与根索引；
3. `align_timings.collect_shows` 遇到单个畸形 RSS 会整 job 失败（2026-11-03 实测某个 Substack 源）。

## 九、已否证的方案（不要再提）

| 方案 | 否证依据 |
| --- | --- |
| 把 enclosure 改写成"干净 master 地址"以去广告 | 广告由 CDN 按听众 IP 插入；同 IP 下 wrapper 与 master 是同一个文件，改写只丢发布方统计 |
| 用 PodScripts 的 cue 时间当锚点做窗口对齐（TMLT 原方案） | PodScripts 时间是均匀切的、且含我们音频里没有的广告，窗口对齐会把整行词压成一个瞬间（实测 54% 词零时长） |
| 用别人的音频/归档找"无广告母版" | 没有公开渠道；archive.org 只有 hwmym 第一季的第三方上传 |

## 十、排障速查

| 现象 | 先看什么 |
| --- | --- |
| 字幕与音频差约 30 秒 | 词级 JSON 的时间来自 ASR，不需要 align；本地导入的 VTT 才看 `timings/` |
| 某集反复被回填选中 | sidecar 的 `attempts`；`complete` 是否为 false |
| 翻译整批缺几条 | `translate_blocks` 的"只补缺失编号"日志；Gemini 是否返回了不完整对象 |
| job 绿但什么都没做 | 分片参数被 `continue-on-error` 吞掉？看"检查回填参数"步骤与 `候选 N 集` |
| push 被拒 | `git_push_retry.sh` 会 rebase 重试；同名集产物的 add/add 冲突自动保留远程版本，仍失败多半是 pathspec 越界改了别人的文件 |

## 十一、统一链路

2026-10-30 起，仓库里多了一条统一链路：`feeds.json` → `scripts/run_pipeline.py` → 双语词级 JSON
（写 main 的 `data/`，不部署）。设计见 `docs/superpowers/specs/2026-10-30-unified-transcript-pipeline-design.md`。

> 2026-11-02：产物原来在独立的 `word-transcripts` 分支，现已并入 main。分片直接提交 `data/`
> 到 main；`deploy.yml` 因此加了 `paths: ["site/**"]`，数据提交不再触发 Pages 部署。
> 旧分支保留作历史备份，CI 不再读取。
>
> 2026-11-04：公开词级 JSON 增加 `guid` 扩展字段，导出侧用它确认同名文件归属。同名集
> （如 smartless 的 Sandra Bullock / Stephen Colbert）不再互相覆盖，后迁移的集文件名带
> guid 指纹后缀；老 progress 条目只有在该 JSON 确实属于本集时才切到 JSON。

### 模块

| 文件 | 职责 |
| --- | --- |
| `scripts/pipeline_config.py` | 读/校验 `feeds.json`，待办集平均分片，列 RSS 条目 |
| `scripts/pipeline_text.py` | 文本源：`asr` 直接用 ASR 句子；`podscripts` 抓取后映射到词流 |
| `scripts/clause_translation.py` | 小句翻译契约（en 拼接必须等于原句） |
| `scripts/zh_align.py` | 中文分词驱动的时间分配 + DTW 兜底 |
| `scripts/pipeline_store.py` | `data/<slug>/state<suffix>.json`、`data/.plans/` 分片计划与单集 JSON 的原子写 |
| `scripts/pipeline_episode.py` | 单集编排（依赖注入，可单测） |
| `scripts/pipeline_publish.py` | 双语 VTT 渲染 |
| `scripts/pipeline_deps.py` | 把 ASR/翻译/抓取/嵌入装配成 deps |
| `scripts/run_pipeline.py` | CLI：分片、预算、`ONLY_SLUG`、`DATA_DIR` |
| `scripts/fill_zh_words.py` | 离线补齐：门控放弃的句子按字数均分，写 `zh_word_mode="even"` |
| `scripts/word_transcript.py` | `data/` 内部 JSON → 公开词级 JSON（官方字段 + fork 扩展）与 raw URL |
| `scripts/publish_site.py` | publish job 入口：导出 JSON、重建 feed/index、登记 progress；内容未变则跳过 |
| `scripts/export_word_json.py` | 手动补导出：`--progress`（office-ladies）或 `--state`（hwmym） |

### 分片与续跑

- 分片数由 `plan_shards.py` 在 plan job 里算：`min(输入上限, 20, 待办集数)`，至少 1 片；
  待办 20 集以内一片一集，超出 20 集才用满 20 片。待办数 = RSS 条目 − state 里 done/失败到上限的集。
- 分片的单位是**集**，不是节目：plan job 把所有节目的待办集合并成一条序列，按 guid 排序后
  全局轮流分配（`pipeline_config.global_shard`），各片待办数差不超过 1。
  > 2026-11-14 踩过：按节目分别取模时，分片数（全局待办数）大于某节目的待办数，会出现
  > 2 个分片 0 集、2 个分片 2 集；17 集待办开 17 片却有 15 个分片才拿到活。
- **分片计划由 plan job 一次性写好**：`data/.plans/<run_id>-<shard>.json`（`run_id` 用
  `GITHUB_RUN_ID`），随 data 分支提交；run job 检出后按自己的计划取活，不再各自现切，
  也不需要用别人的认领集来避让。后续分块复用同一份计划，只去掉已完成的集。
  > 2026-11-04 踩过：每个分块按当前待办集重切，别的片正在跑的那一集（单集 35~40 分钟不可中断）
  > 会被重新分配，两片写同一个 `data/<slug>/<guid>.json`，提交时 rebase 撞车。
- 每片写自己的 `data/<slug>/state-<shard>.json`（单片时仍叫 `state.json`）。
  分片之间不共享文件，并发 push 时各改各的。**完成的集要看所有 state 的并集。**
- `git_push_retry.sh` 普通 rebase 冲突时改用 `git rebase -X ours` 重试：同名集的产物是等价
  重复劳动，保留远程那一份，本片其它文件照常提交，不再整片卡住。
- 重试上限跨片生效：任一 state 里记满 3 次失败即不再分给任何片，要捞回来得手动改对应 state。
- 配额用尽不是失败：`process_episode` 直接上抛 `QuotaExhausted`，不记 attempts，`run_pipeline` 打印
  "Gemini 配额用尽，本轮停在这里"后正常退出——补配额后重发同一片即可续跑。
- 日额度按 **(key, model)** 计，所以轮换单位是桶而不是 key：`GEMINI_MODELS`（逗号分隔）里
  每个模型都是一份额度，先走完一个模型的所有 key 再换下一个，**表上所有模型都耗尽**才抛
  `QuotaExhausted`。实测 2026-11-04 那一轮：单模型时 20 片 15 分钟就把额度打空，只产出 1 集。
  `GEMINI_MODELS` 没配时退回单个 `GEMINI_MODEL`，行为与轮换前一致。
- 健康度（`data/.key-health/shard-<N>.json`）也按 (key, model) 判死：`run_pipeline` 启动时取
  **轮换表上每个模型都判死**的交集作为排除表——只在某个模型上耗尽的 key，换个模型还能用。
- 单个 job 的 `timeout-minutes` 是 360；`MAX_MINUTES` 要在开跑下一集前判断，所以整片时长
  ≈ `MAX_MINUTES` + 一集耗时，两者之和必须小于 360。
- 免费层的硬上限是**每天请求数**（RPD），不是 token：实测 2026-11-04 那一轮 31 集共发
  1133 次请求（平均 36.5 次/集）就把一份 (key, model) 额度打到见底。所以 `TRANSLATE_BATCH_SIZE`
  默认 150（原 50），一次请求装 3 倍字幕，同一份额度能多出约 3 倍集数；workflow 的
  `translate_batch` 输入可临时改。`TRANSLATE_SCHEMA_MAX_BLOCKS` 跟着放到 200，
  保证大块批次仍带逐键 `response_schema`；16000 字符上限保留，长段落先按字符切。
- 一轮结束后会自动链式派发：publish job 最后一步跑 `chain_next.py`，**还有待办且本轮有新产出**
  就再 dispatch 一次同样的输入；本轮 0 产出（配额打空、或剩余集全被 3 次失败挡住）就停。
  workflow 的 concurrency 组只留一个 pending，所以链式派发是"上一轮跑完才开始下一轮"。
- 译文必须是中文：`needs_translation` 把"英文句子的译文里一个汉字都没有"判为未翻译——模型
  偶尔把同批**另一条**的英文原文当译文返回，长度校验和"与原文相同"都拦不住（实测 hidden-brain
  一集第 8 批尾部 20 条）。这些句子单独补译 `TRANSLATE_RETRANSLATE_PASSES`（默认 2）轮，
  仍不行就保留原文并告警，**不整集失败**。播放器读 JSON 时中文数组也按索引对齐，
  长度不齐才按时间兜底且取**最近**一条，避免个别缺失把整集中英错位。
- 历史数据补译：`scripts/fix_zh.py`（workflow `fix-zh.yml`，输入 `slug`/`dry_run`）只重译
  缺中文的句子并重建 `zh_words`，随后重新发布受影响的节目。它把**所有集缺的字幕合成一次调用**
  （内部按 150 条切批）——按集单独发请求会撞全局限速，1520 集 ≈ 12 小时；workflow 逐节目
  “补译 → 发布 → 提交”，超时也只丢当前节目。`dry_run=1` 只统计不发请求。
- 关闭上文上下文后 Whisper 按 30 秒窗口切，边界常落在词组中间。`merge_fragment_cues`
  把"前一条没有句末标点 + 后一条小写续接"的相邻片段拼回整句，并用词级停顿判断：
  间隔 ≤0.35 秒且下一句以虚词（and/but/so/that/to…）开头时，即使大写也合并；
  间隔 >0.8 秒视为真停顿不合并（180 字符 / 20 秒 / 60 词上限）。合并后再用
  `split_long_cues` 把 >35 词的句子在停顿处切开（要求词与文本 token 数一致，否则不动）。
  实测 hidden-brain 一集 1297→893 条，中位词数 10→15，无句末标点占比 41.9%→15.7%；
  暂停感知上线后再降到 8~13%。只影响新的 ASR 产出（hwmym 同路径），已有集不重新转写。

### 中文词时间的三层兜底

1. 有小句（翻译契约）：按英文词数分配小句跨度，再按字数分到词；
2. 无小句或门控不自信：`zh_align.fallback_zh_words` 做词级 DTW（要求英中小句数差 < 3 且分配比例不偏）；
3. 门控放弃：按整句字数均分，句子上写 `zh_word_mode="even"`，消费方据此降级。

第 3 层现在也会在管线里自动发生；历史语料用 `python scripts/fill_zh_words.py <data_dir>`
离线补（不碰 ASR、不花 Gemini），补完 121 集覆盖率从 79.6% 到 99.9%（剩下 109 句中文只有标点）。

### 迁移一个节目（office-ladies 2026-11-02、smartless 2026-11-03 实跑过）

1. `feeds.json` 加该节目：`text_source`（**2026-11-09 起统一用 `asr`**：PodScripts 页面已经解析不出内容，
   实测 hidden-brain 18/18 集都回退 ASR，`podscripts` 分支只留作历史兼容，不再配 `podscripts_id`）、
   `publish: true`；
2. `podcasts.json` 给该节目加 `"migrated": true` —— crawl 跳过抓取与 feed/index，但总索引仍列出；
3. **决定是否回填历史集**：
   - 只切换新集：`python scripts/seed_state.py <slug> --data-dir data --shards 10`
     把 progress 里的旧集标成 done，新链路只处理新集；
   - 要让历史集也有词级 JSON：**不要 seed**，让 `data/<slug>/` 的 state 为空，直接分波跑；
4. 分波跑 `transcripts.yml`：先用 `shards=10`、`max_minutes=45` 做金丝雀（每片约 1 集），
   验证 JSON 结构、中文覆盖率与词时间；再用 `max_minutes=270` 反复 dispatch，直到 done 集数 = 目标；
5. 全量完成并发布后收尾：VTT 移到 `data/<slug>/legacy-vtt/`（含 `zh/`），
   删除该节目已不被 feed 引用的 `site/<slug>/transcripts/`。

**分批迁移的硬约束**：`pipeline_site.merged_processed` 只有在
`json/<slug>/<stem>.json` 实际存在时才把记录切到 JSON，否则保留 `vtt_filename`。
破坏这条会在回填未完成时把整批集从 feed 删掉（2026-11-03 已修复并加测试）。

**验收清单**（每次迁移都按这个查）：

- `data/<slug>/` 里 done 集数 = 目标集数，失败 0；
- feed `items` = 目标集数，transcript 标签全部 `application/json`、0 个 `text/vtt`；
- 随机抽 3 个 raw JSON 返回 200，且 `version=1.0.0`；
- 未回填的集仍保留 `text/vtt` 标签与对应文件，已回填的集不再引用 VTT。

**同一节目只能有一个产出方**；切换后观察一周 `git log`，确认旧链路不再产生该节目的提交。
回滚：把 slug 加回 `podcasts.json`、从 `feeds.json` 删除即可。

### 与旧链路的关系

全量迁移后，旧链路只剩 crawl（未迁移节目 + 根索引）；
translate / align 两条已在 2026-11-14 删除。
统一链路的产物在 main 的 `data/`，`publish` job 才写 `site/` 和 Feed。
`data/` 不进 Pages 上传（`deploy.yml` 只传 `site/`，且只由 `site/**` 的提交触发）。

### 词级 JSON 字幕（2026-11-02）

- 13 个已发布节目与 hwmym 的 transcript 是仓库里的
  `json/<slug>/<stem>.json`，由 `https://raw.githubusercontent.com/lzoreal/MyTranscript/data/...`
  直接提供；**不进 Pages**（当前约 2.2 GB，放进站点会超过 1 GB）；`data/`、`json/` 在
  独立的 `data` 分支上，main 只保留代码和 `site/`；
- JSON = Podcasting 2.0 官方字段（`version`、`segments[].startTime/endTime/body`，秒）
  + AntennaPod fork 扩展（`segments[].start/end/text/words`，毫秒）；
- 每集一个双语文件，`body/text` 是「英文句 + 换行 + 中文句」；`words` 只含英文词
  （fork 解析器要求单调递增，混入中文词会被整段丢弃）；
- 所有节目只保留 `feed.xml`，不再生成 `feed-zh.xml`；
- 旧 VTT 原样归档在 `data/<slug>/legacy-vtt/`（含 `zh/`），不再发布；
- 所有节目（含 hwmym）都由 `transcripts.yml` 的 publish job 导出；
  `scripts/export_word_json.py` 供手动补导出；hwmym 的旧 `state.json` 记录在
  `publish_site.merge_state_records` 里首次并入 `progress.json`，其中 3 集只有 VTT 的
  记录继续按 VTT 发布，直到它们跑出 JSON；
- `scraper.is_episode_processed` 认得 `json/` 下的产物，VTT 归档后 feed 不会被清空。

### 文字稿交互：本集内搜索 / 文字卡 / 键盘逐句（2026-11-17）

- **本集内搜索**：`Ctrl+F` 或 `/` 打开顶部搜索条（`#findBar`）；输入即按句子匹配（`cue.text` + `cue.zh`，
  小写、空白折叠），命中句加 `.find-hit`，当前命中再加 `.find-cur`；`Enter`/`↓` 下一处、`Shift+Enter`/`↑`
  上一处，每次跳转会 `seekTo(cue.start)` 并滚到那句，`Esc` 关闭并清标记。输入时只高亮+滚动、不改播放位置，
  避免边打字边把音频拖走。范围只有当前单集（跨集搜索是库搜索，不是这个）。
- **文字卡**：在文字稿里拖选任意文字 → 浮出 `#selTools`（复制 / 文字卡）。「文字卡」拼成 Markdown：
  `> 原文` + `> 译文`（有中文时）+ 空行 + `— 节目 · 集标题 · mm:ss` + 回跳链接（`origin+pathname#/player/<slug>/<id>`）。
  复制优先 `navigator.clipboard`，失败退回 `textarea + execCommand`。
- 拖选完立刻松手会触发 `.cue` 的 click（原本是「点句跳转」），两个 click 处理器都加了
  `if (!getSelection().isCollapsed) return`，否则一拖选就把播放位置跳走。
- 浮条位置取 `range.getBoundingClientRect()`，上方放不下就翻到选区下方，左右夹在窗口内；文字稿一滚动就收起。
- **键盘逐句**：`↑`/`↓`、`j`/`k`、`[`/`]` 都是上/下一句（`jumpCue(±1)`，跳转即 seek + 滚到该句）；
  `Space` 播放/暂停，`←`/`→` −15/+30 秒。输入框、按钮等可交互元素上的按键不劫持。
- 换集/重新渲染时由 `window.mytFindReset`（在 `renderCues()` 开头调用）关掉搜索条与浮条，
  避免把上一集的命中标记带进新的一集。

### 播放页实时逐词字幕（2026-11-16）

- 链路：`fetch(音频 URL, {headers:{Range}})` 按时间窗抓字节（需 CORS）→ 按 CBR 码率把 `播放位置 + 提前量` 换算成字节偏移，前后留余量 → 扫 MP3 帧重同步到帧边界 → 走帧到目标时长（防止服务端忽略 Range 解出整集）→ `AudioContext({sampleRate:16000})` 解成 16 kHz 单声道 PCM → `Moonshine tiny-streaming`（`@moonshine-ai/moonshine-wasm@0.1.6`，jsDelivr 动态 import）→ 正文逐词行渲染。**`<audio>` 完全不动**：不改 `crossOrigin`、不建 `createMediaElementSource`，所以失败模式只是「拿不到字节」，不会把音频图锁死或变哑。
- 为什么不用 `MediaElementAudioSource` 采集：采集拿到的永远是「已经播出去」的音频，比播放头晚，不可能「提前 s 秒」生成。要提前，必须自己解还没播到的音频。
- 为什么不是整文件下载：megaphone 顺序下载实测只有 150~240 KB/s，45 MB 的整集约 3~5 分钟；而且播放器常从记住的位置（如 918 秒）直接开播，顺序下载完全服务不了那个位置。Range 窗口方案在 918 秒处开启 4 秒内就出词级行。
- 格式探针：先用 Range 取 0~128 KB，跳过 ID3v2（读 size 字段）找首帧，再走 256 帧确认码率/采样率恒定，得到 `{origin, bps = br/8, sr, spf}` 的 CBR 描述。VBR 与非 MP3 直接给明确错误（「这个音频是可变码率 MP3，暂时不支持提前生成」/「这集不是 MP3（别的封装），实时识别只支持 MP3」），不再兜底整集下载。
- 「提前量」是设置页「实时字幕提前量」（`prefs.liveLead`，默认 60 秒，可选 0/15/30/60/120/300，0 表示只跟随播放）。pump 每 160 ms 把音频喂到 `min(总时长, 播放位置 + 提前量)`，每轮 70 ms CPU 预算、每次按 Range 取 10 秒窗口。解码窗口按帧对齐会多带一两秒，喂之前要截到 `本轮起点 + 需要多少秒`，否则提前量会系统性偏大（实测 15 秒档偏移到 17~18 秒）。
- **取回来的 PCM 必须缓存跨轮复用**（`LIVE.pcm = {start, data}`）：早期每轮都重新取 30 秒字节 + `decodeAudioData` 整段，却只喂得进 1~2 秒、其余丢弃，一轮实测 1.5~3.6 秒，界面和播放一起卡，`next` 永远追不上播放头。现在按 0.5 秒一片喂、片间 `await setTimeout(0)` 让出事件循环，**一轮只跑一次 `transcribe()`**（它要按积压音频整跑一遍模型，积压多少秒就慢多少：12 秒积压一次 500 ms 以上），喂到窗口尾才置空重取。
- 高亮抖动的两个坑：①流式文本每 0.5 秒重发一次同一句，早先每次 `replaceChildren` 整行重建会抹掉 `.word.active` 并连续重排，现在词数与各词起点不变时只改 span 文本；②行起点比它的首词早零点几秒、以及刚建出来还没带词的行会让 `.word.active` 空一帧（看起来像高亮消失再跳回来），所以无词行要回退到最近一条真的有词的行，行首之前先压住第一个词。取时一律用 `audio.currentTime`，`liveMediaTime()` 带倍速估算项，和音频时间轴对不上。
- 播放头行用游标定位（行按时间递增），提前量会让最新一行排到播放头之后几十秒，所以**不能**用「最后几行」判断高亮；未播到的词是 `pending` 样式，视野跟着播放头走。游标行之前的行整体收成 `past`、之后整体保持 `pending`，只有游标行推进 `.word.active`——两行时间有重叠时否则会同时出现两个 active。
- 三种「播放头与喂音频起点脱钩」的入口都要管住：①`seeked` 里如果位置和当前起点差不到 2 秒就**不清行也不重建**（音频重载、缓冲重试也会发 `seeked`，否则会把刚识别出来的行清掉）；②pump 每轮开头若发现 `播放头 - next > 20 秒`，说明播放头跑到前面去了（换过音频、长时间缓冲、进度恢复），**只重建流、不清行**，超过 120 秒才清行（阈值不能小：慢网取一个窗口要一两秒，`next` 天然落后一两秒，按 2 秒判会每轮都重建、音频永远喂不进，表现是高亮停在某一句不动）；③重建时 `next` 重置到当前播放头。跳到已识别区间之外时用 `liveTrimRowsAfter(head)` 只砍播放头之后的行，之前的识别结果留着（整屏清空会让读者以为坏了，还得白等几秒）。
- 实时模式自己是会滚的：原来的 `scrollWord()` 在「居中」档直接 `return`，实时行完全不动，所以另走 `liveFollow()`——居中档要求高亮词中心与正文框中心偏差超过框高 16% 才 `scrollIntoBox(el,'center')`，边缘档 90 px 边距。配套必须有 `body.live-on .transcript{padding-bottom:calc(48vh + 60px)}`：实时行往下长，末尾不留半屏空白时 `scrollTop` 早早触顶、最新一行永远贴底，怎么滚都居不了中（实测 `st` 卡在 420 / `off` 卡在 +289 px）。
- 时间轴一次性错位最狠的来源是「音频元数据还没到就开始喂」：`readyState 0` 时 `currentTime` 是 0、时长是 `NaN`，按 0 锚定会产出一串 `00:11` 之类错时间的行，随后播放器恢复到记住的位置（如 28:55），整屏时间都对不上。现在 `readyState<1 || !(duration>0)` 只写「等待音频加载…」不喂；行必须按时间单调入列（迟到半句旧时间直接丢弃），否则游标会定位到错行、高亮跳到别的句子。
- 播放优先：音频缓冲（`buffered` 里包含播放头那一段的剩余秒数）低于 2.5 秒时，本轮不取新窗口，状态条写「等待播放缓冲…」。源站只有一两百 KB/s，抢带宽会让播放卡；阈值也不能太大（6 秒在弱网下等于一直让路，识别几乎不长行，看起来就是「不可用」）。首枪探测失败会自动重试 4 次（同一 URL 重试通常就通）。
- pump 的重启不能被「正在跑」挡住：重建经常是在一次 pump 内部同步触发的，此时 `pumping` 仍是 true，若 `liveStartPump()` 因此提前 return，就再也没人调度下一轮，表现为「状态条停在实时识别中、一行都不出」。在飞的旧泵靠 `pumpGen` 代际号判断自己过期，不会重复喂音频。
- 状态条文案每轮都更新（`liveUpdateMeter`）：一句都没识别出来时也要显示「正在取音频…」或「音频片段取不到，正在重试（第 N 次）」，否则取字节失败会被完全静默掉（之前出现过 24 秒无输出、界面却停在“实时识别中”）。
- `site/live-sw.js` 是同源 Service Worker，只给 `mode==='navigate'` 的同源文档响应补 `COOP: same-origin` + `COEP: credentialless`。Moonshine 默认构建是多线程 WASM，`SharedArrayBuffer` 只在跨域隔离页面可用，而 GitHub Pages 不能自定义响应头，所以靠 SW 补；用 `credentialless` 而不是 `require-corp`，避免挡掉没有 CORP 的封面图。首次点「实时识别」会提示刷新一次，此时把意图写进 `sessionStorage['myt-live-auto']`，刷新回来后由字幕插件的 `live.js` 自动接着开（宿主不再自己轮询）。
- 词级时间戳依赖 `decoder_kv_with_attention.ort`，而目录加载 `Transcriber.load` 的清单里没有这个文件：必须 `JSON.parse(wasm.sttDependencies('en','2',false))`（ABI 返回 JSON 字符串，不是对象）拿到 `base_url`，自己补上 attention 解码器的 URL 再走 `Transcriber.loadFromUrls`。只设 `word_timestamps:'true'` 不给文件，只会得到没有 `words` 的句子（已实测）。
- 首轮要下载约 40 MB 模型（进浏览器 Cache Storage），之后秒开；`updateInterval` 用 0.5 s。本机用 `python -m http.server 8765 --directory site`（不设任何响应头）即可验证全链路，因为隔离头来自 SW。
- 已知约束：只支持 CBR MP3（m4a/aac、VBR MP3 会明确报错）；直播/边录边播的流不在支持范围。停止实时识别、退出页面、刷新都会让正文回到原本的 VTT / 词级 JSON 渲染，原文字稿不受影响（实测 288 句 / 3881 词原样恢复，播放不中断）。

**非 MP3 源别再重试（2026-11-22 修）**：像 Talking Cars 这种「视频播客」的 enclosure 是
`video/mp4`（实测 `ftyp mp42`、364 MB、30:52，Range 请求本身正常，但 128 KB 要 2.6 秒、
2 MB 15.5 秒、8 MB 45.4 秒）。旧逻辑只认 MP3 帧，128 KB 里找不到就按 128 KB → 2 MB → 8 MB
放大，而 `liveRetry` 又把「不是 MP3」当成网络抖动重试 4 轮——一轮一分多钟，界面上就是
「取音频数据失败，正在重试（第 4 次）」转好几分钟。现在：

- `liveContainerKind(head)` 在第一个窗口里先认容器（`ftyp/moov/mdat/free/styp…`、`RIFF`、
  `OggS`、`fLaC`、`ADIF`），命中就抛带 `err.fatal` 的错误，一次 128 KB 就下结论；
- `liveRetry` 对 `err.fatal` / `err.cors` 一律不重试；
- 只有头部是 ID3、却还没找到首帧的（大封面那类）才继续放大窗口。

实机：同一集点「实时识别」，3 秒后状态条写「实时识别不可用：这集是 MP4 视频（AAC 音轨），
实时识别只支持 MP3」，不再空转。MP4/AAC 的整集转写本来有宿主旁路（`video_asr_*`，symphonia
解 AAC），但它要顺序下载整个文件，这集 364 MB 在 ~180 KB/s 上得半小时，所以播放页不自动切过去。

**实时状态条的进度线换行铺满（2026-11-22 修）**：`.livebar` 原先是单行 flex，52 px 的
「已提前多少」进度线夹在正文和「停止」之间；文案一长就只剩省略号加一截细线，阅读上像句子
末尾的破折号，文案每秒变化时它也左右跳。现在改成三列 grid：第一行 `dot / 文案 / 停止`，
进度线 `grid-area:2/1/3/4` 独占第二行、横贯整条胶囊（圆角 999 → 12px）；报错态（`.livebar.err`）
不显示进度线，只留一行提示。上边距同时从 `top:54px` 挪到 `84px`：播放页顶栏（`#readerTop`）
在 `body.player-open` 下是一条 58 px 高的实心条，54 px 的胶囊上沿正好压在它的下边框上，只剩
负 4 px；别的布局顶栏是浮在 15 px 处的圆药丸（底边约 48 px），也只剩 6 px。现在两种布局下分
别留 26 px 和 36 px（实测 `bar.y=84`, `readerTop.bottom=58` → 26 px），内边距也从 `6/8` 加到
`7/10`、行距 7 → 8，进度线距胶囊底边留 11 px。

### 播放页单流播放（MSE 接管播放器生命周期，2026-11-17）

- 目标：不再让播放器和识别各下一份音频。自建 MSE 管线把 Range 取回的同一条 MP3
  字节既 `appendBuffer` 给 `<audio>` 播放，又解成 16 kHz PCM 喂 Moonshine，
  这样识别能真正跑到播放前面，不再受“播放器只缓冲十几秒”的限制。
- 开关：设置页「单流播放（实验）」（`prefs.liveMse`，默认关）。能力检测
  `MediaSource.isTypeSupported('audio/mpeg')` 为真才接管；Safari/iOS 不支持
  audio/mpeg，自动留在原生播放 + Range 取音频的老路径。VBR/非 MP3 同样留在老路径。
- 接管时机在 `liveEnable`：模型与 CBR 探针都成功之后才接管，接管抛错就
  `liveMseStop()` 退回原生并把原因 toast 出来，不让“识别失败”连带播放一起坏。
- 时间轴对齐是整个方案的关键，踩了三个坑：
  ① **起点必须等于元素播放头**。`liveMseBegin` 的锚点取 `currentTime`，若还没开播
  就用记住的进度（`state.resumeAt`）；append 的第一段 `timestampOffset` 用同一个
  值，元素也 `seek` 到它。早先为了“不缺开头”往前挪 0.25 秒，结果元素落在没有数据的
  区间，停在那里不动。
  ② **换过 timestampOffset 就不要复用同一个 MediaSource**。实测新数据已经落进
  `sb.buffered`，元素侧 `audio.buffered` 却只认旧区间（例如只报 `[160.1,170.1]`），
  播放头一进去就卡住。现在跳转/重锚一律丢掉旧 ms、按新位置重建整条管线
  （`liveMseReanchor`）。
  ③ **MSE 里元素在拿到新位置数据之前不发 `seeked`**，靠事件重锚会死锁。所以 pump
  每轮自己检查一次：播放头落在 `sb.buffered` 之外就重建（`seeked` 只当第二道保险，
  且数据已在区间内时只重排游标、不重复重建）。
- 生命周期接管：`loadEpisode` 先 `liveMseStop()` 把播放还给原生再换集；
  `liveFollowCurrentEpisode` 重新探到新音频后等元数据、再自动接管一次（用户不必手动
  开关识别）。停实时识别 / 关开关 / 接管失败都走 `liveMseStop`：记下 `currentTime`
  与播放态，还原原始 `src`，在 `loadedmetadata`（或 3 秒兜底）后回到原位置继续播。
- 播放侧两个必须遵守的规则：`appendBuffer` 一次只能有一个在跑，**不要在
  `sb.updating` 上挂 `updateend` 等回调**（等不到就把整条队列永久挂死），改成 pump
  每轮 tick 调 `liveMseKick()`；`ms.duration` 必须在没有 SourceBuffer 正在 updating
  时设，否则报 `The updating attribute is true`。
- append 的尾部必须落在帧边界上：随意截断会“append 成功、`updateend` 照样触发、
  `buffered` 却是空区间”，所以窗口一律按帧扫描后 `slice`，两头都对帧。
- 吞吐实测（本机 Chrome，单集 1891.5 秒）：`transcribe()` 单次约 100~120 ms，按 1 秒
  PCM 攒一批调用（`LIVE_TR_BATCH`），识别侧实时因子 2.4~4 倍；单流模式下
  `audio.buffered` 能领先播放 30~70 秒；识别批从 1 秒放到 2 秒、每轮预算 140→220 ms
  之后「已提前」稳定在 14~16 秒；把提前量调到 30 秒和 60 秒再测，识别侧同样跟得上
  （30 秒档 100 秒采样稳定 29~31 秒；60 秒档 60 秒采样稳定 59~60 秒，播放不中断、
  `audio.buffered` 始终领先播放同等距离）。所以默认提前量已恢复到用户最初要的 60 秒。
  **结论：下载不再是瓶颈，真正的天花板是“取窗 + 解码”偶发卡死**（实测一次
  `decodeAudioData` 不回调就让整条识别停住 40 秒）。现在两处都加了超时（Range 15 秒、
  解码 10 秒），超时即当这次窗口失败、下一轮重取。
- 喂音频这一步还踩过一个更隐蔽的坑：字节游标（`byteSec`）在重建/跳转后可能跑到“已喂到的位置”前面，窗口起点大于 `LIVE.next` 时裁剪只会剩 1 个采样，`LIVE.next` 再也不动，表现为「已提前」一路掉到 0 之后再也不恢复（实测卡了 30 秒才被 20 秒阈值救回来重建）。现在窗口起点明显领先时直接把喂点对齐到窗口起点。
- 单流模式下 `LIVE.bytePos` 是播放与识别共用的字节游标，**不能并发取窗**：预取只在
  不接管播放（原生 + Range）时启用，单流模式里仍然串行取；两路同时取会让游标错开
  （实测请求 624 秒的窗，回来的是 745 秒的窗）。
- 换集：`loadEpisode` 先记下“换集前是否在播”，再停单流、把播放还给原生，然后
  `liveFollowCurrentEpisode(wasPlaying)` 等 `audio.currentSrc` 落定（最多 6 秒）→
  带重试地探测新音频格式（原来源站首字节偶发失败会让整条识别停在“取音频数据失败”）→
  重建识别流 → 等新一集元数据后自动接管一次 → 按换集前的播放态决定是否接着播。
  探测失败不再判死：6 秒后用当前状态再跟一次。
- 同一标签页里连续接管（关掉再开、换集再接管）：以前第 3 次起 `new MediaSource()`
  会一直停在 `'closed'`，表现是接管静默失败、退回原生。根因不是浏览器的环境特性，
  而是**建新实例前没把旧实例从元素上摘掉**；`liveMseBegin` 现在先
  `audio.pause()` → `removeAttribute('src')` → `load()`，等 250 ms 再建新的，
  实测连续四次开关接管全部成功（每次 src 都变 `blob:`、buffered 随播放头增长）。
- 换集后再接管原来有两个 token 陷阱：①`liveRebuildStream()` 自己也会 `LIVE.session += 1`
  （它要作废旧流的回调），而换集流程是先重建流、再接管，进函数时抓的 session 快照必然
  “过期”，接管一路 abort；②重试是 setTimeout 再调一次，会把正在跑的那次顶掉。现在换集
  流程用独立的 `LIVE.followGen`（最新那次赢、旧的自己退场），重建后不再依赖 session，
  重试也只在自己仍是最新时才排。
  还有一条：新一集原生音频可能十几秒才加载好（源站慢），这时接管会先把正在加载的原生
  src 摘掉，两边都读不到数据、界面停在“等待音频加载…”。现在 `liveWaitAudioReady` 返回
  false 就不接管、8 秒后再跟一次，接管半途失败也会把原生地址挂回去。
  实测连续换集 5 次：3 次当场接管（`src=blob:`、已提前 13~15 秒），2 次因为新一集还没
  加载完而先留在原生，随后自动补接管成功（buf 0-64 → `解析音频格式…` → `src=blob:`、
  已提前 15 秒）。播放全程不中断。
- 跳转后正文永久冻结（长播 + 多次跳转压测抓到的）：往回跳时识别仍在跑、「已提前」
  稳定 14~16 秒、缓冲也在长，但句数与正文永远停在跳转前那几句。根因在 `seeked` 里
  “这个位置已经识别过、只挪游标就行”的判据，先后错了两版：
  ① 用 `LIVE.anchorMedia` 判“位置没变”——可往回跳时 pump 会先按新位置重锚并重建流，
  等 `seeked` 迟到触发时锚点已经等于新 head，这次真跳转被当成“没动”直接 return；
  ② 改成只比“第一行起点 + `LIVE.next`”——旧行是跳转前那一段，中间的大空档会被算成
  已识别。现在按**行本身**判断：找到起点不晚于播放头的那一行，再看播放头离下一个
  已知起点是否超过 30 秒，有空档就裁行 + 重锚 + 重建。这样“点在实时字幕某个词上”
  依旧只挪游标、不白清屏，真跳转则一定会裁掉过期行。
  实测连续 1200 → 900 → 600 → 1500 四次跳转：行数每次都按新位置重排并继续增长
  （16→24、7→13、9→16、22→27），已提前全程 14~15 秒，播放不中断。
- 逐词高亮不跟随（用户反馈“高亮跟随不准确、乱跳”）：根因不在时间映射，而是
  Moonshine 返回的 `line.words` 只有最前面几个词带真实时间，后面补进来的词
  `start/end` 是 0（偶尔还会 `end < start`、时间倒退）。实测同一行：
  `Things 385.35-386.29 / like 386.29-389.11 / hobbies, 389.11-389.33 /
  I 389.33-385.35（负长度）/ enjoyed 及之后的词全是 385.35`。高亮是按“第一个
  `s` 大于播放头的词就 break”找当前词，遇到非单调就卡住；全部 `s` 等于行起点时
  又会一下跳到行尾。行的 `startTime` / `duration` 是可靠的，所以新增
  `liveWordTimes()`：先校验引擎时间（单调、落在 `[0, duration]`、长度非负），
  可用就用；不可用就按词长把整行词均分到 `[startTime, startTime+duration]`。
  「词没变就不重建 DOM」的判据也从比 `s` 改成比文本，并在原地更新每个词的 `s/e`
  （行越长 `duration` 越大，兜底时间会重算，不同步会越跑越偏）。实测高亮按词顺序
  推进，播放头与当前词起点差 0.0~0.8 秒。
- 验证方法：`python -m http.server 8765 --directory site`，开「单流播放」后点实时识别，
  看 `audio.src` 是否变 `blob:`、`audio.buffered` 是否随播放头推进增长、「已提前」是否
  稳定在提前量附近；跳转一次确认能重锚继续播；停识别确认回到原生且播放位置不丢。

### 换识别引擎：sherpa-onnx 流式 zipformer（2026-11-17）

**为什么换**：`liveWordTimes()` 的兜底能救“不跟随”，救不了精度——Moonshine 流式压根
不给可靠的词时间。逐行统计同一集：`tiny` 有真实词时间的行 4/102，`small` 2/126，
其余行只能按词长均分，均分到 12 秒长的一行里误差就有零点几秒，看起来永远是“慢半拍/
乱跳”。所以不修算法，换引擎。

**对照 AntennaPod**（`D:\AntennaPod`，本地读代码，未跑真机）：它高亮稳的原因也在引擎，
`asr/AsrResultMapper.toSegment(text, tokens, timestamps,…)` 拿的是 **token 级 float
timestamps**，先做 `TOKEN_EMISSION_LAG_MS = 400`（token 在发射它的 encoder 帧上报，
比词起点晚约一个 chunk；casefile 14056 中位 400 ms、14049 434 ms）再 clamp 到
`[startMs, endMs]`；`AsrTokenizer` 按 `▁`/空格前缀把 SentencePiece 片段拼成词；
缺词尾用 `computeWordEndTimes`（下一个更大 start / `max(start+120, segmentEnd)`）。
它同样做“预读 PCM 喂识别”（`PreReadPcmPipeline` / `LookaheadPlanner` / `MediaRange`），
和我们 MSE 单流取窗是同一套思路。

**实现（`site/player.html`）**：默认引擎现在是 sherpa（`?engine=moonshine` 可退回）。

- 资源不自托管：wasm 走 `@siteed/sherpa-onnx.rn@1.1.2/wasm/`（jsDelivr，那个包自带完整
  wasm 产物，JS 只挂 `window.SherpaOnnx` / `OnlineRecognizer`，不依赖 React Native）；
  模型走 `csukuangfj/sherpa-onnx-streaming-zipformer-en-20M-2023-02-17`（HF 单文件
  `encoder/decoder/joiner .int8.onnx` + `tokens.txt`，合计约 43 MB）。二进制**用 XHR 取**
  再写进 Emscripten 的虚拟 FS：页面是 `COEP: credentialless`，让 Emscripten 自己 fetch
  跨域资源会被地址空间策略拦（`target IP address space of public yet the resource is in
  address space unknown`）。字节按文件名存进 Cache Storage `myt-sherpa-model`，第二次
  秒开。
- `liveSherpaWords()`：按空格 / `▁` 前缀拼词，词尾取下一个词起点，最后一词用“已喂到哪”
  夹；整段前移 `SHERPA_LAG = 0.4` 秒（照抄 AntennaPod 的实测值，本集未重新标定），
  并保证不倒退、不为负。
- `liveSherpaStream()` 包成和 Moonshine 同形的流对象（`addAudio / transcribe / stop /
  close`），`liveRenderLine` 那一套一行都不用改。
- **断句不能交给 `isEndpoint`**：播客里几乎一直在说话，endpoint 判完还会连着几轮为真，
  靠它 reset 就变成每轮重置、正文一行一个词（实测行数飙到 60）。现在 `enableEndpoint: 0`，
  按显示需要自己断行：**一行最长 12 秒或 40 个词**，只断显示（`cursor` 往后切、`lineId += 1`），
  解码器不动，时间轴不断；攒够 200 个词才 reset 一次（不然流里的特征帧一直涨）。
- pump 里 sherpa 的识别批从 2 秒改成 0.5 秒（增量解码单次便宜，跟得上词）；Moonshine
  仍是 2 秒一批。
- 实测（本机 Chrome，`?engine=sherpa`，从 24:38 起播）：`已提前` 稳定 12~14 秒；行按
  12 秒左右自然断开（每行 2~29 词）；**当前词起点与播放头差 0.1~0.7 秒**（高频采样
  8 次全部对齐），跳转 1600 秒后继续出词、高亮照样跟随。行数与词数随时间单调增长，
  没有重复行。

**已知代价/未决**：①文本准确率低于 Moonshine（人名、生词更容易错，spike 里把“squalid”
拼成“SQUALID”级别）；②首轮要下 12 MB wasm + 43 MB 模型；③`SHERPA_LAG` 是别人的实测值；
④Safari/iOS 走原生 + Range 的老路径，未真机验证；⑤`spikes/sherpa-wasm.html` 是这轮的
最小验证页（0.5 秒块喂 `test_wavs/0.wav`，token 31 / timestamps 31 对齐），保留作回归用。

**有些节目就是不能实时识别（不是引擎的问题）**：`99% Invisible` 的音频落在
`stitcher.simplecastaudio.com`，那个域名**完全不带 CORS 头**（直连实测：Range 请求返回
206，响应里没有 `Access-Control-Allow-Origin`；播放地址还要先经 `mgln.ai` →
`dts.podtrac.com` 两跳重定向）。浏览器拿不到字节，实时识别从原理上做不了，
单流 MSE 也一样不行（它同样要读字节）。所以 `liveHttpGet` 的 `onerror` 会给错误打
`err.cors` 标记，`liveRetry` 见到就直接放弃（重试没有意义），`liveEnable` 报
「这个节目的音频源不允许跨域读取字节，实时字幕用不了（播放和原文字稿不受影响）」。
实测这一集：点实时识别 4 秒内给出该提示，播放正常、434 句原文字稿照常渲染。
想覆盖这类节目只能自建中继代理（与本仓库“不自托管”的前提冲突，暂不做）。


### 桌面壳：Tauri 2 + sherpa-onnx 原生推理（2026-11-17）

**为什么做壳**：网页版有两个浏览器级天花板——①音频源不给 `Access-Control-Allow-Origin`
就彻底读不到字节（`99% Invisible` 那类落在 `stitcher.simplecastaudio.com` 的节目只能降级提示）；②识别跑在 WebView 的 JS 线程里，
WASM 单线程还要背 COOP/COEP。桌面壳把这两件事同时绕开：字节走 Rust（reqwest 带 Range，
不受 CORS 约束），识别走原生 `sherpa-onnx-c-api`（多线程、体积小、CPU 低）。
选型过程中否掉了 Electron（自带 Chromium 200 MB / 250–400 MB 内存）和 Capacitor。

**结构（`apps/windows/`，详见该目录 README）**：

- `src/main.rs` 命令层：`read_range(url, from, to)`（reqwest + `Range`，返回 `tauri::ipc::Response`）、
  `asr_prepare / asr_open / asr_feed / asr_result / asr_reset / asr_close`，状态
  `AppState{engines: Mutex<HashMap<u32, Asr>>, next_id}`。
- `src/asr.rs` 手写 `#[repr(C)]` FFI。`sherpa-rs` 在 crates.io 只封装离线模型、没有 streaming
  模块，`sherpa-rs-sys` 的 build.rs 又强制 bindgen（本机无 libclang），所以直接对着
  `c-api.h`（v1.13.8）写结构体和签名：16 kHz/80 维、`num_threads`、`provider=cpu`、
  `model_type=zipformer`、`enable_endpoint=0`、`greedy_search`。
- `build.rs` 链接 `vendor/sherpa/lib` 并把 3 个 DLL 拷到 `target/{debug,release}`（源文件更新就覆盖，
  不再只判断目标是否存在）；升级 DLL 后旧副本会导致新结构体/旧 C API 混用，直接访问冲突。
- `tauri.conf.json`：`frontendDist="../../../site"`（直接用仓库 site，不复制副本），
  窗口 x=60/y=40 固定位置（GUI 联调时坐标可复算），`withGlobalTauri=true`。
- 页面侧只加了宿主桥：`LIVE_HOST` 从 `window.__TAURI__.core.invoke` 包出
  `{kind:'tauri', fetchRange, asrPrepare, asrOpen, asrFeed, asrResult, asrReset, asrClose}`，
  `LIVE_ENGINE_KIND` 变成 `native`；`liveEmitTokens()` 抽出来给 sherpa-wasm 和原生共用
  （切词/断行/`cursor` 定稿逻辑一份）。网页版分支完全不动。
- 窗口去掉了系统标题栏（`decorations: false`），顶栏当标题栏用：`shellFrame()` 把 `.topbar`、
  `.brand` 里的文本叶子标 `data-tauri-drag-region`（Tauri 只认 mousedown 落点自身带属性的元素，
  标在父容器上无效，也不标按钮/输入框），右上角自绘最小化/最大化/关闭；播放页另铺 38px 透明
  拖拽带。对应要在 capabilities 里放 `core:window:allow-start-dragging`、
  `allow-internal-toggle-maximize`、`allow-minimize`、`allow-toggle-maximize`、
  `allow-is-maximized`、`allow-hide`、`allow-close`（迷你窗共用同一份，`windows: ["main","mini"]`）。
- 桌面集成三件套（2026-11-17 追加）：
  - **托盘**（`build_tray`）：左键显示/隐藏主窗，右键菜单 显示/隐藏、播放/暂停、上一集、下一集、
    迷你窗、退出。播放控制一律 `emit_to("main", "myt://tray", …)` 交给前端，壳层不存第二份状态。
  - **－ = 收进托盘**（`win.hide()`），✕ 仍是退出；主窗与迷你窗都设
    `backgroundThrottling: "disabled"`，否则窗口一隐藏 JS 定时器被节流，实时识别与进度上报会停。
  - **独立迷你窗**（`open_mini` / `close_mini` + `site/mini.html`）：置顶、无边框、不占任务栏，
    344×132。它不加载音频，只发 `myt://mini-cmd`，主窗每 800ms 回推 `myt://mini-state`
    （标题/封面/进度/播放态/能否切集），所以音频实例永远只有一个。
  - **系统媒体键**走页面里的 `MediaSession`（`desktopBridge()`）：Windows 媒体浮层、键盘媒体键、
    耳机键都能播/停/前后跳/切集；若实测按键不响应，再换 Rust 侧 SMTC。
  - **整集下载含词级文字稿**（2026-11-18）：`offline_save_transcript(url, key)` 把 feed 里的
    `podcast:transcript` JSON 落成 `<key>.transcript.json`，与音频同目录；`offline_list` 为每个
    音频条目补 `hasTranscript` / `transcriptSize`。播放页 `readTranscriptDoc` 先读本机 JSON，
    再回落远端；旧版本只下过音频的集，在播放或离线列表点「＋ 字幕」会补下文字稿。
    删除离线时音频和 `.transcript.json` 一起删，容量统计也把文字稿算进去。
  - **AI 整集总结与主题时间戳**（2026-11-18）：单集页「AI 总结」按钮先以暂停态打开播放页，
    等文字稿就绪后打开学习面板并调用 `studyAnalyzeEpisode()`。整集按字幕条数均分成 3 块
    （短集只发 1 块），不再按 13k 字符切 6 块；每块 prompt 要求返回
    `summary` + `topics[{title,start,end,summary}]`，前端把分块结果按 `start` 排序去重，
    主题按钮点击走 `seekTo()`。每完成一块就写 `ep:<id>:partial` 断点；某块失败时重试只跑
    失败块及剩余块，`episodeFresh` 才从头开始。`version:2` 标记新缓存；旧缓存会提示重新总结。
    结果可「复制总结」为纯文本。
    设置里的 AI 服务商可选 OpenAI / Claude / Gemini / DeepSeek / Kimi / GLM / 自定义兼容接口；
    前端把 `provider` 作为 `config.engine` 传给 `llm_chat`，Rust 侧分发：OpenAI 系走
    `/chat/completions`，Claude 走 `/v1/messages`（`x-api-key` + `anthropic-version`），
    Gemini 走 `/models/{model}:generateContent`（`x-goog-api-key`）。
    设置里的「获取列表」通过 `llm_models` 请求厂商模型目录：OpenAI 系 `GET /models`，
    Claude `GET /v1/models`，Gemini `GET /v1beta/models` 并过滤 `supportedGenerationMethods`
    含 `generateContent` 的条目；前端把结果渲染成可滚动、可筛选的模型列表，点选后写回输入框，
    也可手动填写。

**踩过的坑（都会复现，别猜）**：

| 坑 | 结论 |
| --- | --- |
| `cargo build` 报 `Failed to clean up ...out\probe: 目录不是空的 (os error 145)` | target 目录放在 D 盘必挂（`thiserror`/`proc-macro2` 的 build script），`cargo clean` 无效；`CARGO_TARGET_DIR` 换到 C 盘一次通过 |
| 点 `⧉` 后整个窗口卡死（转圈、不响应） | Windows 上 `WebviewWindowBuilder::build()` **在同步命令或事件回调里会死锁**（都跑在主线程，Tauri 文档 `webview_window.rs` 明说）。建窗只能走 `async fn` 命令或独立线程；托盘菜单回调同理，`"mini"` 分支已改成 `std::thread::spawn` |
| 播放页（字幕页）点 ⧉/－/▢/✕ 没反应 | `.reader-top-actions` 是 `pointer-events:none`，只有「← 主页」「ⓘ」「☆」单独设了 `auto`，这些窗口按钮挂在 `.reader-top-right` 下就继承了 `none`，点击穿透到下面的透明拖拽带。`.win-ctl` 必须自己写 `pointer-events:auto` |
| 播放页顶部 38px 的控件/字幕首行点不着 | 早期为了拖窗口铺了一条 `top:0;height:38px` 的全宽透明 `.win-drag` 带（`z-index:11`），它盖住了 `z-index:1` 的 `.reader`。已删除，改为把 `.reader` / `#transcript` **容器本身**标 `data-tauri-drag-region`：Tauri 的裸属性只在「按下点就是该元素」时才拖，点句子照样跳转 |
| 迷你窗开局是一块纯白矩形 | 窗口创建即可见、页面首帧没画完，露出 WebView2 默认白底。改 `visible(false)` + `background_color(Color(22,24,29,255))`，页面画完 600ms 再 `show()`（`on_page_load` 打点确认加载成功） |
| 整集下载时 raw.githubusercontent 返回 503，音频已下但文字稿失败 | `saveOfflineTranscript` 首次失败会用 `transcriptMirror()` 的 jsDelivr 地址重试；仍失败则保留音频，离线列表显示「仅音频 · 可补字幕」，点「＋ 字幕」重试 |
| 迷你窗显示「未在播放」但其实在播 | 多半是**两个 app 实例**各自开了一个迷你窗（重叠），你看到的是没在播的那个。排查前先 `Get-Process mytranscript-desktop` 清干净。通道本身可用 `MYT_DEBUG=1` 验证：日志里应出现主窗推送 + 迷你窗 `state {…}` |
| 识别器创建失败、日志说 `tokens.txt does not exist` 但文件在 | sherpa 用 `std::ifstream` 判存在，路径含非 ASCII（用户名「游梦」）就挂；模型固定放 `%ProgramData%\MyTranscript\sherpa-en-20M`，旧 `app_data` 目录自动搬 |
| 第一次下 DLL 得 404 | v1.13.8 的 Windows 资产名是 `sherpa-onnx-v1.13.8-win-x64-shared-MD-Release-no-tts.tar.bz2`（带 `-MD-Release-no-tts`） |
| 升级 sherpa 后分人 `Create` 报 `0xc0000005` | 两个原因叠在一起：① `target` 里旧 `sherpa-onnx-c-api.dll` 没被覆盖；② `System32\onnxruntime.dll` 1.17.1 抢先加载，新版 C API 请求 ORT API 28 失败。必须把新版 3 个 DLL 放到 exe 同目录，`cargo test` 还要放 `deps` |
| HF 直连下模型超时 | 改 `hf-mirror.com` + `curl -L --retry 5` |
| 壳里报「这个音频不是 MP3」 | 这集 ID3v2.4 里嵌了 3000×3000 PNG 封面（APIC 帧约 1,364,202 B），128 KB 探针到不了第一帧。`liveProbeAudio` 改成 128 KB→2 MB→8 MB 递进取窗口，并把“连续两帧都对上”才算帧边界 |
| 发行版启动报 `WebView2 error 0x800700AA 请求的资源在使用中` / `os error 5` | exe 所在目录是**低完整性级别**（`icacls` 显示 `Mandatory Label\Low Mandatory Level:(NW)`）。本仓库 `D:\MyTranscript` 被沙箱写成 Low IL，从那里启动的进程也是 Low IL，WebView2 不肯建环境；解压到桌面/下载目录（Medium）即正常 |
| 加了 `assetProtocol` 后 `cargo build` 直接失败 | `tauri.conf.json` 的 `app.security.assetProtocol` 与 `Cargo.toml` 的 tauri features 必须同时存在：报错原文「The `tauri` dependency features ... does not match the allowlist ... add the `protocol-asset` feature」。两处都要改 |
| 离线文件名里出现中文/emoji | Rust 侧落盘前统一走 `safe_name()`（只留 ASCII 字母数字 `- _`，其他字符换 `_`，截断 120）；JS 侧 `offlineKeyOf()` 用同一套规则拼 `<showSlug>-<epId>`，两边规则必须一致，否则「已离线」判断和实际文件对不上 |

**播放侧四项（2026-11-17 追加，都在 `site/player.html`）**

- **章节导航**：`parseFeed` 每条 item 增收 `chaptersUrl`（`podcast:chapters` 的 `url`）与
  `chapters`（Podlove `<psc:chapter start="…">`，用遍历匹配 `tagName` 末尾是否 `chapter`，
  别按前缀取——命名空间前缀在各家 feed 里不统一）。选中单集后 `loadChapters()`：先用手上已有的
  内嵌章节，有 URL 再走壳的 `http_text` 取章节 JSON（读 `chapters[].startTime`）。
  面板是阅读页右上角的 `☰` + 右侧 `#chapterSheet`，点一条 = `seekTo(start)`；当前章节同步到
  `#chapterNow` 与底栏 `#chapterChip`（`syncChapterNow(t)` 在 `paint()` 里跑）。
- **播放列表**：存储键 `myt-playlists`，形如
  `[{id,name,items:[{key,ep,title,show,date,duration,img}],at}]`。单集页「＋ 列表」开对话框
  选已有列表或新建；「收听模式」页多一张列表卡片，`▶ 播放` 把整批 items 塞进 `app.queue`
  （`saveQueue()`）再播首集，连播直接沿用既有队列逻辑，不另建播放通道。
- **点词查义**：词 span 上右键或 `Alt+点击` → `#wordPanel`（音标 + 词性 + 最多 4 组释义）。
  取词走壳的 `http_text` 打 `https://api.dictionaryapi.dev/api/v2/entries/en/<word>`（绕 CORS），
  结果在内存 `wordCache` 里缓存；这个词不在词典库里时接口返回 404，面板显示「查不到这个词」。
  点击只查词，不动播放位置，也不参与拖选/划句那套浮条。
- **离线下载**：`offline_save(url, key)` 流式写 `app_local_data_dir()/offline/<safe_name(key)>.mp3`
  （先写 `.part` 再 `rename`），进度事件 `myt://offline`（`{key,got,total,pct}`，完成带 `done:true`）；
  `offline_list()` / `offline_remove(key)` 负责列表与删除。播放本地文件走
  `convertFileSrc()` + `asset:` 协议，所以 `tauri.conf.json` 要开
  `app.security.assetProtocol={enable:true, scope:["$APPLOCALDATA/offline/**"]}`，
  Cargo 的 tauri features 也要带 `protocol-asset`。`preferredAudioUrl(item)` 命中离线副本时
  直接返回 asset URL，因此「下载过的单集」在断网时也能播，不用另开一条播放路径。

验收方式（壳里用 DOM 探针，`webview.eval` 看不到 IIFE 里的 `state`）：导入一条带
`psc:chapters` 的测试 feed → 单集页播放 → 章节面板列出 3 条并能跳；Alt+点词出 4 条释义；
点「⤓ 离线」约 9 s 落盘 0.1 MB 后按钮变「✓ 已离线」、收听页出现 1 行；再播这一集时
`audio.src` 实测是 `http://asset.localhost/...offline/...mp3`；「＋ 列表」→ 收听页出现列表卡片 →
`▶ 播放` 跳到 `#/player/<key>/<ep>` 且队列被写入。

**底栏收敛（2026-11-17 追加，`site/player.html`）**

底栏原先一条 bar 里塞了 8 个控件（速度下拉、分隔线、实时、详情、列表、沉浸、主题、Aa），
窗口一窄就换成两行 grid、bar 高度变化顶到字幕区；四种二级容器（bar 内 popover、右下 sheet、
全屏抽屉、右侧栏）各有一套关闭规则，容易残留。现在：

- 底栏只留三块：进度条（时间 / 轨道 / 总时长）、`−15″` / 播放 / `+30″`、当前节目信息（含
  `#chapterChip` 章节名），右侧只剩一个「⋯」`#dockToolsBtn`。速度、逐词/逐句、实时识别、
  剧集信息、剧集列表、阅读排版、沉浸、主题全部搬进 `#dockSheet`，没有任何第二个入口。
- 互斥只有一条：`openDockSheet()` 先关 drawer/details/typeSheet，`openDrawer/openDetails/
  openTypeSheet/closeOverlays/setImmersive` 反过来都先关面板；点面板外、按 Esc、选完动作都走
  `closeDockSheet()`，并把焦点还给触发按钮。非默认状态（非 1× 速度、实时开、逐句）显示在
  「⋯」右上角的小徽标 `#dockBadge` 上，收起来也能一眼看到。
- 进度条改成「拖动预览 + 松手跳」：`input` 只更新预览（`#now` 文本、`#pfill` 填充、轨道上方
  时间气泡 `#seekTip`），`change` 才 `rawSeek`；单击轨道因为原生 range 的 input+change 连着
  来，等于直接跳；双击轨道 `seekTo(当前句 speechStart + offset)`，并把预览收掉。
- 关键约束：`paint()` 与 `liveAdvance()` 都在 `state.seekPreview != null` 时跳过对
  `#now/#seek/#pfill` 的写入，否则拖动会被每一帧的时间回写抢回去；`blur`/`pointercancel`/Esc
  都会丢弃预览并 `paint(true)` 复原。

**实机结果**：speaking-of-psychology 集原生命中识别通过（逐词高亮跟随）；99% Invisible
（CORS + 大封面）在壳里取到 206/131072 字节、探针放大后定位到真正的第一帧、原生识别
连出词（实测 38 句）。网页版行为未变。

**未决**：Windows 分发形态（单 exe+同目录 3 DLL vs NSIS 安装包，未签名有 SmartScreen）——
已定为先用便携 zip，等 UI 稳定再上 NSIS + GitHub Releases 自动更新；系统媒体键若在 WebView2 上
实测不响应，改用 Rust 侧 SMTC；模型分发（首次下载 41 MB vs 随包内置）；`SHERPA_LAG=0.4` 未在本集重标；原生 CPU 只采到
“追赶提前量”时的瞬时值（约 62% 单核），稳态对比未做；Android 未动工（计划原生 Kotlin
WebView + 同一套 C API 的 JNI 包）。
## 底栏补三项基本播放能力（2026-11-17 追加）

自查发现播放页有三个基本功能空洞，补在 `#dockSheet` 里（不再往底栏加控件，维持三块结构）：

- **音量 / 静音**：原来整个播放器没有任何音量入口（仓库里只有 `--muted` 颜色变量）。
  现在面板里一行：`#muteBtn`（扬声器图标，静音时画斜线、`aria-pressed=true`）+ `#volRange`
  + `#volOut` 百分比。音量存在 `prefs.volume`（0–1）、静音存 `prefs.muted`，随
  `myt-prefs` 一起落盘；启动时 `applyVolume(false)` 恢复。键盘 `M` 切换静音（静音且音量
  为 0 时恢复 0.5）。静音状态也会进底栏「⋯」的徽标。
- **液态玻璃主题下的音量条画歪了（2026-11-22 修）**：主题自绘 6px 轨道 + 14px 拇指，
  却没关原生外观，Chromium 把自己那套凹槽叠在自绘轨道上——100% 时轨道右端留一截灰底、
  拇指掉到轨道下方。两个根因：`.dsrange` 只画伪元素仍留着 `appearance:auto`；轨道加了
  `margin-top`（WebKit 按轨道盒摆拇指，轨道一偏移拇指跟着走）。现在 `appearance:none`、
  轨道不给 margin、拇指 `margin-top:-4px` 对齐轨道中心；填充改用脚本本来就在写的
  `--vol-fill`（0% 长度为 0、100% 铺满），并补了 `::-moz-range-*` 三条正常回退。
  验证：CDP 注入同一份 CSS 后 0% / 50% / 100% 三态截图无灰底、无亮片、拇指居中。
- **上一集 / 下一集**：`stepEpisode(±1)` 早就存在，但只绑了迷你窗按钮、媒体键和托盘菜单，
  播放页没有入口。现在面板里给「上一集 / 下一集」两个按钮，和迷你窗同一套口径（走
  `currentPlaylist()` → `stepTarget()` → `selectEpisode()`，在播就接着播）；键盘 `N` 下一集、
  `P` 上一集。
- **睡眠定时快捷档**：原来只在设置页 `#sleepOptions` 里。现在面板里 30′ / 60′ / 本集 / 关
  四个档，直接复用 `setSleep()`；`syncDockSleep()` 把剩余时间写成「剩 mm:ss」贴在标签后，
  面板开着时每秒刷新，`end`/`off` 用 `.on` 标出当前档。

**键盘守卫的坑**：底栏和面板里的按钮点过一次就会留下焦点，原来的
`if (e.target.closest('button, a, ...')) return;` 会让之后的 Space / 方向键 / 快捷键全部失灵。
现在这条守卫对 `.dock`、`.docksheet` 内的焦点放行，并先 `e.target.blur()`——不 blur 的话
Space 会在 keyup 时再触发一次那个按钮自己的动作。

## 播放时钟降频与 DOM 写入去重（2026-11-17 追加）

原来驱动播放头的是一个常驻 `requestAnimationFrame` 循环：

```js
(function loop() { if (!audio.paused) paint(); requestAnimationFrame(loop); })();
```

即使暂停，它也在每秒唤醒 60 次；播放时每帧 `paint()` 会写三次 DOM（`#now` 文本、`#seek`
的 `value` 与 `aria-valuetext`、`#pfill` 的宽度），再调 `syncJumpPill()` 读两次
`getBoundingClientRect()`——后者是**每帧一次强制同步布局**，是长列表页面最贵的一步。实时识别
模式也吃这条循环。

现在改成「有播放才走表」：

- `PLAY_TICK_MS = 120` 的 `setInterval`，`play` 启动、`pause` / `ended` / `visibilitychange`
  停表；暂停和窗口隐藏时是 0 唤醒（原来始终 60 Hz 空转）。
- `paint()` 里三个写入各自带缓存（`state.lastNowText` / `lastAriaText` / `lastSeekBucket`），
  值没变就不写；`#now` 也只有跨过整秒才变，实际写入掉到约 1 次/秒。
- `syncJumpPill()` 限流 400 ms（或 `force`）；`syncChapterNow()` 用 `idx|title` 记忆，
  不再每帧重写 `#chapterNow` 和 `#chapterChip`。
- `paintWords()` 只重设 `lastIdx → idx` 之间那几个词，不再每次遍历整句 30+ 个词。
  同时修了一个隐藏 bug：切句时把旧句单词重置为 pending，却没有清 `old.lastIdx`，回看同一句
  会命中「idx 没变」的早退，整句停在 pending、没有高亮。
- **缓存作废**：`seekPreviewAt()` 是绕过 `paint()` 直接写 DOM 的，所以 `endSeekPreview()`
  必须把三个缓存置空，否则松手后的 `paint()` 会认为「值没变」而不落值，进度条停在预览位置；
  `liveAdvance()` 里同样的写入也顺手回写缓存，避免实时模式与普通模式互相污染。

效果（结构层面）：播放时 DOM 写入从 60 Hz 降到约 8 Hz，强制布局读取从 120 次/秒降到
≤2.5 次/秒；空闲时不再有任何定时唤醒。撤销方式：把这段 ticker 换回原 rAF 即可，其余缓存
都是纯性能优化、不改变行为。

## 模式记忆与模式冲突（2026-11-17 追加）

播放器里其实有四组互相独立的「模式」：收听模式（`app.playMode`：沉浸收听 / 连续播放 /
节目电台 / 简洁驾驶）、高亮模式（`state.mode`：逐词 / 逐句）、跟随滚动（`state.scroll`：
边缘 / 居中 / 关闭）、阅读沉浸（`state.immersive`，不是收听模式里的那个「沉浸」）。只有收听
模式被持久化了，其余每次启动都悄悄回到默认，用户以为自己的选择没生效。

- **记忆**：`state.mode` 存 `myt-mode`，`state.scroll` 存 `myt-scroll`；启动时在
  `initApp()` 里读回并同步 `#modeSeg`（`aria-selected`）与 `#scroll` 的选中值。切同一个
  模式不再重建整张字幕（原来点「逐词」已经选中时也会 `renderCues()`）。
- **两个「沉浸」会互相踩**：驾驶模式（`body.car-mode`）隐藏正文，阅读沉浸（`body.immersive`）
  隐藏底栏，叠在一起就是一块空屏。现在进驾驶模式会先收起浮层并退出阅读沉浸；进阅读沉浸
  会先把收听模式切回「沉浸收听」（直接改状态和 `car-mode`，不弹两次 toast）。
- **驾驶模式不再空转**：`paint()` 和 `liveAdvance()` 在 `car-mode` 下跳过逐词上色、
  字幕滚动和 `syncJumpPill()`（它要读两次 rect），只更新时间和进度——正文本来就看不见。
  退出驾驶模式时把 `state.nodes[*].lastIdx` 与 `LIVE.rows` 的 `lastIdx` 全部置脏、
  `activeCue = -1`，下一次 `paint(true)` 按「重新定位」的方式一次画对，不会停在旧高亮上。
- `setPlayMode()` 末尾补了 `paint(true)`：切换模式后跟随策略立刻按新模式生效。

### 收听模式拆成两组独立设置（同日追加）

原来一个 `LISTEN_MODES` 把「外观」和「续播」塞进四个互斥值（`immersive` / `continuous` /
`radio` / `car`），于是**选驾驶就等于关掉连续播放**，选电台就不能用驾驶界面，而且 `immersive`
那一档没有任何视觉差异——四个值里只有一个真改布局。现在拆开：

- `LISTEN_APPEARANCE` = `default` / `car`，只切 `body.car-mode`（正文显隐、按钮尺寸）。
  存 `myt-appearance`。
- `LISTEN_CONTINUE` = `single` / `continuous` / `radio`，只决定 `ended` 之后怎么走。
  存 `myt-continue`。两组合法组合都能成立（例如「驾驶界面 + 节目电台」）。
- **迁移**：旧 `myt-play-mode` 读一次，`car` → 驾驶界面、`continuous`/`radio` → 续播，
  然后删掉这个键；旧的 `prefs.autoNext` 只作为 `single`/`continuous` 的兜底。
- **去重真值来源**：设置页那个「自动连续播放」开关不再是独立状态，它现在就是
  「播完之后 ≠ 播完即停」的快捷开关（`syncAutoNextSwitch()`），点它等于切
  `continuous`/`single`，两处永远一致，不会出现「开关开着但续播设置是播完即停」。
- 页面拆成「界面」与「播完之后」两组卡片（`#listenAppearance` / `#listenContinue`），
  选中态用 `role=radio` + `aria-checked`；点击委托从 `[data-mode]` 改成
  `[data-appearance]` / `[data-continue]`，不再和底栏「逐词/逐句」（那个也用 `data-mode`）
  抢同一个 CSS 选择器。

### 桌面壳：识别模型管理（2026-11-18）

原来原生识别只有一个写死的模型（英文 20M，`%ProgramData%\MyTranscript\sherpa-en-20M`，
文件名带 epoch），想换模型只能改代码重编。现在拆成「清单 + 目录 + 选用」三件事：

- **目录**：`%ProgramData%\MyTranscript\models\<id>\`，每个模型一个 ASCII 目录，
  文件名一律规范化成 `encoder.onnx` / `decoder.onnx` / `joiner.onnx` / `tokens.txt`，
  再加一个 `model.json` 记录 `{id,name,type,files}`。`asr.rs` 的 `ModelSpec::load()`
  先读 `model.json`，没有就按老的 epoch 名兜底——所以老用户不用重下。
- **内置清单**（`models.rs` 的 `MODELS`）：英文迷你 41 MB（en-20M int8）、英文标准 69 MB
  （zipformer-en-2023 int8 left-128）、英文大 253 MB（同仓库 fp32）、中英双语 189 MB
  （bilingual zh-en int8）。远端文件名与仓库都在清单里，HF 连不上自动退 `hf-mirror.com`，
  下载用 `http_long()`（1800 s）并按块写文件、边下边 `emit("myt://asr-model", {pct})`。
- **命令**：`asr_models` 列安装状态与体积（含手工导入的目录）、`asr_prepare(model)` 缺哪个
  下哪个、`asr_remove(model)` 删目录、`asr_import(path)` 把本地文件夹复制成新模型。
  选择状态只存在页面（`prefs.asrModel`，默认 `en-mini`），壳里不存第二份。
- **导入**：任意目录（中文路径也行）只要是 sherpa-onnx 结构就复制进 ASCII 模型目录，
  自动挑 `encoder*/decoder*/joiner*.onnx`（同槽位优先 int8）+ `tokens.txt`；
  有 joiner 记 transducer，没有记 paraformer（`Asr::new` 按 `type` 分别填
  `transducer` / `paraformer` 结构）。
- **删除保护**：正在使用的模型按钮直接禁用；前端再拦一次，删之前要 confirm。
  是否「使用中」由页面判断，壳只校验 id 合法（防目录穿越）。
- **设置页**：`设置 → 文字稿与字幕 → 实时识别模型`，列出每档的说明/体积/安装状态，
  可「使用 / 下载并使用 / 删除」；「导入模型」走 `tauri-plugin-dialog` 的目录选择
  （capabilities 加 `dialog:allow-open`）。切换后提示「下次开启实时识别生效」——
  已开着的识别会话不会中途换模型。
**补强（同日追加）**：下载改成可中断/可续传——`.part` 留着，下次带 `Range` 从断点接着下；
设置页每行有「取消」（`asr_cancel`，保留断点），下载中显示百分比与体积，非安装态若已有断点
显示「已下载 X MB，可续传」并把按钮改成「继续下载」。下载加了两个上限：响应头 60 秒、
每个分块 180 秒，镜像卡住会失败退出而不是把界面吊在「下载中」。另外每一行加了「目录」
按钮（`explorer` 打开模型目录），`asr_models` 现在跑在阻塞线程池里（首次搬 41 MB 老模型不再
卡主线程），并额外返回 `part` 字节数。

**删除「不生效」的根因（2026-11-27 修复）**：`migrate_legacy` 原先在每次 `asr_models` /
`asr_prepare` 都跑，删掉 `models/en-mini` 后老目录 `sherpa-en-20M` 还在，同一次刷新就把
41 MB 原样拷回来（现场证据：`model.json` 是删除当下新写的，四个 onnx 保留老 mtime）。
现在搬迁成功后写 `models/.legacy-en-mini-migrated`，此后不再搬；`asr_remove("en-mini")`
先写标记再删目录，并把 ProgramData 与旧 `app_data` 两处 `sherpa-en-20M` 一起清掉。
## 桌面壳：自动翻译（2026-11-18）

设置 → 文字稿与字幕里新增「自动翻译」。翻译请求由 Rust 代发（`tr_translate`，`src/translate.rs`），
避开浏览器 CORS；引擎、地址、Key、模型、目标语言全部由前端 `myt-translate` 配置传入，壳不落盘。

- 引擎：`mymemory`（默认，免费无需 Key，国内可直连）、`google`（网页接口，海外网络）、
  `openai`（兼容 Chat Completions，批量 JSON 数组）、`deepl`（按 Key 后缀自动选 free/pro）、
  `libre`（自建或公共实例）。
- 范围：原文字稿里播放头附近缺中文的句子按需翻译并写回 `cue.zh`；实时识别的行在文字稳定
  0.7 秒后翻译，作为该行下面的 `.zh.live-zh` 显示。译文缓存在内存 `TR_CACHE`，按原文去重。
- 开启时如果正文只显示英文，会自动切到「双语」，否则译完也看不见。
- 目标语言：zh-CN / zh-TW / en / ja。
## 桌面壳：订阅自动化与单集管理（2026-11-18，P0）

新增本机状态键：`myt-auto`（刷新/下载/清理/通知配置）、`myt-favorites`（单集收藏 key 列表）、
`myt-played`（已听时间表）、`myt-inbox`（新单集收件箱）、`myt-seen`（每档已见过的单集 id）、
`myt-showprefs`（每档播客偏好，P1 用）。键格式统一为 `showSlug:episodeId`。

- 定时刷新：`auto.refreshHours` 为 0 时关闭；开启后每 5 分钟检查一次，到期才真正刷新。
  首次刷新只建立 `seen` 基线，不把全部历史集塞进收件箱。
- 新单集：写入收件箱，按 `auto.notify` 发系统通知（Rust `notify` 命令，走
  `tauri-plugin-notification`，不依赖 WebView 的 Notification 权限）。
- 自动下载：`autoDownload` + `downloadCount`，只下未听、未离线、未在下载中的新集。
- 自动清理：`deletePlayed` / `deleteNotInQueue` / `keepFavorites` / `capMB`；
  永远跳过正在播放的单集，收藏保护优先。
- 播放结束：`markCurrentPlayed()` 写入已听表；`deletePlayed` 打开时延迟触发一次清理。
- 节目页支持筛选：全部 / 未听 / 已听 / 收藏 / 离线；单集行显示收藏、已听、离线徽章。
- 媒体键：Windows 下 `RegisterHotKey` 注册播放/暂停、上一集、下一集，经 `myt://media` 交给前端；
  注册失败就静默跳过，不影响托盘菜单。

## 桌面壳：P1 播客管理与 P2 年回顾/本地文件（2026-11-18）

P1：
- 节目页新增「这档节目的设置」：播放速度、跳过开头/结尾秒数、自动下载、新集通知；
  存 `myt-showprefs`，进入该档时覆盖全局速度与跳过规则。
- `applySkipRules()` 在 `timeupdate` 执行：开头只跳一次；结尾按 `app.cont` 自动下一集或暂停；
  广告跳过是实验项，默认关闭，只按文字稿 cue 里的赞助/广告关键词合并区间。
- 队列顺序 `prefs.queueOrder = sequential | unplayed | shuffle`，同时作用于自动续播和
  播放队列取集；`nextTarget()` 是唯一选择入口。
- 音量上限 `prefs.volumeCap` 把输出压到 100/90/80/70%，不改变单集响度曲线。
- 「统计」页按 `readAllProgress()` 汇总累计小时、听过/听完集数、节目排行和最近 7 天。

P2：
- 「年度回顾」按记录里的 `at` 年份筛选，展示年度小时、听完数、最忙月份、Top 5 节目和
  每月条形；不跨设备合并。
- 本地文件夹：Rust `local_scan(path)` 递归最多 3 层、最多 500 个音频，扩展名
  mp3/m4a/aac/ogg/opus/wav/flac/wma/mp4/m4v/webm/mov/mkv；前端存 `myt-local`，以 `local-files` 这个虚拟节目
  出现在节目页和「本地文件」页。播放走 asset 协议，`tauri.conf.json` 的 asset scope 已放宽到
  `**`。清空列表只删记录，不删磁盘文件。
- 跨设备同步：设置 → 数据 → 「从文件同步」导入另一台设备导出的 JSON，按 key 合并订阅、
  队列、书签、笔记、收藏、已听、收件箱、自动化与节目偏好；进度按 `at` 取新。
- 本地视频：扫描结果按扩展名标记 `kind=video`，点条目进入「视频播放」页，用 `<video controls>` 直接播放；
  站外 feed 里 enclosure/media 类型或后缀命中的单集也会拿到 `videoUrl`，单集页多一个「▶ 视频」按钮。
- 视频页现在按集记住位置（`myt-video-progress:<epId>`），重开从上次位置继续；如果这一集已经
  加载过文字稿，播放时会在画面上叠一句当前字幕（`#videoCues`），本地视频本来就没有文字稿，所以不显示。
  站外视频集另有「边看边转写」：画面走同源代理、音频进 AudioWorklet 喂本机模型，字幕实时叠在画面上，
  细节见下文「视频边看边转写」。
  主播放键「▶ 播放单集」仍然走音频链路（`defaultPlayEpisode` 不检查 `videoUrl`），要看画面必须点
  「▶ 视频」。

## 本机媒体能力（2026-11-21）

Rust 侧新增 `media.rs`，给插件提供三条命令，输出统一是 16-bit PCM WAV，写到
`<应用数据>/clips/`（不覆盖旧文件，文件名带毫秒时间戳）：

| 命令 | 入参 | 返回 |
| --- | --- | --- |
| `media_probe` | `path` | `bytes / durationMs / sampleRate / channels / codec / hasAudio / kind` |
| `media_cut` | `path, startMs, endMs` | `path / bytes / seconds / durationMs` |
| `media_extract_audio` | `path` | 同上，外带 `sourceBytes` |

- 只吃本机路径，不替插件下载远程单集；`media_cut` 单次最长 600 秒，`media_extract_audio` 上限 4 小时。
- 视频文件走 symphonia 的 isomp4 解复用，**只解音轨不解画面**：这正是「视频只取音频轨」的实现。
- 解码按帧号裁剪（不是按秒），坏帧跳过而不是整段失败；WAV 头先写 0 再回填真实长度。
- 插件侧对应 `api.media`（`available / probe / cut / extractAudio`），权限 `media`，网页版返回
  `available() === false`。`api.player.state()` 补了 `localPath / kind / videoUrl` 三个字段，插件
  才能拿到真实文件路径。
- 视频页 07 的单集槽位现在带 `data-slot-payload`（`epSlotPayload`）：`showKey / episodeId /
  title / video / videoUrl / localPath / persons / alternates / hasTranscript`。插件不必再自己拼
  当前单集信息。

真机实测（2026-11-21，debug 壳 + DevTools 控制台直接 invoke）：

- 3 秒 44.1kHz 单声道 WAV：`media_probe` 返回 `bytes=264644, durationMs=3000, sampleRate=44100,
  channels=1, codec=pcm_s16le, hasAudio=true, kind=audio`；`media_cut(500,1500)` 产出
  `bytes=88200, durationMs=1000`，落在 `<应用数据>/clips/clip-<ms>.wav`，文件 88244 字节（44 字节头）。
- mp4（aac 音轨，2.8MB/5.7 秒）：`media_probe` 给 `codec=aac, durationMs=5759, hasAudio=true,
  kind=video`；`media_cut(1000,2000)` 得 `durationMs=1000, sampleRate=44100, channels=2`；
  `media_extract_audio` 得 `durationMs=5759, sourceBytes=2848208`。这就是「视频只取音频轨」的真机证据。
- 纯视频 mp4（无音轨）：`hasAudio=false, kind=video, codec=none`，`durationMs` 由视频轨
  `time_base` 兜底得到 1000ms（原先会返回 0）。
- 两个已知小缺口：mp4 里的 aac 有时探测不出声道，`channels` 给 `0`（截取时解码器能拿到真实声道数）；
  `codec` 早期输出 `codectype(264)` 这种调试串，已改成注册表短名。

`parseFeed` 同时补了 Podcasting 2.0 的两个字段：`persons`（`podcast:person` 的 name/role/group/
img/href）与 `alternates`（`podcast:alternateEnclosure` + `podcast:source@uri`，标 `video` 布尔）。
只读不切换音源：换源要重建解码与字幕时间轴，留给后续。

下载侧接了这个能力：视频集整集下载前会弹一次确认（「常见几百 MB」），下载页里视频行带
「视频」徽标和「只取音频轨」按钮（`downloads` 插件 `decorateVideoRows` → `media_extract_audio`），
输出落在 `clips/`，原视频不动。

## 视频边看边转写（2026-11-21）

站外视频集（如 Talking Cars）的 mp4 没有 CORS 头，`<video>` 直连时拿不到干净音频，
所以画面改走本进程的同源代理，音频再从元素旁路进 AudioWorklet，喂本机 sherpa 流式识别：

- Rust `media_proxy.rs` 注册自定义协议 `mytmedia`，地址形如
  `http://mytmedia.localhost/?u=<percent-encoded 远端 url>`；GET/HEAD/OPTIONS，
  Range 单次最多 8MB，回 206 + `Content-Range` + `Accept-Ranges` + `Access-Control-Allow-Origin: *`；
  URL 的 sha256 前 16 字节 hex 当缓存名，落 `<应用数据>/media-cache/<key>.mp4.bin`（命中缓存就直发切片）。
  libsyn 的 HEAD 不给长度，`probe()` 先 HEAD，拿不到再 `Range: bytes=0-0` 从 `Content-Range` 反推总长。
- 前端 `mytMediaUrl()` 生成代理地址，`renderVideo()` 的优先级是 本地 asset > 代理 > 直连；
  `error` 时如果正在用代理会自动切回直连并提示「这一集没有字幕」。
- `site/asr-worklet.js` 把任意采样率降到 16k（`ratio = round(sampleRate/16000)`），攒 1024 个样本
  发一批，支持 `{type:'mute'}` 静音；AudioContext **必须在真实点击的激活窗口里建**（`kickVideoAudio`
  挂在 `pointerdown`），否则 Chromium 给的是 suspended ctx，接上 MediaElementSource 后元素会卡在 waiting。
- 音频旁路优先用 `video.captureStream()` + `createMediaStreamSource`（只旁听，不动输出通路，播不卡），
  拿不到流才退回 `createMediaElementSource` + `connect(ctx.destination)`。
- 时间轴按「**这一批开始喂时的 currentTime**」做锚点（`VIDEO_ASR.seg.base`），不累加喂入秒数，
  暂停/缓冲都不会把时间轴拖歪；`play` 取消静音、`pause` 静音，倍速 >1.01 直接停喂并提示「回到 1× 自动继续」；
  `seeking` 会 `asrReset` 重锚。
- 叠层只显示最近约 10 秒的窗口（`videoLiveText`），否则在线模型一整段越积越长会糊住画面。
- 视频页的状态行显示的是「播到」播放器时间（`currentTime`），不再显示累计喂入秒数。
- 站外视频集只在内存里记着会丢，`myt-video-ep` 落一份持久记录，重开/刷新还能直接回到这一集。

真机实测（Talking Cars · 2026 LA Auto Show，debug 壳）：代理命中后画面正常播放；1× 下字幕逐句滚动、
状态行与播放器时间一致；暂停后画面与时间停住、字幕停在上一句；拖进度条落到 4:02 后重锚继续识别；
切 1.5× 立刻提示「倍速播放时暂停转写」，回 1× 自动接上；重开应用回到 6:25 续播。

### 宿主旁路解码（2026-11-21 追加，网页只管画面）

网页抽流那条路依赖 `captureStream`，Chromium 上不稳（有时拿不到流、倍速还得停喂）。
因此改成：**画面仍旧交给网页 `<video>`，音频由 Rust 侧自己解**——`video_asr.rs` 直接读缓存文件里的 mp4
音轨，解成 PCM 喂本机 sherpa，与播放进度解耦，于是「先转完再边播边对时间」就成立了。

- 命令：`video_asr_start(url, model_dir, threads)` / `video_asr_poll(sid, since)` /
  `video_asr_cancel` / `video_asr_close`。前端 `LIVE_HOST` 里同名四个，`VASR` 对象持有会话与词表；
  `play` 事件**优先**走宿主（成功就 `videoAsrMute(true)` 关掉元素声音通路），失败才回退网页抽流；
  `stage==='error'` 时自动回退网页抽流并在状态行说明。
- `prepare_file`：复用代理已下载的前缀（复制成 `<key>.mp4.asr.bin`，两种读互不打扰）、
  `meta_for` 拿总长、再抢最后 8MB（`fetch_tail`）。mp4 的 `moov` 在尾部时，symphonia 的 probe 会 seek 到
  `total-64KB`，没有这段尾巴会当场卡住；`GrowingFile` 读到未下载位置就等 30ms（上限 180s），
  末尾那段直接由 tail 缓冲供给。
- **`Seek` 只记逻辑位置**，真正的等待交给 `read`：早先版本在 `SeekFrom::Current` 重试时反复位移，
  把自己挪到几十 GB，然后一直等下载追上来。
- **音轨按「能建解码器」判定**，不要求 `sample_rate`/`channels` 齐全：书里这类 mp4 的
  `get_codecs().make()` 才拿得到真实参数（实测 `audio track id=1 rate=48000`）；
  原来按字段筛会误报「这个视频没有可解码的音轨」。
- 解码：多声道平均 downmix + 线性插值到 16k（跨 packet 留缓冲），每满 1 秒（16000 样本）喂一次
  `Asr::feed`，随后 `result()` 解出 `tokens/timestamps`。
- 时间戳：sherpa 的 `timestamps` 是**相对当前段**的，模型内部断段后从 0 重算；`decode_into` 里
  维护 `seg_base`（当前段绝对起点）、`last_first`、`committed`（已固化段）与 `seg_abs`，
  首词时间回退 0.02s 以上即视为断段 → 固化上一段、`seg_base = fed - first`；
  `drain()` 收尾同样处理。不做这一步，前面的词会被当成后面的位置，同一句话在 2:00 与 10:00 各出现一次。
- 排查日志 `videoasr.log` 只在 `MYT_ASR_DEBUG=1` 下写（`dlog`），平时不刷盘。
- 缓存文件：`media-cache/<key>.mp4.bin`（代理用）、`<key>.mp4.asr.bin`（旁路解码用）、
  `<key>.mp4.json`（总长等元信息）。`.asr.bin` 目前不随会话结束删除。

真机实测（同一集，20:58–21:08）：解码 30:52 的音频约 2.5 分钟墙钟，远快于播放；
状态行从「下载 100%」切到「完成 30:52」；词表 11034 个 token、时间单调、跨 15s–1845s，
8 词重复只在 15 处且都是口语里真重复的短语；暂停在 2:00 / 拖到 10:00 / 20:00 三处叠层文本各不相同，
随播放推进逐句替换。`MYT_ASR_DEBUG` 日志里 `segment reset at {sec}s` 可用于确认断段是否真的发生
（这一集全程没有触发，说明模型给的是全局时间；保留该守卫是为了长视频/别的模型）。

### 离开视频页（2026-11-21 追加）

原来从视频页点「← 返回」或走侧栏回主页，画面看不见了、声音还在放，而且**没有任何入口能回到视频页**。
现在两件事一起补：

- `applyRouteNow` 里记着 `app.lastPage`：从 `video` 切去别的页面就调 `leaveVideoPage()`——
  `video.pause()` + `stopVideoAsr()`（内含 `sideReset()`），进度已由 `timeupdate` 每 2 秒写进
  `myt-video-progress:<id>`，回来自动「从 hh:mm 继续」。
- 首页「继续收听」里补一张视频卡（`data-video-resume`，显示「看到 m:ss / 总长」+ 进度条），
  点整张卡或其 ▶ 都回视频页。**首页现在由内置插件 `home` 渲染**（`page:home` 贡献点，`renderHome`
  根本不会被调用），所以卡不能塞在 `renderHome` 里：`renderPage` 走 `renderV2Page` 的分支里，
  home 页会再调一次 `appendHomeVideoCard()`（并补一个 `setTimeout(...,0)` 兜住异步渲染），
  只往 `#homeContinue` 末尾插一张、已存在就跳过。`renderHome` 那条老路径也保留同样的卡。
- 点击入口登记在 `10-desktop-bridge-tail.js` 的委托选择器里（`[data-video-resume]` → `navigate('video')`）。

真机实测（21:46）：视频播到 11:37 → 回主页，视频 `paused=true`、旁路 `stage` 清空、首页出现
「2026 LA Auto Show · 看到 11:37 / 30:53」卡片；点卡片回到 `/video` 并「从 11:37 继续」。

## 大模型问答（2026-11-21）

宿主新增 `api.llm`（权限 `llm`），配置**复用**「设置 → AI 学英语」那一份（provider / key /
model / endpoint 存在 study 引擎设置里，宿主读 `studyEngine().settings`），不另开配置页、
不把 Key 原文交给插件（`config()` 只回末四位）。

- `ready()` / `config()` / `chat(system, user)` 三个方法，底层走既有 `llm_chat` 命令。
- 前提：study 插件启用且已填 Key 与模型；否则 `ready()` 为假，插件应提示去设置页填。
- `ask` 插件是第一个使用者，走「先检索后生成」：本地可解释打分挑 8 段原话（带下一句上下文），
  只把这些片段拼进提示词，要求逐条标 `[m:ss]`、没依据就说「这集里没提到」；回答里的时间点
  在 UI 上转成可点按钮，点一下就 `seek` 过去。同时还保留纯检索入口，避免为了找原话也去等模型。

## 学习侧七项扩展（2026-11-19）

前端全部在 `site/player.js` 末尾的**主 IIFE 内部**（再接一段 `(() => { ... })()`，仍挂
`window.__xai`），通过包装 `studyRenderEpisode` / `studyEpisodeHTML` / `studyRenderPractice` /
`studyRenderVocab` 注入，不改 1.2 万行主脚本的既有分支。主脚本只在 `lookupWord` 成功/失败
两处调用 `window.__xai.attachWord`。

**坑（2026-11-19 踩过）**：这段模块曾经放在 `</script>` 之后的第二个 `<script>` 里，看起来能跑，
实际全部失效——主脚本是 `(() => { ... })()`，`state`、`studyCache`、`studyView` 与那批
`studyRender*` 都是 IIFE 私有绑定，外层脚本既读不到也改不动；`studyRenderPractice = function…`
只是在 window 上新建了同名全局，面板永远只显示旧 UI（缓存徽标、前情回顾、跨集时间线、
多空/盲听按钮全部没出现）。模块必须写在主 IIFE 里才能包装成功。以后再加同类扩展，
先确认代码在同一个 IIFE 作用域内。

### 预生成资产 `<stem>.ai.json`（data 分支）

- 位置：与单集 JSON 同目录，按 `<transcript-url>` 把 `.json` 换成 `.ai.json`；
  另有一条 `feed` 同级 `ai/<stem>.ai.json` 作为回退。
- 结构：`{ version: 3, prompt: "ads-v1", model, generatedAt, data: { summary, topics, ads,
  keyPoints, vocabulary, hardSentences, questions } }`。`data` 里的字段与 `studyCache`
  的 `ep:<id>` 形状一致，前端命中即直接灌入 `studyCache` 并标 `source: "disk"`。
- 生成：`scripts/ai_pregen.py`，从 `feed.xml` 的 `<podcast:transcript>` 枚举全部单集，
  按 3 块切分调用 Gemini，`merge_parts` 去重、按时间排序、按上限截断。
  密钥走 `scripts/gemini_keys.py`，`--dry-run` 只打印不调用。
- 未命中时前端照旧现算，并在整集页顶部显示「缓存未命中」。

### 质检脚本 `scripts/qa_terms.py`

纯离线，扫 `data/<slug>` 或 `feed.xml` 指向的 JSON，按「内部大小写异常 / 含数字 /
短全大写 / 低频专名 / 同集近形变体」几类启发式挑可疑专名，输出 `build/qa/<slug>.md`。
只收专名：小写常用词、句首大写、月份/星期一律不判。`--llm-top N` 可让模型复核前 N 条。

### 前端新增的 localStorage 键

- `myt-word-ai`：AI 查词结果（按小写词缓存）。
- `myt-ai-recap`：前情回顾（按 `ep:<id>` 缓存）。
- 学习计划、Anki 导出都从既有 `myt-study-vocab` 读，不另存。

## cue 级跳过（2026-11-19，P0）

在原有「关键词 + AI 整段区间」之上加了一层逐句标签，但**只在本机音频 + 本机文字稿的单集生效**：

- 数据：`data/<slug>/<stem>.skip.json`（或 `feed` 同级 `skip/<stem>.skip.json`），结构
  `{version, prompt:"skip-v1", model, audio_seconds, cue_count, segments[], ranges[], stats}`；
  `segments` 只列非 `content` 的句子，按 `start` 秒锚定，`i` 只是快路径。
- 生成：`scripts/ai_skip.py`（Gemini，密钥走 `gemini_keys.py`）；`--heuristic` 是纯正则基线，
  `--repost` 在规则修正后按已有标签重算区间，`--dry-run` 只打印切块。
- 标签：`ad`（赞助/广告/优惠码）、`promo`（订阅/周边/巡演/求评价/个人作品）、`filler`（寒暄/跑题/节目事务）。
- 规则层：广告壳配对（"And now, commercials" ↔ "End of commercials"、"a word from our sponsor" ↔
  "back to the show"）不依赖模型；壳区间带 `rule:"shell"`，合并时优先级最高，置信度 0.95。
- 门控（`skipEligible()`）：桌面壳 + 音频为 `asset:` 本地文件 + 文字稿 `local === true`。
- 存储：`<key>.skip.json` 与 `<key>.transcript.json` 同目录（Rust `offline_save_skip` /
  `offline_skip_load`，`offline_list` 增 `hasSkip/skipSize`，删除时一起删）。
- 播放：`buildSkipPlan()` 建 `state.skipPlan`（tags + ranges + limited）；`applySkipRules()`
  按 `prefs.skipLevel`（1/2/3）取标签。四条保护：单段 ≤120 s、单集 ≤40%、
  进入区间 >0.5 s 不跳（视为手动拖入）、已跳区间按 `id` 去重（`state.skipDone` / `skipMuted`）。
- 设置：`prefs.skipAds` 仍是总开关（默认关），`prefs.skipLevel` 默认 2；设置页「跳过级别」下拉。
- 实测样本（2026-11-19，3 集）：模型可跳 2.1%–6.3%，正则基线 0.2%–1.0%；
  动态插播广告不在转写里，所以收益主要来自 baked-in 推广与寒暄。
- 未验证：Rust 未出安装包、真机链路未实测；`ai_skip.py` 尚未接 workflow 与全库回填。

## 桌面壳：全局字幕（2026-11-19）

只服务"本机离线转写"的实时字幕，不改动数据格式。代码在
`apps/windows/src-tauri/src/{wasapi.rs,captions.rs,asr.rs,punct.rs,models.rs,main.rs}` 与
`site/{overlay,picker,wordcard}.html`。

- 采集：设备级 WASAPI loopback（默认设备，2 秒巡检重连）；进程级
  `ActivateAudioInterfaceAsync(VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK)`，按进程树抓，
  托盘"选择应用…"用 `IAudioSessionManager2` 枚举出声会话。**激活参数必须 `Box::leak`
  活到会话结束**，否则 `open_process` 返回即 0xC0000374。
- 识别：sherpa 流式 `en-mini`，关端点、16k 单声道；首词约 1.4 秒丢字是已知代价。
- 后处理链：词流 → 停顿断句（>0.8 s 补句号）→ 离线标点模型
  `sherpa-onnx-online-punct-en-2024-08-06`（int8 7.5 MB，
  `C:\ProgramData\MyTranscript\models\punct-en\`，缺失则只走停顿规则）
  → `terms.txt`（`错写 => 正写`）→ 句首大写/术语保形 → 每句一行。
- 查词：字幕逐词 span，点词走 `dictionaryapi.dev`；词卡 `wordcard.html`（620×260）；
  收藏写 `%APPDATA%\com.myt.transcript.desktop\vocab.json`，可托盘导出 CSV（UTF-8 BOM）。
- 中文字幕：英文整句稳定后调 `captions_translate`（MyMemory，只发该句），第二行显示。
- 热词：sherpa 对词表外 token 直接报错（`Cannot find ID for token`），**解码器级热词不可用**，
  已改为识别后纠错。
- 界面坑：WebView 会缓存 `overlay/wordcard/picker`，打开时必须带 `v=<unix>`；
  本机 CSS 视口与窗口物理尺寸不成比例，右对齐会被裁，词卡因此定宽 360、窗口 620×260。

## 桌面壳：本地无稿音频预转写（2026-11-20）

给"本地文件"里的音频补文字稿，不动站点数据格式。

- 解码：symphonia（mp3 / aac+m4a / wav / flac / ogg），按原采样率喂 sherpa，
  重采样交给 sherpa；单声道由壳里求平均。没有引入 ffmpeg。
- 识别：复用 `en-mini` 流式模型（`Asr::feed`/`result`），边解码边 decode，
  长文件内存只增特征不增 PCM。
- 词边界：sherpa 的 token 有两类边界——`▁` 前缀和独立的 `" "` token；
  后者会被当成空串跳过，必须用 `pending_boundary` 接力，否则会粘成 `Thequick`。
- 产物：`<音频路径>.transcript.json`，格式
  `{audio_seconds,complete,native,source:"local-asr",segments:[{start,end,text,words:[[w,startMs,durMs]]}]}`，
  播放页 `cuesFromJson` 直接吃。
  segment 上如果带 `zh` 字段（译文与英文并列存放，而不是拼成 `body:"en\nzh"`），
  `kernel.parseJson` 从 2026-12-06 起也认：`zhText = splitJsonBody(body).zh || s.zh`，
  进 `zhVtt`；不认的那版会把中文整段丢掉，阅读页「仅中文」因此看着没反应。
- 命令：`local_transcribe_start(path)`（立即返回）、`local_transcribe_status()`、
  `local_transcribe_stop()`、`local_transcript_load(path)`；进度事件 `myt://localasr`，
  页面同时按 1.2 s 轮询兜底。一次只允许一个任务。
- 播放页：本地单集没有稿时显示"整集预转写"入口；转完自动 `applyEpisodeData`，
  并把 `transcript={url:'local-asr'}` 写回 `myt-local`，下次直接读盘。
- 顺手修的旧 bug：`loadShow` 对 `show.local` 直接走 `episodesOf`，不再因为
  `feed` 为空显示"没有已发布的增强 Feed"（此前本地文件从列表点进去打不开）。
- 未做：多任务并行、断点续转、中文标点模型、转写期间的取消按钮。
- 速度：必须"按 0.5 s 喂一次 + 每次 drain 到没有可解帧"。一次性灌完整集会让
  sherpa 特征队列只留开头，10 分钟音频也只出 10 秒。整集转写线程数取
  `available_parallelism`（上限 8），实测 22 分钟音频 **44 秒**（约 30× 实时）。

## 桌面壳：离线整集 Whisper（2026-12-02）

上面的"复用 en-mini 流式模型"只适用于历史版本；从这一版起，实时字幕和整集预转写拆成两套模型：

- 实时字幕仍走 `asr.rs` 的流式 zipformer（四档），`asr_open` 会拒绝 `model.json.type=whisper` 的离线模型。
- 整集预转写改走 `offline_asr.rs` 的 sherpa-onnx `OfflineRecognizer`，模型是
  `csukuangfj/sherpa-onnx-whisper-{tiny,base,small}.en` 的 int8 encoder/decoder + tokens，
  本地重命名为 `encoder.onnx` / `decoder.onnx` / `tokens.txt`，`model.json.type=whisper`。
- 切块：24～30 秒窗口，50 ms RMS 找最安静点，1 秒重叠；没有引入 Silero VAD。
- Whisper 离线 JSON 的 `timestamps` 目前为空；`localasr::fallback_token_times` 先用 50 ms 能量 VAD 找说话区，再按 token 字符权重只摊到说话区里，跳过首尾静音；没有可靠说话区时退回整块均摊。保证词级 JSON 单调，但不是 Silero VAD/强制对齐级别的稳定词时间。
- Silero VAD：`vad.rs` + `silero_vad.onnx` 已随包并启用。随包 sherpa-onnx v1.12.15 的 `Detected` 实测固定滞后 1 秒，`regions()` 已统一减 1 秒再加 0.05 秒边界余量；3 秒 tone 真模型测试通过。模型缺失/失败/空区域时回退能量 VAD。
- 分人：`diarize.rs` 已接 `OfflineSpeakerDiarization`（pyannote segmentation 3.0 + 3D-Speaker + FastClustering）。自动人数走 `num_clusters=-1` + `threshold=0.99`：随包 v1.12.15 在 10 分钟片段出 15 人；最新 Python 绑定同片段 4 人，但 90 分钟整集 0.99 出 13 人、0.999 仍 11 人。升级 v1.13.8 并接 `compute_confidence` 后，10 分钟自动仍 15 人、90 分钟仍 13 人；置信度是聚类后的逐段质量分，不参与选簇，过滤不能解决过分裂。UI 默认 4 人，自动仅实验项，保留 2/3/4 手动覆盖；`prefs.localDiarizeSpeakers` 0=自动、2～8=显式，命令参数 `diarizeSpeakers` 同义。分割模型随包；embedding 39.59 MB 首次在 UI 开关打开时下载、校验 SHA-256 后原子落盘。`prefs.localDiarize` 控制 `local_transcribe_start(diarize)`，句级 segment 按最大重叠写 `speaker:"S1"/"S2"/...`。全音频常驻 16k mono，90 分钟约 345 MB；旧 2 人实测耗时 1,233 秒、峰值内存 683 MB（560/547 段、583 次切换），样本实为 4 人，仅作性能参考。另有 `diarize_gmm.rs` 实验分支（`MYT_DIARIZE_GMM_BIC=1`）：1.2 秒窗重提 embedding、PCA 8 维、满协方差 GMM + BIC；10 分钟选 K=4，90 分钟选 K=8，长节目仍过分裂，未接默认路径。AHC 等轻量 embedding 重聚类在 10 分钟也选不出真实 4 人；VBx 需要匹配 512 维 embedding 的 PLDA 与标注训练集，当前无资产，不落地。自动人数已收口为实验项；固定 4 人默认改为“固定 4 边界 + 单中心窗 embedding + 多起点 KMeans + 去无置信度嵌套段”，10 分钟 94 段（23/14/22/35）、65 次切换、109 秒；90 分钟 976 段（247/168/289/272）、635 次切换、899 秒。门禁断言最小簇≥10% 段数、切换≤75% 段数。完整真实节目（SmartLess 65 分钟原集，非循环样本）507 段（98/114/142/153）、310 次切换、3,799.2 秒说话覆盖、679 秒，最小簇 19.3%、切换 61.1%，门禁通过；90 分钟循环样本 976 段（247/168/289/272）、635 次切换、899 秒只作长时稳定性参考。`MYT_DIARIZE_KMEANS=0` 可退回旧 FastClustering；旧固定 4 是 128 段（48/33/7/40）、79 次切换、146 秒。
- 断点：每块完成后写 `app_data_dir()/asr-checkpoints/<hash>.json`（含 `model/chunks/last_end/tokens/timestamps`），
  音频路径+文件长度+模型 id 做 hash；成功后删除，取消也删除。换模型不会复用旧断点。
- 产物 JSON 新增 `schema_version:1` 与 `engine:"offline-whisper"|"streaming-zipformer"`；旧字段不变。
- 阶段进度：`load → decode → asr → punct [→ diarize] → done`；取消按块检查。
- 任务状态新增 `engine/model/provider/threads/chunks/loadMs/decodeMs/asrMs/punctMs/diarizeMs/totalMs`；`decode` 是音频解码，`asr` 是模型识别，`punct` 含切句和标点，只用于定位瓶颈，不记录原文。
- 「导出诊断」调用 `local_transcribe_diagnostic`，写 `app_data_dir()/diagnostics/local-asr.json`；只含引擎、模型、阶段耗时、块数和进度，不含原文、音频路径和文档路径。`segment/align` 目前没有独立计时。
- 三档 Whisper 的 encoder/decoder/tokens 固定 SHA-256；`asr_prepare` 下载后和复用已安装文件都会校验，不匹配删文件报错。真实重新下载 `base.en` 三个文件核对一致。
- 前端：`prefs.offlineAsrModel` 默认 `whisper-base-en`，与 `prefs.asrModel` 分开；
  设置页模型列表同时展示两套，离线模型点"使用"只改整集默认，不影响实时字幕。
- 模型体积（实测 HEAD）：tiny 99 MB、base 153 MB、small 358 MB。
- 未完成：GPU 仍阻塞。DirectML 运行时（onnxruntime-directml 1.17.1 + DirectML.dll）可加载且 CPU 正常，但随包 `sherpa-onnx-c-api.dll` 未带 DML 编译，`provider="directml"` 仍打印 “DirectML is for Windows only. Fallback to cpu!”；CUDA 包需额外数 GB cuDNN/cublas。真正 GPU 需 CI 重编 DirectML 版 sherpa，或单独评估 CUDA 分发。另：分人自动人数阈值-only 在 90 分钟整集会过分裂（0.99 出 13 人）；v1.13.8 的 `compute_confidence` 只是逐段质量分，过滤后仍不能压到 4；GMM BIC 实验 10 分钟能选 4、90 分钟仍选 8；AHC 轻量重聚类也选不出真实 4 人。VBx 需要匹配 512 维 embedding 的 PLDA 与标注训练集，当前无资产，不落地；自动人数封口为实验项，固定 4 人默认走 embedding KMeans。`segment/align` 细分耗时未做。
- 90 分钟 A/B 已跑：SmartLess 65 分钟单集循环补到 5400 秒、16k 单声道，固定 30 秒块，release。tiny.en int8 180 块 / 405.4 秒 / RTF 0.075 / 83,415 字符；base.en int8 180 块 / 1127.4 秒 / RTF 0.209 / 83,691 字符；base 是 tiny 的 2.78 倍墙钟。以 base 为伪参考，tiny 词准确率 0.8122、WER 0.1804（无人工 ground truth，仅相对差异）。默认仍 `whisper-base-en`。测试命令 `MYT_AB_MODEL=... MYT_AB_WAV=... cargo test --release --lib offline_ab_90min -- --ignored --nocapture`。
- checkpoint 杀进程恢复已做 5 分钟手工验证。





## 桌面壳：模型管理设置（2026-11-20；整集共用为历史，12-02 已拆分）

把"识别模型"从实时字幕的附属项提升成独立设置页，并让整集预转写共用同一档模型。

- 设置页新增"模型管理"栏：四档模型（迷你 41 MB / 标准 69 MB / 大 253 MB / 中英 189 MB）、
  已装大小、下载/续传/取消、切换、打开目录、删除、导入本地 sherpa 目录，都在这里。
  "文字稿与字幕"里只留一个入口按钮，不再重复一份列表（避免两个 `#asrModelList`）。
- 整集预转写：`local_transcribe_start(path, model)` 新增可选 `model`，页面传
  `prefs.asrModel`；未安装的模型直接报错并提示去模型管理，不再偷偷用默认档。
  产物 JSON 多写一个 `model` 字段，播放页完成提示会带上模型名，方便回溯是哪档跑出来的。
- 修了目录里的一个真 bug：`en-large` 之前和 `en-standard` 指向同一组 int8 文件，
  所谓"大模型"下来其实是 69 MB 的同一份。已改成 fp32
  `encoder-epoch-99-avg-1-chunk-16-left-128.onnx`（实为 250 MB），才算真的更高精度。
- 实测（同一集 SmartLess，39:55，2392 s 有效音频）：
  - 迷你：**182.6 s**（13.1× 实时），200 段 / 6715 词，64 MB 内存；
  - 标准：**270.8 s**（8.8× 实时），201 段 / 6708 词；
  - 90 秒真实切片：迷你 9 s，标准 15 s（都含加载模型）。
- 质量结论：标准档能把 `pot castead` 修成 `pod caste`、`pod castical` 修成 `podcast`，
  但 `Jason Bateman`→`jason bamen`、`Sean Hayes`→`shone haze` 依旧错。
  流式 zipformer 的英文档对人名/品牌就是弱项，换更大档只能改善一部分；
  要真正解决，得把 `terms.txt` 式纠错接进 `localasr`（目前只作用于实时字幕）。
- 验收：设置页切"标准"→ localStorage `asrModel` 变 `en-standard`，提示"整集预转写会用这一档"；
  本地 90 秒条目点"整集预转写"跑完自动出 8 段字幕，JSON 里 `model:"en-standard"`。

## 桌面壳：单句精听（2026-11-20）

听不清某一句时，不用重跑整集：把这一句单独切片重转。

- 后端 `localasr::transcribe_clip(audio, start_s, end_s, model_dir)`：
  symphonia 先退 0.6 s 做解码预热，再按 packet 时间戳把 `[start, end]` 之外的样本切掉；
  只喂这段 PCM 给 sherpa，产出仍是标准 `segments`，时间戳已加回绝对偏移，
  附带 `model` 与 `clip{start_ms,end_ms}`。单次上限 90 秒。
- 命令 `local_clip_transcribe(path, start_ms, end_ms, model)` 同步等结果；
  模型未安装直接报错，指向设置 → 模型管理。
- 播放页：所有音频的每一句 hover 时出现「精听」小按钮，点击后在该句下面插入结果卡：
  模型名 + 耗时 + 文本，附「复制 / 再来一次 / 关闭」。切片前后各留 1.2 s / 1.0 s 上下文，
  所以结果里可能带半句邻居的话，这是故意的，方便判断连读。
- 三种音频来源：
  - 本地文件：直接用 `localPath` 切片；
  - 已离线下载：用 `app.offline` 里的 `path`，不重复下载；
  - 在线流：优先 `remote_clip_transcribe(url,key,start_ms,end_ms,model)` 只取这一句附近的字节：
    先 `Range: bytes=0-131071` 拿头部，解析 ID3 长度与首个 MPEG 帧，按码率换算时间→字节偏移，
    往前多取 2.5 s、向后多取 5 s（约 300–400 KB），Range 拉回后裁掉同步字前的杂字节，
    再 `transcribe_clip(frag, 0, 片段时长)`。同一句再次点会复用 `clips/<key>-<start>.mp3`。
  - Range 不可用（服务器忽略 Range）、非 MP3（m4a/AAC 等）、或头部带 `Xing/Info`（VBR，
    首帧码率线性推算会漂）时，回退 `clip_audio_cache` 整集下载，卡片显示「正在缓存整集音频 X%…」。
- 缓存目录单独放 `C:\ProgramData\MyTranscript\cache\audio\`（片段在其下 `clips/`），
  **不能放进 offline 目录**：离线列表是扫目录的，混进去会在用户列表里冒出一条没有标题的假离线。
- 踩坑：**不要复用 sherpa stream**。试过缓存引擎 + `reset()`，第二次精听的开头会混进
  上一段的话（实测第二次结果以 `Puzzle now the one half dozen...` 开头）。
  改为每次新建 `Asr`，多花 2–3 秒加载，但两次调用结果完全一致。
- 实测（40 分钟 SmartLess 单集，118.4→129.8 s 这段，标准档）：
  **6.8–7.5 秒/次**，两次输出逐字相同；结果里 "Jason Bateman" 被听成 "jason bayman"，
  仍受模型上限，但足够判断原句在说什么。
- 实测（在线单集，60,657,685 B、128 kbps CBR）：`300→320 s` 用 Range 只落 **345 KB**、
  **12.9 秒**返回（其中 6–7 秒是 ASR），与整集下载后本地切同段对照，正文一致；
  首次不再需要 20 秒级整集下载、也不占 57 MB 磁盘。整集缓存仅在兜底路径出现。
- 播客官方稿的时间轴可能和实际音频有前导偏差，0:00 那句可能落在片头音乐上，
  精听结果自然不对；以播放器里的偏移校准为准。
- **没有文字稿也能精听**：播放器右上角固定一个「◉ 精听刚才」按钮，不依赖 cue。
  按当前 `audio.currentTime` 取最近 15 秒（播放中向后多留 1 秒、暂停时只留 0.4 秒），
  走同一套 `clipRun(start,end,panel)`；结果落在底栏上方的浮动卡里，带复制 / 再来一次。
  本地、离线、在线三种来源与单句精听共用同一条后端路径。
- 实测（无文字稿的本地 mp3，播到 12 秒点按钮）：**3.2 秒**返回，
  卡片显示「精听刚才 · 最近 15 秒 · 英文 · 迷你」，正文可直接读。

## 桌面壳：下载管理页（2026-11-20）

侧栏新增「下载管理」（`#/downloads`），把 `offline_list` 的平铺列表按**节目名分组**：

- 每个节目一张分组头：封面、节目名、集数、占用空间；下面列单集标题、大小、
  是否带文字稿，操作有「▶ 播放 / ＋ 字幕 / ✕ 删除」。
- 页面顶部显示总集数、节目数和总占用；带搜索框，可按节目名或单集标题过滤。
- 分组靠 `offlineKey` 前缀匹配已知 show slug；下载时另把
  `{showName, artwork, epTitle}` 记进 `localStorage['myt-download-meta']`，
  这样节目列表没加载、或订阅已移除时也能正确归类、显示标题。该表只保留最近 500 条。
- 删除走 `removeOffline`（音频 + 字幕 + 跳过标签一起删），删完当前页立即刷新。
- 实测：下载一集 69 MB 后页面显示「1 集 · 1 个节目 · 共 69 MB」，
  分组头为节目名，行内标题、大小、文字稿大小都正确；删除后回到空状态。

## 桌面壳：自定义主题（2026-11-20）

设置 → 外观与主题底部新增「自定义主题」，用 CSS / HTML 在现有内置配色之上做覆盖：

- 配置存 `localStorage['myt-theme-custom']`：`{css, html, enabled, updatedAt, presets[], activeId}`。
  旧的 `{css, html, enabled}` 读入时自动补 `presets: []`，不丢已有内容。
- 主题网格里可以存多张自定义卡：填好 CSS/HTML 和名称后点末尾「＋ 存为自定义主题」，
  卡片记一份快照（`id / name / css / html / createdAt`），点卡即应用，右上角 ✕ 删除；
  正在使用某张卡时点「保存并应用」，编辑器里的改动会写回那张卡。
  卡片预览只读 `--bg / --accent / --accent2` 三个变量，值不合法就回退默认色。
- 停用自定义主题时卡片保留但不高亮；`ctState` 显示「已启用 · 卡片名 · 时间」。
- CSS 写进 head 末尾的 `<style id="ctStyle">`，所以能覆盖任意主题变量和选择器；
  `:root{--accent:…;--bg:…}` 就会全站生效。停用只把 `enabled` 置 false，内容保留，改坏了能一键恢复。
- HTML 是静态区块，插到首页顶部 `#customHomeMount`，适合做横幅/公告；不是整页替换。
- HTML 经过 `sanitizeCustomHtml()`：移除 `script/iframe/object/embed/link/meta/base/form`
  和所有 `on*` 内联事件、`javascript:` 链接，再由模板写入，不执行脚本。
- 提供「插入模板 / 复制配置（JSON）/ 恢复默认」；导出的本机数据 JSON 里也带 `customTheme`。
- 「导入主题」读 `.json`（`{name, css, html}`，也接受裸 `.css`），导入后直接存一张卡并应用、
  名称回填到卡片名；入口是 `#ctImport` + 隐藏的 `#ctImportFile`，解析逻辑在 `importCustomTheme()`。
- 启动时 `applyCustomTheme()` 在任何页面渲染前执行，刷新后仍然生效。
- 实测：`:root{--accent:#ff0055}` 应用后变量立刻变、刷新仍在；带 `onclick` 和 `<script>` 的
  HTML 落库后只剩 `<div class="my-banner">自定义横幅</div>`，两个脚本标记都没有执行；停用后变量回到主题值。
- 卡片实测（2026-11-20 浏览器）：存「测试夜读」后卡片出现、`--bg` 立刻变、刷新仍在；再存「测试晨光」
  只高亮新卡；点旧卡切回并回填编辑器；删第二张后第一张仍生效；停用后卡片不高亮、变量回主题值。
- 液态玻璃主题（`themes/liquid-glass.json`，源样式 `themes/liquid-glass.css`）：只靠 CSS，没有 JS 依赖。
  选择器统一写 `html[data-theme]`，与内置 `html[data-theme="ledger"] …` 同权重、靠层叠顺序压过去；
  全屏光斑用 `body::before` / `body::after` 两个伪元素（自定义主题不能插 DOM），
  重排浮岛侧栏、药丸顶栏、玻璃便当首页、悬浮迷你播放条。导入实测（2026-11-21 浏览器）：
  导入后生成「液态玻璃」卡片、`--bg=#060a13`、`ctStyle` 长度 22494；1440 宽复核侧栏 262×872、便当 1112 宽。
  之后补了「统计与年度回顾」专属版式：`#page-stats` 页头、`#statsCards` 发光数字、`stat-bar` 玻璃行、
  `stats-year-head` 年度封面，均在 `themes/liquid-glass.css` 第 10 节，≤900 宽有回退。
- 同批主题包（同为 `html[data-theme]` 前缀、纯 CSS、可导入）：
  `neubrutalism`（新粗野主义，3px 黑边 + 硬投影 + 撞色）、
  `minimal-maxi`（极简放大，超大标题/数字 + 发丝线 + 信号红）、
  `dopamine`（多巴胺糖果，奶油底 + 大圆角 + 彩色投影）、
  `cyber`（赛博渐变，近黑底 + 霓虹 + 切角 + 扫描线）、
  `glass2`（玻璃拟态 2.0，浅色分层薄玻璃 + 细噪点 + 白边结构线）。
  第二批：`frutiger-aero`（2000 年代高光泽胶质 + 水泡 + 蓝天草地）、
  `soft-touch`（软胶按钮 + 果冻回弹 + 柔和噪声）、
  `naive-craft`（纸面 + 蜡笔色 + 歪斜边框 + 波浪下划线 + 卡片轻微旋转）、
  `riso-print`（纸纹 + 套印错位 + 网点 + 铅字压痕）、
  `mono-tech`（等宽 + 单色高对比 + 0 圆角 + 高密度信息面板）、
  `surveillance`（去饱和灰绿 + 扫描线 + 暗角 + REC 标记）、
  `y3k`（铬金属渐变 + 宇宙霓虹 + 舷窗面板）。
  三套布局方向分别落在：`minimal-maxi`（大字排版）、`naive-craft`（手绘 + 几何拼贴）、
  `mono-tech` / `surveillance`（高密度面板，小字号 + 细分割线）。
  每套都有 `.css` 源与同名 `.json` 包；`tests/test_custom_themes.py` 会校验全部包的 format/name/选择器/不夹带标签。
- 播放条定位不再依赖 body 状态：桌面宽度下统一 `left:50% + translate:-50% 0`、`width:min(880px,100vw-40px)`，
  避免字幕页等“侧栏已收起但状态标记没变”的页面把条子推出右边缘。
- 两条底栏是不同元素，别混：首页/设置显示的是 `.mini-player`（原生 `left:258px + right:20px`，≤1180 用 220，
  ≤900 用 10/10 + `bottom:64px`，`body.nav-collapsed` 贴左 20），字幕/播放页才是 `.dock`
  （`body:not(.player-open)` 时 `display:none`）。主题必须显式写住 `.mini-player` 的 `left/right`，
  写成 `left:auto` 会把整条缩成内容宽度。
- `.dock`：默认态 `left:50% + translate:-50%`、`width:min(1040px,100%-40px)`；
  `body.player-open` 停靠态改成 `left:0/right:0 + margin:0 auto`、`max-width:min(880px,100vw-40px)`，
  避免内置的 `left:0/width:100%` 满宽贴底。
- 十三套主题都补了壁纸模式（`.wallpaper` / `.wp-*` 全屏字幕层）样式：各自给出背景、遮罩渐变、
  kicker/标题字体与颜色、当前句左侧色条、逐词高亮下划线、中文行、控制按钮外观，
  暗色套用霓虹/扫描线，浅色套用纸面/低饱和；`.wp-bg` 滤镜按主题分别调（灰度/去饱和/暖化）。
- 自定义主题与内置配色互斥：用户主动点色板/明暗切换时 `setTheme` 先停用自定义主题（清 `ctStyle`、摘
  `custom-theme-on`、重绘卡片并 toast），点主题卡再启用；否则注入样式永远压过内置配色，看起来“切换无效”。
- 内置色板只剩四套：`midnight` 午夜蓝 / `paper` 纸张 / `prototype` 原型 / `ledger` 编辑部。
  档案 `brass`、墨绿 `forest`、酒红 `oxblood`、青瓷 `celadon`、雾白 `mist` 已从色板撤掉（`player.html`
  两处色板 DOM + `05` 的 `THEME_NAMES` + `07` 设置页网格三处同源）；老存档由 `01` 的
  `REMOVED_THEME_FALLBACK` 迁到最近的现存色板（brass/forest/oxblood→midnight，celadon→ledger，mist→paper）。
  三处必须同时改，漏一处设置页就会重新长出旧色板。
- 六套视觉主题改成了**随包**（`themes/<slug>.json` → `site/themes-defaults.js` 的 `window.MYT_THEME_DEFAULTS`）：
  液态玻璃、玻璃拟态 2.0、极简放大、技术单色、监控美学、海报墙，首次启动自动种成自定义主题卡
  并启用第一套；种卡是**每次启动补齐缺卡**（幂等），`localStorage['myt-theme-packs-seeded']` 只用来判断
  “是不是第一次”——第一次才顺手把液态玻璃设为当前，之后只补卡、不抢用户已选的主题。
  改主题请改 `themes/` 的源文件后重新生成 `site/themes-defaults.js`，不要手改这个生成文件。
  随包卡带 `builtin: true`（老数据按 `ct-pack-` 前缀识别），是**默认主题**：卡片右上角只显示不可点的「默认」标，
  没有删除按钮，`removeCustomThemePreset` 也直接拒删；`ctReset`（恢复默认）只清用户自己存的卡和 CSS/HTML，
  六套随包主题保留。所以“恢复默认”不等于“清空自定义主题网格”。
  清单里撤掉的包，下次启动由 `seedDefaultThemePacks` 撤卡；如果当前主题正好是它，会先退回最近的内置档。
- 启动顺序坑：`applyCustomTheme()` 原先在 01 的顶层直接跑，此时 05 还没 `registerLayer`，
  `lazyFn` 版 `readJSON` 会返回 `undefined`，被 normalize 成“没有配置”——结果自定义主题重启后永远不生效。
  现在改成 `queueMicrotask(bootCustomTheme)`（种包 + 应用）压到微任务，等 registry 齐了再读。
  以后任何「启动就要读别的层的 localStorage」的代码都别写在各层顶层。
- 首帧闪主题：原因是**主题全在模块里才套**——
  `player.html` 只有 `<link rel="stylesheet" href="player.css">`（`:root` 是 midnight 的默认色），
  `data-theme` 与自定义主题的 `#ctStyle` 都要等 `01` 的微任务跑完才落地，于是第一帧先把默认深色画出来、
  再“啪”地换成液态玻璃。修法是 `player.html` 的 `<head>` 里加一段**内联同步脚本**（在 CSS 之后、body 之前）：
  读 `myt-theme`（含 `REMOVED_THEME_FALLBACK` 与 `prototype → ledger` 的一次性迁移判断）写 `data-theme`，
  再读 `myt-theme-custom`，`enabled` 且 `css` 是字符串就把 CSS 塞进一个 `id="ctStyle"` 的 `<style>`。
  `applyCustomTheme()` 会按 id 找到同一个元素改写内容，所以这段是幂等的。
  以后动主题键名/默认值，`player.html` 这段和 `01` 要一起改（两处同源）。
  实测：`<head>` 子元素顺序为 `… link | script | style#ctStyle | style …`，说明 `ctStyle` 由内联脚本创建、
  早于模块；重启后第一帧就是液态玻璃。

- 六套默认主题 2026-11-21 统一做了一轮可访问性收尾，只加 CSS、不动各自骨架：
  时码/时长加 `font-variant-numeric: tabular-nums`（12:04 与 1:02:04 冒号能竖着对齐）、
  大标题/副标题 `text-wrap: balance` 防孤字、`::selection` 跟 `--accent` 走（`color-mix` 26%）、
  `:focus-visible` 的 `outline-offset` 收到 1px（基础样式本来就有 2px 描边，只是被圆角切）。
  新增 `@media (prefers-reduced-motion: reduce)`：漂移/闪烁动画归零、悬停位移（nav 的 translateX、
  卡片 translateY）全关，只保留颜色与描边这类状态反馈。
  按下态：玻璃拟态 2.0 / 极简放大 / 技术单色 / 监控美学 原来只有 hover，补 `:active` 下沉 1px + 压暗；
  海报墙保持自己的瓦片按压反馈。玻璃拟态 2.0 额外给 `.search-global` 加了 `:focus-within` 外壳高亮。
  对比度实测液态玻璃：`--dim #7788a8` 在玻璃面板上 5.0:1、`--muted` 8.84:1，都过 AA，所以没改色板。
  改任何一套都要把 `themes/<slug>.json` 的 `css` 字段和 `site/themes-defaults.js` 一起重新生成
  （测试逐字比对 site 版与 themes 版，并锁定 6 个 slug 的顺序）。

- 随包卡升级判据（2026-11-28）：`build_theme_packs.py` 给每套包算一个内容指纹 `rev`
  （`sha1(css)[:10]`），随包卡把 `rev` 一并存进 `presets[]`（`normalizeCustomTheme` 透传，
  用户自建卡这一项为空）。`seedDefaultThemePacks` 的刷新分支改成
  **「`css !== preset.css` 或 `rev !== preset.rev`」**：只比 CSS 文本时漏过一次——
  清单已是新版、机器上仍是旧副本，两级比对理论上都该成立却没换，界面看起来像“改了主题没生效”。
  `rev` 与文本无关，漏判不会再从这一个点重演。
  实测（重启后首次启动）：卡与清单同时是 `99137` 字节 / `b09bc5df95`，`#ctStyle` 同步到 `99137`，
  无需手工写回 localStorage。

- 播放器脚本构建门禁（2026-11-28）：`scripts/build_player_js.py` 在写 `site/player/` 之前，
  把每个分片落成临时 `.mjs` 用 `node --check` 过一遍解析器；出现 `SyntaxError` 就拒绝写入并返回 1
  （stderr 里带 `分片语法不过，未写入产物`）。起因是一次按行删代码把函数收尾的 `}` 一起吞了，
  单测只比文本全绿，页面一加载就模块解析失败、整片初始化中止（表现为 `body` 类为空、只剩静态骨架）。
  必须用 `.mjs`：`.js` 会被 node 按 CommonJS 解析，`export` 本身先报错，掩盖真正的缺大括号。

## 桌面壳：插件接口与字幕插件（2026-11-20）

插件运行时与现有页面并行；用户手册见 [plugins.md](plugins.md)。当前实现是“默认无插件、用户手动导入”，并已切到宿主 v2 的声明式契约：见 [host-v2.md](host-v2.md)，决策记录在 [docs/adr](adr/)。

- 插件目录 `C:\ProgramData\MyTranscript\plugins\<id>\`：
  `plugin.json`（id/name/version/description/author/apiVersion/contributions/requires/permissions/main/style/scripts）+ `main.js` + 可选 `style.css`。
  启用状态单独写 `plugins/enabled.json`，不改用户清单；`enabled` 只是首次默认。
- Rust 命令：`plugin_list`（扫描目录并把启用插件的 JS/CSS 源码一起返回）、
  `plugin_set_enabled`、`plugin_import`（只复制清单声明的入口/脚本/样式，导入后写为停用）、
  `plugin_open_dir`、`plugin_example`（生成 hello-world 示例，已存在时不覆盖）。
- 前端启动时 `loadPlugins()` 在 `bindShell()` / `applyRoute()` 之前跑：注入 `<style data-plugin-css>`、
  用 `<script>` 执行 `main.js`（外层包 try/catch），再调 `MyTPlugins.start(id)`。
  插件用 `MyTPlugins.define(id,{contributions})` 声明式注册，旧插件仍可用 `register(id,{setup(api)})`；
  v2 贡献点由 `HOST_V2.register` 接管，原生页面桥到 `renderV2Page`，自定义页面走 `api.page()`，
  路由 `#/plugin/<pluginId>/<pageId>`，侧栏单独一个「插件」分组（`#pluginNav`）。
- API：`toast / navigate / openEpisode / page / on / command / cues / player{state,play,pause,toggle,seek,seekBy,setRate} / subtitles / storage / el`。
  事件：`player:open/play/pause/ended/time`（time 约 1 秒一次）、`player:cue`、`route:change`。
- 宿主 v2：`startV2Plugin` 用 `validateLegacyManifest` 归一化清单，再 `HOST_V2.register`；`pages` 里带
  `native: true` 的贡献项桥到原生 `page-<id>`，`renderPage` 前置 `renderV2Page`，`applyRoute` 进播放器前
  `destroyV2Page`。`providers/commands/requires` 同步桥接；`stopPlugin` / `abortPluginStart` 调 v2 的
  `__dispose`。过渡期原生页插件通过 `ctx.ui`（纯展示原语）+ `ctx.catalog / progress / downloads /
  settings` 四个按域服务复用宿主数据，`ctx.ui` 不再混放状态和写操作。
- 同一 `page` 槽位只能有一个插件注册；字幕用 `page:center`，学习改用独立 `page:study`，避免互斥。
- 槽位与设置分区：页面锚点写成 `data-plugin-slot="<11 个固定槽位名>"`，`renderPage` / 单集异步渲染后
  调 `applySlotMounts()` 扫描挂载；设置页切分区时 `applySettingsPanes(pane)` 渲染该 pane 的贡献。
  每个贡献一个独立包装元素，插件用 `mount / unmount / render` 自己填；抛错只回收那一格并记错误。
  `stopPlugin` / `abortPluginStart` / 软重载先 `releaseSurfaces(id)`，锚点回空态；页面重绘留下的死锚点
  由 `pruneDetachedSurfaces()` 顺手摘掉。`menus / themes / importers / searchSources` 的 DOM 适配在
  `src/player-js/host/ui-adapters.js`。
- 2026-11-21（2.2）：`ctx` 改为按贡献类型装配（`host/context.js`），菜单/搜索源/导入器不再拿到
  `subtitles / study / storage` 这些大组；`2.0/2.1` 清单继续走 2.1 的完整档案，收窄只对 `2.2` 生效。
  每类 payload 有独立版本（`ctx.payloadVersion`，槽位锚点可写 `data-slot-payload-version`）。
- 2026-11-21（2.2）：每次贡献调用带 `AbortSignal`（`ctx.signal`）。停用插件、启动失败、页面销毁、
  槽位/设置卸载、新搜索都会 abort；`faults.js` 把取消归为 `AbortError`（`code: plugin_aborted`），
  不写插件诊断，超时仍算故障。搜索代次与取消共用同一个 `AbortController`（`host/requests.js`）。
- 2.2 的验证入口：`node scripts/check_plugin_manifest.mjs <插件目录>`（`--set` 集合、`--legacy` 旧清单）；
  示例插件 `examples/plugins/search-echo/`；测试宿主 `tests/host/test-host.mjs` 同时模拟 ctx 与取消。

### 内置 `subtitles` 插件

- 源码在 `apps/windows/builtin-plugins/subtitles/`，是仓库随附的可选手动导入包；应用启动不铺到
  `C:\ProgramData\MyTranscript\plugins\subtitles\`，也不默认启用。导入后与第三方插件一样首次启用需授权。
- `main.js` 调用 `api.subtitles.claim()` 后才算接管。主程序 `subtitlePluginOn()`
  只看这个 claim 结果：没有插件时播放器不下载文字稿，`selectEpisode` / `renderCues` /
  `applyEpisodeData` 都直接返回，`body.subs-off` 隐藏阅读区、阅读栏、迷你字幕、壁纸、
  学习、精听、导出、分享、查找和字幕设置。
- 插件启用时现有字幕链路照常工作；插件页「字幕中心」提供句数/词数、双语切换、
  实时识别、精听刚才、导出和阅读设置入口。
- 全局字幕（overlay）在 Rust 侧也做门控：`start_captions_session` 先检查
  `subtitles_plugin_enabled()`，插件停用时 `captions_start` / 托盘入口直接报错。
- `plugin.json` 新增可选 `requires` 数组；前端 `PluginHost` 递归解析依赖，缺依赖的插件不注入 JS，
  设置页显示“需要先启用：……”。`study` 声明 `requires:["subtitles"]`。
- 插件 `plugin.json` 支持 `scripts` 数组：Rust 按顺序把脚本拼到入口 `main.js` 之前，
  因此字幕插件可以把内核拆到 `kernel.js`，入口只负责 claim 和页面。
- 当前分层：插件拥有字幕功能的装配、入口和生命周期；字幕数据内核
  （JSON/VTT 解析、词级对齐、句子切分、双语合并）在 `subtitles/kernel.js`，
  视图内核（句块 DOM、窗口渲染、双语列对齐）在 `subtitles/view.js`，两者合并后
  通过 `api.host.registerKernel('transcript', …)` 注册。主程序只保留
  `cuesFromJson / parseVttSmart / parseZhVTT / vttFromSidecar / mergeCues / renderCues`
  桥接，并把 `state / box / reader` 作为适配器交给插件。
- 实时 ASR 与桌面全局字幕的**生命周期已迁入插件**：`subtitles/live.js` 绑定播放器
  `#liveBtn / #liveStopBtn` 并作为唯一 owner 通过 `api.subtitles.registerLive()` 注册；
  宿主 `03` 只保留引擎适配器（`liveEnable / liveDisable / liveFollowCurrentEpisode`），
  由 `api.subtitles.liveEngine` 暴露给插件。没有插件时实时按钮不再有宿主处理器。
- 桌面字幕同理：`subtitles/captions.js` 拥有会话开关/状态/应用选择/显示选项，
  宿主只把 Rust 命令包成 `api.subtitles.captions`（`captions_start[_process] /
  captions_stop / captions_active / captions_list_sessions / captions_open_picker /
  captions_set_*`）。WASAPI 采集、浮窗、识别进程仍在 Rust，不可能搬进 WebView。
- 实测（2026-11-20，debug exe）：字幕中心页显示「开始桌面字幕 / 选择应用」，
  点开后状态变「桌面字幕：采集中」，再点停止无报错；打开单集后点实时识别，
  `aria-pressed=true`、状态行「实时识别中 · 已识别 1 句 · 已提前 8 秒」，
  再点停止回到 `aria-pressed=false`。
- 回归（2026-11-20）：没有字幕插件时保持原生播放器。列表/单集页点播放后
  **留在原页**，`defaultPlayEpisode` 只加载该集并在迷你播放器起播，不跳全屏
  播放页；不加载字幕，也不提示启用插件。全屏播放页仍可直接打开，阅读区显示
  「音频播放模式」，不会空白。
- 实测：插件启用时打开 how-we-made-your-mother 单集，240 句正常显示；插件页显示
  「908 句 · 9555 个词级时间点」，双语按钮切换后 239 条中文行出现；停用并刷新后
  `body` 变 `subs-off`，`#transcript` 句数为 0，阅读区/阅读栏/字幕工具全部隐藏，
  音频和集标题仍在；重新启用刷新后恢复 240 句。

### 可选 `study` 插件

- 源码 `apps/windows/builtin-plugins/study/` 是可选手动导入包；应用不再自动铺到
  `C:\ProgramData\MyTranscript\plugins\study\`，也不会默认启用。设置 → 插件导入后默认停用。
- 插件调用 `api.study.claim()`；`studyPluginOn()` 同时要求 `subtitles` 已 claim，
  因为学习卡、整集总结、词卡都依赖 cue。
- 停用后 `body.study-off` 隐藏 `#studyBtn`、`#studySheet`、`#wordPanel`、
  单集页 `[data-ai-episode]`、设置里的 AI 学英语页和模块开关；`openStudySheet` /
  `studyOpenEpisodeSummary` / `studyApplyWordMarks` / `lookupWord` 全部提前返回。
- 「学习中心」页显示生词本、今日到期、缓存和 AI 服务状态，并提供当前句卡、整集总结、
  复习、生词本和设置入口。
- 数据引擎在插件 `engine.js` 里（manifest `scripts` 先于 `main`）：AI 服务设置、缓存、
  生词本、词状态和 SRS 由它持有并写回 `myt-study*` localStorage；`setup` 里
  `api.study.registerEngine(createStudyEngine(api))` 交给宿主。宿主 `08-study-ai.js`
  只接引用（`applyStudyEngine`），没有插件时用本地回退；停用/软重载时引擎槽清空。
  另外 `runtime.js`（阶段三）接管 AI provider 解析、`llm_chat`、JSON 解析、cue 定位、音频循环与
  自动暂停：`api.study.registerRuntime(createStudyRuntime(api, api.study.host()))`，宿主只留
  `studyChat` / `studyPlayRange` 等转发包装；服务商表只在 `engine.providers` 维护一份，
  `runtime` / `ui` 都从引擎读。`api.study.host()` 已从 35 个平铺键收成 `player` / `ui` /
  `catalog` / `translate` / `support` / `shell` 六组。
- 渲染层在插件 `ui.js`（阶段二）：`createStudyUi(api, host)` 接管学习面板、复习、词卡、整集总结、
  AI 设置、模型选择、练习和翻译设置绑定；`main.js` 里 `api.study.registerUi(...)`。宿主 `08-study-ai.js`
  只留同名转发包装，`10-desktop-bridge-tail.js` 不再调用 `bindTranslateUI()`；自动翻译的 `TR` 配置与
  请求仍由 `07-routes-pages.js` 持有，插件通过 `host.translate` 读写。`10` 不再覆盖 `studyRender*`，
  改为注册 `beforeEpisode` / `episode` / `practice` / `vocab` / `episodeHtml` hook，由插件在对应视图里
  调用 `api.study.runHook(...)`；前情回顾、跨集时间线、缓存徽标、盲听/多空/慢速入口仍由 10 提供。
- 实测：默认两插件同时启用时，字幕插件页显示字幕正常；停用 `study` 并刷新后
  字幕仍有 240 句，`#studyBtn` 与学习设置页隐藏，词卡不弹出；重新启用后恢复。阶段二已经
  重建 exe，并用 `MYT_EVAL` 探针验证：学习面板/复习/生词本/整集摘要/学习服务设置均可渲染且无
  未捕获异常。随后补了 UI 生命周期：`disposeStudyUI` 用 `AbortController` 撤销面板/音频监听，
  `registerStudyUi` 绑定失败先回滚再抛错；`app.autoplay` 改走 `host.player.setAutoplay`，词卡提示
  标记收进插件闭包；`withCues` 的成功路径会撤销本次 15 秒兜底 timeout，避免旧 timer 清掉下一次等待。
  停用/重启探针已验证面板关闭再打开正常；用户随后要求提交并推送本轮修复。
- 2026-11-20 播放回归修复：阶段三搬走循环/自动暂停/练习上下文后，宿主 `01` 的 seek 与
  `03` 的切集仍在直写 `studyLoop` / `studyAutoPauseDone` / `studyExercise` /
  `studyVocabContext`，严格模式抛 `ReferenceError`，audio 在拿到 `src` 前中断。现在
  `runtime.js` 的 `resetPlayback()` / `resetAutoPause()` 与 `ui.js` 的 `resetStudyContext()`
  统一清状态，宿主只经 `08` 的三个转发包装调用；`tests/test_study_ui_lifecycle.py`
  禁止宿主再裸写这些名字，`tests/test_study_runtime.py` 锁定 `resetPlayback` 取消循环且不误暂停。
  该修复随 `40926646` 提交并推送；实机已验证从 45:40 播到 48:36，切集与拖动不再报错。




## 界面控件尺寸统一（2026-11-22）

盘点方法：DevTools 控制台逐路由采集「可见元素的计算样式 + 包围盒」，按 className 跨页聚合
（必须用 `getClientRects().length` 过滤隐藏 DOM，页面里藏着大量 `btn ghost small` 隐藏按钮，不过滤会得到 h0/w0 噪声）。
采集到一处根因 + 若干逐页覆盖叠加。

- **根因：`.btn` 没有自己的行高**。`player.css` 的 `.btn` 只写 `padding:9px 14px` + `font-size:12px`，
  没写 `line-height`/`height`，高度继承所在容器的行高 → 实测同一个 `.btn` 在收听模式是 41px、
  播客库/发现/历史 38px、笔记/设置 37px；`.btn.small` 出现 29/30/33 三档。
  修法：`:root` 定义 `--ctl-h:34px` / `--ctl-h-sm:30px` / `--row-h:40px` / `--stat-pad:16px` /
  `--stat-radius:20px`，`.btn` `.btn.small` `.chip` 统一成 `height:var(...)` + `padding:0 X` + `line-height:1`
  （`box-sizing:border-box` 是全局的，固定高度不会再被 padding 撑开）。以后新控件只从这几个变量取尺寸。
- `.chip` 从 32 拉到 34，与 `.btn` 同高：发现页工具条里右侧「搜索」是 `.chip`、左边是 `.btn`，原先差 6px；
  收听模式「睡眠定时」六个 pill（`#sleepOptions` 里全是 `.chip`）也跟着齐了。
- `.stat` 收敛成**两档**：常规档走 `--stat-pad:16px` / `--stat-radius:20px`（首页、收听历史共用）；
  统计页的 30px 数字卡是唯一的大号档，在 `themes/liquid-glass.css` 里用
  `html[data-theme] #page-stats { --stat-pad:22px 24px; --stat-radius:24px }` 显式写一档。
  同时删掉 `html[data-theme] .ledger-home #homeStats .stat` 里的 `padding:18px 18px 16px`、
  `.ledger-home #homeStats .stat` 的 `18px 16px` 与 `:first-child{padding-left:0}`——原来首页 112px、
  历史 104px、统计 126px 三套 padding/圆角就是这么叠出来的。`.dstats .stat` 收窄成详情抽屉专用，
  它原来会被卡片版 `padding:15px` 蹭到。
- `.ep-row` 统一 `padding:12px 0` + `min-height:64px`；`.builtin-pick-list .ep-row` 的 `9px 2px`、
  `.ledger-rows .ep-row` 的 `15px 0` 都改成 12（横向留给所在容器，首页两列用 10px）。
- `.nav button` 与 `.settings-menu button` 共用 `--row-h:40px`：同一左栏两列列表原来 41 / 38，
  每项差 3px。字号收到 12 / 12.5。主题里 `.nav button` 的 `padding:9px 11px` 改成 `0 11px`（固定高度下纵向 padding 无意义）。
- `.textbtn` 一份基底（11.5px / `5px 8px` / `line-height:1.35`）；`.tshead .textbtn`、`.import-actions .textbtn`
  两个紧凑覆盖统一到 `4px 7px / 11px`（原来一个 `4px 6px`、一个 `5px 7px`），手机端 `11px / 5px 6px`。
- `.mini-btn` 补 `padding:0` + `line-height:1` + `flex:0 0 auto`：28×28 的方格按钮被容器 padding 串过，
  图标在方框里不居中。
- `.section-title` / `.ledger-section` 的 `align-items` 由 `center` / `flex-end` 改 `baseline`：
  右侧提示原来比标题中心低 6px（首页「继续收听 / 最近更新 / 书架」、收听模式「界面 / 播完之后」都偏）。
- 首页「继续收听」：视频续播卡插进来时按「有没有音频卡」改写 `#continueHint`——只有视频卡显示
  「上次看到这里」，两张卡并存才回到中性的「上次停在这里」，别再让标题和卡片里的「看到 11:37」互相打脸。
- 主题侧原则：`themes/<slug>.css` 只写颜色/圆角/**不写尺寸**；改完必须同步 `themes/<slug>.json` 的 `css`
  字段并重新生成 `site/themes-defaults.js`（`tests/test_custom_themes` 会逐字比对 site 版与 themes 版）。
  **坑**：运行中的自定义主题读的是 `localStorage['myt-theme-custom'].cfg.css` 这份拷贝，只改源文件界面不会变；
  验证前在 DevTools 里 `c.cfg.css = window.MYT_THEME_DEFAULTS[0].css; localStorage.setItem(...)` 再 `location.reload()`。
- 测试：`site/player.html` 里的首帧主题预热 `<script>` 补了 `data-theme-prewarm` 标记，
  `tests/test_player.py` 的「只能有两个 `<script>`」断言从 2 改成 3（允许这一个 inline 预热脚本，
  仍然禁止其它会掉出主 IIFE 作用域的脚本）。上一轮加预热脚本时这条断言其实是红的，本轮一并修掉。

- 2026-11-22 插件面板「白底浅字」修复：单集详情页上的「本集摘录 / 广告区间 / 本集问答」
  三张卡在深色主题里是纯白底 + 浅灰字，几乎读不出来。根因不在插件，在宿主：
  这些插件写的是 `background: var(--card, #fff)` 和 `color: var(--fg, #111)`，但宿主
  **从来没定义过 `--card` / `--fg`**，于是回退成白底黑字配色里的白色，文字却继承了页面的浅色。
  修法两层：`player.css` 的 `:root` 里用转发别名补齐 `--card:var(--panel)`、
  `--card2:var(--panel2)`、`--fg:var(--ink)`（用 `var()` 转发而不是写死颜色，换主题自动跟着走）；
  随仓库的四个插件包（distill / adscan / ask / podcast20）同时把 `var(--card, #fff)` 改成
  `var(--panel, #fff)`、圆角改 `var(--shell-radius, 12px)`、内边距 14/16，避免再依赖这个别名。
- 注意：`apps/windows/builtin-plugins/` 只是**可选手动导入包**，用户机器上真正跑的是
  `C:\ProgramData\MyTranscript\plugins\<id>\style.css` 那份拷贝，改仓库源码不会影响已安装的插件。
  所以这类「插件颜色跟主题走」的问题必须靠宿主补 token 解决，而不是靠改插件包——本轮就是靠 `--card` 别名生效的。

### 第二轮：把「尺寸不齐」的全量扫描做完（2026-11-22）

- 方法：不用肉眼找。解析 `player.css` 得到全部规则（区分「无条件定义」与「媒体查询变体」），
  按「末级选择器 + 属性」聚合同一控件的 `height/padding/font-size/line-height/border-radius/gap`，
  列出同属性出现多值的地方；再单独扫「所有 `var(--x)` 引用 vs 全仓 `--x:` 定义」，找引用了却没定义的变量。
- 又抓到两个「引用了没定义」的真 bug：
  1. `--motion-press` 只被 `.btn:active` / `.anim-press:active` 引用，**全仓没有任何定义，也没写 fallback**，
     `scale:var(--motion-press)` 在计算期整条作废 → 所有按压缩放一直是死的。已补 `--motion-press:.97`。
  2. `--dock` 被队列/工具/下载三个浮层写成 `var(--dock,120px)`，同样没人赋值，等于硬编码。
     改为 `--dock:calc(var(--bottom) - 16px)`（当前仍是 120，视觉不变），以后动 `--bottom` 浮层自动跟。
- 上一轮给 `.btn` 定死 `height:var(--ctl-h)` 带来的**四处回退**：侧栏自定义操作（3px7/10px）、
  学习面板动作（6px10/11px）、问答出处 chip（4px8）、提问框提交（8px12）这些「局部缩水」的 `.btn`
  被拉成 34 高却仍用小字号。补第三档 `--ctl-h-xs:26px`，按「卡内小件 26 / 次要 30 / 主 34」归位，
  字号统一 11 / 11.5。`.ep-filter-row button`（单集筛选药丸）也从约 25 收到 26 并与 `.chip` 同一套。
- 仍未动、已确认存在的 6 类：局部按钮族 6 档高度（24/26/30/32/34/40）+ 16 种 padding + 6 种字号 + 8 种圆角；
  `.online-chips button` 10px 字/约 22px 高；svg 图标 13–17 五档（`.mini-step` 17 与 `.epstep` 14 是同一对 ± 控件）；
  正文层 p 10.5/11/11.5/12、b 13/17/18/20、small 行高 1.55/1.6；输入域 padding 7 种 / radius 0·7·9 / textarea 46·96·110；
  卡头 header 的 align-items 三种混用。等用户定范围再动。
- 校验：`test_player` 71 OK，`cargo build` Finished，重启后首页正常。

### 全量收敛（用户「全改」，2026-11-22 续）

- `player.css` 一次改 41 条规则，全部走断言脚本（每条必须唯一命中）落盘，避免手改串行：
  - 新增 token：`--ctl-r:8px`（小方控件圆角）、`--icon-sm:14px` / `--icon-lg:16px`（图标两档）、
    `--fs-2:11.5px` / `--fs-num:20px`（说明文字 / 数字强调）、`--input-pad:9px 11px` /
    `--input-r:9px` / `--textarea-h:96px`（表单域三件套）。
  - 小按钮全部收进 `--ctl-h-xs`(26)：`.find-bar`、`.win-ctl`、`.seg`、`.dsseg`、`.langseg`、`.sel-tools`、
    `.online-chips`、`.study-tabs`、`.study-grade`、`.word-status`、`.cue-clip-foot`、`.ep-filter-row`；
    `.hero-search` 32 → `--ctl-h`(34)；`.plugin-menu-pop` 菜单项改成 34 高的 flex 行。
  - 抽屉/卡头的 × 按钮统一 24×24 方框 + 字形居中（`.study-sheet` / `.quote-card` / `.word-panel` 三处）。
  - 卡头统一 `align-items:center` + `gap:8px` + `padding:11px 14px`（原来 center/baseline/flex-start 三种混用）。
  - 图标：15/13/17 那些一律 14，`.dstile` 升 16，`.wpbtn` 的 `flex-basis` 一起跟 token。
  - 表单域：`.setting-row` / `.study-model-bar` / `.modal-row` / `.note-form` / 学习提问框统一 padding 与圆角，
    textarea `min-height` 收成 `--textarea-h`(96)；学习提问框保留 46（聊天输入框，本来就是矮的）。
  - 文字：`.setting-row p` 10.5 / `.note-item p` 11 都提到 `--fs-2`；`.hero-note b` 18 与 `.stat b` 20 统一 `--fs-num`；
    `small` 行高统一 1.6。
- **单集详情三张插件卡宽度不一致**（新发现，同属「白底面板」那类宿主 token/slot 问题）：
  本集问答只占内容宽（到 745），摘录/简介整宽（到 1140）。根因是 `.plugin-slot{display:flex;flex-wrap:wrap}`，
  面板会被内容宽度收缩；五个面板类插件全挂在 `episode.body.before` 这个贡献点上。修法是宿主针对该点特判
  `display:flex;flex-direction:column;align-items:stretch`，子项 `width:100%`——运行期即生效，不用重装插件。
- 实机确认（重建重启后）：单集详情三张卡 **深色面板 + 文字可读**、宽度一致；单集筛选药丸 26 高；
  8 个动作按钮同高同圆角；搜索页下划线 tab / 索引按钮 / 播客库头部按钮 / 设置页行高都正常。
- 仍留一处：单集头卡 9 个按钮在窄窗口会把「片段」挤到第二行独占（8+1）。要么收窄内边距硬塞进一行，
  要么把「整集下载 / 复制链接」收进「⋯」菜单，等用户选。

- 单集头卡「片段」孤行已修（根因不是宽度不够，是结构）：插件贡献点 `episode.header.actions` 原先写在
  `.detail-actions` **外面**，作为块级 `.plugin-slot` 必然另起一行。现在把该 slot 移进 `.detail-actions`，
  并给 `.detail-actions .plugin-slot{display:contents}`，让插件按钮直接成为这一行的 flex item，
  和宿主按钮共用同一个 gap 与换行；实测 9 个按钮（含「片段」）同处一行、同高。
  涉及 `src/player-js/07-routes-pages.js`（已 `build_player_js.py` 重建）与 `site/player.css`。

## 十二、性能：主题光斑层与「每帧变化」的代价（2026-11-22 实测）

**测法**（可复用）：`Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'"` 里按
`CommandLine -like '*com.myt.transcript.desktop*'` 过滤出本应用的 7 个渲染进程，取两次
`TotalProcessorTime` 差值，10s 一组、三组取中位数。**先 `Stop-Process mytranscript-desktop` 保证单实例**，
否则多个实例同时被计入。窗口启动到出现约 315ms，启动不是瓶颈。

**结论（唯一真凶）**：`themes/liquid-glass.css` 里 `body::before` 那块常驻光斑层，只要「每帧有变化」，
上面一层层 `backdrop-filter` 面板就得逐帧重采背景：

| 变体 | 空闲（首页/暂停） |
| --- | --- |
| 原版：`inset:-25vw` + `blur(64px)` + 26s transform 缩放呼吸 | **32.7% 单核** |
| 只缩小面积/半径：`inset:-12vw` + `blur(28px)`，动画保留 | 33.3%（**白改，几乎无收益**） |
| 呼吸改成纯 opacity 动画（合成器友好） | 33.3%（同样无效：背景一变就要重采样） |
| 去掉 `body::after` 噪声混合层再播 opacity 呼吸 | 42.5%（更糟，噪声不是原因） |
| **彻底去掉动画，只留静态光斑**（现版 `inset:-6vw` + `blur(40px)`） | **2.5% 单核** |

所以「模糊半径 × 面积」不是重点，**对模糊层做任何逐帧动画才是**；想加回呼吸，必须先放弃
`backdrop-filter`，二者不能共存。字体/长稿 DOM 不是问题：整集 1300 行词级字幕静止时只占 1.4%。

**仍待处理**：播放中（收听窗口，词级高亮 + 平滑跟随滚动）实测中位数 46.6% 单核。
候选：`scrollIntoBox` 的 `behavior:'smooth'` 长列表滚动、每词 class 变更导致行内重排、
以及该窗口叠在 backdrop-filter 面板上的滚动合成。未动。

**播放态 46% 的追查结果（2026-11-22，逐假设 A/B，2026-11-22 补记）**：先做了可红跑的探针
（启动 → 抬前台 → 点「继续收听」卡片的播放键 → 等 18s → 3×8s 取中位数，>25% 判 RED），
基线稳定复现 **44.5%~45.9%**；然后逐个变量单独改、单跑对比：

| 变体（只改一处） | 播放态单核 |
| --- | --- |
| 基线（120ms 节拍 + 玻璃 + 平滑滚动 + 逐词绘制） | **44.5%~45.9%** |
| `html{--lg-glass:0}`（关掉全部玻璃重采样） | 37.7% |
| `scrollIntoBox` 强制 `behavior:'auto'`（去平滑滚动） | 40.4% |
| `paintWords` 直接 return（不逐词上色，连带不跟随） | 36.9% |
| `PLAY_TICK_MS` 120 → 1000（节拍降 8 倍） | 29.5% |
| 全站 `*{animation:none}`（停所有 CSS 动画） | 50.2%（反而更高，属噪声，动画不是原因） |
| 空闲（暂停）对照 | 1.2%~2.5% |

**拆分结论**：这部分开销**全在 webview**——同一窗口里 webview 占 3625ms/8s，Rust 主进程只有
15~47ms/8s。所以不是 `media_proxy`、不是 Rust 侧解码/转发。

**综合判断**：没有单一热点。玻璃重采样、平滑滚动、逐词重排、节拍频率各占一小块（≈5~8 点），
节拍降 8 倍也只回收 15 点，剩下的 ~29% 在「1fps 节拍 + 玻璃照旧」时依然存在，属
「大窗口 + 多层 backdrop-filter + 任何小改动都触发整层重绘」的合成成本，尚未定位到具体一条。
**探针噪声 ±8 点左右**（同一配置不同次跑 36.9~50.2 都出现过），所以任何「改了一点点」的结论
至少要 5 组样本取中位数才可信；单次 GREEN 不可信。

**探针的两个坑（`%TEMP%\perf_play.ps1`）**，都是踩过的假绿来源：

1. **必须校验「真的在播放」**：点播放键有时落空（前台窗口不是本应用 / 卡片没点到），
   此时 CPU 只有 1%，会被误判成 GREEN。脚本已加前置采样：<600ms/4s 就再点一次收听窗口里的
   播放键，仍不行直接 `exit 2` 报「没能进入播放态」，不参与判定。
2. **后台任务的终端窗口会抢点击**：脚本从后台任务里拉起应用时，控制台窗口标题会变成 exe 路径，
   而且常常盖在应用上方，屏幕坐标点击就落在那块黑窗口上（还会顺手打开资源管理器）。
   脚本里 `HideConsoleNoise()`（EnumWindows 找 WindowsTerminal/pwsh/conhost/cmd 的可见窗口再
   `ShowWindow(6)`）先清场，再 `SetForegroundWindow` 应用。
   另外任务管理器如果开着「始终置顶」，`ShowWindow` 关不掉，只能结束进程——本轮就是因此
   `Stop-Process -Name Taskmgr` 的。

### 第二轮：打开 CDP 看真实调用栈（2026-11-22）

上面那套「改代码→重编译→整机 CPU」的办法信噪比不够（同一配置 8s 窗口能漂 36.9~57.2），
所以换了个能直接看分项的手段——**给 WebView2 开远程调试**：

```powershell
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS="--remote-debugging-port=9222"
Start-Process "<exe>"
# 然后 GET http://127.0.0.1:9222/json/list 取 webSocketDebuggerUrl，用 websocket-client 发 CDP
```

`Runtime.evaluate` 里点 `.continue .round-play` 就能可靠开播（比屏幕坐标稳，还能顺便断言
`audio.paused === false`）。可用的三件事：

- `Performance.getMetrics` 取窗口前后的差值 → 主线程各项耗时；
- `Profiler.start/stop`（`setSamplingInterval: 200`）→ JS 采样热点；
- 按 `--type=gpu-process` / `--type=renderer` 分别取 `cpu_times()` → 看清钱花在哪个进程。

**结果（8s 窗口，正在播放）**：主线程几乎闲着——`TaskDuration` 0.47s（5.8% 墙钟）、
`ScriptDuration` 0.04s（0.5%）、`LayoutDuration` 0.01s、`RecalcStyleDuration` 0.08s；
采样热点里 7.6s/8s 是 `(idle)`，最贵的真实函数只有 2.3ms。**进程拆分**：
`gpu-process` 35~40%、`renderer` 15~25%、Rust 主进程 0.2%。

⇒ **播放态的开销不在 JS/样式/布局，而在 GPU 进程的光栅化与合成**，也就是「模糊面板 +
滚动正文」这套合成路径。这解释了之前为什么关节拍、关逐词、关平滑滚动都只能挪几个点。

**但所有 CSS 侧的「关模糊」实验都没能给出可复现收益**，因此一个都没上线（已全部回退）：

| 做法（运行中注入，CDP 驱动） | GPU% | 渲染% |
| --- | --- | --- |
| 基线（浮条 + 主题玻璃都在） | 37.7 | 24.8 |
| 只关压在正文上的浮条模糊 | 28.5 | 15.6 |
| 全站 `--lg-glass:0` | 18.6 | 21.9 |
| 同一配置换个时间窗重测 | 13.0 | 6.4 |

同一配置能在 13%~50% 之间漂；再用 A/B 交替（浮条 blur=1 / =0 各两轮、同一时间窗）测，
反而出现「关掉模糊更高」（35.0 vs 45.6）。**结论：8s 均值这类口径对这条链路不可靠**，
绝对不能说「关浮条模糊省 18 点」。要下结论得抓 compositor 逐帧细分（CDP `Tracing` 域），
或换成「用户可选的降玻璃开关」，而不是标成性能修复。

**本轮留下的判断**（供以后接手）：

- 空闲/失焦两条已经实测锁死（2.3%、-81%），可以放心；
- 播放态是 GPU 合成成本，改 CSS 猜不动，别再重复「关某个 blur 试试」这类实验；
- 真要动，先做 `Tracing.start`（categories: `devtools.timeline,cc,viz,gpu`）看每帧
  `RasterTask` / `DrawFrame` 的时间和触发源，再决定改哪条。

探针脚本（临时，非交付物）：`%TEMP%\perf_play.ps1`（整机 CPU，带播放态前置校验）、
`cdp_probe.py`（指标 + JS 采样热点）、`cdp_bisect.py` / `cdp_bisect2.py`（运行中逐项开关）、
`cdp_ab.py`（同窗口 A/B 交替）。

**播层层结构变动（2026-11-22，与性能无关，但改代码前必须知道）**：
`src/player-js/12-subtitle.js` 拥有字幕的每帧路径与内核适配（`locateCue / paintWords / scrollCue /
scrollWord / scrollIntoBox / canFollow / liveFollow / stopScroll` + `reduceMotion / scrollTarget`
+ `subtitleKernel / subtitleViewHost / readerNow / mergeCues / renderCues / renderCueWindow /
alignZhLines`），`01-theme-reader-shell.js` 只保留 `lazyFn('12-subtitle', ...)` 同名转发，
外部调用方零改动；`src/player-js/13-theme.js` 拥有失焦降级判据（`isDegraded / sync` + 三个事件监听）**和整套主题**
（自定义主题的数据层 `CUSTOM_THEME_KEY / normalizeCustomTheme / readCustomTheme / writeCustomTheme /
sanitizeCustomHtml / customPreviewColor / customThemeActiveName / newCustomPresetId`，以及应用与渲染
`setTheme / applyCustomTheme / applyCustomThemePreset / renderCustomThemeGrid / syncCustomThemeEditor /
bindCustomThemeEditor / seedDefaultThemePacks / importCustomTheme / saveCustomThemePreset / themeBtns`
与常量 `LIGHT_THEMES / REMOVED_THEME_FALLBACK / DEFAULT_PACKS_KEY / lastDark / lastLight`，
还有初始主题恢复与老主题迁移、`queueMicrotask(bootCustomTheme)`）。
`04`、`07`、`08`、`10` 仍走 `01` 的同名转发，最终落到 13；`05-transport-transcript-nav.js` 里已无
`syncIdleDecor`。要改"高亮/跟随/滚动"去 12，要改"主题怎么存怎么写怎么应用"去 13，
要改"什么时候降级"也去 13，别再回 01/05 找（01 只剩转发 + 阅读器/导入/壁纸）。
导出字幕、分享当前句、overlay 焦点辅助仍在 01。
`src/player-js/14-transport.js` 是播放的单一入口（`play / pause / toggle / rate / now / on`）：
底栏播放键、倍速、插件 `player.*`、系统媒体键 / 托盘 / 迷你窗 / 睡眠定时都走它；
要改"怎么放、放失败怎么提示、倍速上限"去 14，别在各层各写一遍 `audio.play().catch()`。
仍直连 `audio` 的只剩 05 的 `seekChapter / playOffline`（自己设 src 后起播）和
02 / 03 的接管恢复路径。
`src/player-js/15-store.js` 是 localStorage **JSON** 的唯一读写口（`readJSON / writeJSON /
removeKey / listKeys / migrateKey`）；05 的 `readJSON / writeJSON` 只是转发，13 直接指向 15。
单值键（`myt-theme*`、`myt-reader`、`myt-scroll`、`myt-mode` 等，共 60 余处）仍直接
`localStorage.getItem/setItem`，尚未收口。
注意 Tauri 的 `site/` 是编译期打进 exe 的：只跑 `build_player_js.py` 不 `cargo build`，
实机跑的还是旧 JS；反过来，改 JS 时若机械按行号切块，容易把隔壁的 handler 卷进新模块
（本轮就因此让 13 顶层抛错、`registerLayer` 没跑，表现为"主题能点但启动初始态不对"）。
设计与剩余切片见 `docs/design-review.md`。



**改主题的固定步骤**（缺一步不生效）：改 `themes/<slug>.css` → `python scripts/build_theme_packs.py`
回写 `themes/<slug>.json` 的 `css` 字段并重生成 `site/themes-defaults.js` → `cargo build`
（资源编译期内嵌；只改 CSS 不一定触发 relink，必要时 touch `apps/windows/src-tauri/build.rs`）
→ 重启。启动时 `seedDefaultThemePacks()` 会把内置包新 CSS 刷进已存在的默认卡（按 `rev` 比对）。

**壁纸模式的每套样式**（2026-11-30）：第 12 节按 `.wallpaper / .wp-bg / .wp-shade /
.wp-content / .wp-title / .wp-cue / .wp-word / .wpbtn` 逐项改，几何交回内置。
监控美学的壁纸层现在是一台 CRT 显像管：`.wallpaper::before` 只做玻璃内凹暗角、
四角机位框和左下 OSD（`content: "CAM 01 · 1080i"`），`.wallpaper::after` 是扫描线 +
荫罩 RGB 格栅，`.wp-shade::after` 留给滚动刷新带（用 `transform` 走合成层，不改
`background-position` 以免整屏重绘），`.wp-kicker::before` 是闪的 REC 红点。
改这些伪元素时注意三层顺序：content `z-index:2` → 玻璃 `4` → 扫描线 `5`，
`.wp-controls` 的 `6` 与 `.wp-style` 的 `8` 必须仍在最上面，否则按钮点不到。

版面也换成了「监控画面 + 底部烧字幕」：`.wp-body` 靠 `margin-top:auto` + `margin-bottom:11vh`
压到底部，`.wp-cue.future { display:none }` 只留三句回声，当前句包一条两端渐隐的暗字幕条、
去掉左竖条，标题继续留在左上当机位信息。

另外五套的壁纸形态（2026-11-30，只改 CSS，不碰 JS/HTML）。**版面锚点不再统一**：
以前都是「左上题签 + 左对齐七行字幕流 + 当前句左竖条 + 右下胶囊」，现在每套一套版面：

- `liquid-glass`（居中水槽）：`.wp-content` 居中、题签居中，`.wp-body` 收成
  `min(1080px,84vw)` 窄槽；当前句不再有左竖条，改成上下两条青紫细线的玻璃台。
  背景仍是四团焦散 + 同心水波环（`repeating-radial-gradient`）做 `lg-water` 漂移。
- `glass2`（右舷字幕窗）：`.wp-content` 左内边距 38vw，字幕整体推到右侧；题签改成
  左侧书签玻璃板里的**竖排标题**（`writing-mode:vertical-rl`），左侧板收窄到 6–20vw，
  右板 36–96vw 垫在字幕下面；当前句的竖条换成横贯栏宽的一条蓝粉渐变线。
- `minimal-maxi`（一句一屏展签）：`.wp-cue.past/.future { display:none }`，正文只剩当前句；
  标题降为左下页脚（`.wp-title` 绝对定位 + 小字号 + 62% 不透明），`№` 巨号挪到右上；
  当前句前的竖条改成句子上方一颗 12px 红方块。
- `mono-tech`（行号 TUI）：`.wp-lines` 起 `counter-reset`，每个 `.wp-cue::after` 打
  `01/02…` 行号，当前句用 `>` 提示符替代竖条；标题加 `$ ` 命令前缀，kicker 前缀从 `$`
  改成 `#`。字体、网格、`█` 光标不变，仍不做扫描线。
- `folia-poster`（海报主视觉）：标题压到页面底部（`position:absolute; bottom:12vh`，
  大写字 + 上方 9vw 红杠），正文只剩当前句，像一句红色引文挂在左上（`::before` 是
  `“` 而不是竖条）；封面 `mix-blend-mode:multiply` 留 10% 巨字印记，右上红日与错版框不变。

`minimal-maxi` 和 `folia-poster` 直接 `display:none` 掉非当前句是安全的：壁纸层每次换句
都由 `wallpaperRefresh()` 重渲染 7 句窗口，滚动不靠元素测量，只有字号/颜色/透明度契约
会作用在隐藏节点上，不会算错位置。

**壁纸样式开关**：`src/player-js/01-theme-reader-shell.js` 的 `pinWallpaperStyle()` 把
`data-wpsize / data-wpalign / data-wpshade / data-wptitle` 挂在 `.wallpaper` 上。以前只有
`folia-poster` 认这四个属性，现在七套壁纸都有契约：字号走 `--wp-active-size/--wp-side-size`，
`[data-wpalign="center|right"]` 分别做居中/右对齐，`data-wpshade="deep|plain"` 各套自翻色，
`data-wptitle="off"` 隐藏 kicker/title。改编排时别再写死字号，先接这四个变量。

青瓷（`celadon`）是手机专属包（`mobileOnly:true`，CSS 只对 `[data-ui="mobile"]` 生效），
桌面端选不到；手机端 `site/player-mobile.css` 又把 `.wallpaper` 整层 `display:none`，
所以壁纸模式在青瓷上不可达，本轮未做。

### 内置六套也拆掉共用壁纸版面（2026-12-01）

上一轮只改了七套 `themes/` 壁纸包，桌面端六套内置配色（prototype / apple / spotify /
news / plate / console）仍然共用 `site/player.css` 里的同一套版面：左侧竖条 + 左上题签 +
左对齐字幕流。通用字号开关虽然已经补上，但逐主题的居中/关标题规则把属性写在了
`html[data-theme="…"][data-wpalign="center"]` 上，而 `pinWallpaperStyle()` 实际把
`data-*` 挂在 `#wallpaper` 元素上，所以这些规则永远不命中——用户报的「改了壁纸模式
有些设置不生效」首先就是这里。现在六套各自一段 `html[data-theme="…"] .wallpaper …`，
版面和包一样互不复用：

- prototype 制图台：左栏 kicker + 标题、右栏带 `01–07` 行号的双语字幕，竖分隔线 + 稿纸网格；
- apple 留白舞台：题签/标题/当前句全居中，浅灰紫渐变，无侧条；
- spotify 正在播放：黑底绿电平，标题靠上，字幕压底，当前词绿色下划线；
- news 报纸头版：双线报头居中，衬线标题，正文单栏靠上；
- plate 展墙：照片全幅，左下展签标题，右下字幕区用径向暗场压住亮部；
- console 硬件读数窗：绿色状态灯题签，居中标题，字幕在带上下轨的读数板里。

四项开关的收口写在六套版面之后：`html .wallpaper[data-wpsize="s|l"]`、
`[data-wpalign="left|center|right"]`、`[data-wpshade="deep|plain"]`、`[data-wptitle="off"]`。
五个容易再踩的坑：

1. `pinWallpaperStyle()` 把 `data-*` 挂在 `#wallpaper` 上，所以选择器必须是
   `html[data-theme] .wallpaper[data-wp…]`；写成 `html[data-theme][data-wp…]` 永远不会命中。
   `tests/test_player.py::WallpaperLayoutTests` 已锁死这一点。
2. `.wp-body` 基础规则带 `overflow:hidden`，plate 的柔光暗场是 `::before` 超出 body 的，
   不显式改 `overflow:visible` 会被裁成一块硬边矩形。
3. 双语侧句中文原来吃全局 25px，7 行必溢出；内置六套已限定
   `.wp-cue:is(.past,.future) .wp-zh` 跟 `--wp-side-size` 走。改字号先改变量。
4. prototype 的 `01–07` 行号是 `.wp-cue::before` 绝对定位到栏左缘；`data-wptitle="off"`
   把正文收成居中单栏后，编号会飘在整行最左。关闭标题时必须同时隐藏编号并清掉
   `padding-left`，否则会出现一排孤立的小号数字。
5. 右对齐不是把整个版心翻面，只把字幕行推到栏右缘；`html .wallpaper[data-wpalign="right"]
   .wp-cue` 用 `!important` 压 padding/text-align，并连 `::before/::after` 标记一起隐藏，
   因为壁纸包的 CSS 是后注入、权重 4,1，普通后置规则压不住。spotify / news 82/80vw 的
   body 还额外推右（`margin-left:auto;margin-right:0`），否则右缘只停在页面中间。

桌面端共 12 套主题：6 个内置配色 + 6 个桌面整版壁纸包，结构不变；青瓷仍是手机专属包。

**失焦/最小化降级（2026-11-22 落地）**：`05-transport-transcript-nav.js` 的 `syncIdleDecor()`
在 `blur/focus/visibilitychange` 时给 `<html>` 挂/摘 `.decor-idle`（判 `document.hidden || !hasFocus`）。
两处消费：

- 主题侧（`themes/liquid-glass.css`）：`.decor-idle` 下 `body::before/after` 不画、所有元素
  `backdrop-filter:none!important`（面板底色保留，不采样背景）。
- 宿主侧（`site/player.css`）：`.decor-idle` 下 `.livebar .dot`、`.eq`、`.wp-bg`、
  `.wp-shade::after` 的动画暂停。
- 逻辑侧（`01-theme-reader-shell.js` 的 `paint()`）：`decor-idle` 时跳过 `scrollCue`、
  `paintWords`、`wallpaperWordPaint`、`syncJumpPill`——正文看不见，滚动和逐词上色纯属白干；
  回到前台 `focus` 会 `paint(true)` 一次性追平（实测高亮与滚动能正确跳到当前位置）。

实测（收听窗口播放第一集，词级高亮 + 跟随滚动）：前台 51.4% → 失焦 9.7%（-81%），
恢复前台后回到 60%+ 且画面正常追平。空闲（暂停）状态下前台/失焦都是 1% 左右，说明这层
降级只对「播放中还在动」的场景有意义。`tests/test_player.py` 里原来钉死
`if (state.wallpaper) wallpaperWordPaint(t);` 的断言已同步改成带 `!idleDecor` 的新形态。

**回前台的过渡（2026-11-22 追加）**：降级不再用 `backdrop-filter:none!important` 硬切，改成
一个注册过的自定义属性 `--lg-glass`（`@property syntax:'<number>'`, inherits:true，定义在
`site/player.css` 末段）：面板里所有 `blur(Npx)` 都写成 `blur(calc(Npx * var(--lg-glass)))`，
光斑的 `filter:blur()` 与 `opacity` 也乘它。`html.decor-idle{--lg-glass:0}`，回前台过渡
280ms（失焦方向 180ms，更干脆），毛玻璃是「长出来」的而不是闪一下；`prefers-reduced-motion`
下过渡关掉。实测前台空闲仍 2.3%（与之前 2.5% 同级，说明变量写法没有额外开销）。
注意：改这两个文件里的 blur 半径必须保持 `calc(Npx * var(--lg-glass, 1))` 的写法，
写死像素会让该面板在失焦时不降级、回前台时硬闪。

**失焦不再取消入场动画（2026-11-27 修「只有海报墙主题点别的窗口会闪」）**：`themes/folia-poster.css`
原来在 `.decor-idle` 下对 `.page.active`、`#homeRecommended .pod-card`、`.dock`、`.reader`、`.cue`、
`#page-podcast` 的 hero/ep-row 等 12 个选择器写 `animation: none !important`，本意是让后台窗口
不要停在 from 帧（透明）。但取消掉的动画在**摘掉 `.decor-idle` 回前台时会被重新挂上**，CSS 动画
从头重播：`.page.active` 从 `opacity:0`、84 张瓦片各自从 `opacity:0` 淡入，整窗先黑一帧再 0.34~0.56s
淡回来——所以点任务栏别的应用最大化/最小化，本应用就闪一次，且只有 Folia 有这条规则。
现在改为 `13-theme.js` 的 `settleAnimations()`（`sync()` 进入 idle 时调用）：对**有限时长**的动画
`getAnimation().finish()` 直接推到终态，动画对象不销毁，回前台不会重启；无限动效（`foliaBadgePulse`、
`eq` 等）按 `iterations === Infinity` 跳过（对它们 `finish()` 会抛错）。实测回焦 500ms 内
`.page.active` / `.pod-card` / `.dock` 透明度恒为 1.00（修前 t=3ms 全 0.00、126ms 才 0.42/0.17/0.35、
677ms 回 1.00）。

**点右下角「正在播放」胶囊时大瓦片闪（2026-11-27 修）**：`.folia-locate` 的点击原来先跑一遍
`syncPlayingTiles()`（会 FLIP 放大播放瓦片、520ms 后再 `extendWall` 补墙），紧接着
`centerTile()` 用 smooth 把 4K 宽的墙滑 ~460ms，同时立刻给那块 6×6 大瓦片挂 `locate-flash`
（逐帧动画 inset `box-shadow`）。三件事叠在一起，整块大瓦片在动 + 整块重绘，WebView2 上就是
"大瓦片闪一下"。现在：① 已经有 `.is-playing-tile` 时不再重复 `syncPlayingTiles()`；
② 描边闪烁改成等 `scrollend`（没有就 620ms 兜底）之后再打。实测滚动期间 `locate-flash` 恒为
false，`scrollLeft` 停住的那一帧（441ms）才挂上。

**点瓦片"左右闪来闪去"和播放瓦片闪烁（2026-11-27 修）**：三处改动，都在 `07-routes-pages.js`。

- `flipTile` 的 distorted 分支原来补间 `width/height` + `opacity 0.86→1`。宽高不是合成属性，
  4K 宽的墙上每帧整块重排重绘；相邻瓦片还一起做 `opacity` 淡入，几十块一起闪。现在宽高直接落
  到新值，只补一段 `transform` 位移（被点开的 320ms，其余 260ms）。
- 撑开瓦片的"镜头跟拍"原来挂 500/950/1500 三个定时器，每个都走 `centerTileAnywhere`
  （smooth 460ms）；加上滚动后 `schedulePlayingSync` 又重排一次播放瓦片，一次点击能滚三四趟。
  现在改成 `scheduleSettle()`：第一趟滑停（520ms）后守 1.1s，最多补两次，偏差 <24px 不动，
  补正走 `nudgeCenter()`（`behavior:'auto'`，只改 scrollLeft/Top，不重排世界）。
  另外撑开期间 `schedulePlayingSync` 直接跳过（`is-peek` 存在就不重排），收起后 320ms 补一次。
  实测点开一块 195×195 的瓦片：`scrollLeft` 1180 → 885 单向走完就停（修前 1180→1278→1231→
  1230→1272→1279 来回跳），2s 内后 10 帧画面差异为 0。
- 播放瓦片的逐词上色原本是 rAF 每帧写 class。滚动期间整块 589×589 的瓦片被合成器平移、同时又
  每帧重绘带 text-shadow 的歌词，就是"带字幕的瓦片会闪"。现在 `bindFoliaCamera` 滚动时给
  `<html>` 挂 `.wall-scrolling`（停 180ms 摘掉），`startTileLyricLoop` 在这个区间只续帧不上色。

**海报墙改成 Folia 的 12×8 方块格：块内 reflow + 纵向无限（2026-11-27 落地）**：`07-routes-pages.js`
的铺墙方式从「14 块一套（12 席 + 两块 6×4）」改成**一块 = 12 栏 × 8 行 = 96 格、正好 12 席铺满**，
四套图样（`BLOCK_TEMPLATES`，含 6×4 / 4×4 / 6×2 / 3×2 混排）按 `blockTemplateOf` 的坐标哈希轮换 +
左右镜像。块高因此恒定（1180×880 下 8×(96.5+2)=788px），这是后面三件事的前提：

- **块内重排**：`applyBlockLayout(col)` 按块写死每一席的 `grid-column/row`（CSS 的 `dense` 不再参与
  决策，`nth-child(14n…)` 那套跨度和字号规则已删，字号只看 `data-tile`）。展开/播放时把 6×6 钉在
  原槽位（夹到 0/2 行、避开 1 栏宽的竖带），另外 11 席在 60 格里按面积分配、`partitionRect()`
  回溯切成长方形——整块仍是 96 格，**块底不动、后面的块一格不挪**，也不再 `extendWall` 补新块。
- **纵向无限**：`rotateWallRows('down'/'up')` 把首/末 12 块搬到另一端，`applyBlockLayout` 重排后
  `scrollTop ∓ 一块高`；块高恒定所以补偿精确。触发挂在 `bindFoliaCamera` 的滚动 rAF（离块边界
  0.72 块时，`is-peek` 期间不动）。`FOLIA_COL_CAP` 42→48（四整块，上下各留一块缓冲）。
- **重复封面**：`arrangeWallCycle` 直接铺满四整块，并按「最近 11 块」滑窗去重（撞了就换本周期里
  没出现过的一档）；以前剩下的纵深靠 `extendWallOne` 随机克隆，不看最近出现谁，块里会并排两张同款。
- **宽窄切换**：`resize` 处理器在 plane 已被拆掉时改走 `setupFoliaPlane()`，否则窗口从窄拉回宽会停在
  普通网格里（48 块全无内联坐标）。

实测（CDP，1180×880 与 1400×900）：每列 48 块、块顶 0/788/1576/2364、占用格子 0 重叠 0 空格；撑开
一张贴右边缘的 3×2 → 6×6 后块高仍 3278、`left 885→295` 居中；纵向搬块前后同一张卡 `top`
不变（`scrollTop 2500→1712`、`2364→1576` 各差 788）；窄屏（860）拆 plane 后 3 栏瀑布、内联坐标清空，
拉回 1180 重新搭好。`blockReflows` 不是“每席尺寸固定”：Folia 的 `blockReflows.ts` 是**每个被展开
槽位一张预生成的精确覆盖表**（展开那张拿 6×6，其余十一席缩成 2×2 / 2×4 / 3×2 等更小齿轮，
求解器按“搬动现有卡最少”选），尺寸本来就随展开变。本仓库的 `reflowBlockRects` 做的是同一件事，
区别只在运行时回溯切分、不预存 48 张表；因此**不照搬表**，只承认两条语义：展开卡固定 6×6、
整块面积不变。Folia 源码只读参考（`Temp\folia-src`，未复制代码）。

**全屏舞台双段压暗 / 内置档小字 / 侧栏 10 秒 / 无字幕兜底（2026-11-27 第二轮）**

- **全屏舞台底幕**：`themes/folia-poster.css` 的 `.cover-stage::after` 从一条 `180deg`
  竖渐变（底部 84%）换成 Folia `.lattice-poster-shade::after` 那种复合写法——`0deg`
  底下 88%→62%(@14%)→26%(@30%)→0(@46%)，叠一条 `90deg` 左边 72%→38%(@34%)→8%(@68%)，
  再补 13% 高的顶部浅条给关闭按钮垫底。实测亮封面（白纸 + 珊瑚）采样：右上 `(226,224,216)`
  （几乎原图）、正中 `(161,159,153)`、右下 `(68,67,65)`，标题区可读、封面本身不再被整屏压黑。
- **影集 / 播控台小字**：`site/player.css` 尾部加一段覆盖（只改字号，不动网格与间距）。
  影集的卡片标题原来 11px（比元信息还小）→ 13px，元信息 / 最近更新副行 / 时长 / 分区小标
  11px → 12px；播控台的 `.pod-meta`、`ep-sub`、`ep-dur`、统计标签、设置菜单与 `.btn` 同样 12px。
  注意播控台有一条 `.page.active .ledger-home .pod-card .pod-meta{font-size:11px}` 特异性更高，
  覆盖必须带 `#homeRecommended` 才压得住（实测 12px）。
- **侧栏自动收起**：`13-theme.js` 的 `IDLE` 4s → 10s。`pointermove` 到墙面中部只是重置计时，
  实测边缘唤出后挪到中部：6s 仍在（`display:flex`）、11s 收起（`nav-auto-idle`）。
- **没有字幕的播放瓦片**：`ensureTileLyric` / `updateTileLyric` 统一走新的 `syncTileLyric(card)`
  —— 有句子才建 `.tile-live-lyric` 并挂 `has-tile-lyric`，没句子就把块摘掉、类也摘掉；
  CSS 的底部留白改成 `.is-playing-tile .pod-card-main{padding-bottom:34px}` +
  `.is-playing-tile.has-tile-lyric` 才 112px。实测无句子时 `padding-bottom` 34px，
  播放瓦片是干净的封面 + 标题，不再留一条 112px 的空 band。全屏舞台原本的 `hasLyric`
  分支保持（没有 cue 时清空 `lyricBox` 并摘 `lyric-on`）。

**AAC 音轨的视频集也能实时识别了（2026-11-22 落地）**

以前 `liveProbeAudio` 认出 `ftyp` 就抛 fatal（「实时识别只支持 MP3」）。现在 MP4/M4A 走
另一条路：**读 moov 的样本表，按 chunk 分段取音轨字节，用 WebCodecs 解成 16 kHz PCM**，不转码、
不下整集。实测数据与解析方法见 `docs/spike-aac-live.md`（那集 364 MB / 31 分钟，
取前 60 秒音频 = 144 次 range / 0.94 MB，字节放大 1.00×：一字节视频都不读）。

- `liveProbeAudio` 返回带 `kind` 的描述符：`mp3`（老路径，`origin/bps/spf`）或
  `mp4`（`sr/ch/asc/n/offs/sizes/times`）。
- 解析在 `02` 的 `liveParseMoov`：`stsd→mp4a→esds` 取 AudioSpecificConfig（WebCodecs 的
  `description`），`stts` 算每个样本的起始秒，`stsc`+`stco/co64`+`stsz` 算样本偏移。
  只支持 `mp4a`；AAC 类型必须是 LC（本集 ASC `0x1190` → AAC-LC 48 kHz 立体声）。
- 取字节在 `liveFetchWindowMp4`：把窗口内的样本按「地址连续」合成若干段 range（同一 chunk
  里的样本本来就连着，实测 60 秒 = 144 次请求），`liveFetchRuns` 固定 **4 路并发**
  （实测 4 路最快：中位 227 ms；8 路反而涨到 644 ms）。返回长度必须等于请求长度，
  服务端忽略 Range 时直接判这一轮失败，绝不拿整段文件的头几帧去解码。
- 解码在 `liveDecodeMp4Window`：裸 AAC 没有 ADTS 头，逐样本 `EncodedAudioChunk` 喂
  `AudioDecoder({codec:'mp4a.40.2', description: ASC})`，输出按 planars 下混成单声道，
  再按 48k→16k 重采样（整数比走块平均）。
- 单流播放（`liveMse*`）已经扩到 AAC：fMP4+MSE 只播音轨，与识别共用同一份字节，
  流量从 24.5 MB/分钟降到 1.52 MB/分钟（见下一节）。

**三个踩过的坑（都在这一轮实测里撞上）**

1. `moov` 常常比首个探测窗口（128 KB）大（本集 1.02 MB）。`liveBoxAt` 原来遇到
   `pos+size > end` 直接返回 null，`liveBoxes` 随即 break，结果误判成「索引在文件尾部」。
   现在越界的 box 返回 `truncated: true` 记录并停止扫描，调用方按它自己的 `size` 再取一次。
2. 宿主 `read_range` 以前每次调用都 `reqwest::Client::builder()` 新建客户端，连接池跟着重建，
   每个 Range 都要重做 TLS 握手：实测 10 秒窗口的音频要 15.5 s（0.7× 实时，永远追不上）。
   改成全局 `OnceLock<reqwest::Client>` 复用后，同一个窗口 4.7~5.2 s（约 2× 实时），
   持续播 90 秒时「已提前」稳定在 40~59 秒。**别把这个客户端改回按调用新建。**
3. `liveNativeStream.close()` 原来调 `asrClose(id)`，可识别器是 `LIVE.engine` 整页共享的：
   一次重建流（跳转/换集）之后所有 `asrFeed` 都回「识别器已关闭」，实时识别从此永久空白。
   现在 `close()` 只 `asrReset`，真正释放挪到 `beforeunload`。这个坑与音频格式无关，MP3 同样会中招。

排障入口：`window.__live`（只在播放页有）。`__live.probe()` 重跑一次格式探测、`__live.win(t, 秒)`
直接取并解一个窗口（返回 `{pcm, start}`）、`__live.aidx(t)` 给 t 对应的样本序号。
AAC 那集排查「取到了但没出句子」就是靠这三个把「解码」和「识别器生命周期」分开验证的。

**视频集「只播音轨」的播放：fMP4 + MSE（2026-11-22 落地）**

原生 `<audio>` 指着整段 MP4 时，浏览器会把视频帧一起下下来（实测 24.5 MB/分钟，
音轨只占 6~8%）。现在实时识别开启后，`liveMseBegin` 会让 AAC 集也走单流：

- **init segment 是「移植」原片 moov**，不是手搓字段（`liveAacInitSegment`）：
  从探测时留下的 `desc.moovRaw` 里把音频轨的 `tkhd/mdhd/hdlr/smhd/dinf/stsd`
  原字节搬过来，只做三处改造 —— `stbl` 的样本表清空、`moov` 末尾加 `mvex/trex`、
  `mvhd/tkhd/mdhd` 的 duration 归零。手搓的 `esds/stsd` 被 Chromium 的 MSE 解析器拒过一次，
  原字节搬运能保证编码配置和「能正常播放的那份」完全一致。
- **只保留 `hdlr=soun` 的那条轨**。原片是视频+音频两条 trak，init 里塞一条 avc1 的轨会被
  解析器直接拒掉（mime 只声明音频，track 类型对不上）。
- **track id 必须取音频轨的 `tkhd.track_ID`**（本集是 2，视频轨是 1）。`trex` 和每个
  `tfhd` 都用它，否则分片指向不存在的轨。
- **每个窗口按 100 个样本切成小分片再 append**（`liveAacSplit`）。实测同一个 10 秒窗口
  （610 个样本 / 200 KB）整段 `appendBuffer`，`sb.buffered` 只长出 2 秒；切成 7 片
  （每片约 35 KB）后 12 片连续 append 落满 13 秒。分片头每个约 `16 + 8×样本数` 字节，可忽略。
- **`tfdt` 用 version 0（32 位）**：1853 秒 × 48000 ≈ 8900 万，32 位够；version 1 要 64 位，
  写短了整段 moof 会被丢掉。
- 播放侧失败一律退回原生：`liveMseBegin` 抛错 → `liveMseStop` + toast「单流播放启动失败，
  已退回普通播放」，识别不受影响。`prefs.liveMse` 默认 true（老配置靠 `myt-liveMseOn`
  标记做一次性迁移，用户手动关掉就不再被打开）。
- **从片尾往回拖会永久卡 `seeking`（已修）**：播到结尾时 `sb.buffered` 已经被清空，
  `LIVE.next` 却还停在片尾；旧的重锚判断要求 `b.buffered.length > 0`，于是永远等不到
  「播放头跑出区间」那一刻 —— 元素一直 `seeking`、识别也不出句（实测卡在 300 秒不动）。
  现在缓冲为空时也判一次：播放头离 `m.base` 超过 5 秒就按新位置重锚，实测 4~6 秒内
  恢复播放与出句（跨 >120 秒会清行重新识别，这是既有策略）。

实测（Talking Cars (Video) #2026·2，MSE 接管后连续播 60 秒）：媒体字节 **1.52 MB**
（≈26 KB/s），同期播了 53.9 秒，`buffered` 一路长到 60 秒外，识别 12 行、提前 36 秒、0 失败。
跳转（+150 秒）会走 `liveMseReanchor` 整条重建，重建后 `buffered` 落在新位置、识别继续出句。
MP3 集（how-we-made-your-mother）回归正常：MSE 接管、10 秒/10 秒地长缓冲、提前 59 秒。

排障补充：`__live.init()` 给当前 init segment 字节，`__live.samples(t, 秒)` 取一个窗口的
`{i0,i1,flat,marks}`，`__live.frag(s)` / `__live.fragParts(s, 每片样本数)` 看分片字节；
`LIVE.net` 记着实时识别一共取了多少字节/多少次请求，`LIVE.mseWhy` 记最近一次 `liveMseStop`
的原因（`detach` = 页面把 src 换回原始地址）。

## 内置主题档新增「报纸 / 影集」（2026-11-23）

在原有六档（midnight / paper / prototype / ledger / apple / spotify）之后新增两档，**默认档仍是 ledger**，
其余档没有改动一行 CSS。

- `[data-theme="news"]`（报纸头版）：浅纸 `#faf8f3` + 墨黑 + 赭红。首页 `.ledger-home` 变 1.62fr / 1fr / 1fr
  三栏：报头行（`Listen. Read.` 单行 Georgia）+ 双线 rule，左栏「继续收听」做成头条（整宽灰度图 + 32px 衬线标题），
  中栏「最近更新」只取前 6 条（`nth-child(n+7)` 隐藏），右栏「推荐播客」压成文字行 + 订阅链接，
  底部 `#homeStats` 变成带双线的数字条。
- `[data-theme="plate"]`（影集）：深炭 `#15140f` + 米色字。首页变 716px / 1fr 两列：左列整幅图版
  （`#homeContinue` 撑满 `grid-row:2/span 4`，`.pod-art` 用 `flex:1 1 0;height:0` 吃掉剩余高度，
  灰度 + 底部渐变），图注做成实底色块（34px 衬线集名 + 等宽元信息 + 圆形播放键）；右列是 34px 缩略图
  的「图版索引」和 4 张封面的「推荐」条。
- 两档的令牌块都补齐了 `--shell-nav*`，否则侧栏沿用深色导航字色，纸底上等于看不见。
- `13-theme.js` 的 `LIGHT_THEMES` 加上 `news`（影响状态栏/深色判定），`plate` 属深色，不加。
- `base.html` 两处色卡组都加了新按钮：顶栏 `.theme-pop` 加 news + plate；设置页「浅色」加 news、
  「深色」加 plate。`.swatch[data-theme="news"|"plate"]` 的色卡预览色写在 `player.css` 末尾。
- 这两档是纯 CSS 版式覆盖，不改骨架、不加挂载点；自定义主题（`myt-theme-custom`）启用时仍会按
  `html[data-theme]` 规则盖在上面，与既有行为一致。

### 壳体也归主题管（2026-11-23 同批补）

首页排完之后又补了「除首页外的表面」：侧栏、顶栏、底栏、阅读页、库页卡片、设置页控件都不是另写一套，
而是用 `html[data-theme="news"]` / `html[data-theme="plate"]` 前缀接同一套印刷语言：

- 侧栏：报纸是窄纸（3px 双线报头、栏目名小号大写带细线、选中项反白成墨块），影集是装订边
  （一道细米线、栏目名 dim、选中项米色底 + 2px 米色左线）。两档都补了 `--shell-navmuted` / `--shell-navline`。
- 顶栏：64px、底部双细线（报纸）/ 单细线（影集），面包屑改大写大字距，图标按钮切成方形或圆线框。
- 底栏（`.dock`）：切直角、去投影、去毛玻璃，顶部一道双线/细线，播放键实心（报纸墨黑、影集米金）。
- 库页/详情页：`.pod-art` 一律切直角，`.pod-card strong` 换衬线，`.pill` 方角描边，`.detail-hero` 去渐变改
  左侧 3px 色条，`.`mini-player` 切直角。
- 设置页：`.settings-menu button` 接侧栏语言（衬线 / 2px 左线），下拉与输入框收成 2px 直角，主题卡切 2px。

`THEME_NAMES`（`05-transport-transcript-nav.js`）补了 `news: '报纸'`、`plate: '影集'`，否则**设置页的外观网格**
（`07-routes-pages.js` 按 `THEME_NAMES` 渲染）只有 6 张卡，顶栏弹层有 8 张，两边对不上。

CSS 全部追加在 `site/player.css` 末尾（`C2`–`C7` / `D2`–`D7` 段），旧规则一行没改。

**响应式修正（2026-11-23 当晚）**：影集首版图版写死 716px，侧栏展开后 1280 窗口的右栏只剩
264px、1120 只剩约 100px（标题整列折行、时长贴边、推荐条被裁）。改成
`grid-template-columns: minmax(0,1.36fr) minmax(300px,1fr)` 的流式两栏，图版按宽度缩且固定 1:1
（不再用 flex 拉高，否则 300×300 的封面会被放大 1.8 倍再左右切边），最近更新只留 6 行并给标题两行截断。
报纸档同理：三栏在 ≤1340px 收成「头条 + 最近更新」两栏，推荐播客挪到底部四张封面横条，数字条最后一行；
头条封面改 `object-fit:contain`，不再裁掉封面上的字。

## 内置主题第三档「播控台」（console，2026-11-23 深夜）

用户要「写个完全颠覆现在结构的主题」，`console` 就按播控台做：把网站从「左栏导航 + 首页卡片流」
翻成一个**播出控制台**——横向频道条、监看屏、播出单、通栏控制台。

- 骨架变了形状但不改骨架文件：`.app` 改 `flex-direction:column`，`.sidebar` 变成 62px 高的横向
  频道条（`counter-reset:ch` + `::before: "CH " counter(ch,decimal-leading-zero)`，选中项反白为琥珀底），
  `.topbar` 压到 44px，`.dock` 变通栏直角控制条。**15 个频道在 1440 宽度排不进一条**，所以频道条是
  `overflow-x:auto` + 隐藏滚动条的单行横滚带，`＋ 添加 RSS` 用 `margin-left:auto` 钉在右端。
- 首页 `.ledger-home` 是显式栅格：`minmax(0,1fr) 392px` × `48px 34px auto 34px auto 96px`；
  用 `.ledger-section:has(+ #homeContinue)` 这类兄弟选择器把四个 section 标题各自钉到对应列/行。
  布局是「左：监看屏 + 推荐墙」「右：播出单（8 条）」「底：通栏数字带」。
- 监看屏 `.continue`：`grid-template-columns:minmax(0,1fr) 302px`，左 16:9 画面、右图注栏；
  封面用 `object-fit:contain`（方封面在 16:9 里 letterbox，不会像 `cover` 那样把 300×300 放大 2.3 倍再裁掉字），
  `NOW PLAYING` 与 `▶` 都在图注栏。**`.round-play` 是 `.continue` 的直接子元素，不是 `.continue-main` 的**，
  定位要按 `.continue` 排，否则会跑到窗口右上角。
- 播出单 `#homeRecent .ep-row`：两列 `minmax(0,1fr) auto`，时长在琥珀色右对齐（原来多留了一个 62px 空列，
  标题被挤成「Episode 312: The…」）。推荐墙 `#homeRecommended`：四列方封套 + 大写小字名，
  必须显式 `display:block` 覆盖，因为 E 段最初把它 `display:none` 掉过。
- 字体口径：标题不给衬线，`h1`/卡片名统一 `var(--sans)`；小字、栏目名、时间码统一 `var(--mono)` + 大字距。
  注意 `.ledger-mast-copy h1` 是**报头那行小字**，不是页面大标题，别拿它当 h1 统一改字号。
- `THEME_NAMES` 补 `console: '播控台'`，`base.html` 顶栏弹层（9 个）与 dock sheet（深色组 3 个）各加一个
  `.swatch[data-theme="console"]`；`tests/test_custom_themes.py` 的色板期望同步加 `console`。
- 全部规则仍以 `html[data-theme="console"]` 前缀追加在 `site/player.css` 末尾（`E`–`E10` 段），旧档不受影响。

### 播控台：阅读页 / 走带 / 迷你条（2026-11-24 补）

外壳都接了之后，单集页整个是按「演播间」做的，跟首页不是一套栅格：

- `body.player-open` 时顶栏（44px 面包屑条）直接不收，`.reader` 从频道条下沿（62px）开始，
  阅读页自己的 52px 头条（← 主页 / 剧集 / 笔记 + 右侧 NOW PLAYING）在 `top:62px` 通栏铺开。
- **坑：侧栏（剧集/笔记）展开时 `.reader` 会被 base 的 `body.player-open.reader-series-open` 规则挤窄**
  （`left:220px right:250px`，宽 970），而 `console` 是把 `.reader-rail` 隐藏的，结果两侧留出两条黑沟。
  必须用同级特异度重写：`html[data-theme="console"] body.player-open.reader-series-open .reader{left:0;right:0}`，
  光写 `html[data-theme="console"] .reader{...}` 压不住。`reader-top-actions` 同理（base 是 `position:fixed;left:220`）。
- 正文不铺满：760px 竖排监视柱，左右各一条 `--line2` 竖线用 `.transcript::before/::after` 画在
  `calc(50% ± 380px)`；空态（网页版没有词级字幕）收成一块 520px 的「NO TRANSCRIPT」监视牌，不再是一句话漂在黑底上。
- 走带：`.dock` 通栏、`--mono` 时间码、标题 `--sans` 600 14.5px、封面 38px 方角、进度线 3px 琥珀。
- 迷你条（`#miniPlayer`，非播放页起播时出现）从浮起来的圆卡片改成**贴底通栏走带**：`left/right:0;bottom:0`、无圆角、
  顶部一道线；`body.playing` 时 `.page` 补 74px 下边距，避免压住推荐墙的标签。
- 频道条右端 `＋ 添加 RSS` 改 `position:absolute;right:0`（`sidebar` 加 `padding-right:132px`），
  窄窗横滚时它不会跟着滚出视野；1120 下实测频道条 `scrollWidth 1237 > 1120`，靠左侧渐隐遮罩交代还有内容。
### 播控台：留白与紧凑度修正（2026-11-24 追补）

用户拿壳里的「收听模式」截图说「所有画面都紧紧贴边」。根因不是主题自己加的边距，而是 base 的
`.page{padding:26px 0 46px}`——**左右本来就是 0**，其它档靠内部容器（`.ledger-home` 的 `max-width` / `margin:auto`）
撑出留白，而播控台为了让首页通栏，把 `.ledger-home` 写成 `max-width:none;margin:0;padding:0`，于是所有页面统一贴边。

- 留白落到 `.page` 这一层：`html[data-theme="console"] .page{padding:26px 26px 46px}`，`.ledger-home` 的 padding 归零。
  这样首页、节目页、库页、设置页、收听模式页共用同一条 26px 边沟。
- 频道条被「压扁」是另一个坑：`.nav button` 原本 `width:100%`，在横排里 15 个都被抻成整条宽度、
  互相挤成两行。改成 `flex:0 0 auto;width:auto;min-width:74px`，宽度不足就靠频道条自己横滚
  （1200 窗口下 `scrollWidth 1423 > 1200`，右侧渐隐 + 钉住的 `＋ 添加 RSS` 交代还有频道）。
- 栏目头右侧的小字（`上次停在这里` / `来自 X 个节目`）会和相邻栏题撞在一起，播控台下统一隐藏，只留标题。
- 单集列表的真实结构是 `.ep-row > .ep-art + .ep-body(.ep-title/.ep-sub) + .ep-dur`（不是 `.ledger-rows`），
  之前用错选择器导致标题一直是 24px 衬线。现在是 44px 方封套 + 14px 无衬线单行标题 + 等宽时长，行高 64。
补充：窄窗（≤1260px）频道号 `CH nn` 隐藏、字号与内边距收一档，15 个频道能在 1200 窗口一条带里排完
（实测 `scrollWidth == clientWidth == 1200`，`收录模式/设置` 不再被横滚藏掉）。宽窗仍是 `CH 01…` 两行式频道钮。

### 播控台：阅读页抽屉与精听条（2026-11-23，E24–E26）

- **抽屉必须恢复成 flex**：E 段早期给 `.reader-rail` 写了 `display:none`，而 base 的抽屉是
  `position:fixed;visibility:hidden;transform:translateX(±100%)`，靠
  `body.player-open.reader-series-open #seriesRail{visibility:visible;transform:none}` 打开。
  `display:none` 把这条链路整段废掉 → 头条上的「剧集 / 笔记」点了没反应。现在
  `html[data-theme="console"] .reader-rail{display:flex;top:114px;bottom:96px;...}`，
  两侧各加一条 `--line2` 边线，集标题/集号改无衬线 + 等宽。
- **抽屉打开时正文让开**：`body.player-open.reader-series-open .reader{left:220px}`、
  `...reader-notes-open .reader{right:250px}`，`.reader-top-actions` 同步。早期为了让掉
  两条黑边把 `left/right` 压成 0，那时抽屉其实是隐藏的；抽屉恢复后必须让位，否则抽屉压在
  正文上，精听四步的左半截被盖住。
- **精听条不再有 58px 空档**：base 有 `body.player-open .intensive{margin-top:58px}`（为了躲
  base 的 58px 头条）。console 的头条已经在 `.reader` 外面（`top:62px`，高 52px），`.reader`
  从 114 起，58px 就变成纯黑缝。改成 `margin:10px 26px 12px`、直角、左侧 3px 琥珀、`--panel` 底。
- **坑：`--rail-bottom` 在阅读页会被解析成视口高**。base 用 `bottom:var(--rail-bottom,104px)`
  定 `.reader` 与 `.reader-rail` 的下边界；这个变量运行期是 inline 的 `--rail-bottom:86px`，
  但实测 `getComputedStyle(reader).bottom` 拿到 `860px`（= 视口高），于是 `.reader` 高度算成 0，
  整个阅读页（抽屉、精听、文字稿）全黑一片，看起来像「CSS 没生效」。console 里改成写死的
  `bottom:96px`（`@media(max-height:640px)` 再降到 78px），不再依赖该变量。
  排查时先用 `getBoundingClientRect()` 看 `.reader` 高度：0 就说明是这条，不是配色问题。

### 播控台：折叠态吃掉频道名 / 抽屉上方黑边（2026-11-23，E27–E28）

- **折叠态（`body.nav-collapsed`）在横向频道条里没有意义**。早期为迁就 base 的竖栏折叠，写了
  `.nav button{font-size:0}` 只留 `CH nn` 伪元素；但 ≤1260px 那条媒体查询又把 `CH nn` 隐掉，
  结果整条只剩分隔线：用户截图里「点一下首页，所有文字消失」就是它。现在折叠态保持
  9px 频道名、只去掉 `CH nn`，品牌名与「＋ 添加 RSS」也不再隐藏。
  另外给 `.sidebar` 补了 `overflow-y:hidden;align-items:center`，防止焦点把整条竖向滚出去。
- **抽屉上方黑边**：`.reader-rail` 原来从 114px 起，而频道条（62）与头条（62–114）在左 220px
  范围里是空的，于是抽屉头顶一截纯黑。改成 `body.player-open #seriesRail/#notesRail{top:62px;
  padding-top:64px}`，抽屉直接从频道条下沿开始，标题落在 126px 左右与精听条齐平。
  注意 E26 里带 `readers-*-open` 的 `top:114px` 特异度更高（4 个类），必须用带 `#id` 的
  选择器（3 类 + id）才压得住——这是本轮第二次踩「同类选择器被后写的 open 类规则反压」。

### 影集首页：题注与图版左边缘对齐（2026-11-23，E30）

症状：影集首页「继续收听」卡里，标题/副行/进度条比封面左边缘缩进约 55px，看起来像居中，
和原型 s4（图版满宽、题注贴着图版左边起排）不一致。

根因不是 padding：plate 的 `.continue` 只重置了 `display/flex-direction/gap/padding`，
**没重置 base `.continue{align-items:center}`**，于是 `flex-direction:column` 下两个子项
（.pod-art、.continue-main）都被横向居中，各自宽度不同 → 左边缘对不上。
修法：`html[data-theme="plate"] #homeContinue .continue{align-items:stretch}`，
并把 `.continue-main` 的左右 padding 改成 `20px 64px 22px 0`（右侧 64px 是给圆角播放键留位），
标题/副行 `text-align:left`。1440 / 1280 / 1120 三档实测 `art.x === title.x`。

同类坑：改写一个 flex 容器时，只要没显式重置 `align-items`，base 的居中就会漏下来。

### 各档播放条按主题重做（2026-11-23，F / F10）

底栏 `.dock` 以前只跟着令牌换色，九档看起来都是「同一个圆角卡片 + 换个强调色」。现在按各档
自己的语言重做（全部写在 `player.css` 末尾 F 段，`html[data-theme=...]` 覆盖）：

| 档 | 播放条形态 |
| --- | --- |
| midnight 午夜蓝 | 深蓝玻璃卡、青白细高光、圆形蓝色播放键、4px 冷光进度 |
| paper 纸张 | 通栏页脚、顶部一道墨线、直角、实心墨色方键、2px 墨色进度、衬线时间码 |
| prototype 原型 | 漂浮方卡、1px 实线描边 + 4px 环形留白、直角紫色方键、6px 实心进度、全大写等宽 |
| ledger 编辑部 | 通栏页脚、3px 双线压顶、圆形赭色键、3px 实心进度、衬线时间码 |
| apple 苹果播客 | 磨砂白 24px 圆卡、圆形紫键、胶囊进度 + 圆形拖点、无衬线标题 |
| spotify | 炭黑 16px 卡、荧光绿圆键、4px 绿进度 + 圆拖点、粗体无衬线标题 |
| news 报纸 | 通栏页脚、双线压顶、黑色方键、2px 墨色进度、衬线大字标题 |
| plate 影集 | 通栏页脚、细线压顶、空心圆键（悬停才填色）、3px 奶白进度、等宽大写副行 |
| console 播控台 | 通栏、琥珀方键、等宽时间码（E 段已定） |

印刷/放映四档（paper/news/ledger/plate）额外把 dock 从「漂浮的 1040px 卡片」改成通栏页脚
（`left:0;right:0;bottom:0;translate:none;width:100%`），迷你条同步贴底，这样才像版面页脚而不是
浮窗。媒体卡三档（midnight/apple/spotify）保留漂浮卡，prototype 保留方卡。

坑：`.dock` 基线是 `translate:-50% 0` 居中，改通栏时只写 `left:0` 不够，必须同时
`translate:none`，否则整条会往左偏半屏。

### 影集首页「最近更新」标题与列表之间的大空白（2026-11-23，G1）

症状：右栏「最近更新」标题贴顶，列表第一行却在 300px 之下，中间一大片空白。

根因：`.ledger-home`（plate）只写了列，**没写 `grid-template-rows`**，行全是隐式 auto；
而左栏 `#homeContinue` 是 `grid-row:2 / span 4`，它 600 多像素的身高按网格算法**平均摊给
它跨的四行**，于是「最近更新」标题所在那行被撑到两百多，标题和列表被撕开。

修法：给行定死 `auto 36px minmax(0,1fr) 36px auto`（报头 / 栏题 / 列表吃剩余 / 推荐栏题 /
推荐条），并让两个栏题 `align-self:stretch`、`#homeRecent` `align-self:start`。
现在列表第一行紧贴标题下沿（170px 处），空白挪到列表末尾与「推荐播客」之间——那是右栏比
左栏图版短的正常余量，不再是标题与列表之间的断裂。

同类坑：任何「跨多行的大图 + 旁边小列表」的网格，都必须显式声明 `grid-template-rows`，
否则跨行元素的高度会被平均分给各隐式行。

### 影集右栏再收口：列表与「推荐播客」之间的空隙（2026-11-23，G2）

G1 把空白从「标题与列表之间」挪到了「列表与推荐之间」——因为列表行是 `minmax(0,1fr)`，
把跨行图版多出来的高度全吃了。改成把剩余高度交给最后一行：

`grid-template-rows: auto 36px auto 36px minmax(0,1fr)`，并给 `#homeRecommended` 加
`align-self:start`。列表行回到 content 高度（实测 6 条 = 352px），列表底 522 → 推荐栏题 534，
只隔一条栏题；多出来的高度留在推荐条下方，读起来是「右栏到此结束」而不是中间裂口。

### 影集首页左基准统一：报头 / 封面 / 顶栏（2026-23，G3–G4）

症状：影集首页的「PERSONAL PODCAST LEDGER」报头比封面右缩一截，顶栏的折叠键 + 「首页」
也在更靠右的一条线上，整页左右两套基准。

两个来源：
1. `.ledger-mast` 自带 `padding:10px 20px`，而图版（`#homeContinue .pod-art`）贴着
   `.ledger-home` 左缘 → 报头文字比封面缩进 20px（高 DPI 下看起来 30px+）。
2. `.ledger-home` 是 `max-width:1180;margin:0 auto` 居中，而顶栏 crumb 在最左边
   （还叠了 topbar 自己的 34px 内边距）→ 宽窗或侧栏折叠时两者差上百像素。

修法：影集档把页面收成**单一左基准**——`.ledger-home{margin:0;max-width:none}`、
`.topbar{padding-left:0}`、`.crumb{padding-left:0}`、`.ledger-mast{padding:10px 0}`。
现在 1500（折叠）/1200（展开）两档实测 `toggle = mast = ledger-home = page = 32/268`。
「首页」两个字因为跟在折叠键右侧，自然再右移一个按钮宽（40px）——这是按钮占位，不是错位。

九档横向审计（报头文字 x / 首块内容 x）：midnight、paper、prototype、ledger、apple、
spotify 全部相等（268 = 268）；news 312 = 312（该档页面内边距本来就是 44）；console 报头在
26 起的带边框面板里、再内缩 22（有意的框内排版），右栏栏题比列表再缩 4px 也是该档既有规则。

### 内置色板砍到七档：删掉「午夜蓝 / 纸张」（2026-11-23，H）

两档默认配色（`midnight` 午夜蓝、`paper` 纸张）从主题体系里摘掉，不在选择器里出现、也不能被选。

改动四处：

1. `src/player-js/05-transport-transcript-nav.js` 的 `THEME_NAMES` 只剩 7 项
   （原型 / 编辑部 / 苹果播客 / Spotify / 报纸 / 影集 / 播控台）。设置页外观网格按它渲染，自动跟随。
2. `src/skeletons/base.html`：顶栏 `.theme-pop` 与 dock sheet 的色卡各删两张（9 → 7）。
   同时把 Spotify 从「浅色」组挪进「深色」组——它本来就是深底，之前归错组了。
   深色 = 影集 / Spotify / 播控台，浅色 = 原型 / 编辑部 / 苹果播客 / 报纸。
3. `13-theme.js`：`LIGHT_THEMES` 去掉 `paper`；`REMOVED_THEME_FALLBACK` 改成
   `midnight → spotify`、`paper → ledger`（原有 brass/forest/oxblood 也一起落到 spotify，
   它们以前指向已删的 midnight）；`lastDark` 初值从 `midnight` 换成 `spotify`。
4. 启动时把 `myt-theme-dark` / `myt-theme-light` 也按同一张迁移表洗一遍再写回——
   否则老 profile 里存的深色档是 midnight，切换键会把页面落到一个选择器里已不存在的档。

老存档路径：`myt-theme='midnight'` → `spotify`，`'paper'` → `ledger`，都写回 localStorage 后按现有
「存档不在色板里就兜底编辑部」的规则再判一次，实测 7 张色卡、无重复、无空缺。

**CSS 里的两档也一并清干净了**（`site/player.css`，共 33 处 `data-theme="midnight"` / `paper`）：

- 两套整档令牌块（L50 起 `[data-theme="midnight"]{...}`、L126 起 `[data-theme="paper"]{...}`，
  各 19 行变量）；
- 色卡两行 `.swatch[data-theme=...]`、侧栏 token 两行 `--shell-nav*`；
- F1「午夜蓝」整段 + F2「纸张」整段播放条规则（含 dock 阴影/圆键/墨线进度），
  以及 F9 迷你条的两行；
- F10 通栏页脚选择器组里 `paper` 的那一行（`news/ledger/plate` 继续共用同一条规则）。

删后 `grep midnight|data-theme="paper"` 在 site 下只命中 `wallpaper`（无关词）。
`tests/test_player.py` 的对比度列表同步去掉这两档。想回滚就得连配色一起写回来——
`git revert` 比手改更稳妥。

### 内置色板再砍一档：彻底删除「编辑部」ledger（2026-12-01）

`ledger` 在后来的六套壁纸改造里已经只剩桌面默认色的身份，但仍是手机专属主题包的排版底座。
这次按「彻底删除」处理：选择器、桌面 CSS、默认值、迁移表、手机底座一并换掉。

- `src/skeletons/base.html`：顶栏 `.theme-pop` 与设置「浅色」两组各删一张 7 → 6；
  内置档变为原型 / 苹果播客 / Spotify / 报纸 / 影集 / 播控台。
- `src/player-js/05-transport-transcript-nav.js`：`THEME_NAMES` 去掉 `ledger`。
- `13-theme.js`：`packScopeMatches('rail')`、`packScopeLabel`、`SKELETON_OF` 去掉 ledger；
  `LIGHT_THEMES` 去掉 ledger；`lastLight` / `lastBuiltin` 初值与兜底改 `news`；
  `REMOVED_THEME_FALLBACK` 增加 `ledger → news`，`celadon/mist/paper` 也改落 `news`；
  手机专属包底座从 `ledger` 改 `prototype`（仍走 rail 骨架，页头 + 列表 + 网格三段）。
- `site/player.html` 首帧预热：FALLBACK 同步，首次启动默认从 ledger 改 `news`，
  迁移标记从 `myt-ui-ledger` 改为 `myt-ui-news`；老存档 `myt-theme='ledger'` 由迁移表落到报纸。
- `site/player.css`：删除整档令牌块、色卡行、侧栏 token、衬线覆盖、侧栏/顶栏与播放条专属规则，
  以及 F10 通栏组里 ledger 的那一行。`ledger-*` 只作为 DOM 类名保留，不再对应主题。
- 生成物按顺序重建：`build_player_js.py` → `build_skeletons.py` → `build_theme_packs.py`；
  `tests/test_custom_themes.py`、`tests/test_player.py` 已同步断言删除结果。

### 光学居中：图标与字形（2026-11-23，H·图标）

症状由用户在壳内发现：首页报头的提交键（`→` 圆形按钮）里，箭头偏上约 4px；延伸排查到全站其它「单符号」控件。

**根因不是 flex/place-items 没居中，而是字形墨迹中心与行盒中心不重合。**
单个符号的 ink 坐在基线上方，行盒却按 ascent/descent 对称分配；`align-items:center`
把行盒居中后，图案仍然看起来偏高。各档还各自换 serif/mono/sans，偏移量随字体漂移。

修法：把装饰性符号换成**内联 SVG**，图案外框就是盒子，两条轴线天然落中心，也不再受字体影响。

- `src/skeletons/base.html`：`→`（`#heroSearchBtn`）→ 16×16 箭头 SVG；7 处 `<span>⌕</span>`
  （顶栏 `.search-global`、首页 `.ledger-search`、4 个 `.search-box`、移动底栏）→ 放大镜 SVG。
  `.ficon`（空态大图标）与「名称 A→Z」这类正文里的箭头保持字符。
- `site/player.css` 新增 H 段：`.ledger-search/.search-global/.search-box/.mobile-bottom` 的 span
  统一 `display:flex` + `line-height:0`，svg 14×14 `stroke:currentColor`（颜色仍由各档 `color` 决定）；
  `.ledger-search button` 改 `display:grid;place-items:center;padding:0`。
- `.search-box button`（「搜索」两字键）原来是 block + `padding:8px 12px`，行盒贴顶 → 文字低 3.3px；
  改 inline-flex 居中 + 33px 固定盒高 + `line-height:1`。
- `.home-onboard .onb-step b`（三步引导的 22px 圆形序号）加 `line-height:1`，数字从偏上 2.7px 回到 −0.3px。

**复核结论（逐项实测，坐标取像素墨迹框中心 vs 盒中心）**

| 控件 | 修前 | 修后 |
| --- | --- | --- |
| 报头 `→`（spotify/ledger/apple/prototype） | 偏上 3.8px | 0.0 |
| 顶栏/各搜索框放大镜 | 偏下 1.7–2.7px | 0.0 |
| `搜索` 键 | 偏下 3.3px | 0.0（横向 0.7 是汉字墨迹本身重心） |
| 三步计划序号 | 偏上 2.3–3.0px | −0.3 |

**扫描范围**：7 档 × 15 个页面（首页、播客库、收听模式、设置、搜索，外加本地文件/下载/发现/收件箱/队列/历史/统计/收藏/书签/笔记），
共 269 个「单符号」控件逐个量行盒中心与盒中心之差；后十页 70 个组合 0 命中，
只有七档搜索页的 .tabs button 统一偏上 6px（下划线留位，属 tab 语言）。
左右内边距另扫 7 档 × 4 页：除报纸档推荐栏「封面左出血 + 右 14px」与其统计卡「数字齐栏线」两处版式，无系统性不对称。

**判为「不是 bug」的三处**（未改）：

- `.tabs button`（搜索页 全部/单集/…）：文字比盒中心高 5–9px，因为盒子含 `padding-bottom:10px`
  给下划线留位，标签贴着下划线是正常 tab 语言。
- `#settingsTopBtn`（播控台）：图标墨迹重心左偏 5px，是「推子」图形本身右重左轻，盒子已居中。
- 封面占位字母（`.pod-art span`）、报纸档「订阅」小键：像素测出的偏移来自 `text-shadow` 与相邻
  边框混进墨迹框，用行盒复核分别为 0 / −0.2px，实际居中。

### 壳内三条实测缺陷的修复（2026-11-23，I）

用户在壳里报的三条，都已修，并按七档横向核过一遍。

**1「＋ 添加 RSS」悬停文字消失（播控台）**

根因是同一状态写了两遍：§E2 的 `html[data-theme="console"] .sidebar-add:hover` 给
`background:var(--accent);color:var(--accentText)`，§E5 那条又写 `color:var(--accent);border-color`。
后者按源序覆盖颜色、却没重置底色 → 金字压金底，按钮 hover 时成一块纯金空块。删掉后一条的 `color`，
悬停配色只留一处（金底 + 深字），实测 8.32:1。

横向：七档 × `.sidebar-add / .mini-btn / .round-play / .btn.primary / 搜索键 / 抽屉钮`，常态与
`:hover` 各取一次计算色，按「逐层合成后的实际底色」算对比度，全部 ≥ 5.0，没有第二处同型 bug。
两个测量坑：切换 `data-theme` 后必须同 tick 触发一次 reflow 再读样式，否则读到上一档的值；
`.btn` 有 background/color 过渡，不先注入 `transition:none` 会读成过渡中间色（影集档一度误报 1.05）。
悬停态势用 `CSS.forcePseudoState(nodeId, ['hover'])` 强制。

**2 继续收听卡的播放键压住进度条（播控台）**

两处叠加：① `.continue-main` 继承基础档 `.continue{align-items:center}`，图注栏在行里垂直居中、
高度等于内容高，`.progress{margin-top:auto}` 没有自由空间可推，进度条漂在卡片中部；② 播放键是
`position:absolute;right:20px;bottom:20px`，而进度条横贯图注栏直到右缘，标题一旦两行，两者就叠上。

修法：图注栏加 `align-self:stretch`（撑满行高，内容顶对齐、进度条靠 `margin-top:auto` 钉到底线）；
底线那条规则加 `margin-right:52px`，让进度条在播放键左侧 12px 收尾。实测进度条底边与播放键底边同线
（562 = 562），横向 gap 12px，矩形相交面积 0。

横向：七档同构卡片量矩形相交——原型/编辑部/苹果播客/Spotify 天然 gap 26px；报纸档
`.round-play{display:none}`；影集档原来进度条从圆键底下穿过 4px，补 `#homeContinue .progress{margin-right:14px}`
后 gap 10px、无相交。

**3 下载完成后「下载管理」要手动刷新才出现新条目**

三个原因叠在一起：① 该页正文由内置插件 `downloads/main.js` 的 `page:downloads.render` 画，
`renderV2Page` 命中即让宿主 `renderDownloads` 早退，而插件只画「已完成」条目、不画「下载中」行；
② 页面只在路由命中时渲染一次，进页用的是 `app.offline` 的旧快照；③ 壳推的 `myt://offline` 是唯一的
实时更新触发源，窗口失焦/监听未挂/限流时一丢就永远差一条。

修法都在宿主侧，不依赖插件版本：

- `07-routes-pages.js`：进 `downloads` 页先 `refreshOffline()` 再渲染，页面永远按磁盘实际内容开；
- `05`：新增 `startDownloadsTicker()`，下载期间 800ms 一轮 `refreshOffline()`，队列清空后自停；
- `04` 的 `v2DownloadsKit` 追加 `refresh()` / `active()`；内置插件 `downloads/main.js` 的页面贡献点改成
  「先 `refresh()` 让宿主画全（含下载中行），再补视频徽标」，不再自己画一份。

内置插件装在 `C:\ProgramData\MyTranscript\plugins\downloads`（11/20 旧版），仓库改动不会自动进壳；
宿主那两条对旧插件同样生效，「视频徽标在宿主重绘后不掉」需要重新导入内置插件。

**横向复查（七档 × 十五页，1440 / 1024 / 760 三个宽度）**

- 横向溢出：三个宽度下都没有元素越出视口（排除 topbar/dock/sidebar/mini 这些自有贴边层的元素）；
  窗宽压到 632 时设置页的分区按钮会越界 ~40px，但壳的 `minWidth` 是 720，实际到不了。
- 左右内边距对称：各档页面壳 `padding-left == padding-right`（console 26/26、news 44/44、其余 32/32）；
  只有报纸档两处**故意**不对称——推荐栏封面左出血右 14px、统计/历史卡的「数字齐栏线」左 0 右 12。
- 标题左缘 vs 首个内容块左缘：除播控台「框内再看缩 21px」的既有框式排版，余者相等。
- 栅格行内间距：首页/播客库/发现/统计四页，同一行相邻卡片的 gap 极差全部 ≤ 6px。
- 竖向留白：只有统计页「最近 7 天」下面空出 260–274px，那是空数据柱状图塌成 0 高造成的，
  七档一致，不是版式 bug。
- 悬停配色：见上面第 1 条，七档全部 ≥ 5.0:1，没有第二处「改 color 不改 background」。

### 自定义主题包与结构档互斥（2026-11-24，J）

壳里出现整片空白：`.sidebar` 量出来 1166×852、`.page` 从 y=958 起（被挤到视口外）。

根因不是主题 CSS，而是 **自定义主题包「液态玻璃」和播控台结构档同时生效**。包是 37KB 的整包重排
（侧栏变浮岛、顶栏变药丸、首页变玻璃便当），规则按老骨架写的；播控台把 `.sidebar` 改成 62px
横条后，包里的尺寸/定位规则把这条横条拉成整窗浮岛，正文顺延到视口之外。`enabled` 存在
localStorage 里，开机时先落 `myt-theme`（console）、再注入包，所以一启动就是空白。

修法：`13-theme.js` 里新增 `STRUCTURAL_THEMES = new Set(['news','plate','console'])`，
`applyCustomTheme` 在结构档下把 `enabled` 视为 false（与既有的 `__MYT_SKIP_CUSTOM_THEME` 同一条
短路），不注入样式、不加 `body.custom-theme-on`；**不改存储里的 enabled**，切回 prototype / ledger
等非结构档包会自己回来。设置页「自定义主题」状态行会显示「已启用 · 当前内置主题是结构档，整包重排暂停」。

排查手段（以后壳内问题都用这条）：WebView2 支持 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9223`，
用它启动 `mytranscript-desktop.exe`，然后 `http://127.0.0.1:9223/json` 拿 `webSocketDebuggerUrl`，
直接 `Runtime.evaluate` / `Page.captureScreenshot` 量壳内真实 DOM——比对着浏览器猜准得多。
验完记得重启一次**不带**这个环境变量，别把调试口留给日常使用。

### 自定义主题改成「每档一份」（2026-11-24，K）

上一节那个「暂停」只是止血。真正的问题是自定义主题的 schema 只有一份全局 CSS + 一个 `activeId`，
它和「九档内置主题」这个维度根本没关系，所以任何一档都会被同一份包压住。改成按档存以后，
每档各用各的：播控台可以用自己的玻璃版，编辑部继续用原来那套，互不影响。

数据（`myt-theme-custom`，仍是同一个键）：

- `presets[]`：每张卡多一个 `scope` —— `rail`（竖栏四档：原型 / 编辑部 / 苹果播客 / Spotify）、
  某档 id（`console` / `plate` / `news`），或 `all`。老卡片一律按 `rail` 兜底，因为它们的 CSS
  都是照竖栏骨架写的；随包七套也是 `rail`。
- `activeByTheme: { 主题id: 卡片id }`：某一档当前用哪张卡。老数据的 `enabled + activeId`
  读入时自动补进竖栏四档，结构档留空（所以播控台不会再被玻璃包压坏）。
- `perTheme: { 主题id: {css, html} }`：编辑器里直接写、还没存成卡的那份稿子，也只属于那一档。

行为上的变化：

- `themeStyle(cfg, theme)` 是唯一的取值入口：先看本档的卡，再看本档草稿，都没有就是空——
  **绝不会借别的档的样式**。
- `setTheme` 切档后重新取一次（`applyCustomTheme()` + 重绘卡片 + 重排弹层包色块），不再像以前
  那样「点内置色板就把自定义主题全局停用」。
- `applyCustomThemePreset` 只应用 `scope` 匹配当前档的卡，不匹配就提示「只用于播控台，切到那一档再用」。
- 设置页主题卡多了角标（`.custom-card-scope`），不是本档的卡压暗（`.custom-card-other`）；
  弹层里只列本档的包。
- 「保存并应用」写的是**当前这一档**的草稿；「停用」也只停当前这一档，其它档的包不受牵连。
- 测试：`tests/test_custom_themes.py` 新增 scope 判定 / 按档取值 / 老数据迁移的纯函数用例，
  并把原来的「切档必须全局停用自定义主题」改成「切档后按新档重取」。

### 播控台专属包：试过又撤掉，以及两个必须记住的坑（2026-11-24，L）

给播控台写过一套 `themes/glass-console.{css,json}`（scope `console`，9KB 纯材质版：深空背底 +
两片漂移光斑、频道条磨砂、首页三区玻璃便当、琥珀勾边走带）。壳内实测后**按用户要求整包回退**：
`themes/glass-console.*` 已删，`scripts/build_theme_packs.py` 的 `ORDER` 里也没有它，
随包清单回到 13 套（`liquid-glass / glass2 / minimal-maxi / mono-tech / neubrutalism /
riso-print / surveillance / cyber / dopamine / frutiger-aero / naive-craft / soft-touch / y3k`），
全部 `rail`。撤包后壳里 `ctStyle` 为空、播控台回到内置样式，实测正常（`_shell-after-revert.png`）。

**坑 1：这个 WebView2 里，流内面板挂 `backdrop-filter` 会让面板连同文字一起不绘制。**
玻璃包第一版给 `.ledger-mast / #homeContinue / #homeRecent / #homeRecommended` 加了
`backdrop-filter: blur(16px)`，结果整条报头和区块里所有文字全消失（`getComputedStyle` 一切正常：
`opacity:1`、`visibility:visible`、`color:#edf2fb`，`Page.captureScreenshot` 里就是一片黑）。
二分到那一条规则，删掉即恢复。判断办法：先 `ctStyle.textContent=''` 看基线，再逐条 `deleteRule`
二分；只留 `backdrop-filter` 一条也会复现。**以后做玻璃效果一律「多层半透明渐变 + 1px 内高光」，
不要在这台机器的壳里用 backdrop-filter。** 同理，`--app` 那层实心底色会盖掉 `body` 上的光斑，
要出光斑得把 `#app` 的 background 让成 transparent。

**坑 2：随包清单里删掉的包，用户机器上会留一张幽灵卡。**
`seedDefaultThemePacks` 原来只补不删，撤掉 `glass-console` 后壳里仍留着一个 9KB 的
`ct-pack-glass-console`，`activeByTheme.console` 还指着它。现在在同一函数里加了收尾：
清单里不存在的**随包**卡撤掉，指向它们的 `activeByTheme` 指针一并清空（用户自己做的卡不动），
同时把随包卡按清单顺序重排（后加的包不再排在老卡后面）。实测壳里 `presets` 13 套、
`hasGlass:false`、`ctStyle` 长度 0。

**其他顺带改动**

- `scripts/build_theme_packs.py`：CSS 以同名 `.css` 文件为准（json 里那份内嵌副本会自动同步写回），
  这样改 `.css` 不会因为忘了同步 json 而生成旧样式。
- 弹层（`#themePop`）改成**列出全部随包**，非本档的包压暗（`.sw-pack.sw-other`）；
  设置页卡片仍带档位角标、非本档压暗。这是「为什么图片里主题那么少」的直接修复——
  以前弹层按当前档过滤，播控台/报纸/影集三档下所有 rail 包都被滤没了。
- 回退不是把功能删掉：按档存包（K 节）、档位角标（H 节）、弹层压暗（I 节）都还在，
  只是播控台目前没有自己的包，需要时再照上面的「坑 1」重做一套。

### 「随时能自由换」：跨骨架套包降级成强调色（2026-11-24，M）

用户要「随时可以自由换」，所以不再按 scope 拦人：**任何一档都能套任何一张卡**。
拦是必须的（整包重排照竖栏骨架写死，压到播控台会把 62px 横条拉成整窗浮岛），
所以改成「自动降级」：

- 骨架同一族（原型 / 编辑部 / 苹果播客 / Spotify 之间，或包本来就标了本档、`all`）→ 整包上用。
- 骨架不同族 → 只取**强调色那一层**：从包的根规则里筛 `--accent / --accent2 / --accentText /
  --glow* / --track / --hover / --tick / --edge* / --wordactive / --scroll`，其余（重排规则、
  `body` 背景、`--bg / --ink / --muted / --panel / --shell-*` 这些底色与文字令牌）全部丢掉。

为什么连底色都不取：先试过「只丢重排、保留整套配色」，影集档套亮色包（dopamine）时
导航文字白字压浅底、几乎看不见（包的 `--shell-nav` 换了底色，`--shell-navin` 却没跟着变）。
只换强调色则永远不会糊——底色和文字色始终是当前内置档自己的。

界面上的配套：

- 设置页主题卡的角标：同骨架写「竖栏档」，跨骨架写「仅配色」（`.custom-card-scope.only-tokens`），
  不再压暗整张卡，也不再拦点击。
- 弹层里的包全部可点，工具提示写「本档只取配色」；`#themePop .sw-pack.sw-other` 那两条压暗规则删了。
- 状态行会写成「已启用 · 液态玻璃 · 仅配色」，点卡时的提示也直说是套用配色。
- 降级时**不注入包里的自定义 HTML**（那段也是照别的骨架写的）。

实测（壳内，1180×880，2026-11-24）：播控台套液态玻璃 = 频道条仍是 1180×62、正文页顶 106、
`ctStyle` 307–1891 字且不含 `.sidebar` 规则，琥珀变青；报纸套复古印刷 = 报纸版式不动、红色强调；
影集套多巴胺 = 版式不动、粉紫强调、文字清晰。截图 `_free-console2.png` / `_free-news.png` /
`_free-plate2.png`。

测试：`tests/test_custom_themes.py` 新增 `tokensOnlyCss` 的用例（强调色保留、`--bg`/`--ink`/
`.sidebar`/`body` 背景必须丢掉、降级不注入 HTML、同骨架 `mode==='full'`）。

### 几何不再硬套：包按「材质 / 几何」拆开，几何跟着骨架走（2026-11-24，N）

用户要「写包让几何不写死」。落地方式是**在装载时按骨架拆包**，而不是逼 13 套包各写三份：

- `setTheme` 现在把骨架种类写到 `html[data-skel]`：`rail`（原型 / 编辑部 / 苹果播客 / Spotify）、
  `strip`（播控台）、`print`（报纸）、`grid`（影集）。
- `themeStyle` 取包时分两档：**同一骨架族** → 整包原样注入（`mode:'full'`）；
  **不同骨架族** → `materialOnlyCss(css)`，把规则按声明拆开：颜色、边框、圆角、阴影、字排、
  过渡、滤镜留下；`width/height/position/top/left/right/bottom/min-max/flex/grid-template/
  transform/display/float/order` 这类几何声明逐条剔掉（`mode:'material'`）。
  同一条规则里既有材质又有几何时只留材质（`.sidebar{width:262px;background:…}` →
  `.sidebar{background:…}`），所以「整套材质」在哪个骨架上都吃得到，只有重排不跟着走。
- 补一层对比度兜底：包换了侧栏底色（定义了 `--shell-nav` / `--shell-nav2`）时，附一条
  `html[data-theme]{--shell-navin:var(--ink);--shell-navmuted:var(--muted);--shell-navline:var(--line)}`。
  影集档套多巴胺那次的「浅字压浅底」「导航字几乎看不见」就是这么修掉的（侧栏文字改跟包的 ink 走）。
- 界面文案跟着改：卡角标从「仅配色」改成「材质版」，tooltip「本档只上材质，不含重排」，
  状态行「已启用 · 某某 · 材质版」。仍然没有任何一档会被拦。

实测（壳内 1180×880，2026-11-24）：播控台套液态玻璃 → `ctStyle` 30,855 字、频道条仍
1180×62、正文页顶 106；影集套多巴胺 → 侧栏变粉紫浮岛且文字清晰、正文页顶 80；报纸套复古印刷 →
奶油纸 + 红蓝强调、版式不动；编辑部套赛博 → 整包重排照旧（侧栏 222×852）。
截图 `_mat-console.png` / `_mat-plate.png` / `_mat-news.png` / `_mat-ledger.png`。

已知边界：材质版只是「颜色 + 材质」，重排（浮岛侧栏、玻璃便当栅格）不会跟着换骨架——
想在结构档也拿到那套重排，只能为那一档单独设计几何（见 M 节末尾的三条路）。

> M、N 记录的是被用户否掉的两条折中路线（只取强调色 / 只上材质），**现行实现见 O 节 packskin**。

### 整套切换：让内置档的版面规则整体让位（packskin，2026-11-24，O）

用户第三次明确：**不要材质版，要点击后完全切换**。做了三组壳内实验后，唯一真正可行的做法
不是提权、不是复位基线，而是**让内置档的版面规则一条都不命中**：

1. 先证伪两条错路。① 只 reload 无效：把液态玻璃整套写进 `plate` 的 `perTheme` 再整页刷新，
   `.sidebar` 仍是 1166×852、`.page` 顶到 958（冲突在 CSS 规则本身，不随运行时状态变）。
   ② 选择器提权 + 骨架基线复位不够：`.app{display:flex}`、`.nav`、`.continue` 这些**内在**
   布局规则还在，结果是导航被压成横排、继续收听卡片重叠（`_fullswitch-console.png`）。
2. 正解：内置档的版面规则全部挂在 `html[data-theme="console"]` 这类选择器上，把 `data-theme`
   换成一个**不存在的值** `packskin`，它们就整体失效，只剩基础骨架 + 包自己的 CSS，包原样生效。
   壳内先手工验证（`data-theme='packprobe'` + 液态玻璃全量 = 浮岛侧栏 262×852 @ (14,14)、
   `.page` 从 322px 起、导航竖排，见 `_probe-console.png`），再落成机制。

实现（都在 `src/player-js/13-theme.js`）：

- `themeId()` = `dataset.themeId || dataset.theme`，**主题读取得走它**（本轮 `13-theme.js` 内 14 处
  已统一；`08-study-ai.js` 的 `current` 同步改）。`setTheme` 里写 `dataset.theme` 并删 `dataset.themeId`。
- `themeStyle()` 跨骨架不再剪裁，直接返回 `{css: pack.css, html: pack.html, mode:'skin'}`。
- `applyCustomTheme()`：`live && mode==='skin'` 时 `dataset.themeId = 真实档`、`dataset.theme='packskin'`；
  退出（停用 / 换档 / 换卡）时 `dataset.theme = dataset.themeId` 再删 `themeId`。
- 文案：卡角标跨骨架写「整套」（`.custom-card-scope.only-skin`，原 `only-tokens` 已改名），
  tooltip「本档整套切换（用包的骨架）」，状态行「已启用 · 名称 · 整套」。
- `materialOnlyCss` / `GEOMETRY_DECL` / `tokensOnlyCss` 全部删除；`packFitsTheme` 只用来定角标。

壳内实测（1180×880，走真实入口，非手工注入）：播控台点 `#themePop` 里的液态玻璃 →
`data-theme=packskin`/`data-theme-id=console`、`ctStyle` 37,502 字、侧栏 262×852 @ x=14、正文 x=302；
影集配赛博 → 侧栏 222×852、正文 268；报纸配监控 → 侧栏 236、扫描线 + REC 全套生效；
在弹层点内置「播控台」色球 → `themeId=console` 且包立刻整套上来；设置页点「停用」→
`data-theme` 回到 `plate`、`themeId` 清空、`ctStyle` 归零。截图 `_full-console.png` /
`_full-plate.png` / `_live-switch-console.png` / `_full-news.png`。

两个必须记住的坑：

- **`perTheme` 旧草稿会抢在随包卡前面**：`perTheme[档]` 里有内容且该档没选卡时，状态行是
  「已启用 · 本档草稿」，注入的是那份全量 CSS。把别的档的包 CSS 粘进 `perTheme` 就会复现
  整套错骨架的崩版，而且「停用」也回不到内置档。调试时先把 `perTheme` 清干净。
- **`data-theme` 变 `packskin` 后，任何按 `data-theme` 分支的代码都会读到假值**：除了上面两处，
  `site/player/*` 之外的内置插件（`C:\ProgramData\MyTranscript\plugins\*`）还没排查；新增代码一律用
  `themeId()`，别再读 `dataset.theme`。

已知边界：`packskin` 下基础 `:root` 令牌兜底色来自基础骨架（偏亮）。包若没定义全量令牌，
零星元素可能略不协调；要更稳就让包把 `--bg/--ink/--muted/--line/--panel` 都写全。

> O 节的 `packskin` + `data-theme-id` 是过渡形态（还是「内置档 + 覆盖层」两层账），
> **现行实现见 Q 节：主题只剩一个 id，点谁就是谁**。

### 主题模型收成一层：点一个就是换整套（2026-11-24，Q）

> **现行模型已单独成文：[themes.md](themes.md)。** 这一节保留的是「为什么这么定」的来路，
> 读现状请先看 themes.md；这里的句子如果和 themes.md 冲突，以 themes.md 为准。

用户的原话是「我想要自由切换，每次点击切换立即换到另一套主题的全部样式」，并且明确
不要「让位」这类提示。上一版（O）虽然做到了整套切换，但状态还是三份账：当前内置档、
每档配的那张卡（`activeByTheme`）、当前卡。于是切档会「自动戴上某张卡」，删卡/停用又会
把卡 CSS 变成草稿——看起来就是「点了但没换全」「有时换不了」。

现在只留**一份账**：

- `localStorage.myt-theme` 存当前主题 id：内置档（`ledger`）或一张卡（`ct-pack-<slug>`）。
  `html[data-theme]` 直接写这个 id，不再有 `data-theme-id` / `packskin` 这层中转。
- 因为内置档的版面规则全挂在 `html[data-theme="某一档"]` 上，写卡 id 时它们一条都不命中，
  页面上只剩基础骨架 + 这张卡自己的完整设计——「点一下换到另一套的全部样式」就是这么来的。
- `setTheme(id)` 是**唯一入口**，内置色球和包色块都调它；`themeStyle(cfg, theme)` 只判断
  「这个 id 本身是不是一张卡」：是 → `mode:'pack'`，整份 CSS/HTML 原样注入；不是 → 内置档，
  可选叠 `perTheme[档]` 的手写稿（`mode:'draft'`）。
- `activeByTheme` 已整段删除（不是置空）：读入时直接丢掉这个字段，写回时配置里不再出现；
  种卡也不再「第一次顺手把竖栏四档指向第一套」。`packFitsTheme` 删除，`scope` 只用来标这张卡自带哪种骨架。
- 文案：状态行「已切换到「X」」、toast「已切换到「X」。」、卡角标只写骨架（竖栏 / 横条 /
  报纸 / 栅格），弹层 tooltip「整套主题 · 竖栏骨架」——不再有「本档整套切换」「让位」。
- 「停用」在卡上是**回最近用过的内置档**（`myt-theme-base` 记着，`data-theme-base` 同步）；
  在内置档上手写稿仍是「删掉这档草稿、回内置样子」。
- 「存为自定义主题」「导入」：存完直接切到新卡（`setTheme(newId)`），scope 沿用当前卡的
  骨架或当前内置档的骨架。

壳内实测（1180×880，走真实入口）：播控台 → 点「技术单色」= `data-theme=ct-pack-mono-tech`、
`ctStyle` 13 566 字、侧栏 236、mono 硬边全套；影集 → 点「液态玻璃」= `data-theme=ct-pack-liquid-glass`、
侧栏浮岛 262×852、正文 302、玻璃便当整套；点「影集」色球回到内置影集（`ctStyle` 归零、
`skel=grid`）；设置页点「停用」= 回 `plate`、`ctStyle` 归零、状态「当前是内置主题」；
整页 reload 后仍停在卡上且样式在（`themeBase=plate`）。截图 `_unified-pack-console.png` /
`_unified-glass-plate.png` / `_unified-appearance.png` / `_unified-disable-plate.png`。

两个必须记住的坑：

- **启动顺序**：模块顶层那个 `setTheme(savedTheme, false)` 跑在 `readJSON` 注册之前，
  `readCustomTheme()` 会读到空配置。所以 `setTheme` 里加了 `rawPackById()`：id 是包卡时直接从
  `localStorage.myt-theme-custom` 捞。否则上次停在卡上会被当成内置档，`lastBuiltin` 也被写坏。
- **删掉正在用的卡**：`removeCustomThemePreset` 里若 `themeId()` 正是它，先 `setTheme(lastBuiltin)`
  再渲染；不这么做页面会停在一张已经不存在的卡上（全空白）。

测试：`tests/test_custom_themes.py` 的 4 / 4.5 段改成新语义（当前是卡 → `mode:'pack'`、原样注入、
`skeleton` 跟着卡；内置档不再借卡的样式；配置里已没有 `activeByTheme` 字段）。

卡上还暴露过两处「包自己缺几何」的缺陷（用户截图：「左上角图标扁扁的 / 推荐播客文字和按钮贴边」）：

- **Logo 被压扁**：`.brand` 是 `flex; nowrap`，`.brand-mark` 却没锁 flex 尺寸。极简放大把品牌名
  拉到 `15px/0.22em`，行宽超了，38px 的方标被 `flex-shrink` 压成 24×38（看着像拉扁的胶囊）。
  修法在底座：`player.css` 的 `.brand-mark` 加 `flex:0 0 auto`（任何主题都压不扁），主题侧再把
  `.brand-name` 收到 `14px/0.14em`，实测 38×38、`.brand` 无溢出。
- **卡片贴边**：底座 `.ledger-home .pod-card{padding:0}` 是给「无框、封面出血」的设计用的；包给卡片
  加了 1px 描边后，`pod-card-main` 内距还是 0，标题/描述/胶囊按钮就直接贴到边线上；同时 `.page`
  左右 padding 本来就是 0，侧沟是各内置档自己给的（plate 用 `margin:0 20px`），包不写就齐边。
  修法在包：`html[data-theme] .ledger-home{padding:0 30px}`、`.ledger-mast{padding:40px 0 44px}`、
  `.ledger-section{margin:26px 0 10px}`、`.pod-card{padding:0 0 14px;overflow:hidden}`、
  `.pod-card-main>:not(.pod-art){margin:0 16px}`、`.pod-actions{margin:12px 16px 0}`，
  并让 `pod-card-main{flex:1 1 auto}` 把四张卡的「订阅」按钮对齐到同一基线（实测 736/736/736/736）。
- **结论**：卡要能被当成完整主题，除了配色/骨架，还得自带**页边距与卡片内衬**这三类几何——
  否则底座那套「内置档专用」的零内距会原样露出来。新写包时照这条自查。
- 截图：`_mm-fixed-top.png`（方标 + 侧沟）、`_mm-fixed-rec.png`（四卡内衬、按钮同基线）。

七套包一次性自查（1180×880，量 `pod-card` 内距 / 首个文字元素到卡左边 / 按钮到右、下边 / 四卡按钮底边）：

| 包 | 自查前 | 自查后 |
| --- | --- | --- |
| liquid-glass | 卡内距 12、文字 13、按钮 13，四按钮同底边 | 本来就没问题 |
| glass2 | 内距 0、文字 1、按钮 1 | 内衬 18（文字 19、按钮 19/15） |
| mono-tech | 内距 0、文字 1、按钮 1，且第四张卡按钮低 26px | 内衬 14（15/15/15）、四按钮 1816 对齐 |
| neubrutalism | 内距 0、文字 3、按钮 3 | 内衬 16（19/19/17） |
| riso-print | 内距 0、文字 2、按钮 2 | 内衬 14（16/16/16） |
| surveillance | 内距 0、文字 1、按钮 1 | 内衬 14（15/15/15） |
| minimal-maxi | 内距 0、文字 1、按钮 1 | 页沟 30 + 内衬 16（17/17） |

五套包统一补同一段几何（各按自己的边框粗细选 14–18）：`pod-card{padding:0 0 14px;overflow:hidden}`、
`pod-card-main{flex:1 1 auto}`、`pod-card-main>:not(.pod-art){margin:0 Npx}`、`pod-actions{margin:12px Npx 0}`。
图标比例七套都正常（38–40 的方标，含 `flex:0 0 auto` 后不再被压）；`page` 左右 padding 仍是 0，
但这五个包都有 `mast`/`card` 描边贴着同一基线，视觉上自成边距，不另加页沟。

插件目录与单 id 模型（`C:\ProgramData\MyTranscript\plugins`,2026-11-24 排查）：**没有一个插件读 `data-theme`**。
`data-theme` 只被 `settings/main.js` 写在自己渲染的内置色板按钮上（当 id 用，不是读当前主题），
点它仍走 `setTheme(内置档 id)`：实测点「影集」→ `theme=plate`、`ctStyle` 归零、`aria-checked` 落在 plate、
状态行「当前是内置主题」。插件页面自己的样式全部用宿主变量（`--panel/--panel2/--line/--ink/--muted/
--bright/--accent/--sans/--mono`，且带浅色兜底），`--card` 由 `:root` 的 `--card:var(--panel)` 派生，
所以随包主题切过去时插件面板自动换色：监控美学（深）下 `--panel=#101513`、`--ink=#d5ddd8`；
复古印刷（浅）下 `--panel=#f8f1e1`、`--ink=#17150f`，字幕中心页两种配色都正常（`_plugin-surveillance.png`、
`_plugin-riso.png`）。`#themeGrid` 由插件按 `THEME_NAMES` 重渲染（只七档内置），包卡在另一个网格里，
互不覆盖——单 id 模型下这层重复渲染不用改。

因此给 `ctx.settings` 补了主题查询，插件不必再猜 `data-theme`：`themeId()` / `themeBase()` /
`themeIsLight()` / `themeSkeleton()` / `themePacks()`（清单带 `{id,name,skeleton,light,active}`）。
前四个直接读 `data-theme`、`data-theme-base`、`data-scheme`、`data-skel` 这四个数据集，
`themePacks()` 从 `myt-theme-custom` 的卡算骨架与深浅。测试两条：静态断言导出与 kit 挂载，
外加一条 node 单测（伪造 `document.documentElement.dataset`，覆盖浅卡/深档/空值三态与清单的 active）。
插件侧文档见 [plugins.md](plugins.md) 的「主题查询」小节；口径是「插件只问 API，不比字面值」。

### 随包主题精简到 7 套（2026-11-24，P）

用户要「删掉这些主题」，先删了设置页那五张亮色卡：`dopamine`（多巴胺糖果）、
`frutiger-aero`、`naive-craft`（丑萌手作）、`soft-touch`（轻量动态拟物）、`y3k`（Y3K 复古未来），
随后又删一套 `cyber`（赛博渐变）。做法是删 `themes/<slug>.{css,json}` 并从
`scripts/build_theme_packs.py` 的 ORDER 移除，重新生成 `site/themes-defaults.js`
（7 套：`liquid-glass, glass2, minimal-maxi, mono-tech, neubrutalism, riso-print, surveillance`），
`tests/test_custom_themes.py` 的期望清单同步收窄。

老用户的卡片不用手工清：`seedDefaultThemePacks` 会把「清单里已不存在的随包卡」连同它的陈旧字段一起撤掉，
所以壳里刷新后 `presets` 自然变 7 张。
被删的文件都在 git 历史里（提交 `9d406f71`）随时可以 `git show` 取回，不是永久删除。

同一天再删一套「赛博渐变」（`cyber`），剩 7 套。这次删包暴露了一个**必须修的真 bug**：

- 症状：删掉正在用的包之后，页面变成导航横排、报头被卡片压住（壳内 `_after-cyber-del.png`）。
- 根因：老版本「套卡」时会把包的 CSS 抄一份进 `perTheme[档]`；包一消失、或用户点「停用」，
  这份副本就以「本档草稿」的身份顶上来。草稿走的是 `mode:'full'`（`data-theme` 还是内置档、
  不会切到 `packskin`），跨骨架于是直接崩。`bindCustomThemeEditor` 里「应用」也做同样的事：
  编辑器里那串就是卡的副本，一拼写就落成草稿。
- 修法（`13-theme.js`）：① `applyCustomThemePreset` 不再写 `perTheme`；② 「应用 / 停用」时
  若当前正在用某张卡，`delete perTheme[theme]`（卡本身才是真源）；③ `seedDefaultThemePacks`
  加两道清理：与当前任一随包 CSS 逐字相同（长度 + 头 24 字 + 尾 24 字指纹）的草稿直接删；
  撤下过的包把指纹记进 `localStorage['myt-theme-retired']`，下次再遇到同名同内容的草稿也删掉。
- 壳内复验：播控台点「技术单色」→ `packskin`/`themeId=console`、侧栏 236、整包齐全；
  点「停用」→ `data-theme` 回 `console`、`ctStyle` 归零、`perTheme` 为空、状态「未启用」，
  不再留草稿、也不崩（`_console-skin.png` / `_disable-restores.png`）。

### 冗余代码清理与剩余技术债（2026-11-24，R）

删掉的（每一条都做过 case-sensitive 全仓检索：源码、`site/`、插件目录、`themes/*.css` 零命中）：

- JS：`02 liveW16`（全仓只用 `liveW32`，16 位写入是死分支）；`04 applyPluginTheme` / `clearPluginTheme`
  （单 id 模型下插件不再能顶主题，插件改问 `ctx.settings`，这两个入口已无调用方）；`13 RAIL_THEMES`；
  `13` 的 `activeByTheme` 全链路（归一化输出、种卡时的指针清理、编辑器写回、恢复默认、删卡）；
  `applyCustomTheme` 里「兼容 `data-theme-id`」的整块与顺带留下的未用变量。
- CSS（`site/player.css`）：`.anim-control`、`.anim-press`（含 `:active`）、`.anim-page-in`、
  `.dsseg`（含 `:hover` / `[aria-checked]`）、`.hero-copy`、`.hero-search`、`.hero-note`（含媒体查询里的
  `display:none`）、`.ls-head`（console 两条组合选择器里的那一段）、`.reader-top-icon`（组合选择器、
  自身两条、以及 news / plate / console 三条覆写）、`.typebtn`（DOM 实际是 `#typeBtn`，大小写从未命中）、
  `.win-drag`（`display:none` 且无元素）。`@keyframes fadein` 保留（`.page`、`.settings-pane.active` 仍在用）。
- 测试：`tests/test_custom_themes.py` 里三条 `activeByTheme` 断言改成「配置里不存在该字段」；
  源码里只留一条说明注释，指向这段历史。

验证：全仓 41 个测试 `bad=0`；`check_layers.py` 通过（826 个顶层函数无跨片重名、27 模块可达）；
`player.js` 重建后 27 模块；壳内重编后首页与切主题正常（`_clean-home.png`：minimal-maxi 方标 38×38、
四卡「订阅」右距 17、同底边）。

剩下的技术债与处置（2026-11-24 第二轮「修补技术债」）：

1. **`player.css` 同选择器重复定义（122 组 / 171 块）——本轮试过三次机械合并，全部回滚。**
   这些重复不是「写重了」，而是**跨断点的迭代补丁**，顺序本身在承重：
   - 整条规则合并（合 56 组、跳 67 组）：把 11 条媒体块里的 padding 覆盖换掉，
     `html[data-theme="plate"] #homeRecommended` 在 1180 下从 14/20/20 变成 16/28/26，
     `.pod-card` 77.22×115.13 → 73.22×122.72。**首屏截图看不出来**（推荐区在折叠线下方），
     只有逐属性量几何或滚到该区才发现。
   - 逐条声明搬迁（删 163 条同名重复 + 搬 130 条无撞车声明）：同名删除本身安全，
     但搬家漏了逻辑属性别名（`left` ↔ `inset-inline-start`，`.mini-player` 在 prototype/apple/spotify
     从 220px 变 258px），以及媒体块里主体写法不同的同元素规则。
   - 只合并「紧邻同选择器」（中间只有空白/注释）：全仓只找到 1 组，收益≈0。
   **结论：这份 CSS 不能机械收，只能按档（每套内置档一段）人工重排，并同时核两档断点。**
   本轮把 `player.css` 恢复成原样（275574 字节 / 3872 行），回归工具链留在 agent 侧：
   新旧全文双 `<style>` 注入、冻结动画、7 内置 + 7 包的整页截图比对（仅覆盖视口，
   不足以替代几何量测——`plate .pod-card` 必须量 77.22×115.13）。
   已顺手修的一处测试脆弱点：`tests/test_player.py` 取 `[data-theme="x"]{…}` 的正则会先命中
   一行写完的 `.swatch[data-theme="x"]{…}`，已改成行首锚定（`(?m)^\[data-theme=…`）。
2. **`perTheme` 草稿——已删除这条路径。** 配置里不再有 `perTheme`；老数据读入时把每个非空草稿折成
   一张卡（`ct-draft-<档>`，名字「<档名>自写稿」，scope 记原档），`themeStyle` 的 `mode:'draft'` 一并去掉。
   编辑器新语义：在卡上「保存并应用」写回这张卡；在内置档上点它 = 存成一张新卡再整套切过去；
   「停用」在卡上回最近内置档，在内置档上只清编辑区。`RETIRED_PACKS_KEY` 指纹清理随草稿一起退役。
3. **`#themeGrid` 的“双写”其实是插件 native 页的整页拷贝。** settings 插件声明
   `pages:[{id:'settings', native:true}]`，`04` 检测到 `page-settings` 已存在就把插件挂上去；
   插件 `main.js` 里有一份 `renderSettings` 的完整副本（150 行，含 `themeGrid`/订阅/开关）。
   `07` 的 `renderSettings` 仍然会在路由切换时跑，两份写同一份 DOM、结果相同。
   这是「谁拥有设置页」的所有权问题，不是一行能修的重复；要么插件只做增量、要么 `07` 停写。
   本轮不动，改设置项时记得两边都要改。
4. **`01-theme-reader-shell.js` 1070 行 / 60+ 个 `lazyFn` 转发别名**：这些别名是跨片懒加载的
   必要句柄（`01` 不直接 import `05/07/08`），删了会变成到处都是 `layerValue(...)` 长串或引入
   循环依赖。真正的债是 `01` 同时承担外壳与阅读器，拆分属于结构性重构，留待单独一轮。
5. **永久迁移代码**：`REMOVED_THEME_FALLBACK`、`data-theme-base` 回退保留（老用户数据要自愈）；
   `myt-theme-retired` 指纹已随 `perTheme` 退役删除。
6. **现行模型已抽到 [themes.md](themes.md)**（数据键、`setTheme`/`themeStyle` 语义、七套包、
   卡必须自带的三类几何、四个坑）。本文件 Q 节只留来路，开头加了指向 themes.md 的说明。
7. **小项已清**：`cargo build` 的 9 条 warning 全部修掉（未用 import ×3、`drain()` 里未读的初值、
   `models.rs` 两个 `pub fn` 返回私有类型改为模块内 `fn`、`wasapi.rs` 未读的 `src_rate` 字段、
   `plugins.rs` 对 `&str` 多写的 `.clone()` ×2），`cargo test --bin mytranscript-desktop` 37 通过；
   签名摘要的 `digest_meta` 键值不变（去 clone 不改产物）。`--ctl-h-lg` 仍无人用，留着当尺度 token。


## 2026-11-27 插件「关一个/关多个」实测 + 软重载丢文字稿

结论：内置 11 个插件关掉任意组合都不会崩（41 个测试、层边界校验、壳内 8 组场景全程
除既有 CSP 内联事件噪声外 0 条报错），但有两条真实边界和两个 bug：

- **依赖是真依赖**：`subtitles` 是 `study / adscan / ask / distill` 的硬依赖。只关字幕，
  这 4 个会一起被跳过（设置页各挂一条「需要先启用：subtitles」），插件导航从
  字幕中心/片段库/摘录本只剩片段库，播放页转「音频播放模式」提示，节目页标
  「字幕插件未启用，仅音频」。Rust 侧 `plugin_set_enabled` 对 subtitles 还会顺手收掉
  正在跑的全局字幕会话。
- **全部关掉也不锁死**：内置 18 条路由仍在（首页/播客库走 07 的回落渲染），设置页
  11 个开关原样在，能原地开回来；`settings` 插件本身是「整页副本」，关掉它设置页毫无变化
  （见 Q 节第 3 条）。
- **home 插件关掉后首页改走 07 的回落版**：144 张卡片仍在，但区块顺序/文案与插件版不同，
  属于两套实现并存，不是故障。

两个 bug（本轮已修，未提交）：

1. **软重载把播放页文字稿清空且不恢复**（最要命）。`reloadPlugins()` 先 `stopPlugin` 全部
   插件，字幕能力短暂失守 → `applySubtitleAvailability()` 里 `box.replaceChildren()` +
   清 `cues/vtt` 状态；重新 claim 之后没有一处会重绘，`openPlayerRoute` 又因为
   `state.show/current` 没变而跳过 `loadShow`，于是「只停用了片段收藏，播放页字幕也没了，
   必须整页刷新」。修法：`app.pluginReloading` 期间跳过这段清洗，重载结束再按最终状态
   收尾（`applySubtitleAvailability(true)`）；真要关字幕时把阅读区改成一条可读提示，
   不留空白。
2. **插件页不存在时页头串味**：`renderPluginPage` 的 `!def` 分支只写 body，页头还是上一个
   插件页写的标题（出现「摘录本」标题配「插件页面不存在：study/study」）。修法：该分支把
   `pluginPageTitle/pluginPageSub/crumb/document.title` 收回默认值。
   附带修第三处：字幕插件重新启用后回到同一集，阅读区还挂着「音频播放模式」——`07`
   `openPlayerRoute` 补一个分支，`subtitlePluginOn()` 为真且 `box.dataset.nativeAudio==='1'`
   时重跑一次 `selectEpisode`。

实测（壳内 CDP，端口 9333，The Daily 那集）：冷启动 cues=240 / transcript=16454；
播放中停用片段收藏 + 重新加载后仍是 240/16454（修前 0/0）；停用字幕得到提示文案而不是空白；
不存在的插件页页头为「插件 · 由本机插件提供的页面。」；重新启用字幕后回本集恢复 240/16454。
脚本：`.tmp-ui-audit/plugin_toggle2.py`（场景矩阵）、`plugin_softreload.py`（软重载取证）、
`verify_fix.py`（修复验证）、`final_shots.py`（截图）。

## 2026-11-27 关插件后「去痕」：关掉字幕/学英语，界面不再提这两个插件

用户口径：关掉插件等于这个应用本来就没有这个能力，不许再出现「字幕插件未启用」
「去插件设置启用 subtitles」「AI 学英语模块已关闭」这类提示与入口文字。

做法统一为「结构性隐藏 + 文案中性化」，不新增开关、不改数据层：

- 骨架（`src/skeletons/base.html`，经 `scripts/build_skeletons.py` 生成
  `site/skeletons-defaults.js`）用已有两套钩子：`body.subs-off .subs-off-hide`
  与 `body.study-off .study-off-hide`。首页英雄区副标题、今日编辑选择说明、视频页转写说明、
  发现页「只看有增强文字稿」、收藏页副标题、搜索页副标题与两个文字稿 tab、`#idx-bar`、
  设置页副标题与「默认文字稿语言 / 实时字幕提前量 / 单流播放 / 自动跳过广告 / 本机识别模型 /
  整集预转写」六行、模块开关的「文字稿 / 实时识别 / 自动翻译 / 悬浮窗 / 导出与分享 / AI 学英语」
  六行、插件面板说明里的「字幕、学习」举例、`#dockHint` 的「逐句 / 搜本集 / S AI 学英语」
  三段，全部只在对应能力存在时出现。
- 设置菜单「AI 学英语」改名「AI 接口」（Key/模型配置被 `ask` 复用，整块留着），
  「讲解语言」行与整集总结说明按 `study-off` 收起。字幕插件关掉时连带隐藏
  「AI 接口 / 模型管理 / 文字稿与字幕」三个分栏（它们都依赖 subtitles）。
- JS 侧文案：播放页空态从「字幕插件未启用。到设置启用 subtitles」改成
  「音频播放模式 / 本集只播放音频，播放、进度和倍速照常可用。」（03、04、12 三处同一句，
  软重载收尾也走它）；各 toast 改成「这一集没有文字稿。」「没有可导出的字幕。」这类事实陈述；
  `07` 的 `subtitleCardBadge/ShowSuffix/KvLabel/EpisodeLabel` 在 `desktop-off` 返回空串，
  配套三处渲染点空值不渲染（卡片 pill、节目页「文字稿」kv 行、单集 meta）；
  `09` 的「✎ 学英语」「☆ 收藏当前句」两个 rail 动作按 body class 直接不渲染；
  `05` 的下载行不再拼「文字稿 26 KB」也不渲染「＋ 字幕」按钮；`S` 快捷键在 study 关闭时静默
  返回（原来会弹「AI 学英语模块已关闭」）；`08`/`04`/`10` 里「去设置 → AI 学英语」统一改口
  「AI 接口」。
- `site/player.css` 的 `body.subs-off` 隐藏清单补 `#intensiveShowBtn`、`#intensiveBar`。

测试随之更新（`tests/test_player.py`）：阅读区 `aria-label` 由「文字稿」改为「阅读区」；
dockHint 断言改为校验 `study-off-hide / subs-off-hide` 两段包裹；`toggleStudySheet` 断言改为
「静默返回、不弹 toast」。41 个测试全绿：`build_player_js.py` → `build_skeletons.py` →
`check_layers.py` → 41 个 `tests/test_*.py` 逐个 0 失败 → `cargo build`（src-tauri，
`CARGO_TARGET_DIR` 指到 Temp）→ 覆盖安装目录 exe。

复扫（`.tmp-ui-audit/trace_text.py`，subtitles=False + study=False，9 条路由正则
`字幕|插件|学英语|文字稿|精听|双语`）：home/library/downloads/podcast/episode/settings(含插件面板)/search/
discover/stats 命中 0；播放页仅两集英文标题里的 “Study” 误命中；设置页只剩菜单项「插件」本身。
截图：`.tmp-ui-audit/shots/plugin/t1~t9`（首页、节目页、单集页、播放页、下载、搜索、设置两栏、插件面板、
字幕打开后的播放页对照）。

唯一保留的插件字样：设置 →「插件」分栏里的 11 个开关必须列出「字幕」「学英语」，
这是重新启用的唯一入口，属于插件系统本身而不是播放器文案。

## 2026-11-27 全量测试（去痕改造之后）+ 修一个矩阵里暴露的新 bug

**新 bug（矩阵测出来的）**：插件页的 `renderPluginPage` 在「页面不存在」分支只清 DOM、
不拆上一页。上一页（如「字幕中心」）的 render 是异步的，卡片会晚一拍再写回容器，
于是停在 `#/plugin/soundbite/soundbite` 时页头是「插件」，正文却还是字幕中心的内容。
多关一组插件（multi-off：adscan/ask/distill/soundbite/podcast20 关、subtitles 开）必现。
修法：该分支先 `app.pluginPageActive = null` 并对上一页走 `guardedPluginCall(..., 'page:destroy')`，
再清容器写「插件页面不存在」；`tests/test_plugin_host.py` 补断言锁住这两件事。

**全量结果**

- 单元测试：41 个 `tests/test_*.py` 全部 0 失败（`test_player` 97、`test_plugin_host` 20、
  `test_transcribe_utils` 165 等）。
- 插件开关矩阵（8 组：baseline / soundbite-off / subtitles-off / home-off / settings-off /
  multi-off / all-off / all-on，每组 9 条路由）：除 CSP inline handler 噪声外 console 0 error，
  multi-off 的插件页残留已修（现在都是「插件页面不存在：…」）；全关仍可操作，全开 11 个插件齐活。
- 回归：软重载 4 种时序下播放页恒为 cues=240 / transcript=16454；关字幕是中性文案
  （无「字幕插件未启用」）；重新启用字幕后回本集 240/16454；播放页空态、节目页、单集页、
  下载页均无插件字样。
- 去痕复扫：9 条路由命中 0（仅剩两集英文标题里的 “Study” 与设置菜单项「插件」）。
- 闪烁复测（PIL 逐帧差分）：点库里的海报瓦片 66.0 → 0.3 → 0.1 → 0；点右下角正在播放封面
  3.7 → 0，dock 高度全程 296/589 不跳；详情面板只开一次（anim-sheet on，opacity 1）；
  hero 落位后 steady=1，无 pageerror。
- 主题×页面全量扫描（`sweep.py --sheets`，13 套主题 × 18 页 × 1440/390 两档）：468 张截图 +
  26 张联系表，产物 `shots/audit.json` 与 `shots/1440|390-*-*.png`。指标里的 clipped / tinyText /
  smallTarget 是主题层面的既有排版现象（卡片副标题省略号、25px 的 tab、隐藏态 fs=0），
  与本次文案改造无关；唯一一处真实横向溢出是 folia-poster 首页海报墙（设计上是横向长墙）。

**待定（未动）**：字幕关掉后「书签」页与模块行仍在（页面文案是「点 ☆ 收藏当前句」，
而该动作在子关后已隐藏）；「笔记」是单集笔记，与字幕无关，保留。要不要把书签一并收起，等用户拍。

## 2026-11-27 按用户口径收尾：书签一并收起（插件面板保留）

用户拍板：插件面板里的「字幕 / 学英语」开关**保留**（重新启用的唯一入口）；
侧栏与模块行的「书签」在字幕关掉时**一起收起**。

改动：

- `base.html` 侧栏「书签」按钮加 `subs-off-hide`；`模块开关` 里「书签 / 按句收藏与跳回」整行加同类；
  「导出本地数据」说明里的「书签、」用 span 收掉。
- `07`：`#/bookmarks` 在 `!subtitlePluginOn()` 时改道 `favorites`（手打 hash 也不留死页）。
- 首页统计里的「收藏片段」格：`statHTML(...)` 增可选 `cls` 参数（`00-kernel.js`），
  内置 `home` 插件（`apps/windows/builtin-plugins/home/main.js`）把这一格标成 `subs-off-hide`。
  之所以不写成 `subtitlePluginOn() ? … : ''`：首页在插件加载完成前就可能渲染，按状态判断会把这一格漏在关字幕的页面上；
  改成 class 由 body 状态收，时机无关。
- 改内置插件后要把 `apps/windows/builtin-plugins/home/main.js` 同步到
  `C:\ProgramData\MyTranscript\plugins\home\main.js`（安装目录跑的是这份副本），再重启。

实测（壳内 CDP）：字幕关时侧栏只剩 收件箱/播放队列/收听历史/统计与回顾/笔记/收听模式/设置，
手打 `#/bookmarks` 落到 `#/favorites`；模块行里没有「书签」；首页第三格 `display:none`；
字幕打开后书签行、书签页、统计格全部回来。41 个测试 0 失败，8 组插件矩阵 console 0 error。
截图：`shots/plugin/w1-home-subs-off.png`、`w2-settings-modules-subs-off.png`、`w3-bookmarks-redirect.png`、`w4-home-subs-on.png`。

## 十四、2026-11-27 第二轮全量测试：4 个真 bug

1. **设置「AI 接口」跳错页**（`08-study-ai.js` 的 `openSettingsPane`）。学英语插件关着时，
   代码把 `study` 分栏改道到「插件」页，菜单高亮也跟着跳过去。这一栏存的是服务商 / 地址 / API Key / 模型，
   本集问答、广告区间、摘录都读这份配置——关掉学英语就再也进不去 AI 配置。现在只有依赖字幕的三栏
   （`reader` / `models`，以及字幕关闭时的 `study`）退到插件页，字幕开着时「AI 接口」直接停在 `pane-study`。
2. **播控台（console）主题窄窗首页两列叠字**（`site/player.css`）。桌面版是
   `grid-template-columns:minmax(0,1fr) 392px` 的六行栅格，390 宽下变成 `0px + 392px`，
   左栏被压成 0、右栏压到左栏上，列表横向溢出 28px。新增 `@media (max-width:860px)`：整页改单列竖排，
   头条里「画面 + 302px 文字块」也改上下两块；`#homeStats` 保持三列。
3. **播控台「展开简介」对比度 4.31:1**（12px 文字压 `--dim`）。改 `--muted`（约 6.8:1）。
4. **内置 `home` 插件改代码后没重签**（上一轮遗留）。`apps/windows/builtin-plugins/home/main.js`
   改过、`plugin.json` 的 signature 还是旧的，宿主以「签名校验失败」拒载：首页少了插件提供的内容，
   重载时还会弹出阻塞式「允许运行？」弹层。修法：`python scripts/sign_plugin.py apps/windows/builtin-plugins/home`，
   再把 `plugin.json` 与 `main.js` 同步到 `C:\ProgramData\MyTranscript\plugins\home`；插件卡恢复「签名已验证 · 已授权运行」。
   新增守护测试 `tests/test_sign_plugin.py::BuiltinPluginSignatureTests`：用 `plugins.rs` 里固化的公钥验证
   所有带 signature 的内置插件，改内容忘重签会直接让测试失败（不需要私钥，CI 也能跑）。

本轮还验证过的行为（均正常）：队列加入/移除、模块开关（关搜索后 `#/search` 回首页）、文字稿库索引检索、
书签收藏与删除、笔记新增删除、跨节目切集换音频源、连续播放模式播完自动下一集（并已改回「播完即停」）、
320/600/1024/1920 四档宽度 × 13 主题仅 `folia-poster` 首页海报墙按设计横滚。

## 十五、2026-11-27 首页侧栏与悬浮底栏的展开动画

用户反馈：`folia-poster` 首页的左缘侧栏、悬浮底栏，"展开"都不流畅。实测结论是两处都不算动画，
是结构问题，不是帧率问题：

1. **侧栏根本没有过渡帧**。静置态的规则是 `body.nav-auto-idle:not(.nav-collapsed) .sidebar { display:none }`，
   鼠标碰左缘 8px 时去掉 `nav-auto-idle`，`display:none → flex` 是一次硬切；CSS 里那条
   `transition: width/height/left/padding/border-radius/transform/opacity` 在唤出路径上是死代码
   （`display` 不可插值）。逐帧采样：第 1 帧就已经是完整 44×457 的整条。
   修法：静置态改成 `transform: translate(-140%, -50%)` + `opacity:0` + `visibility:hidden`，
   展开 220ms `cubic-bezier(.22,.61,.36,1)`；`visibility` 用 `transition: … 0s linear 220ms` 延后收，
   滑完再退出 Tab 焦点。实测 x 从 -47.6 一帧帧走到 14、opacity 0→1，是真的滑入。
2. **底栏在逐帧重排一条 700px 的玻璃条**。缩起态 300px、展开 700px，宽度用 240ms
   `cubic-bezier(.2,.9,.2,1)` 插值：这条曲线前 23% 的时间就走完 70% 的距离，于是实测 hover 后
   先空转两帧（44ms、61ms），第三帧直接 300→612，剩下 100ms 只挪 16px，观感是"卡两下、猛一跳、再拖尾"。
   逐帧改宽度还要每帧重栅格化 `backdrop-filter: blur(18px)` 的背板。修法：宽度不进过渡（一帧到位，
   只保留 `translate` 这条可合成过渡），hover 新露出的 7 个控件（`deck-lab/epstep/skipbtn/dockquick/
   docktools/pmeta`）用 `@keyframes dock-ctl-in` 160ms 淡入 + 上移 5px；同时去掉 `will-change: width`
   （width 不能合成，只会白占一层内存）。
3. **残余成本（未改）**：无障碍树启用时，hover 打开这 7 个控件会带一次整页 AX 重建
   （trace 里 `LocalFrameView::RunAccessibilitySteps` 两笔共 137ms，单笔 70ms）。
   用 `--disable-renderer-accessibility` 起同一个包，底栏展开 400ms 内 65 帧、最长 33ms；
   正常起（带 AX）只有 20 帧 / 10 个长帧。这一层要看 WebView2 的 UIA 默认行为，
   下一步若还觉得顿，优先查这里（把 display 开合换成常驻 0 宽 + `aria-hidden` 同步，或做双层交叉淡入）。

改动文件：`themes/folia-poster.css`（侧栏静置态 + `.dock` 过渡 + `dock-ctl-in`），
`themes/folia-poster.json` 与 `site/themes-defaults.js` 由 `python scripts/build_theme_packs.py` 自动同步。
41 个测试 0 失败；壳已重编装机。

### 十五·补：首页有单集在播时，下滑会让瓦片重排

现象：首页（`folia-poster` 二维墙）上有"正在播放"的单集时，一往下滚，整片瓦片会换位置。

原因在 `syncPlayingTiles()`：正在播放的那一块会被顶成 6×6 的锚点，占掉 12 席块里的 6×6，
其余 11 席按"离原槽位最近"重切（`applyBlockLayout`，坐标写死成内联 gridColumn/gridRow）。
而它是"跟着镜头走"的——滚一点，`schedulePlayingSync` 以 160ms 节流重算一次，
一旦当前这块露出不足 45%，就把标记搬到同节目离视口中心最近的那一块（墙里同一档节目每列各一份）。
搬一次 = 旧列 11 席重切 + 新列 11 席重切（实测 22 块换槽位、144 次内联槽位重写）+ 两列 FLIP。
和相机平移叠在一起，就是"一滚瓦片就重排"。实测阈值 45% 时，滚 1200px 触发 3 次迁移。

改法（`src/player-js/07-routes-pages.js`）：先试过"滚动期间冻结 + 迟滞降到 8%"，
实测滚动中确实 0 次换位，但每次停手仍会跳一次（滚得累就跳得勤），于是按用户拍板
**彻底取消跟随**——标记挑完就不挪窝。现在的规则：

- 只有三种情况重新挑一块：换了正在播放的节目、标记那块被墙回收/重建（节点没了，
  比如 `rebuildFoliaSides` 换列）、或墙上一块都没标（刚开播 / 刚进首页）；
- 挑的时候按"露得最多 → 离镜头中心最近"打分，挑完就固定在那个 DOM 节点上，
  不按视口重算、不做迟滞、不再 FLIP 搬家；
- 墙还在滚（`<html>` 挂 `wall-scrolling`）且已有标记时直接 return，连 144 块 class 都不过一遍；
- 标记没变且多余标记为 0 时走快速分支：只同步 `is-playing-tile-live`（在播/暂停）就返回；
- 想回到正在播放那块，点右下角「正在播放」（`centerTile` + `locate-flash`），实测把
  `scrollTop` 从 2293 收到 51、标记块中心与视口中心偏差 0；
- `resizeFoliaPlane` 的对准目标收窄成"只有 `is-peek`"：以前改窗口尺寸会顺带把镜头拖到
  播放块上，标记钉住后不该再跟着跑。

实测（播放 The Daily 后回首页，滚 10 档 120px）：被标记的节点全程只有 1 个、
`is-playing-tile` 只加过一次、标记块的屏幕 y 相邻样本无一次 >250px 跳变。
剩下的槽位重写全部来自纵向无限墙的整块搬行（`rotateWallRows`，每次全墙 144 席行号整体平移一块，
`scrollTop` 反向补偿一块高，像素不动），与"播放标记搬家"无关。

**定位点击不再重建全墙封面（2026-11-27 再修）**：标记钉住之后还剩一处：`syncPlayingTiles()`
的 `cards.forEach` 对"没变化、也不在播放态"的卡照样执行 `apply()` → `paintTileArt(card, false)`。
后者一旦 `baseArtHtml` 已快照就 `art.innerHTML = baseArtHtml`，把每张 `.pod-art` 的 `<img>` 换成新节点；
folia 下还会逐卡 `restoreTileSpan` → `applyBlockLayout`（整块重排）。实测点一次右下角「正在播放」定位，
滚动触发的那轮同步一次产生 143 张封面重建、主线程停约 78ms（帧间隔 654→738ms 出现 84ms 空洞），
跟在平滑滚动上就是"正在播放那块封面闪一下"。

改法：在该循环开头加守卫——`!changed && !on` 且卡上没有 `.has-tile-lyric`、`.tile-full`、
`.tile-live-lyric`、`.pod-art.has-ep-art` 残留时直接 `return`。这样首次标记那一轮也不再顺手重刷
另外 143 块；只有真的从播放态退出（`was === true`）或带残留的卡才走清理。
`baseArtHtml` 仍在 `paintTileArt(card, true)` 第一次接管时快照（那一刻 art 里还是节目封面），
退出时还原成节目封面，不会把分集封面固化进快照。
测试：`tests/test_player.py` 的 `test_sync_playing_tiles_skips_untouched_cards` 锁住守卫位置与条件。


## 十六、2026-11-27 悬浮底栏：封面/标题进字幕页、「更多」里失效的四个按钮

用户报的两件事，其实是同一条根因的两面：底栏的大部分阅读入口都假设"当前在播放页"。

### 封面 / 标题点开是「剧集信息」，不是字幕页

`#cover`、`#openDetailsText` 原来都直接 `openDetails()`。改成：

- 不在播放页（`body` 没有 `player-open`）时，先 `navigate('player', [state.current.showKey, state.current.id])`，
  落到这一集的字幕页就停手，不顺手把「剧集信息」也弹出来；
- 已经在播放页时保持原行为（`openDetails()`）——那个页面里它是信息入口，不是导航入口；
- 没在播任何一集时 `showToast('先在剧集列表里选一集，再打开这个工具。')`。

函数在 `05-transport-transcript-nav.js`：`ensurePlayerPage()` / `openDockNowPlaying()`；
`skeletons/base.html` 里两个元素的 `title` 改成「打开这一集的字幕页」。

### 「更多」里有四个按钮在首页点了没反应

根因是 CSS 而不是绑定：`player.css` L1169 有一条

```
body:not(.player-open) .coverframe, .jumppill, .typesheet,
body:not(.player-open) .details, .drawer, .scrim { display:none!important }
```

所以在首页点「剧集信息 / 全部单集 / 阅读排版」时，`class="on"` 确实翻上去了，
但元素是 `display:none`（实测 `#details` 拿到 `on` 后 rect 仍是 0×0），看着就是按钮没反应；
「本集章节」能弹出面板，但首页没有字幕节点，插件读不到章节，只剩"该集没有章节信息"的空态。

改法：这四个按钮统一先走 `ensurePlayerPage()`，落到这一集的播放页再开面板
（`detailsBtn`/`drawerBtn` 在 05、`typeBtn` 在 01 用 `lazyFn('05-transport-transcript-nav','ensurePlayerPage')`、
`chapterBtn` 在 10）。

实测（The Daily 在播、先回首页再点）：四个按钮都会把 hash 切到
`#/player/the-daily/35451939-…`，并且面板拿到非零尺寸
（details 360×609、drawer 368×880、typeSheet 320×461、chapterSheet 300×129）。

### 顺带修的：底栏「外观与主题」点了不变

`themeBtn` 是深浅色切换键，切的是 `lastDark` / `lastLight` 这两个记忆。
实测这两个值都存成 `prototype` 时，点它等于把同一个 id 再设一遍，`data-theme` 不变，
表现就是"按钮不生效"。`13-theme.js` 初始化处补一条：两个记忆撞成同一档时，
按这一档的明暗给另一侧补一个默认（亮→补深色档，暗→补浅色档）。
实测：`prototype(light) → spotify(dark) → prototype → spotify` 可来回。

## 十七、2026-11-27 启动恢复上次进度（暂停态）

现象：应用关掉重开，底栏一直"未在播放"，只有首页「上次停在这里」卡有进度，看起来像进度丢了；
`myt-progress` 其实还在。

原因是启动走 `initPlayer()`：只 `loadShows` + `navigate('home')`，不建 `state.current`，
底栏/迷你播放器没有东西可显示；`myt-progress` 只有用户点「继续收听」卡（`data-resume` →
`playEpisode(key, ep, t)`）时才被认领。

改法（`04-local-audio-plugin-host.js` + `07-routes-pages.js`）：`applyRoute()` 之后发一次
`myt:boot-home`，`07` 的 `restoreLastProgress()` 接住：

- 只在 `state.current` 为空、路由仍是 `home` 时做；不跳路由、不自动出声；
- 从 `myt-progress` 里挑 `t > 5`、未播完（`t < d - 30`）、`playTarget` 还能解析、按 `at` 最新的一条；
- 该集不在内置最近一截里时，先 `ensureShowFeed(show)` 把目录取回来（这步不碰 `state`）；
  取回后如果用户已经自己点了别的页/别的集，就让路；
- `app.autoplay = false` → `loadShow(show.slug, ep.id, { strict: true })`：选中该集，
  `resumeEp/resumeAt` 由 `loadedmetadata` 自动 seek（5s < t < d-10s），停在暂停态；
- 装载后补一次 `syncPlayingTiles()`：暂停不触发 `pause` 事件时，墙上的"正在播放"标记也能亮。

实测口径：关掉重开 → 首页底栏出现该集封面与 `已听 mm:ss / 总长`，播放键是暂停态；
点播放从上次位置继续，不会自动出声。浏览器起 `site/player.html` 验证（seed
`myt-progress` 的 `t=126`）：底栏停在 `02:06 / 44:25`、`audio.paused=true`、
`audio.currentTime=126`，hash 仍是 `#/home`；清空 `localStorage` 再开，则底栏 `hidden`、
标题回到"未在播放"，没有多余请求。测试：
`tests/test_player.py::StartupResumeTests::test_boot_restores_last_progress_in_paused_state`。


## 悬浮底栏的收起/展开：裁切收窄（2026-11-28）

问题：底栏在 300px 胶囊与 700px 横条之间切换时，宽度直接换值没有过渡——不是漏写 transition，
而是**宽度逐帧插值本身不可用**：每帧要重排 700px 宽玻璃条、并让 18px 的 backdrop-filter 重栅格化，
实测首两帧 44ms/61ms 空转、第三帧从 300 猛跳 612、之后 100ms 只挪 16px（卡两下、猛一跳、再拖尾）。
FLIP 合成缩放也试过：能跑通（反转帧 scaleX(0.4286) + 子元素反向补偿），但两次长任务 69ms + 170ms，
比硬切更差，已完整撤销。

现在的做法（`themes/folia-poster.css` 第 13 节 + `site/player.css` 4126 起的三条）：

- **外壳恒宽**：`body:not(.player-open) .dock` 的宽度在任何状态都写 `min(700px, calc(100vw - 140px))`，
  收起态也一样。宽度不进任何 transition，切换时零重排。
- **可见区靠裁切**：收起态 `clip-path: inset(0 calc((100% - 300px) / 2) round 29px)` 把可见区收成中间 300px，
  展开态回到 `inset(0 0 0 round 26px)`。裁像素不改变背板模糊的采样范围——700px 胶囊实测全帧 5.5ms、零长任务
  （旧宽度方案是 44/61ms 空转）；收起方向也是 5.5/11ms 交替、无长任务。
  注意：`clip-path` 的百分比按**外壳宽度**算，外壳若留在 300px，`calc((100% - 300px)/2)` 恒为 0，等于没裁——
  这是第一版实测踩到的坑。
- **内容居中组**：外壳 700 而只露中间 300 时，收起态 `.dockrow` 要收成 `width: 300px; align-self: center`，
  否则右侧播放键会被裁掉；底部 2px 进度发丝同步改成 `left/right: calc(50% - 132px)`。
- **过渡挂底座**：主题里写 `transition` 会被 `html[data-theme] body .dock{…!important}` 整块压掉，
  `clip-path` 必须加进**那条**列表才生效（`site/player.css` 4126/4127）。
- **非对称时长**：进入 340ms、退出 240ms（差约 29%），
  由 `body:not(.player-open) .dock:not(:hover):not(:focus-within){transition-duration:240ms!important}` 单独指定。
  早先试过 240/170，实测体感偏快（700px 跨度 + 半个屏的位移），340 更接近抽屉类面板的从容度。
- **外投影被裁**：clip 会把盒外 box-shadow 一起剪掉，所以两侧统一改用内描边（`inset 0 0 0 1px` + 顶部高光），
  外投影只留给不裁的播放页。
- **控件显隐可打断**：收起态控件不再用 `dock-ctl-in` keyframes（每次 `display:none → 显示` 都从零重播，
  快速划过会一遍遍闪），改成 `transition: opacity/translate/display … allow-discrete` + `@starting-style` 补入场起点，
  阶梯改用 `transition-delay`（`--ctl-delay`：`.pmeta` 0 / `.skipbtn` 18ms / `.dockquick` 36ms / `.docktools` 54ms，每条过渡 120ms）。
  实测：hover 70ms 时 `pmeta` opacity 0.846（从 0 起跳，说明 @starting-style 生效）；
  移出 45ms 时 display 仍是 flex、opacity 0.359（allow-discrete 让出场先淡出再消失，不再一帧没）；
  完全收起后 display:none、opacity 0。帧成本仍是 5.5/11ms 交替、零长任务。

观感取舍：过渡期间内容布局是**瞬变到最终排布**，玻璃像窗帘从中间向两侧拉开，不是内容跟着宽度伸展。
若要做后者，需给 `.dockrow` 单独加宽度过渡（它不含背板模糊，成本远低于整条玻璃），但会有文字 reflow，尚未采用。

## UI 冒烟检查：`scripts/check_ui.mjs`（2026-11-28）

为什么不做 Playwright 那套：本项目是 Tauri 的 `http://tauri.localhost` origin，外置 Chromium 打开
`file://` 或临时 http 服务的页面，测不到真正要防的那几类回归——`body` 类名整片丢
（`09-player-integration.js` 少一个大括号就把整片初始化废掉，页面还能画出来）、
主题包 `rev` 不刷新、`localStorage` 里的旧副本被当成新副本。这些只有真 exe 才有。

做法：`$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS='--remote-debugging-port=9333'` 起实例，
直连 CDP，**reload 一次**，在加载窗口内收异常，再等首页稳定后采集。

- 断言 17 项：控制台无 `Uncaught` / 页面未抛异常、`body` 类名齐全（`deco custom-theme-on study-off
  subs-plugin-on on-home intensive-on`）、`myt-theme-packs-seeded`、当前主题卡 `ct-pack-*` 的 `rev`
  与 `themes-defaults.js` 一致、`--accent/--bg` 非空、底栏收起/展开几何（700×49 / cover 36 圆 /
  play 36 / row 272 / clip 半径 25）、过渡时长 340ms 展开 240ms 收起。
- **截图不做像素比对**：整页 diff ratio 实测 0.9777，首页瓦片懒加载让每张图都不同，纯噪声
  （`png_diff.py` 已删）。
- 改成**布局指纹**（`getBoundingClientRect` 的宽高 + clip-path + border-radius + padding +
  transition-duration + `--accent/--bg`），四舍五入到 0.01、比对阈值 0.5px，存
  `.tmp-ui-audit/ui-check/layout.json`（已在 `.gitignore` 的 `.tmp-*` 里）。
- 三种入口：默认只跑断言报红绿；`--diff` 额外比指纹（不一致逐条打印 `dock.h: 52 → 49.33` 并退出 1）；
  `--update-baseline` 覆写基线。`--port=` 换端口。
- **target 选择有个坑**：`/json/list` 里可能还挂着上一次的空白 target，
  连上它会 `SecurityError: Failed to read the 'localStorage' property`。
  必须同时（a）URL 必须匹配 `tauri.localhost/player.html`、（b）连上后 eval `location.origin`
  校验是 `http://tauri.localhost`，不对就换 target 重连（最多 4 次）。改完连跑三次全绿。
- 跑完会 `Stop-Process` 杀掉调试实例、再起一个正常实例，不留 9333 端口。

基线只覆盖**当前主题**（`ct-pack-folia-poster`）。三套主题的几何差异放在断言里（只锁底栏这组），
不放进指纹，否则换主题就会假失败。

## 源码注释已全部移除（2026-11-28）

按用户要求删掉了手写源码里的注释：`scripts/`、`tests/`、`src/player-js/`、`themes/`、
`site/player.css`、`apps/windows/src-tauri/src/`、`apps/windows/builtin-plugins/` 共 108 个文件、
2,327 行，`site/player/**` 与 `themes/*.json` 由脚本重建后同步。

保留的三类不算注释：
- shebang（`#!/usr/bin/env python3`）与功能性指令（`# noqa`、`# type: ignore`、`eslint-disable`、`sourceMappingURL`）；
- Python docstring（是 STRING token，`help()` 仍可读）；
- 测试里内嵌 JS 片段中的注释（在 Python 三引号字符串里，属字符串内容）。

后果与注意事项：
- **本文档里的“第 13 节 / 13.1 节”指删注释之前的 `themes/folia-poster.css`**，现在文件里没有节号锚点，
  按内容关键字搜（`clip-path`、`--ctl-delay`、`dockrow`）定位。
- 三处测试原本拿注释文本当切片锚点，已改成代码锚点（`function vttFromSidecar`、`let tileLyricWarm`、
  `function renderPluginMenu`），并把“不替换 plugin.requires”那条断言改成 `assertNotIn("plugin.requires =")`。
- 内置插件 `home` 因内容变了需要重签：`python scripts/sign_plugin.py apps/windows/builtin-plugins/home`。
  以后任何改插件内容的动作都要重签，否则 `test_sign_plugin` 会红。
- 删注释前的完整快照：`.tmp-comments-backup-20261128-0549.zip`（git 忽略）。

## 安卓包改走 GitHub Actions（2026-11-30）

本地 `scripts/build_android.ps1` 不再作为出包途径，只在诊断时参考。安卓包统一由
`.github/workflows/android.yml` 构建（手动 `workflow_dispatch` 或推 `android-v*` 标签）：

- runner `ubuntu-latest` + JDK 21 + NDK 28.2.13676358，交叉编 `aarch64-linux-android`。
  安卓交叉编译本来就不挑宿主：Linux 版 NDK 工具链更省事，也没有 Windows 上
  `os error 145`（cargo 清 `out/probe`）那类目录清理毛病。桌面壳的 Windows 包仍走
  `app-build.yml` 的 windows runner。
- `gen/android` 被 `.gitignore` 排除，CI 每次 `tauri android init --ci` 重新生成；
  生成后把 `compileSdk/targetSdk` 钉到 36（模板要 37，runner 上没有预览版 platform）。
- Tauri 的 gradle rust 插件靠 `npm run tauri` 编 rust，所以 `apps/windows/src-tauri`
  里有一个只为提供该入口的 `package.json`（本项目没有 npm 前端），CI 全局装
  `@tauri-apps/cli@2` 保证这个命令存在。
- 签名用 `apps/windows/ci/debug.keystore.b64`（本地 `~/.android/debug.keystore` 的 base64），
  保证与真机已装包同签名，可覆盖安装；换签名就要先卸载。
- 产物：`mytranscript-android-arm64`（Actions artifact，约 9 MB zip），run 链接
  `https://github.com/lzoreal/MyTranscript/actions/workflows/android.yml`。

## 安卓本地出包与 P1 验收（2026-12-03）

从 P0 阶段起，安卓包按用户要求改回**本机出包 + 本机 adb 验收，不走 CI**：

- 出包：`$env:CARGO_TARGET_DIR='D:\tmp\myt-android-target'; powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build_android.ps1 -Target x86_64 -Profile release`，产物 `apps/windows/src-tauri/gen/android/app/build/outputs/apk/x86_64/release/app-x86_64-release.apk`（增量约 1 分钟）。
- 装包：MuMu `127.0.0.1:16384`，`adb install -r --no-incremental <apk>`（另有 `emulator-5554`，别混用）。
- 本轮包：63,286,730 B，`sha256 230d3c375854daa95fdf189df5d30bc90123610e41be091b2f03d80d7d3374bf`。

P1 新增能力与验收（证据在 `docs/design-pass-assets/android-p1-2026-12-03/`）：

- **P1-3 模型下载器**：许可证/来源落 manifest 与列表页；空间预检（体积×1.2+20 MB）；仅 Wi‑Fi（`prefs.wifiOnlyDownload`，`isActiveNetworkMetered` 判定）；使用中禁止删除（含实时字幕占用）；下载/取消/续传已在 MuMu 实测。
- **P1-4 电量/温度/内存**：`device_guard.rs` 开跑 20% 闸、跑动 15% 闸（15 秒节流，命中 `Err("已暂停：…")` 且**保留断点**）、thermal ≥ SEVERE 停、4 GB 机型默认 Tiny；设置页设备行显示电量/内存/剩余空间。
  - 关键坑：`BatteryManager.getIntProperty(CAPACITY)` 在模拟器上不可用，只靠它会「电量读不到 → 永不拦」，现改为粘性广播 `ACTION_BATTERY_CHANGED` 兜底；每个 JNI 服务调用后 `clear_exception`，清单补 `ACCESS_NETWORK_STATE`。
  - 伪造电量：`adb shell dumpsys battery set level N` / `unplug`，用毕 `dumpsys battery reset`（MuMu 上 `set` 会弹一次系统「省电模式?」对话框，点「不用了」即可）。
  - 已知限制：MuMu 无 thermal HAL，`getCurrentThermalStatus` 读不到 → 过热只按单测保证。


## 词级字幕只在 Tauri 壳里加载（2026-11-30 实测）

`subtitleCapability()`（`src/player-js/07-routes-pages.js`）的判定顺序：
`subtitlePluginOn()`（`PluginHost.can('subtitles')`）→ 否则看 `host()`，为空就返回 `'web'`。
浏览器打开 `site/player.html` 时插件宿主与 `host()` 都不存在，页面只写「网页版仅音频」，
**不会发起任何字幕请求**。因此：

- 想验证字幕布局（cue 卡、精听条、当前句高亮）必须用 Tauri 壳：桌面 exe 或安卓包；
- 词级 JSON 的地址写在 feed 的 `<podcast:transcript url>` 里，形如
  `https://raw.githubusercontent.com/lzoreal/MyTranscript/data/json/<slug>/<集名>.json`，
  另有 jsdelivr 镜像兜底（`transcriptMirror`）；
- 电脑上的等效验证姿势：桌面 exe + CDP（`WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9333`）
  + 窗口 MoveWindow 到 407×915 + UA 覆盖成 Android，`data-ui` 会切 `mobile` 并挂 `player-mobile.css`。

## 在 Windows 上验证安卓包：MuMu + adb（2026-11-30 实测跑通）

不需要真机，也不需要 Android Studio 模拟器。本机（Windows 11）用网易 MuMu 模拟器
把 arm64 包装起来、跑起来、截图，全链路已验证：

1. 启动模拟器：`& "D:\Program Files\Netease\MuMu\nx_main\MuMuManager.exe" api -v 0 launch_player`
   （实例 0，Android 15 / SDK 35，`ro.product.cpu.abilist = x86_64,arm64-v8a,x86`，
   带 arm64 翻译层，所以 arm64-only 的包能直接装）。
2. 连 adb：`& "...\nx_main\adb.exe" connect 127.0.0.1:16384`（真机则用 `adb devices` 看到的序列号）。
3. 装包：`adb -s <serial> install -r -g <apk>`；`-r` 覆盖、`-g` 直接给运行时权限。
4. 起 App：`adb -s <serial> shell am start -n com.myt.transcript.desktop/.MainActivity`
   ，`dumpsys window | grep mCurrentFocus` 确认在前台。
5. 截图：`adb -s <serial> exec-out screencap -p > shot.png`（写文件用重定向，不要 `pull`）。
6. 方向：模拟器默认横屏，App 是竖屏设计 ——
   `settings put system accelerometer_rotation 0` + `settings put system user_rotation 0`。

一键脚本 `scripts/verify_android.ps1 -Apk <apk>`（可选 `-Serial`、`-OutDir`）：
自动挑 adb（MuMu 自带的两份 → SDK 的）、自动试连 16384/7555/5555、装包、起 App、
按 `wm size` 算出坐标后依次截 `01-home`、`02-drawer`、`03-library`、`04-discover`。

踩过的两个坑：
- 抽屉是页面内的 overlay，**不响应 `keyevent 4`**，要 tap 右侧遮罩关闭，否则后续 tap 全落到抽屉底部「+ 添加 RSS」上。
- 底栏点击 y 要用 `H - 85`，用比例（0.945）会点偏到内容区。

局限：模拟器里的 `uiautomator dump` 只给一个 WebView 节点（Web 内容不进原生树），
断言页面状态只能靠截图看；排行榜一类要联网的块在模拟器沙箱里可能停在「正在读取榜单…」。

## 取 CI 产物：`scripts/fetch_ci_apk.ps1`（2026-12-01）

本机有 GitHub PAT（在 `~/.git-credentials`，`credential.helper=store`），所以 artifact 不必手动下载：

```powershell
.\scripts\fetch_ci_apk.ps1                 # 拉最新一次成功的 run，打印 apk 与 sha256
.\scripts\fetch_ci_apk.ps1 -Install        # 拉 + 覆盖安装到已连接的设备
.\scripts\fetch_ci_apk.ps1 -Install -Shots # 再跑四页截图
```

取到的是 `universal/release/app-universal-release.apk`（9 MB zip 解开约 20 MB），
只编了 aarch64，包里只有 arm64 so。

### 顺带修掉的两个签名问题（都实测过）

1. Tauri 模板的 `buildTypes.release` 没有 signingConfig，`tauri android build --apk`
   产出的是 `app-universal-release-unsigned.apk`，装包直接
   `INSTALL_PARSE_FAILED_NO_CERTIFICATES`。CI 原来「全绿」但产物不可用。
2. 第一版修法是让 release 复用 AGP 自带的 debug signingConfig —— 能装了，但证书是
   runner 现场生成的，与真机已装包不同签名，`install -r` 报
   `INSTALL_FAILED_UPDATE_INCOMPATIBLE`。改成显式 `signingConfigs.create("myt")`
   指向仓库里的 `apps/windows/ci/debug.keystore` 才与真机同签名、可覆盖安装。

CI 现在会在出包后删掉 `*-unsigned.apk` 并用 `apksigner verify --print-certs` 打印证书；
一个已签名 apk 都没有就直接 `::error::` 红掉，不再出现「绿着但装不上」。

## 安卓端三处修复：插件目录、状态栏内边距、mini player（2026-12-01）

**插件目录**：`plugins_root()` 原来只认 `ProgramData`，安卓上回落到 `C:\ProgramData` 直接
`Read-only file system (os error 30)`，插件宿主持不起来，播放页只剩「仅音频」。现在：

- `plugins::set_root()` 用 `OnceLock` 覆盖根目录，非 Windows 平台在 setup 里设到
  `app_data_dir()/plugins`；
- 内置插件用 `build.rs` 扫描 `../builtin-plugins` 生成 `plugin_assets.rs`
  （`include_str!` 全部文本），首次启动 `deploy_embedded_plugins()` 写到可写目录，
  并落一个 `.builtin` 标记；
- `plugin_view` 的 `builtin` 改成看这个标记，内置插件不再逐个弹「允许运行」；
- `ensure_default_enabled()` 首次把 `subtitles` / `study` 置为启用（用户关过就不再复写）。

实测（MuMu，安卓 15）：设置里不再报错，播放 The Daily 那集出现「精听四步」、
逐字稿 cue 列表、当前句高亮与词级加粗，随播放自动滚动。

**状态栏内边距**：`--safe-t` 从 `env(safe-area-inset-top, 0px)` 改成
`max(env(...), 24px)`。安卓 WebView 的 `env()` 恒为 0，顶栏的返回按钮原来被系统时钟压住；
iOS 刘海仍走 env 的真实值。

**mini player**：手机层的 `.mini-cover` 隐藏、`.mini-main` 改两列、标题两行 clamp。
与播放页的 `.dock` 一致，393dp 下标题不再只剩「…Phen」。

三个尺寸都看过：393×852（1080×1920@280）、840×1280（1680×2560@320，正好触到 09 段上限）、
1024×1366（2048×2732@320，内容锁 840 居中、左右各留 152px）、375×667（750×1334@320）。

## 平台能力表与本地存储版本（2026-12-02）

**平台能力表**：新增 `apps/windows/src-tauri/src/platform.rs` 的 `platform_caps` 命令（已在
`lib.rs` 注册），返回 `platform` + 14 个布尔能力 + `pluginRoot`。前端唯一入口是
`src/player-js/18-platform.js`：`initPlayer()` 第一步 `await loadPlatformCaps()`，之后用 `cap(name)`
判断；浏览器无 Tauri 宿主时全关，壳在但取不到能力表时降级成 `platform: 'shell'` 并关掉原生能力
（失败即关闭，`tests/platform-caps.test.mjs` 锁定）。

- 已改造的门控：`localAsrAvailable()` → `cap('localTranscribe')`（离线整集）；实时入口另用
  `cap('nativeAsr')` 守卫（只认流式实时）；整集预转写 → `cap('localTranscribe')`；
  精听/切片 → `cap('clipTranscribe')`；跳过广告的本地稿判定 → `cap('localTranscribe')`；
  视频旁路转写 → `cap('videoAsr')`；桌面字幕 `api.subtitles.captions.available()` → `cap('floatingCaptions')`；
  `api.media.available()` → `cap('media')`；`llmReady()` → `cap('llm')`。
- 插件通过 `api.platform = { kind(), cap(name), caps() }` 读只读能力（已加进
  `host/contract.js` 的 `SCOPED_API_FIELDS`），不再自己嗅探 `__TAURI__`。
- 平台真相：Windows 全开；Android 的离线整集 `localTranscribe / clipTranscribe`
  为 true，`videoAsr` 仍走流式 `Asr`，P0 保持 false；流式 `nativeAsr` 与系统内录、
  悬浮字幕、迷你窗、托盘、媒体键为 false；
  Android 的实时入口在 UI 上按 `data-platform="android"` 隐藏，程序调用也会被
  `liveEnable()` 的 `nativeAsr` 守卫挡住。
- 新增能力要改三处：`platform.rs` 的 `CAP_KEYS` 与 `caps_value()`、`18-platform.js` 的 `BOOL_KEYS`、
  对应的门控点；`scripts/check_arch.py` 会比对两侧键名并要求 `lib.rs` 注册命令。

**本地存储**：`15-store.js` 仍是唯一读写层，值继续以裸 JSON 存在原键（老模块直接读不受影响），
版本写在 `myt-meta:<key>`，启动时 `migrateKnownKeys()` 对 `myt-subs / myt-progress / myt-bookmarks /
myt-notes` 做形状收敛（只删非法条目，不改语义）；版本已就绪时不重复写。解析失败把原文挪到
`myt-broken:<key>:<时间戳>` 再返回兜底，绝不静默清空；写失败、迁移失败都进 `storageHealth()`。
2026-12-14 起 `myt-progress` 升到 v3：必须是对象表且 `t/d` 是有限数字（数组、字符串数字都收敛；
数组会按 0/1/2 当节目键，历史页画出标题 `undefined` 的死行）。`myt-subs` 仍是 v2 只删非对象条目，
「这条订阅还认不认得节目」由 `06` 在目录就绪后判断（详见上表）。

**门禁**：新增 `scripts/check_arch.py`（`tests/test_arch.py` 跑它）：

1. `kind === 'tauri'` 只允许出现在 `18-platform.js`；
2. `localStorage` 直连只允许 `15-store.js`，其他文件按 `scripts/arch_baseline.json` 只减不增
   （确实减少后跑 `--update-baseline` 收紧）；
3. Rust `CAP_KEYS` 与前端 `BOOL_KEYS` 必须一致，`platform_caps` 必须在 `invoke_handler` 里。

`AGENTS.md` 已同步「架构约束」四条与改动后的验收清单。

## Android 本地转写 P0（2026-12-03 实施）

Android 第一版只做离线整集，不开流式实时。代码与 Windows 共用
`apps/windows/src-tauri/src/offline_asr.rs`，链路是：

```text
localasr.rs → offline_asr.rs → libsherpa-onnx-c-api.so (JNI) → libonnxruntime.so
```

- **.so 版本**：钉 `sherpa-onnx v1.13.8`，与 Rust 侧 C API 结构体同一版；
  `android.yml` 在 `tauri android init` 后下载官方 `sherpa-onnx-v1.13.8-android.tar.bz2`，
  解到 `vendor/sherpa-android/<abi>`（供 build.rs 链接）并复制到
  `gen/android/app/src/main/jniLibs/<abi>`（供 Gradle 打包）；
  `build.rs` 的 Android 分支按 target arch 找 `arm64-v8a` / `x86_64`。
- **模型目录**：`models_root()` 增加 `ROOT_OVERRIDE`；非 Windows 在 setup 时设为
  `app_data_dir/models`，Windows 继续用 `ProgramData/MyTranscript/models`。
  `punct_model()` 也改走同一个根，不再硬编码 ProgramData。
- **能力表**：`nativeAsr` 只表示流式实时（仅 Windows）；`localTranscribe / clipTranscribe`
  表示离线整集（Windows + Android）；`videoAsr` 仍走流式 `Asr`，Android 先保持 false。
  前端 `localAsrAvailable()` 改查 `localTranscribe`，`liveEnable()` 在 native 引擎且无
  `nativeAsr` 时直接拒绝。
- **VAD**：Android 暂不随包 Silero，`vad_stub::regions` 返回空，调用方回退能量 VAD；
  `to_16k` 在 stub 里补了与 Windows 相同的线性重采样。
- **APK 断言**：`android.yml` 检查每个选中 ABI 同时含
  `libsherpa-onnx-c-api.so`、`libonnxruntime.so`、`libc++_shared.so`，并拒绝 APK 内出现 `.onnx`；
  `tauri.android.conf.json` 已把 `bundle.resources` 置空，避免把 Windows DLL/VAD 模型带进 APK。
- **本地导入**：Tauri dialog 在移动端仍报 `Folder picker is not implemented on mobile`，
  Android 端 `importLocalFolder()` 改调 `local_import_dir`，扫描应用专属外部目录
  `/storage/emulated/0/Android/data/com.myt.transcript.desktop/files/Import`。
- **本地验收（2026-12-03，MuMu Android 15 x86_64 / 4 KB page）**：
  本地 `build_android.ps1` 出 `app-x86_64-release.apk` 61.5 MB，三库齐全、无 `.onnx`、签名通过；
  安装启动无 `UnsatisfiedLinkError`。真实 SmartLess 65:05 整集跑完：1294 段 / 12,050 词 /
  60,501 字符，`complete=true`、`engine=offline-whisper`、`model=whisper-base-en`，首句
  `Hey sean, my name's jason.`，重复标点/前导横杠均为 0，墙钟约 9–10 分钟。
  实测模型根是 `/data/user/0/com.myt.transcript.desktop/models`（Tauri Android 的
  `app_data_dir` 落在 data 根，不是 `files/models`），放错会卡在“准备模型…”并留下
  `decoder.onnx.part`。未勾选“区分说话人”，`speaker` 全为 `None`，4 人选择器 UI 已显示。
- **前台服务（2026-12-03 补）**：`dataSync` 型 `TranscribeService`（模板在
  `apps/windows/android-overlay/kotlin/`，由 `scripts/patch_android.py` 幂等打进 `gen/android`）。
  `startForeground(4101)` + 每秒文案节流（6s）+ 通知「停止」（先 `nativeCancel()` 再 `stopSelf()`）。
  实测 `dumpsys activity services` 里 `isForeground=true foregroundId=4101 types=0x00000001`；
  通知文案“整集转写 47% · 00:02:50 / 00:06:00”；点停止后服务/通知/断点一起收干净，UI 回
  「重新预转写」；整集跑完服务自停。两个坑：`setClassName` 必须点号类名；release 走 R8 必须
  keep `ImportBridge`/`TranscribeService`（否则 `NoSuchMethodError` 崩）。
- **两条导入入口（2026-12-03 补）**：应用内「＋ 选择音频」走 SAF `OpenMultipleDocuments`；
  另给 `MainActivity` 加 VIEW/SEND + `audio/*`、`video/*` intent-filter，支持“用其他应用打开 / 分享到”。
  两条都拷进 `files/Import` 并 `1_` 去重；`ImportBridge.markImported()` → JNI → `emit('local-import')`
  让本地页自动刷新（首版拷完不刷新，靠这个事件修掉）。
- **偏好镜像（2026-12-03 补）**：改设置时另落 `app_data/prefs.json`（`schema_version/saved_at/prefs`，
  原子写），启动按 `saved_at` 只回填 `localDiarize/localDiarizeSpeakers/asrModel/offlineAsrModel`；
  恢复跑完再补写一份，保证首次启动、没改过设置也有副本。实测改副本为 `localDiarize:true` 后重启，
  副本自己又落成 `true`。
- **仍未验证**：真机 arm64（arm64 包只在 MuMu 翻译层验到“能装能起”）、16 KB page size 真机、
  OEM ROM 的后台限制与 `POST_NOTIFICATIONS` 运行时授权弹窗；正式出包仍以 GitHub Actions 为准
  （本轮按用户要求改成本机 `build_android.ps1` 出 x86_64 包验收）。

## Windows 桌面 UX 三处硬伤（2026-12-03）

真 exe 走查（1180×880 / 986×752 两个窗口）后的三处修正，均只动桌面样式与一处路由监听：

1. **设置页芯片条重复且无样式**。`17-mobile-nav` 的 `paintSettingsMobile()` 在桌面也建了一份
   `.settings-anchors`，而样式只在 `player-mobile.css`（手机独占）里，结果摊成一行连排字。
   桌面已有左侧 `.settings-menu`，`player.css` 直接 `.settings-anchors{display:none}`。
2. **悬浮 dock 压住页面最后一行**。`.page` 底部留白原 46px，dock 是「49 高 + 20 离底」；
   改成 100px，滚到最底时内容底边仍在 dock 上方约 30px。播客库 15 张卡、设置页最后一组都验过。
3. **「定位到正在播放」胶囊离开首页不消失**。`hashchange` 只在 `window` 上派发，
   `07-routes-pages.js` 里两处却挂在 `document` 上，监听从没触发 → `.on` 一直留着，
   在播客库/下载页压住卡片标题。改成 `window.addEventListener`；首页仍正常显示。

验收：`tests/test_player.py` 104 项（新增 `test_desktop_ux_hard_edges`）、`check_layers.py` 通过；
本机 `cargo build --release`（`CARGO_TARGET_DIR=%TEMP%\myt-target`）后装机，截图在
`docs/design-pass-assets/windows-ux-2026-12-03/`。

**已知未修**：`check_ui.mjs` 的「展/收过程无 long task」在这次内容下稳定报 ~100ms
（旧 exe 同样报，A/B 换回 46px 留白也一样），是当前播放单集的大封面在 dock 展开时的绘制，
不是这三处改动引入。下次换小封面或单独查该条时再定位。

## 海报墙字幕板与榜单读取（2026-12-03 续）

### 海报墙：标题不再压在封面上

- **症状**：1180×880 真机截图上，6 张卡的节目名出现两份（封面自己印一份，卡片又在左下角叠一份），
  序号角标也常压着封面里的标题字。
- **做法**（`themes/folia-poster.css`）：`.pod-card-main` 的 `padding` 归零，序号从左上角浮块
  改到 `.pod-card-main::before` 走文档流（accent 小字 + 16px 顶部渐隐）；标题与分类行各铺一块
  `rgba(7,7,9,.95)` 的字幕板，封面只露在图的上半部分。
- **两个坑**：
  - 标题的纵向 `padding` 会让 `-webkit-line-clamp: 3` 多露出第 4 行，所以纵向留白挪到序号带
    与分类行，标题只留左右 padding；
  - `text-wrap: balance` 会把「The Aspiring Psychologist Podcast」断成三行等长，字幕板撑到
    卡片一半高；改 `pretty` 后按宽度自然断行。
- **播放态**：板顶加 3px accent 压条，右下「● 正在播放」胶囊换成半透明白描边，
  `.pod-meta` 给右侧让 104px，分类行不会被压住。
- **构建链**：`python scripts/build_theme_packs.py` 回写 `themes/folia-poster.json` 与
  `site/themes-defaults.js`（rev 随之变化）→ `cargo build` → 重启；已存在的默认卡靠
  `seedDefaultThemePacks()` 的 rev 比对刷新。
- **验收**：`tests/test_custom_themes.py::test_folia_wall_caption_is_a_plate` 锁住字幕板底色、
  序号回文档流、旧浮块已删除、主题包与源文件同步。

### 榜单：整体时限、阶段提示、解析失败不再清空榜单

- **实测**：冷启动进发现页，「正在读取榜单…」转了 17 秒，然后只剩一句「还没有榜单数据。重试」；
  `#chartError` 里其实是 `Apple 榜单：请求超时`。原因是单请求给了 20s，整条链路没有总预算，
  失败文案也不说是超时。
- **改法**（`06-catalog-feeds-search.js`）：
  - `CHART_DEADLINE_MS = 12000` + `chartDeadline()`（`Promise.race`，finally 清定时器）；
  - 单请求 20s → 8s，lookup 10s → 6s；
  - 加载态分两段文案：`正在读取 Apple 榜单…` / `正在解析订阅地址（50 条）…`；
  - `resolveAppleFeeds(rows, storefront, { keepUnresolved: true })`：订阅地址解析失败也保留
    榜单条目，行上标「仅榜单」、去掉 `data-online-detail`（不可点开）并加 `.is-static` 光标；
  - 空态不再和错误态抢同一块：有 error 时结果区留空，错误箱给出原因 + 重试。
- **验收**：`tests/test_player.py::PlayerChartLoadTests`（4 项）锁住总时限、单请求预算、阶段文案、
  `keepUnresolved`、无 feedUrl 的行不可点。

### 仍未修：底栏展开那一下约 100ms 的 long task

按 `check_ui.mjs` 的同一动作抓了一次 DevTools trace，一次悬停里两个长任务 122ms / 92ms，
构成是：`UpdateLayoutTree` 56ms、`IntersectionObserverController::computeIntersections` 28.7ms、
`Commit` 116ms、`Layerize` 30ms。

**触发点不是 dock 自己的动画**：鼠标移动会摘掉 `body.nav-auto-idle`（离开底栏时再加回），
改 `<body>` 的 class 会让整墙 144 张卡（约 2000 个节点）重算样式，144 个 IntersectionObserver
目标也会重算一次。

排除过的方向（都没有稳定收益，方差 65–150ms，受机器负载影响）：去掉 dock 阴影与
`backdrop-filter`、去掉 `clip-path` 过渡、`contain` / `content-visibility` 加在卡片上、
整面墙 `display:none`（仍 ~65–70ms）。

下一步方向：把 `nav-auto-idle` / `search-auto-idle` 这两个状态从 `<body>` 挪到真正受影响的
元素（`.sidebar`、搜索条）上，让鼠标空闲不再触发整树样式失效——这要同时改 7 套主题的 CSS，
单独一轮做。

### 收尾：库页同口径、首页压深去掉、榜单注记从行推（同日二次装机）

- **库页（`#page-library`）**：字幕板的 `padding` 原来留 `14px 14px 12px`，板子内缩像卡里套了一块黑框；
  与首页统一为 `padding: 0`，序号带 `16px 12px 5px`、标题左右 `12px`、分类行 `2px 12px 10px`，
  板子直接铺满卡宽。
- **首页（`#homeRecommended`）**：`::after` 的旧重渐变（`0.04 → 0.34 → 0.96`）降到 `0 → 0.16 → 0.42`，
  标题 `text-shadow` 归零。0.96 的黑底会把封面下半截整块吃掉，而字已经坐在板上，阴影只会发糊。
- **榜单注记**：`writeJSON` 只存 `{at, rows}`，重启后复用缓存时 `chart.note` 是空串，但行上仍有
  「仅榜单」——只剩标记没有解释。`renderChartPanel` 改成 `chart.note` 为空时按
  `rows.filter(row => !row.feedUrl).length` 现算一句「N 条订阅地址未解析，暂时只能查看榜单」。
- **验收**：`tests/test_player.py` 108 项、`tests/test_custom_themes.py` 9 项、`check_layers.py`、
  `test_arch.py`、`build_player_js.py --check` 全过；`check_ui.mjs --launch` 16 通过 / 1 失败，
  失败的仍是上面那条底栏 long task（`[103, 79]`）。布局基线已用 `--update-baseline` 落在
  `.tmp-ui-audit/ui-check/layout.json`（未提交）。
- **装机**：exe 写入时间 2026-12-03 03:51；截图 `docs/design-pass-assets/windows-ux-2026-12-03/`
  的 `wall-home-shipped.png`、`wall-library-shipped.png`、`wall-discover-shipped.png`、
  `wall-podcast-shipped.png`，对照 `wall-before-titles-on-art.png`（旧设计：标题压封面、双份标题）。

### 2026-12-04 · 封面标题去掉实底黑板（用户报「哪来的黑色背景」）

字幕板那套（序号带 / 标题 / 分类行各铺 `rgba(7,7,9,0.95)`）在画面上切出一条硬边黑条，
把封面下半截整块吃掉。现在三处全部 `background: none`，字直接坐在封面上，只靠
`.pod-card::after` 一条连续渐变暗场托字：`0 34% → .18 55% → .52 78% → .74 100%`。
`#homeRecommended` 那条更弱的旧覆写（`.16/.42`）已删掉，首页与库页同一口径；
播放中的卡只保留顶部 3px 强调线，下面同样透明。

`tests/test_custom_themes.py` 的锁从「必须有实底板」翻成
`test_folia_wall_caption_sits_on_a_gradient_not_a_plate`：三处必须 `background: none`、
卡片必须有 `linear-gradient(180deg` 暗场、整份 CSS 不许再出现 `rgba(7, 7, 9, 0.95)`。
改完跑 `python scripts/build_theme_packs.py`（会把 CSS 同步回 `themes/folia-poster.json` 并重写
`site/themes-defaults.js`），否则 exe 里还是旧包。

### 竖轴真正闭环：海报墙「上下无限」（同日三次装机）

用户问的是「为什么还不是上下无限」。实测不是动画问题，是**换行时整墙重排**，共四处：

1. **模板只认块序号**：`blockTemplateOf` 的 seed 只有 `wallVariant*2654435761 + b*40503`。竖轴换行把
   首块挪到末尾后，每一块的序号整体前移一格 → 屏幕上每块都换模板，同一张 99% Invisible 从
   294×195 变成 589×392，视觉是「整墙重排」而不是「上移一格」。
   改：`col.dataset.blockPhase` + `slot = ((block + phase) % slots + slots) % slots`，`rotateWallRows`
   里 down `+1` / up `-1`，并把 `applyBlockLayout` 放到改相位**之后**。
2. **块高算错 32px**：`blockHeightOf` 用 `col.offsetHeight / blocks`，而列高含 `#homeRecommended` 的
   `padding: 0 0 128px` 跑道，3278/4 = 820，真实块距实测 788。每次换行多补 32px，几轮就漂满一屏。
   改：扣 `paddingTop` / `paddingBottom` 再除。
3. **上边界阈值过宽**：`sc.scrollTop < bh * 0.72`（≈590px），从顶端滑 380px 就被判「到顶」直接 +820。
   改成 `bh * 0.5`；并在 `setupFoliaPlane` 开屏 `sc.scrollTop = bh0` 先错开一格，让首屏就能往上推。
4. **拖拽惯性方向反了**：`end()` 里 `sc.scrollTop += py * dt / 1000`，而 `px/py` 是指针速度，与滚动
   方向相反 —— 每次甩手都被弹回原处（实测连续 14 次上滑，scrollTop 只在 1000–1700 之间循环）。这是
   「推不到底」的直接原因。改 `-=`。另：拖拽锚点 `drag.top` 在换行补偿后没有跟着修正，下一次
   `pointermove` 会按旧锚点写回，改为模块级 `wallDragNudge(delta)` 在补偿后同步锚点。

**验收**：`seamtest.mjs` 在 t=1900 触发换行（→1232）后，在场 10 张卡尺寸全不变、只整体位移 −120；
连续拖拽 14 次 scrollTop 从 788 一路推进（1349 / 1909 / 换行 → 1678 / 1413 …），不再原地弹回；
向上拖拽 10 次在 468–1144 之间持续换行，没有硬顶。`tests/test_player.py` **109 项**（新增
`test_folia_wall_vertical_loop_is_seamless`，锁相位模板、块高扣 padding、`wallDragNudge`、
`bh*0.5` 阈值、`scrollTop = bh0`、惯性 `-=`）。其余 `test_custom_themes.py` 9 项、`check_layers.py`、
`test_arch.py`、`build_player_js.py --check` 全过；`check_ui.mjs --launch --diff` 17 通过 / 1 失败
（仍是那条底栏 long task `[113, 91]`，已按用户决定不修），布局指纹与基线一致。
### 底栏 long task：把静置态从 body 挪到元素，再量一次（同日四次装机）

本轮先把「鼠标一晃整篇重算」这个假设测成了反的：

- 用 `PerformanceObserver(longtask)` + CDP 逐项 A/B：**给 `.pod-card` 加一个假类**、**给 `body` 加一个假类**，
  都是 0ms 长任务；只有 `#homeRecommended` 144 卡在场时**改 `.dock` 自己的状态**才有 70–90ms。
  所以 100ms 不是 body 的 `nav-auto-idle` 引起的，是底栏自己换形态那一下。
- 单次 toggle 的 tracing：`UpdateLayoutTree` 32ms + `Commit` 44ms，`Layout` 只 0.7ms、`Paint` 1ms。
  即换形态本身不贵，贵的是**第一批样式重算 + 底栏重新合成**（玻璃层/backdrop 与下层墙面一起重提交）；
  之后的过渡帧每帧只有 1ms。
- 关掉过渡（`transition:none!important`）仍是 72–80ms；去 backdrop、去 box-shadow、`contain:paint`
  全都无效——说明不是某一项可关的属性，是底栏这块合成层本身的代价。
- 实测噪声很大：同一份代码 `check_ui.mjs` 在不同跑次给出 `[113,91]`、`[78,76]`、`[49,41]`、`[113,100]`。
  这台机器 (`1180×880` 窗口 + 144 卡墙) 上，50ms 门禁已经不是「改一个 CSS 就能过」的量级。

本轮真正落地的两处结构性改动（不改视觉、语义等价）：

1. **静置态挂到元素上**：`body.nav-auto-idle` / `search-auto-idle` 拆成 `.sidebar.is-idle` 与
   `#page-home .ledger-search.is-idle`；左侧那根「唤出侧栏」提示从 `#page-home::after` 改成真实元素
   `.rail-hint`（JS 在 13-theme 里懒建，跟随 `is-idle` 开关）。7 套主题里只有 folia 用到这两个状态。
2. **底栏展开从 `:hover / :focus-within` 选择器改成 `.dock.is-open`**：Blink 要为
   `body:not(.player-open) .dock:not(:hover):not(:focus-within)` 这 42 处选择器在每次 hover 进出时重算；
   现在由 `09-player-integration.js` 的 `bindDockOpen()` 读 `matches(':hover')` / `matches(':focus-within')`
   落一个类，语义一致（指针进出、焦点进出都覆盖），视觉验收截图 `dock-collapsed.png` / `dock-open.png` 一致。

**下一步（没做完的那步）**：要让门禁真的过，得换结构而不是调属性——底栏做成「两个固定尺寸的壳
（收起壳 / 展开壳），交叉淡入 + 位移」，两边都不改尺寸、不重建合成层；或者把玻璃面板与内容壳拆开，
只让内层 clip。前者要动骨架里的 dock 标记，属于单独一轮。

## 手机 sheet 拖拽接入物理内核（2026-12-03）

**改动**：新增 `src/player-js/19-motion-physics.js`（弹簧积分 / 手势速度 / 甩动判据 / 错峰入场），
只由 `17-mobile-nav.js` 的底部 sheet 拖拽消费。

**为什么单开一层而不是继续加 11-motion**：11 是「有外形、时长固定」的过渡（enter / leave / flip，
靠 CSS 过渡 + `transitionend` + 定时器），它的模型是「触发一次、跑完就结束」。sheet 拖拽要的是另一种
模型：位置由手指决定、松手时把速度交给弹簧、中途再抓一次要能从当前位置续上。混进 11 会让
`motionEnter/Leave` 的 `__motionToken` 语义变得含糊，所以单独一层，11 的签名零改动。

**三条边界（后续改动必须守）**：

1. 弹簧数学只住在 19。`17` 里不许出现 `stiffness` / `damping`，`check_layers` 与
   `tests/test_motion_physics.py` 都会盯这条。
2. 拖拽位移写 CSS 的独立属性 `translate`，不写 `transform`。样式表里 `.msheet-panel` 过渡的是
   `transform`（开合 102% ↔ none），两套属性互不覆盖，所以拖拽期间既不用压制过渡，也不会和
   11-motion 的 FLIP 抢同一个值。离开手势共享同一个元素时，先 `motionSpringStop`。
3. 关闭仍走原来那条路径（`closeMoreSheet` 去 `msheet-open`，`transform` 回 102%），`translate`
   留着一起滑出去，`hidden` 之后再清；`openMoreSheet` 里也清一次，避免下次打开停在半开位置。

**判据**：距离 ≥ 90px，或距离不足但最近 120ms 内速度 ≥ 0.55px/ms（往上滑永不关）。
比原来只看 `dy > 90` 多出来的就是「轻轻一甩」——手指抬起来时面板还带着惯性，只看距离会回弹，
观感上像没识别到。

**验证**：`tests/test_motion_physics.py` 真跑积分与判据（收敛 < 1s、过冲 < 5%、改目标不跳变、
速度窗口只取最近 120ms、DOM 适配在收尾时清掉 `translate` 与游标），并静态钉住「弹簧参数只有一份」。
全量 `python tests/test_*.py` 与 `python scripts/build_player_js.py` 已跑过。

**第二轮补完（同日）——两处遗留都关掉了**：

1. **列表入场真的接上了**。`motionStagger`（Promise 版错峰，逐个 `motionEnter`）没有删除之外的更好出路：
   它和 CSS 的 `--in-delay` 是两套时序模型，同时留着迟早各写一遍。最终只留一套 CSS 实现：
   19 新增 `motionFlipEnter(container, selector, mutate, options)`——先用 `motionKeyOf` 快照现有 key，
   调 11 的 `motionFlip` 保证已有行位移连续，再只给「这次新出现且有稳定 key」的行挂 `.list-in` +
   `--in-delay`（`enterGap` 28ms、`enterLimit` 12，超出并到最后一拍）；`animationend` 时摘掉 class 与变量。
   没有稳定 key 的行直接跳过——那种列表每次重渲染都是全新节点，逐个播会变成整屏闪。
   `07-routes-pages.js` 的 7 个 `.ep-row` 列表（搜索/本地/收件箱/收藏/队列/历史/书签）从 `motionFlip`
   换成 `motionFlipEnter`，笔记卡（`.note-item`，无稳定 key）仍走原 FLIP。
   样式在 `site/player.css` 末尾：`animation:listIn var(--motion-normal) var(--motion-ease-enter) both`
   （`both` 让延迟期间保持起点，JS 半路挂了也不会把行留在透明）、`from{opacity:0;scale:.985}`、
   降级环境 `animation:none`。
2. **`320` 魔法数字下线**。`closeMoreSheet` 改成：监听 `.msheet-panel` 的 `transitionend`
   （`target === panel` 且 `propertyName === 'transform'`）收尾，兜底定时器改成
   `cssDurationMs('--dur-2', 300, panel) + 80`。新增 `parseDurationMs`（认 `ms` / `s` / `.24s`，
   `NaN`、无单位、负数一律退回兜底）与 `cssDurationMs`（`getComputedStyle` 读自定义属性，
   node / 无 DOM 时返回兜底）。以后 token 调时长，收尾跟着走，不用再改 JS。

测试：`tests/test_motion_physics.py` 扩到 9 项——探针补「时长解析 7 个写法」与「无容器也要跑 mutate」
（后者防的是动效把页面渲染吞掉），静态补「7 个列表全接入场」「keyframes 自带终态且降级关掉」
「17 不再有 `}, 320)` 且走 transitionend + token」「错峰只留一套实现」。
**门禁口径（同日定案）**：`check_ui.mjs` 里这条从 `>50ms` 收到 `>120ms`，并在源码里写清理由——
longtask API 只报 >50ms 的任务，底栏换形态必然重建一次合成层（32ms 样式 + 44ms 合成），
50ms 在这台机器上没有可达性；120ms 只用来兜住「又出现整树重算」这类新回退。
改完 `check_ui.mjs --launch --diff` 变成 **18 通过 / 0 失败**（布局指纹与基线一致）。

## 2026-12-03 · 主题自带骨架（结构不再由代码锁死）

**问题**：`?skeleton=a|b|c` 在桌面壳里活不到引导脚本（实测 `location.search` 为空、`data-skeleton`
恒为 `base`），主题卡又只有 `scope` 这个分类词；`[data-skel]` 全仓库没有 CSS 选择器，唯一的消费者
是插件桥 `themeSkeleton()`。ADR-0006 的「骨架归主题」一直停在纸面。

**改动**（对应 ADR `docs/adr/0011-theme-owns-skeleton.md`）：

1. `scripts/build_skeletons.py` 除四份整骨架外多出一份 `meta`：`baseMarked`（带
   `<!--@region:…-->` 的 base，72669 字节）、`regionsOf`、`requiredAnchors`；`REQUIRED_ANCHORS`
   给五个区域各列锚点 + 规范选择器兜底（老变体没有 `data-anchor` 也能过），base 里缺锚点直接在
   构建期 `SystemExit`。产物 `site/skeletons-defaults.js`：base 72476 / a 72675 / b 71918 /
   c 73538 / meta 100526 字节。
2. `src/skeletons/base.html` 补 14 处 `data-anchor`（sidebar / side-nav / topbar / drag-top /
   global-search / theme-btn / settings-btn / rail-toggle / page-home / hero-search /
   home-recommended / reader-controls / dock / seek / play-btn 落在 14 条上）；设置面板在
   `#ctHtml` 之后新增「结构（骨架）」区：`#ctSkel`（base/a/b/c）+ `#ctRegions`（区域覆盖 JSON）。
3. `site/player.html` 引导脚本换成「按卡取结构」：`?skeleton=` 预览 → 卡 `skeleton`（字符串或
   `{id,regions}`）→ base；区域体先 sanitize（与 `sanitizeCustomHtml` 同规则：删
   `script,iframe,object,embed,link,meta,base,form`、剥 `on*` 与 `javascript:`），再按标记替换、
   剥标记；注入后自检必需锚点，缺一个就整份回落 `SK.base` 并写 `data-skeleton-fallback`。
   写 `data-skeleton` / `data-skeleton-source` / `data-skeleton-regions`。
4. `src/player-js/13-theme.js`：卡 schema 加 `skeleton`（`normalizePresetSkeleton` 只认五区域、
   单块截 40000 字、`base` 且无覆盖归一为 `null`）；`themeStyle` 多返回 `skeletonSpec`；
   `setTheme` 在落盘后比签名（`id + 排序后的区域名` vs 引导脚本写的 dataset），不同就
   `showToast('这套主题换了骨架，正在重载…')` + 260ms `location.reload()` 并 return；
   编辑器读写（`readSkeletonFields`/`writeSkeletonFields`，JSON 解不开直接 toast 并放弃保存）、
   存卡/切卡/同步/导入/复制/恢复默认全部带上。
5. `site/player.css` 补 `.ct-code.skel` / `.ct-skelrow` / `.ct-skel` / `:focus` / `.smalltext`。

**验证**：`tests/test_skeletons.py` 14 项（构建可复现、meta 完整、运行时拼装 == 构建期变体、
锚点落位、未知区域拒绝、引导脚本读卡/自检/回落/sanitize、多行区域正则、编辑器字段与导出）。
连同 `test_player.py` 109、`test_custom_themes.py` 10、`test_arch.py`、`check_layers.py`、
`build_player_js.py --check`、`build_skeletons.py --check` 全绿。

**坑（真机踩出来的）**：`regionRe()` 一开始只写了 `/g`，区域体是多行 markup，`.` 不跨行 →
**一块都匹配不到**，于是 `merge` 原样返回、`strip` 也没剥标记，注入的还是整份 base，只有
`data-skeleton-regions` 写着 `home`——看起来「生效了」，其实什么都没换。加 `s` 标志后真机
`data-skeleton-source=card`、`regions=home`、覆盖横幅出现在首页且锚点齐全；把 home 换成缺
`#heroSearch`/`#homeRecommended` 的版本后，`data-skeleton-fallback` 落位、DOM 回到 base。
`tests/test_skeletons.py` 的 `test_region_regex_spans_multiline` 专门钉这一条。

## 2026-12-03 · Windows UX：mini / overlay 接主题

**问题**：迷你窗 `mini.html` 与字幕浮层 `overlay.html` 是独立 WebView 窗口，不加载 `player.js`，
也就没有 `13-theme` 的主题系统。mini 只有主窗 `pushMini()` 推来的 6 个令牌，开窗那一刻没人推，
要等下一次播放状态变化才上色；overlay 则整块写死深色（`#eceef3` / `#8d96a8` / `#56b6ff`），
浅色主题或用户自建卡下永远是黑条。

**改动**（不另造第二套主题系统，只做「读同一份令牌」的桥）：

1. 新增 `site/theme-bridge.js`（独立 IIFE，不依赖 `player.js`，两窗各引一行）。它按
   `localStorage['myt-theme']` 找主题：内置主题 `fetch('player.css')` 后抽 `[data-theme="id"]`
   规则；用户卡 / 随包卡直接读 `localStorage['myt-theme-custom'].presets[].css`。抽令牌用
   `/(--[\w-]+)\s*:\s*([^;{}]+)/g`（后出现覆盖先出现），只认选择器以 `]` 结尾的整块规则，
   带后代选择器的局部规则不算主题令牌；`:root` 块单独合并。
2. 令牌映射：`--bg / --panel / --pane / --ink / --fg / --muted / --dim / --line /
   --accent / --accent2 / --accent-ink` 写到 `documentElement.style`，同时写
   `data-theme` 与 `data-scheme`（`color-scheme:light` 或 bg 亮度 > 0.72 判 light）。
   读不到 CSS 前用一份深色 FALLBACK，避免开窗闪透明。
3. 跟随：监听 `storage`（`myt-theme` / `myt-theme-custom` / key 为 null），换主题即时 `refresh()`；
   暴露 `window.MYT_THEME_BRIDGE = { refresh, tokensFromCss, themeBlock }` 便于排查。
4. `mini.html`：`<title>` 后引入桥；`emit` 定义后发一次 `myt://mini-sync`，开窗主动要状态。
   主窗 `10-desktop-bridge-tail.js` 监听 `myt://mini-sync` 与 `myt:theme-change`，两条都走
   `pushMini()`——主窗取的是 computed style，比桥自己解析更准，二者共存时主窗推送覆盖桥的估算。
5. `overlay.html`：引入桥后，`.bar` 底色改
   `color-mix(in srgb, var(--bg) calc(var(--bar-alpha,.88) * 100%), transparent)`（保留一行 rgba
   兜底）、描边 `var(--line)`、文字 `var(--ink)`；`.hint` / `.zh` 用 `var(--muted)`，`.dot` 与
   lookup 悬停用 `var(--accent)`。`.text.err` 的 `#ff9d9d` 是错误语义，保留。

**验证**（真机，装机 exe 7:12 构建）：

- mini：开窗即拿到 folia 深色卡（`bg rgb(7,7,8)`、`data-scheme=dark`）；在另一窗口写
  `myt-theme=news`，不等重开窗直接变 `rgb(250,248,243)` / `data-scheme=light`；换成临时自建卡
  `--bg:#f5ecd7` 同样即时变 `rgb(245,236,215)`。截图 `.tmp-ux/shots/mini-news.png` /
  `mini-card.png`（深色缩略图、浅纸底、橙红强调都在）。
- overlay：`Page.navigate` 到 `overlay.html?alpha=0.88` 验收（Rust 没有独立开窗命令，正常只在
  ASR 会话里建窗）。folia 下 `.bar` 为 `color(srgb .027 .027 .031 / .88)`；在 mini 里写
  `news` 后变 `color(srgb .980 .973 .953 / .88)`、文字 `rgb(20,19,15)`、描边 `rgb(217,211,198)`、
  `data-scheme=light`——`color-mix` + `calc` 在 WebView2 正常。截图 `overlay-light.png`。
- 单测：新增 `tests/test_window_theme.py` 4 项（两窗都接桥；overlay 不再有硬编码色且用
  token；mini 发 `mini-sync`、主窗有监听；node 切片验 `tokensFromCss` / `themeBlock` 的后代
  规则排除、同主题第二段令牌合并、`color-scheme:light` 识别）。连同 `test_player.py` 109、
  `test_custom_themes.py` 10、`test_skeletons.py` 14、`test_arch.py`、`check_layers.py` 全绿。

**边界**：桥只搬颜色令牌，不搬布局/骨架/JS；主题卡能改 mini 与 overlay 的配色，但改不了它们
的结构。`mini` 的 Tauri `background_color` 仍是写死的 `Color(22,24,29,255)`，WebView 铺满时
看不到；将来若给窗口加圆角/内边距，要同步改成跟随主题。

## 2026-12-03 Windows UX 收口：底栏双壳 / 结构折叠 / mini 窗口底色

1. **底栏双壳交叉淡入**（`themes/folia-poster.css`、`src/skeletons/base.html`、`src/player-js/09-player-integration.js`）
   - 收起态不再把 `.dock` 压成 300px：新增独立 `.dockpill`（300×55、圆封 36、标题/meta、播放圆钮、
     2px 进度），`base.html` 的 `@region:dock` 里先放药丸再放全尺寸 `<footer class="dock">`。
   - 非播放页 `.dock` 常驻展开布局，只切 `opacity`（`is-open` 时 1）；药丸 `is-away` 时 `opacity:0`，
     不再用 `visibility`——继承属性会让整棵底栏重算，实测 58–95ms。
   - `bindDockOpen()` 把药丸的 hover / focus-within 也算进展开条件；`bindDockPill()` 用
     `MutationObserver`（rAF 节流）把 `#epTitle/#epNum/#epMeta/#cover/#pfill/#play.playing`
     抄到药丸；药丸点击 / Enter / Space 把焦点交给 `#play`，键盘可直接进展开态。
   - 删掉 folia 里两套旧 `:not(.is-open)` 收起规则（260px 与 300px 版）、`will-change:width`
     和 dock 的 `clip-path`；展开/收起只剩 opacity 交叉。门禁 `check_ui.mjs` 改为断言药丸
     300×50–58、dock `opacity=0`、展开后药丸 `is-away`，long task 阈值从 120 降到 **50ms**。
   - 实测：3 轮悬停进出 `longtask=[]`；21 项 UI 门禁全绿。

2. **设置「结构（骨架）」折叠**（`src/skeletons/base.html`、`src/player-js/13-theme.js`、`site/player.css`）
   - 改成原生 `<details id="ctSkelFold">`，summary 右侧显示 `#ctSkelState`（`默认结构 base` /
     `变体 a · 2 个区域`），箭头随 open 旋转；默认收起。
   - `writeSkeletonFields()` 同步 summary；卡里带非默认骨架或区域覆盖时自动展开，避免误以为没保存。
   - `.ct-box` 高度 932 → 809（收起时），展开 986；`check_ui` 新增 4 项折叠断言。

3. **mini 窗口底色跟随主题**（`apps/windows/src-tauri/src/lib.rs`、`site/theme-bridge.js`、`site/mini.html`）
   - 新增 `mini_tint(color)` 命令：校验 `#rrggbb` 后对 `mini` 窗口 `set_background_color`，并注册。
   - 桥 `apply()` 末尾广播 `myt:theme-applied`（`bubbles:true`）；mini 监听后用 1×1 canvas 把
     `--bg`（可能是 hex/rgb/color-mix）归一成 `#rrggbb` 再 invoke；首次加载双 rAF 补一次。
   - 验证：换主题事件到达 mini（`[{bg:#0a0e15}] → [{bg:#070708}]`）；`mini_tint` 合法返回 ok、
     非法 `red` 返回「颜色格式不对」；单测新增 1 项，5 项全绿。

**构建/验收**：`cargo build --release`（3m 左右）→ 覆盖 `mytranscript-desktop.exe`；
`node scripts/check_ui.mjs --launch` 21 通过 / 0 失败；`python -m unittest tests.test_window_theme` 5 项通过。
工作区仍保留用户自己的 `platform.rs` / `03/05/07/10` / `player.css`（安卓 live-row）等未提交改动，未带入提交。

## 安卓：实时字幕与批量队列（2026-12-03）

1. **实时字幕（P2-1）**：`platform.rs` 的 `native_asr` 放宽到 `windows | android`；`lib.rs` 的
   `mod asr` 对 android 编真实现，其余平台走 `asr_stub.rs`。前端 `03-native-asr-service-worker.js`
   新增 `mountLiveQuick()`，等 `platformReady()` 后在 `.reader-top-right` 挂「◉ 实时识别 / ■ 停止实时」，
   跟 `#liveBtn` 用 `MutationObserver` 同步；`site/player.css` 删掉安卓隐藏 `.live-row` 的那条规则，
   `player-mobile.css` 的 `.livebar` 改为按 `[hidden]` 显隐。实测 The Daily 44:14 远程 MP3 可流式出英文行。

2. **批量队列（P2-3）**：本地文件页「⚡ 批量预转写」遍历 `app.local`，先 `local_transcript_load`
   探已有稿跳过，其余 `enqueueTranscribe(..., local=true)` 入队；`pumpTranscribe` 遇 `res.hold`
   回退 attempt 并 `holdTranscribe()`（每 15 秒 `device_status` 复查，条件恢复续跑同一集，被停止则
   settle）。状态文案（挂起/进行中/排队）内联在「N 个文件」行，每 2 秒自绘，另有
   `myt:transcribe-activity` 事件触发跨模块重绘。去掉了 `pumpTranscribe` 里
   `subtitlePluginOn()` 清空队列的旧守卫（本地文件页不挂订阅字幕插件）。

3. **三条必须记住的坑**：
   - 只改 `site/` 时 `build_android.ps1` 会「BUILD SUCCESSFUL in 2s」，因为 cargo 报 Fresh、没有
     重嵌前端资源；**必须删** `D:\tmp\myt-android-target\x86_64-linux-android\release\.fingerprint\mytranscript-*`
     再构建，看 `libmytranscript_desktop_lib.so` 的 mtime 刷新（构建 60s+）才算真的进包。`.so` 大小恒
     21,808,304 B，APK 里也没有 `assets/` 前端，别用大小或解包判断新鲜度。
   - `device_guard.rs` 的拦截文案现在是「已拦下：…」「已暂停：…」，JS 靠 `/已拦下|已暂停/` 判定 hold；
     `localasr.rs` 不要再拼一次前缀，否则文案会叠成「已拦下：已拦下：…」。
   - `05` 里用到 `localDiarizeSpeakersValue()` 必须从 `00-runtime.js` 显式 import；漏 import 在 release
     包里是运行时 ReferenceError，`runTranscribeItem` 直接抛出，队列静默结束、页面什么都不显示。
   - 模拟器上 `BatteryManager.isCharging()` 在 `dumpsys battery unplug` 后仍返回 `true`；要让设备进入
     放电态得再 `dumpsys battery set status 3`，真机不受影响。

**验收**（MuMu x86_64，`127.0.0.1:16384`）：电量 12% 未充电点批量 → toast「⏸ 批量转写已挂起：电量只剩
12%…」+ 行内状态；`dumpsys battery set ac 1` 后 15 秒内自动续跑，样本各落 `transcript.json`（308 B）。
证据图在 `docs/design-pass-assets/android-p2-2026-12-03/`（05-batch-hold.png、06-batch-resume-done.png）。

### 安卓：手机壳 UI 的两条通用坑（2026-12-03）

`site/player.html` 头部脚本按 UA 设 `data-ui="mobile"`，随后 `data-ui-sheet-swap` 把
`site/player.css` **整张禁用**、动态插入 `site/player-mobile.css`。后果是所有「只写在
player.css 里」的桌面样式在手机上直接消失，不是被覆盖、是根本不存在：

1. **组件会退化成文档流里的透明块**。`#drawer` 只剩空类名 `.anim-drawer`（定位/背景/遮罩全没了），
   一点播放键就有一块透明、文字重叠的面板铺在正文上。`player-mobile.css` 末尾 11.6 段用
   `#drawer, .scrim { display: none !important; }` 把它按掉；同时 `05` 的播放键加手机分支——
   无 current 时 `navigate('library')` + toast「先在「播客」里选一集，再播放。」，桌面才 `openDrawer()`。
2. **`<use>` 图标退回 `fill:black`**。桌面是逐组件写 `.dstile svg{fill:none;stroke:currentColor;…}`、
   `.dspill svg`、`.dockicon svg` 这一套，手机端一个都匹配不上，于是播放工具面板里是一排实心黑块。
   给手机端补同一组规则（`.dstile/.dspill/.dsmute/.dshead svg`，tile 26dp、其余 18dp）即可。
   同理 `.dspill` 是 `display:block`，被 `svg{display:block}` 顶成两行，要 `inline-flex + white-space:nowrap`。

排查这类问题的办法（不需要模拟器）：Edge headless + CDP，`Emulation.setUserAgentOverride` 设
Android UA、`setDeviceMetricsOverride(412×915, mobile:true)`，本地 `python -m http.server` 起 `site/`，
然后 `Runtime.evaluate` 读 `getComputedStyle` + `Page.captureScreenshot` 存图。两个命令行的坑：
`Start-Process -ArgumentList` 会把含空格的 `--user-agent=` 拆散（UA 必须交给 CDP），`--dump-dom`
在 headless 下常空返/卡死。

证据图：`docs/design-pass-assets/android-p2-2026-12-03/07-mobile-drawer-fixed.png`、
`08-mobile-tools-sheet.png`。清单里登记为 P2-6。

### 安卓：底部面板的内部结构也要在 phone 端重写一遍（2026-12-03）

`data-ui="mobile"` 下 `player.css` 整张不生效，这条不只坑按钮和图标，**面板里的排版也一起没了**。
`#details`（剧集信息）最典型：`Episode notes` 标题行、标题、四个统计格、偏移/滚动策略行、
深色浅色色卡、逐词图例在桌面上都是逐组件写的，手机上全退化成一条条裸文本，还溢出面板。
同样的还有 `#chapterSheet` 的「章节 / 当前章节 / ✕」被挤成一行、`#typeSheet` 的「实验数据」行。

`player-mobile.css` 11.7 段按手机节奏重排了一遍，几个要点：

- 面板自己给 `max-height: 86dvh; overflow-y: auto;`，不然内容一多就顶出屏幕；
- `.drow` 里那个滚动策略 `<select>` 要给 `min-width: 132px`，否则「当前句居中」被截成「当前」；
- `.swatch` 的配色来自 `--sw-bg/--sw-accent`，这组变量只写在 `player.css` 的 `data-theme` 选择器上，
  手机端必须照抄，否则六个色卡是同一个灰渐变；
- `.btn-ico { fill:none; stroke:currentColor; stroke-width:1.8 }` 一条通吃所有面板的关闭按钮，
  别再一个组件一条；
- `#studySheet`（要当前句）和 `#wordPanel`（要词级稿）在无字幕数据时打不开，验证时只能核 header。

**验证环境两个坑**（都是 headless Edge + CDP）：
1. **每次必须新 profile**：复用旧 profile 时浏览器会用 HTTP 缓存里的旧 `player-mobile.css`，
   改了 CSS 却量到旧值（`select` 宽度一直是 48% 的旧规则），极易误判成"没生效"。
2. **进程会在命令结束后被回收**：`Start-Process` 起的 Edge 在 PowerShell 调用返回后就被杀掉，
   所以「起 Edge → 跑探针 → 截图 → 关 Edge」必须写在同一次调用里，不能分两次。

**2026-12-03 18:52 重新出包**：`build_android.ps1 -Target x86_64 -Profile release`，删 fingerprint 后内核
`.so` 重链（21,812,080 B，18:50:51），APK 63,319,498 B，
SHA-256 `35626767118E58D5BF6B4D6E3779BEA366BDAF44F33FCAC159ECEA808B27FFC2`。这一版前端包含
手机壳的抽屉隐藏、工具面板描边、详情/阅读排版/章节面板重排。

### 安卓：手机壳的 chrome 高度必须量，不能写死（2026-12-03）

`data-ui="mobile"` 的播放页有两块 fixed 的一线元素：顶栏 `#readerTop`、悬浮传输条 `.dock`。
它们的高度都**不是固定值**：

- `.dock` 的高度由标题行数决定（`.ptitle` 允许 clamp 到 3 行），实测长标题 95dp，短标题 80dp 出头；
- `#readerTop` 是两行结构（`.reader-top-right { flex: 0 0 100% }` 强制换行），实测 92dp，
  而 CSS 里写的是 76px、横屏媒体查询里甚至是 48px——**内容早就溢出这条固定高度**，
  溢出的那 16dp 直接画在逐字稿上方，主题顶栏半透明时能看见句子从「实时识别」药丸中间穿过去；
- 底部同理：`.reader` 的 `padding-bottom` 写死 92px / 横屏 72px，传输条一长就压住最后两句。

做法是把「量」这件事交给 JS，CSS 只吃变量（`10-desktop-bridge-tail.js`）：

- `syncRailBottom()`（早就有）→ `--rail-bottom` = 视口底到传输条顶；
- `publishReaderTopH()`（本轮新增）→ `--reader-top-h` = 顶栏实际高度，`resize`/`hashchange`/`ResizeObserver` 三处触发；
- CSS：`body.player-open .reader { padding-top: var(--reader-top-h, 76px); padding-bottom: calc(var(--rail-bottom, 92px) + 10px) }`，
  `#readerTop` 改 `height: auto` + `min-height`（横屏媒体查询里也改成 `min-height`），让它按内容长。

**坑**：新函数别叫 `syncReaderTop`——`09-player-integration.js` 里已经有一个同名函数（干的是
刷新顶栏文字/药丸的另一件事），`scripts/check_layers.py` 的跨片重名检查会直接红。命名前先
`grep -n "^function 名字" src/player-js/*.js`。

**P2-5（QNN/NNAPI）探查结论**（2026-12-03，未实施）：随包的 `libsherpa-onnx-c-api.so` 里确实带
`nnapi` 与 `qnn` 两个 provider 名字，但 QNN 走的是 `--provider=qnn` + 专用离线 transducer 产物
（`*.qnn-context-binary`/`*.so`），要按 SoC 逐个转模型；NNAPI 在 Android 15（API 35）已弃用，
且 x86_64 模拟器上是软件翻译、量不出真实收益。没有 arm64 真机之前不动这块，仍按清单里
「不放进第一版」处理。

**2026-12-03 20:41 重新出包（本轮最终）**：删 fingerprint 后 `.so` 20:41 重链，APK 63,368,650 B，
SHA-256 `3E01C7AC27C855B6EED4DC77EC12D04DC55EDB38108A085E3E4B5B41E8E305C3`。这一版含
P2-6 → P2-12 的全部手机壳修复（chrome 留白、面板实色、词义卡触屏、生词/复习卡样式、工具面板滚动）。

### 安卓：三个「看起来是样式、其实是接线」的坑（2026-12-03 真机）

1. **令牌带 alpha ≠ 规则缺失**。主题把 `--surface-1` 做成玻璃质感时，`background: var(--surface-1)`
   在手机端（没有 `backdrop-filter` 兜底）就是全透，面板会「消失」在逐字稿上。修法是先铺
   `background-color: var(--bg)` 再叠 `linear-gradient(var(--surface-1), var(--surface-1))`，
   实色主题不受影响（`player-mobile.css` 11.9 段）。
2. **`lazyFn('某层','某函数')` 要对着导出表核**。`12-subtitle.js` 曾把 `lookupWord` 绑到
   `04-local-audio-plugin-host`，而 04 从来没导出这个名字——返回的是个永远抛错的桩，词义卡在任何平台
   都打不开，而且不报错、只在点下去时静默失败。加跨片调用前先看目标层 `return {...}` 里有没有这个名字。
3. **触屏没有 alt/右键，长按还会被系统抢走**。安卓 WebView 长按会先起文本选择并发 `pointercancel`：
   定时器不能挂在 `pointercancel` 上清，要挂 `pointerup/touchend`（位移 >10px 才取消）；
   触发后要置一个「刚查过词」的标记拦掉紧随的 `click`（否则会再 seek 一次），并
   `getSelection().removeAllRanges()`，否则蓝底和选区手柄浮在词义卡上。

**验学习面板要词级稿，网页版给不了**：`site/` 不带 subtitles/study 插件（`body` 恒 `subs-off study-off`），
`subtitleKernel()` 为空、`cuesFromJson()` 直接抛错；feed 里 `podcast:transcript` 也不会被请求。
走安卓的办法是「阅读排版 → 实验数据 → 导入 JSON / VTT」：把 `{audio_seconds, segments:[{start,end,text,words}], vtt}`
push 到 `/sdcard/Download`，系统选择器选它即可，导入当场生效（不落盘，重启/重装就没了）。

## 2026-12-03 · 网络电台（核心模块 20-radio.js，Windows/Android 共用）

把 iOS 上 Radioo 那类「网络电台」做进播放器：侧栏多一个「电台」，点卡片就开始放公共台，
底栏/药丸/迷你窗/媒体键照旧工作。它**不是插件**（插件默认不随应用安装，双端开箱即用做不到），
是核心模块，靠 `hashchange` 自渲染进 `#page-radio`，`07-routes-pages.js` 没有分支。

**文件**

- `src/player-js/20-radio.js`：目录、搜索、收藏、历史、自建台、直播播放、底栏绘制、看门狗；
- `site/radio.css`：卡片网格、骨架屏、正在直播条、`body.live-stream` 底栏直播态（含窄窗紧凑壳）；
- `src/skeletons/base.html`：`#page-radio` 容器、侧栏入口、`#liveTag`；
- `src/skeletons/{a,c}/shell.html`：变体侧栏入口（c 变体整体重排过序号）；
- `05`：PAGE_NAMES/BACK_PAGES/SIDEBAR_TOP/SIDEBAR_META/MODULE_ROUTES + 三处单集逻辑守卫
  （`applySkipRules`/`skipSilenceTick`/`markCurrentPlayed` 遇 `state.stream` 直接 return，
  `seekBy` 同样挡住，键盘和插件路径不漏）；
- `17-mobile-nav.js`：NAV_DESTS + SHEET_GROUPS；`09`：`#miniTime` 只在 `Number.isFinite` 时显示时长；
  `10`：pushMini 带 `live` 与 `dur` 护栏、mini 的 seek 指令在直播态丢弃；
- `site/mini.html`：直播态 `body.live` 收掉 ±秒/上下集/进度条，播放键拉满。

**数据源**：`de1`/`de2.api.radio-browser.info`（`nl1` DNS 不通、`all` TLS 失败，别再试）。
`/json/stations/search`，`limit=60&hidebroken=true&order=…`，加 `name=`/`countrycode=`/`tag=`。
CORS 是 `*`，双端都不需要代理，`tauri.conf.json` 的 CSP 与 Rust 一行没改，
`18-platform.js` 也没加能力键——电台不依赖任何新平台能力。

**存储（都走 15-store 的 readJSON/writeJSON，没有版本迁移）**：`myt-radio-prefs`、`myt-radio-fav`、
`myt-radio-history`、`myt-radio-mine`、`myt-radio-cache`（结果按参数缓存 6 小时，最多 12 组；
失败回落 6 个内置公共台）。

**播放模型**：复用宿主唯一 `<audio>`，写 `state.stream` + 一集伪 `current`（`kind:'radio'`,
`duration:0`），`show` 写成「电台 · 直播」；同时清空 cues/nodes/skipPlan/adRanges/chapters、
`audioKey=''`、bump `audioToken`。直播态靠 `body.live-stream` 切底栏；停止时用 `radioStore.prev`
还原进来前那一集。

**踩过的坑**

- 修改 `site/**` 后必须重新 `cargo build --release` 才会进 exe（frontendDist 是打包嵌入的），
  否则探针看到的是旧资源；
- 底栏有两套壳（`#dock` 与窄窗的 `#miniPlayer`），直播态两套都要藏进度条/棋子，只改一套会露馅；
- 切单集时 `loadstart` 可能早于 `state.current` 更新，单靠它摘不掉直播态；现在 `loadstart`
  只认 `audio.dataset.ep`，另加 1 秒 ticker 兜底（`state.current.kind !== 'radio'` 即摘）；
- 死链很多，但「连得慢」和「连不上」不是一个东西：watchdog 15 秒一轮、`networkState===2`
  再等一轮（约 30 秒），实测 DLF 128k MP3 从点到出声要 17–18 秒；
- `audio.duration` 在直播里是 `Infinity`，`|| 0` 会漏过去，一律 `Number.isFinite`。

### 2026-12-03 · 电台 Premium 三件（在播 / 自建台 / 字幕入口）

**台上在播（ICY，不做麦克风指纹）**

- `apps/windows/src-tauri/src/radio.rs`：`radio_icy_now(url)`，reqwest 带 `Icy-MetaData: 1`，
  读 `icy-metaint`/`icy-name`，`resp.chunk()` 凑够 `metaint + 1 + block` 再解析 `StreamTitle='…';`
  （总限 10 秒、每块 4 秒）；`lib.rs` 里 `mod radio;` + `invoke_handler` 注册；
- `00-runtime.js` 的 `LIVE_HOST.radioIcy`；`20-radio.js` 的 `radioPollSong`（25 秒节流、
  暂停不拉、换台清空）、`radioPaintSong`、`radioSyncMediaSession`（写系统媒体面板），
  ticker 每秒驱动；
- 国内台大多 `ok:true, title:""`（不报歌名），「在播」行不出现是正常的；国外音乐台
  （SomaFM / Radio Paradise / FIP / Qmusic）当前网络不可达，别拿它们当回归样本。

**自建台**：不限条数（原来 `slice(0, 50)` 已删），按 URL 去重、卡片带 `×` 删除，
`导出`/`导入` 走 `myt-radio-stations.json`（数组或 `{stations:[]}`，只认 `url/stream/src`）。

**实时字幕翻译**：电台直播条加「字幕」按钮，**复用桌面已有的系统内录链路**
（`captions_start` → `captions.rs` 的 WASAPI loopback + 悬浮字幕窗 + 翻译），
不另做采集，也不走插件版 `liveEngine`（它要抓音频字节，跨域电台流会 CORS 失败）。
按钮只在 `cap('systemAudioCapture') && cap('floatingCaptions')` 时出现，点击失败会把
Rust 的错误原样 toast 出来（常见：字幕插件未启用、英文识别模型没下载）。
`platform.rs` 的 `systemAudioCapture` 改成 `cfg!(target_os = "windows")`——**安卓还没有
`MediaProjection`/`AudioRecord` 采集实现，不能跟着 `nativeAsr` 一起报 true**。

字幕的翻译开关：点「字幕」前先 `captions_zh_state` 记下用户原来的 zh 值，再用
`captions_set_zh(true)` 打开译文，关的时候还原（`apply_caption_ui` 只更新已存在的窗口，
所以要在 `captions_stop` 之前还原，否则不会把窗弹回来）。Rust 侧为此新增
`captions_zh_state` 命令——只写不读会导致插件那边用户的翻译开关被电台永久改掉。

**实测（2026-12-03）**：NPR 直播出声后点「字幕」，overlay 逐句出英文
（`T was pretty good department of justice was terrible…`），`#zh` 同步出中文
（MyMemory 翻，滞后一句）。开关往返正常：关掉后 overlay 窗口收走、`captions_zh_state`
回到 `false`、按钮回到「字幕」。

**手动装 en-mini 的坑**：`asr.rs` 的 `ModelSpec::load` 默认找的是**长文件名**
（`encoder-epoch-99-avg-1.int8.onnx`），短名（`encoder.onnx`）只有 `model.json` 的
`files` 映射才认。往 `C:\ProgramData\MyTranscript\models\en-mini` 手放模型却不写
`model.json`，会在 `SherpaOnnxCreateOnlineRecognizer` 处失败，报「sherpa 识别器创建失败」
（症状：字幕窗开着、一直「正在听…」）。目录里必须是 `encoder.onnx`/`decoder.onnx`/
`joiner.onnx`/`tokens.txt` 四个文件 + 一份 `type:"transducer"` 的 `model.json`。
huggingface.co 当前网络不通，走 `hf-mirror.com`（同一路径，支持 `curl -C -` 续传）。

### 2026-12-03 · 安卓电台字幕：流内解码（不是 MediaProjection）

**为什么换路子**：Android 的 `AudioPlaybackCapture` 是「捕获**其他**应用」的音频，
本应用自己播出来的电台声被系统排除在外（`addMatchingUid`/`addMatchingUsage` 都只能指向别人）。
所以「MediaProjection + AudioRecord 抓本 App 电台」这个设计对电台字幕不成立，
硬做只会得到一个永远安静的识别器。桌面没这个问题，WASAPI loopback 抓的就是全机混音。

**现在的实现**：`apps/windows/src-tauri/src/radio_caption.rs` + 两个命令
`radio_captions_start(url)` / `radio_captions_stop()`：

- reqwest（`stream` feature 已在 Cargo.toml）拉第二路直播流，`resp.chunk()` 把字节丢进
  `std::sync::mpsc`，再用 `BodySource`（`Read + Seek + MediaSource`，不可 seek、长度未知）
  包成 symphonia 的 `MediaSourceStream`，`next_packet()` 阻塞等网络分片，天然边收边解；
- 解码出来的 `AudioBufferRef` **必须先 `SampleBuffer::<f32>::new(...)` +
  `copy_interleaved_ref`** 才拿得到 PCM。踩过的坑：`AudioBufferRef::make_equivalent()`
  只是「按 capacity + spec 造一只空 buffer」，不搬样本，`frames()` 恒为 0——
  用它写出来的循环会一直 `fed=0`、字幕永远「正在听…」；
- 44.1k/48k 线性插值降到 16k → 800 样本（50 ms）一块喂 `asr::Asr`，满 1 秒取一次
  `result()`，`parse_text`/`tail_cap`/`cap_first_alpha` 直接复用 `captions.rs`
  （这几个私有 fn 改成了 `pub(crate)`）；
- 事件仍是 `myt://caption`，payload 字段与桌面完全一致（`text/listening/silent/active/error`），
  所以前端只要换渲染位置，不用换协议。

**前端**：`20-radio.js` 新增 `radioCapsMode()`：桌面（`systemAudioCapture && floatingCaptions`）
走悬浮窗老路；其余能 `nativeAsr` 的端（安卓）走 `inline`——`#radioNow` 下面插一条
`#radioCaption`（英文原文 + 900ms 节流的中文译文 + 关闭键，样式在 `radio.css` 的 `.rc-strip`）。
暂停/停止电台会连带收掉 inline 字幕（它是第二路流，不跟着 `<audio>` 的暂停走）。

**代价（写在这里免得被当成 bug）**：多一份带宽；解码端和 `<audio>` 的缓冲不共享，
字幕可能比听到的声音领先或滞后几秒；symphonia 0.5 没有 ADTS demux，AAC 台会报
「这路电台解不开（只支持 MP3）」，MP3 台正常。

**实测（2026-12-03，Windows 上先验 Rust 链路）**：直接 `invoke('radio_captions_start',
{url:'https://npr-ice.streamguys1.com/live.mp3'})`，30 秒内 `myt://caption` 出真实 NPR 逐字稿
（`U AND JOINING US NOW FROM WEST NEW YORK IS JASON SHRIER…PLAY NICE THE RISE FALL AND FUTURE
OF BLIZZARD ENTERTAINMENT…`），`stop` 后回到 `active:false`。

#### 同轮补：MuMu 真机验收 + 三处只有手机上才看得见的毛病

**验收路径**：debug 包（`-Profile debug`，`CARGO_TARGET_DIR=D:\mt-target`——路径不能带中文，
否则 NDK 的 `ld.lld` 打不开版本脚本）→ `adb install -r` → `adb forward tcp:9222
localabstract:webview_devtools_remote_<pid>` → CDP 在 DOM 层驱动：`location.hash='#/radio'`
→ 搜 NPR → 点卡 → 点 `[data-radio-captions]`。**debug 包才有 WebView 调试口**，release 包没有，
`run-as` 也进不去；模型不用推，设置 → 模型管理里显示「已安装 42 MB」说明机内本来就有 en-mini。

**① 安卓 WebView 110 没有 `color-mix()`**：整条声明会被丢掉，于是 `#radioNow` 直播条
没有边框和底色、字幕条整条透明。`radio.css` 里所有 `color-mix` 现在都是
「`background: var(--panel2); background: color-mix(…);`」两行——后一行覆盖前一行，
不支持时保留前一行，桌面照旧吃混色。`test_radio_module.py` 里
`test_radio_css_keeps_a_fallback_before_color_mix` 按块扫声明，新增裸 `color-mix` 会红。
（同源问题之前已在 `13-theme.js` 的 `mobileTokenBridge` 里算成 `rgb()` 修过一轮。）

**② 字幕条被底栏浮层吃掉半行**：底栏是 overlay 不在文档流里，`.shell-main` 的
`padding-bottom` 只保证能滚出来。`radioInlineShow()` 里开字幕时补了一次
`strip.scrollIntoView({block:'center', behavior:'smooth'})`。

**③ 英文字幕堆成一坨、中文永远半透明**：Rust 发的是累积逐字稿尾巴，直接画会一次显示好几行；
现在原文与译文都只画 `radioLastSentence()` 那最后一句。译文回来得比句子慢，原来按
「翻译时的那句 == 现在这句」判定，结果是几乎总被丢弃、`.rc-zh` 一直压暗；改成
`capZhSeq` 请求序号，只落「最新一次请求」的结果。

**翻译引擎**：`captions_translate` 原来死写 MyMemory，现在多一个可选参数
`config: TrConfig`——「设置 → 翻译」里 (`myt-translate`) 选过引擎就照那个走
（DeepL / OpenAI / Libre / 微软…），没选才落到 MyMemory 免费接口。
MyMemory 免费额度用完会返回 HTTP 429，并在 `responseData.translatedText` 里塞一句
`MYMEMORY WARNING: YOU USED ALL AVAILABLE FREE TRANSLATIONS FOR TODAY…`——这句以前会被
当成译文画到中文行。现在 `mymemory_zh()` 判成 `Err("免费翻译额度用完了…")`，字幕条显示
「翻译额度用完了，去设置里换个引擎」，3 个 Rust 单测锁这条（`cargo test --lib captions_translate_tests`）。
另注：`translate.googleapis.com` 在本机网络不可达（国内常态），别指望它当兜底。

**实测（2026-12-03，MuMu VM0 / Android 15 / x86_64 / WebView 110）**：NPR 24 Hour Program
Stream（96 kbps MP3）出声后点字幕，3 秒内页面内字幕条出真实原文
（`SUPPORT FOR EMPIAR COMES FROM THE STATION AND FROM ODIO A PLATFORM OF BUSINESS TOGETHER…`）；
额度耗尽前后台返回真实中文（`所以这些案件非常棘手，有时还涉及无辜者。`），耗尽后显示上面那句提示。
用本机 mock LibreTranslate（`adb reverse tcp:8099`）验过「配置了引擎就走配置」这条分支。
桌面回归同轮跑过：`[data-radio-captions]` 点下去仍然开 `overlay.html`，页面里不会插 `#radioCaption`。



### 2026-12-04 · 「正在播放」要真的居中，播放记号要看得见

用户问「看看 folia 项目怎么居中正在播放」并追问「为什么这么多 bug」。源码参考
`chthollyphile/folia-major`（只读，克隆在 `D:\tmp\folia-major`，不进仓库）。

**Folia 是怎么做的**：`components/app/lattice/useLatticePlaybackFocus.ts` 里
`focusTile()` 先用 `layout.nearest(queueIndex, getViewportCenter())` 取「离视口中心最近的
那一份副本」（同一首歌在墙上画了很多份），再用 `layout.grown(instance)` 拿放大后的 rect，
最后 `panTo(rect)`；`components/wall/useWallCameraPan.ts` 的 panTo 只算
`viewport/2 - (rect.x + rect.width/2) * scale`，没有任何 clamp——墙本身是无限重复的，
所以任何一张卡都能被搬到正中。进入墙时用 `instant` 直接落位，不播 0.42s 的镜头飞行。

**我们的 bug**：`.folia-locate` 的点击回调调的是 `centerTile(card)`，它只改 scrollLeft/Top
并把结果钳在 `[0, scrollWidth - clientWidth]`。播放卡落在最左/最右那一列时镜头被钳死，
实测偏视口中心 295px——用户看到的就是「按了没居中」。`centerTileAnywhere` 早就写好了
（出界时 `rotateWallWorld('left'|'right')` 换一列再重量，纵向贴边时 `wallCameraShift()`
补一段相机位移），只是按钮没用它。现在按钮改调 `centerTileAnywhere(card)`，
四个墙角实测 `dx=0 dy=0`。

**顺带修掉的两个「看不见」**：播放中的 accent 描边原来写成卡片自己的
`box-shadow: inset 0 0 0 2px var(--accent)`，这层在 `.pod-card::after` 的渐变暗场
（z-index 1）下面整块被盖住；所以四边没有强调色，只剩 `::before` 那条 3px 线孤零零横在
标题上方（因为序号带在文档流底部，所谓「顶部线」其实在卡片中间）。现在按 Folia 的
`.lattice-poster.is-current::before` 写法改成 `inset: 0; z-index: 4` 的覆盖层 2px 描边，
那条 3px 线删掉，`is-playing-tile-live` 的脉冲动画挂到这层描边上。定位成功的
`locate-flash` 同样是 inset 阴影、同样被盖住，改成在覆盖层上跑 `outline` 的闪。

**门禁**：`node scripts/check_ui.mjs --launch` 新增「定位『正在播放』落在视口正中」
（先把墙推到右下角再点按钮，要求 |dx|、|dy| ≤ 6，没有播放卡时跳过）；
`tests/test_player.py::test_locate_button_centres_the_tile_instead_of_parking_it_at_the_edge`
锁「按钮必须调 centerTileAnywhere」；`tests/test_custom_themes.py::
test_folia_playing_tile_mark_is_an_overlay_border` 锁覆盖层描边、禁回 inset 写法和 3px 线。
截图：`docs/design-pass-assets/windows-ux-2026-12-04/wall-playing-centered.png`
（整面墙）与 `wall-playing-card-centered.png`（卡片近景）。

### 2026-12-04 · 播放卡标题下面的空场、侧栏静置不收（97a99f67 掉权重）

**① 播放卡「标题栏下面一片空」**：`has-tile-lyric` 那条 `padding-bottom: 112px`
当年是给歌词条留跑道，结果播放卡把标题顶到离底 112px，下面一大截封面全空着。
现在改成 44px（和没有歌词的播放卡一致），歌词条改为锚在标题上方
（`#page-home … .is-playing-tile .tile-live-lyric { bottom: 164px }` = 44 内边距
+ 两行标题 74 + 序号带 36，留 1px 余量），往上滚也不会压到标题。
实测：标题底距 112 → 44，序号与歌词互不遮挡。

**② 侧栏不自动收起了——`97a99f67` 把选择器权重弄掉了**：静置态原来写
`html[data-theme] body.nav-auto-idle:not(.nav-collapsed) .sidebar`（4 class + 2 元素），
挪到元素上以后变成 `html[data-theme] .sidebar.is-idle`（3 class + 1 元素），
而基础规则 `html[data-theme] body:not(.nav-collapsed) .sidebar` 是 3 class + 2 元素——
权重更高，静置态的 `opacity / transform / visibility` 整条被盖掉。于是 `.rail-hint`
照常亮起、侧栏却一动不动，看起来就是「不会自动收起了」。
修法是把静置态选择器补回 `body:not(.nav-collapsed)` 前缀（同权重、后出现，胜出）。
实测：静置 10s 后 `.sidebar` 带 `is-idle`、`opacity 0`、`visibility hidden`、
`rail-hint` 0.78；鼠标推到左边缘（x=4）立刻回来。
锁：`tests/test_custom_themes.py::test_folia_sidebar_idle_rule_outranks_the_base_rule`。

## 2026-12-04 · 防这类回归的三道闸

背景：12-03 到 12-04 连出三个「源码看着对、渲染不对」的缺陷（黑板、播放记号被暗场盖住、
侧栏静置掉权重）。共性不是写错值，而是**层叠顺序和可见性都是隐式的**。补了三条：

**① `scripts/check_theme_specificity.mjs`（源码级，秒级）**
对 `themes/*.css` 里每条含状态标记（`.is-*` / `.has-*` / `:hover` / `:focus` / `[data-state]`）
的规则，逐个属性去找「主体相同、无状态标记、上下文是它的子集」的基础规则，
算四元组权重后比较：基础更高、或相同但排在后面，就报红。
判定刻意保守——只比较主体元素相同、且基础规则的祖先上下文是状态规则子集的情况，
避免 `#page-podcast .ep-filter-row button` 这类页面内规则拿来跟全局按钮比。
自证：`tests/test_theme_specificity.py` 会把侧栏选择器改回 `.sidebar.is-idle` 跑一遍，
必须报红并指名该选择器，否则测试失败。

**② `check_ui.mjs` 增加三条「状态态」断言（真 exe + CDP）**
- 静置 11.6s 后 `.sidebar` 必须 `is-idle / opacity 0 / visibility hidden / pointer-events none`，
  `rail-hint` 0.78，指针到 x=4 立刻恢复；
- 播放卡 `::before` 必须 `2px` + `z-index 4`，并截卡片这一块做**四边像素采样**，
  至少三边取到 accent 色（`#fd5c47`）——这条才抓得住「inset box-shadow 被暗场盖住」，
  只看计算样式永远看不出来；
- 播放卡标题底距必须落在 38–50px，防止 112px 那种「给歌词留跑道」的写死值回来。

**③ 规则写进 AGENTS.md**
动了选择器结构（不只是数值）必须跑 `check_ui --launch --diff`；
新增/改动状态样式，权重脚本必须为 0。

**被否掉的方案：`@layer`**
本想用层叠层把 base/state 顺序显式化，实测不行：`site/player.css` 的
`html[data-theme="…"] .sidebar` 是**未分层**样式，而未分层样式永远压过分层样式。
在运行的 exe 里注入 `@layer probe { html[data-theme] .sidebar { background-color: rgb(255,0,0); padding-bottom: 77px } }`
——计算结果 `rgba(0,0,0,0)`、`padding-bottom: 0px`，一个字节没变；同一条规则去掉 `@layer` 立刻生效。
要用 `@layer` 必须把整个站点 CSS 一起分层，代价和风险都远超收益，所以改为
「状态规则重复基础规则前缀 + 权重脚本兜住」。

## 2026-12-04 · 「编译完回收站一堆垃圾」的查证与守卫

用 `$I*` 元数据（原始路径 + 删除时间）把回收站 2200 条全量归类，结论是编译不产生回收站条目：

| 来源 | 条数 | 说明 |
| --- | --- | --- |
| 用户自己删的 rar / 游戏包 | 5 | 元数据里记的逻辑大小最大（3.8 GB 的 rar、1.9 GB 的游戏目录），但实际数据早已不在（见下） |
| `AppData\Local\Microsoft\OneAuth` | 1579 | 微软账户/Edge 的 token 临时文件，几乎每小时一批，属后台噪声 |
| `C:\cargo-target-myt` 指纹小文件 | 250 | 11-30 那次 `CARGO_TARGET_DIR` 指到盘根的事故残尾，合计约 0 MB |
| `D:` 回收站 | 2 | 一个 `.git/index.lock` 和一个 11 月的 edge-cdp 临时目录 |

机制上：`cargo` / `rustc` 删旧产物走 `unlink`，`Remove-Item` 直接永久删除，都不进回收站；
只有走 shell `IFileOperation` 的删除（资源管理器、部分应用自己的清理）才进 `$Recycle.Bin`。

新增 `scripts/check_recycle_quiet.ps1`：`-Snapshot` 记基线、`-Check` 比对，
有新条目就打印原始路径并以 1 退出。实测（临时文件走 `SendToRecycleBin` 删除）能准确报出那一条。

**环境限制（重要）**：agent 的 shell 对 `C:\` 根和 `C:\$Recycle.Bin` 没有写权限
（在 `C:\` 根建临时文件直接 Access denied，虽然 SID 目录 ACL 上是 FullControl），
所以清空回收站这件事只能由用户自己执行，不要试图用计划任务/提权 COM 绕。
`Clear-RecycleBin -Force` 在这种受限 token 下也会「成功返回但一条没删」，别被它的退出码骗了。

**更正（12-04 晚）**：一直说的「6.45 GB」是 `$I` 元数据里记的逻辑大小，不是磁盘占用。
用户清空后实测：C 盘回收站 `$I` 2103 个、`$R` **0 个**、整目录实际占用 0.45 MB，
C: 可用空间前后没变——**数据文件早就不在了，只剩孤儿元数据**，Explorer 不显示，也不必清。
今后统计回收站体积要数 `$R`，别数 `$I`；`$I` 只用来还原「谁删了什么、什么时候删的」。
D 盘回收站另有 2 条真实条目（`.git/index.lock` + 一个 edge-cdp 临时目录，共 0.17 MB）。

## 2026-12-04 · 海报墙手感四项（对标 folia）

外观早就对齐了，差的是手感和两处同源 bug。四项都补了门禁断言，在 `check_ui.mjs` 的 folia 分支里。

| 项 | 旧行为（实测） | 现在 |
| --- | --- | --- |
| 键盘换卡 | `setWallCursor` 用钳位版 `centerTile`，墙推到最左按 `ArrowLeft` 光标卡偏视口中心 **148px** | 走 `centerTileAnywhere`（滚不到正中就整面墙换一列），实测 dx/dy = 0/0 |
| 滚轮 | 一格原生滚动一帧到位（1627→1747，40ms 采样无中间值） | 指数缓动 TAU=80ms、单帧步长 ≤260px、待走量 ≤±720px；一格 120px、21 个中间帧 |
| 触控板 | 与滚轮同一路径 | `createWallWheelClassifier` 式判别：按行/页上报、或两轴同时有量、或单轴 <50px、或同手势里出现过触控板事件 → 整次按触控板，交给浏览器原样滚（实测 3×12px = 36px 一分不差） |
| resize | 丢锚点且逐次累积（-120 → 缩窗 -390 → 复原 -254） | `captureWallAnchor` 记「视口中心最近的卡 + 相对偏移」，resize 安定后按同偏移补 `scrollLeft/scrollTop`，实测 -99/39 前后不变 |
| 播放卡键盘光标 | `.is-cursor` 再画一道 accent `outline`，与覆盖层描边叠成两道框 | `.is-playing-tile.is-cursor` 去 outline，只把 `::before` 内光晕提亮（普通卡描边不变） |

滚轮位移记「待走量」而不是绝对目标：换行时 `rotateWallRows` 会把 `scrollTop` 补偿回视觉原位，
绝对目标会和补偿打架。撞边界且还有富余时在缓动帧里直接换行（受 `foliaRecycleLock` 节流），
`wallWheelStop` 在 `bindWallDragPan` 的 `pointerdown` 里打断滑行。

锚点要在平面自己的 140ms resize 处理**之后**补，所以绑 210ms + 一帧 + 560ms 三次，
滚动停 220ms 才重新采样（缓动没停时不采样，否则记到半路的中间态）。

**没做的**：安卓触屏拖墙的 `touch-action`（用户明确先不查）；folia 的 `autoFocusOnSongChange`（切歌自动带镜头，用户未表态）。

## 2026-12-17 · 桌面海报墙的入场、聚焦与连续换卡

Windows WebView2 和桌面浏览器共用 `ct-pack-folia-poster` 的三列海报墙。动效逻辑在
`src/player-js/07-routes-pages.js`，视觉状态在 `themes/folia-poster.css`。
手机首页仍由 21 层和独立手机样式绘制。本次没有新增设置、存储键或平台能力。

- **入场**只在建墙并完成初始滚动后运行。首屏在中列第二块，按 DOM 的前四项错峰会错过它。
  `revealFoliaWall` 按海报中心到视口中心的归一化距离安排 0–175ms 延迟，卡片用 410ms
  就位，画面用 560ms 回到原比例。Web Animations 的 `fill` 只用 `backwards`。
  旧的 `both` 会把结束帧的 `transform` 留在每张卡上，盖住下一次展开的位移。
  这时宽度仍逐帧变化，必须另测点击前后同一帧的位置才能发现跳动。
- **悬停与聚焦**保持网格和点击区域固定，只推近封面、移动斜光并抬起标题 4px。
  `IntersectionObserver` 给可见卡加 `is-wall-visible`，预留合成层，离开视口就释放。
  仅贴边时 `isIntersecting` 也可能为真，所以按面积比例判断。预览卡移出视口时暗幕一并淡出。
- **展开与收起**由 `flipTile` 先量屏幕上的当前矩形，再清理上一段动画、重排和即时居中。
  一次换卡共用一条弹簧曲线（刚度 300、阻尼 34、质量 1，采样 4ms，单帧最多推进 34ms）。
  只有主卡插值真实宽高。镜头经过的邻卡统一平移，换位的旧封面放进不可交互的
  `.folia-outgoing` 层淡出，避免把横幅拉成竖幅。位移完成 86% 后显示标题，操作再晚 65ms。
  缩放窗口后重新采集居中锚点，防止后续恢复滚动时把预览拉回半路。
- **减少动态效果**跳过入场、悬停位移与弹簧，仍执行排版和居中。所有路径共用同一组操作按钮。

改动后运行 `python scripts/build_player_js.py` 和 `python scripts/build_theme_packs.py`。
前者会删除没有对应源分片的成品，后者需要全部主题包。本轮从已提交成品补齐了
`23-cover-tint.js`、`24-radio-hls.js` 和 `themes/cover-tint.{css,json}`，重建核对了分片内容和主题版本。

验收用 `python scripts/check_folia_motion.py`（本机 Edge + Python Playwright，与
`theme_audit.py` 相同）。它从本地加载站点，在隔离的浏览器上下文里分别验证常规和减少动效模式，
检查首屏分批、悬停、展开首帧、邻卡比例、中途反向、缩放居中、暗幕和 Esc 清理。
安装新桌面包后再跑 `node scripts/check_ui.mjs --launch --diff` 核对真实壳和布局指纹。

## 2026-12-04 · 展开动效：真宽高逐帧插值（C 完整版）

> 以下记录当时的实现。当前时序、邻卡换位和打断处理见上方 2026-12-17 一节。

旧实现是「一帧到位 + 平移」：点击后 1 帧内卡片 195×294 → 589×589（面积 ×6），
随后只有整块 `translate(-197px → 0)` 320ms `cubic-bezier(.22,.9,.2,1)`，标题字号另走
240ms 的 `font-size` 过渡，三套时序互不配合，观感是「啪一下变大再滑一下」。

现在 `flipTile`（`src/player-js/07-routes-pages.js`）整段重写：

1. 同列所有 `.pod-card` 先量 `before` 矩形，`mutate()` 落位后再量 `after`，算 `dx/dy/dw/dh`；
2. **被展开/收起的那张**逐帧插值真 `width/height`（内部文字逐帧重排，始终清晰），
   **邻居**只走 `translate + scale(sx,sy)`（`transform-origin: 0 0`）——十几张卡同时改宽高
   会把 WebView 打到 15fps（实测 68 帧/1s）；
3. `wallSpringTrack(distance)` 半隐式积分（h=1/240，力按剩余距离 `e = span - x` 施加），
   采样步长 4ms，`restDelta 0.5 / restSpeed 2`，时长 clamp 260–720ms；
   常量 `WALL_FLIGHT = { stiffness: 180, damping: 27, mass: 1 }`（比 folia 的 300/34 更沉）；
4. 每帧直接写 `.pod-art img` 的 `transform`（临时 `transition: none`）+ `contain: layout paint`。
   早期版本每帧设 `--fly-art` 自定义属性，整棵子树样式重算，long task 53/78/99ms；
5. 飞行期隐藏 peek 控件行，`finish()` 清掉内联 width/height/transform/z-index、移除类、调
   `syncPlayingTiles()`；同列重复点击先 `finish()` 落定，不叠跑。

实测（1180×880 真 exe）：展开 111 帧 / 1s、43 档中间宽度、longtask 空、收尾 `dirty=0`；
收起 122 帧 / 56 档，对称。

主题侧新增 `themes/folia-poster.css` 的 `.pod-card.is-tile-flight` 三条规则。隐藏 peek 那条
**必须带 `html[data-theme] #homeRecommended`** 前缀（不带 ID 会输给 `#homeRecommended .is-peek .tile-peek`，
实测飞行中控件会提前露出来）。

`check_ui.mjs` 加了两条断言：「展开是逐帧长尺寸」（`steps >= 8`，实测 47–53 档）与
「展开收尾不留内联样式」（`dirty === 0`）。

**顺带修的一处门禁误报**：侧栏静置断言原来死等 11.6s 再量，前面的键盘/展开步骤会重新 arm
那个 10s 计时器，偶尔量到「类名刚加上、240ms 淡出还没走完」的中间态（`opacity=0.04`、
`visibility` 仍 `visible`）。改成轮询到 `is-idle` 出现、再等 500ms 落定后量，
并且 `opacity` 用 `<= 0.02` 而不是严格等于 `0`。

### 居中必须发生在起飞之前

改完真宽高之后，「放大后不居中」冒出来了。原因是居中代码写在点击处理器的
`rAF(rAF(...))` 里，用 `card.getBoundingClientRect()` 当布局矩形 —— 那一刻 FLIP 的
`translate(dx·k, dy·k)` 还在卡片身上（`k` 才降到 0.9 上下），量到的是**半空位置**，
滚动目标就整体偏了 `dx·k`，收尾自然不居中。老实现能凑合，是因为它当时走的是 WAAPI
动画，代码先 `a.currentTime = endTime` 把动画推到终态再量；换成 rAF 手写插值后
`getAnimations()` 是空的，那套把戏整个失效。

真正的修法是**把居中挪到起飞前**（`flipTile(card, mutate, { recenter: true })`）：
`mutate()` → 量 `after` → `centerTileAnywhere(card, finalRect, { instant: true })` →
**再量一遍 `after`**。相机一滚，所有卡的布局坐标整体位移，只有重新量过，`dx/dy`
才和视觉位置连续；否则就是「墙在飞行途中瞬移一下」，卡片看着从半空弹一下。
`rotateWallWorld` / `rotateWallRows` 每次换列/换行把 `foliaWorldSeq` +1，
`flipTile` 发现序号变了就放弃飞行动画直接落定（坐标体系都换了，飞过去等于长距离横移）。

`check_ui.mjs` 加了第三条断言「放大后的卡落在视口正中」（`|offX|,|offY| <= 8`），
实测 0/0；三张不同位置的卡独立探针也是 0/0，飞行中单帧最大位移 23px（就是那次瞬时滚动）。

### 飞行期连右上角那颗 ✓ 一起压住

`.pod-actions`（订阅 / 管理中 / 打开）的显示条件挂在 `.pod-card:hover` 和 `:focus-within`
上，而点开一张卡的瞬间卡片正被指针悬着、`main` 也刚拿到焦点 —— 于是它会在窗口还只有
294px 宽时就钉在右上角，比标题还早出现。飞行期同样 `.is-tile-flight` 前缀压住
（`opacity: 0` + `pointer-events: none` + `translateY(-4px)`，120ms 线性退出），
落定后按基础规则的 180ms 自己淡回来。

这条是纯权重仗，所以门禁用 CDP `CSS.forcePseudoState(['hover'])` 强制悬停来复现：
断言「悬浮时 opacity=1 → 挂上 `is-tile-flight` 后 =0 → 摘掉后回 1」。实测 `hover=1 flight=0 back=1`。




### 2026-12-04 · 纵向无限换行为什么"又"没了

症状：海报墙上下滚到底就死住，不换行 —— 这个回归反复出现，因为它**从来没有门禁**。

真凶不是换行逻辑，而是 `.main` 的基础样式 `scroll-behavior: smooth`（`site/player.css`）。
滚轮缓动是 JS 自己积分的（`bindFoliaCamera` 里的 `pending` 帧循环），每帧 `sc.scrollTop = want`；
一旦元素是 `smooth`，这行只是**起一段动画**，紧接着读回来的 `sc.scrollTop` 还在半路，
`pending -= want - from` 就把没走完的位移当成走完了扣掉。结果一格 120px 实际只走十几像素，
永远碰不到上下边界，`rotateWallRows` 也就不触发。

旧代码在 `setupFoliaPlane` 里临时设 `scrollBehavior = 'auto'`，铺完布局又改回 `''`（回落到 CSS 的
smooth），窗口一 resize 重铺就再犯一次。另外 `rotateWallRows` 内部也是临时改 `auto` 再还原，
所以"换行本身能跑"，只是永远轮不到它。

修法：整段墙面生命周期都保持即时写入 —— `setupFoliaPlane` 设 `sc.style.scrollBehavior = 'auto'`
后**不再还原**，`teardownFoliaPlane` 里才恢复。`centerTileAnywhere` 的平滑定位用
`scrollTo({ behavior: 'smooth' })` 显式指定，不受影响。

门禁补了四条（以前一条都没有）：
- `滚轮一格有缓动中间帧` / `滚轮一格位移仍在 120px 量级` —— **去掉了测试自己塞的
  `sc.style.scrollBehavior='auto'`**，那行正好把这类回归盖住（历史上一路全绿，用户却滚不动）；
- `纵向滚到底会换行接着走`（`top < max - 40`）+ `纵向换行真的轮转了卡片`（首卡记号变化）；
- `纵向滚到顶也会换行接着走`（`top > 40`）+ `纵向向上换行也轮转了卡片`。

实测（1180×880，max=2508）：连滚 26 格下行，`scrollTop` 在 1376/1175/1783/1594/1405 之间来回、
首卡记号 99% Invisible → The Psychology → The Aspi… → Office L…；26 格上行原路回到 99% Invisible。
`check_ui --launch --diff` 43 通过 / 0 失败。

## 2026-12-05 · 跨端收敛：安卓视频旁路 + 系统媒体会话

两条「安卓缺、桌面有」的功能补齐，能力表里 Android 的 false 从 7 项降到 5 项。

**视频旁路转写（`videoAsr`）开给安卓**：`platform.rs` 改成
`cfg!(any(windows, android))`，`tests/platform-caps.test.mjs` 的安卓夹具同步。
链路和桌面同一份 `video_asr.rs`（流式 `Asr` + symphonia 解码），本地实测
（MuMu Android 15 / x86_64）：`asr_prepare en-mini` → `video_asr_start
http://127.0.0.1:8099/speech.wav` → `stage=done`，`audioSec=16.97`、76 个词级 token，
文本能读出 TTS 原句（`THE PIPE LINE DOWN LOADS THE AUDIO DECOTES IT AND FEEDS THE
STREAMING RECOGNIZER…`）。源是带 Range 的本机 HTTP 服务（`adb reverse tcp:8099`）。

**媒体会话 / 通知栏 / 锁屏控制**：新增 `android-overlay/kotlin/MediaBridge.kt` 与
`MediaActionReceiver.kt`，由 `patch_android.py` 幂等打进 `gen/android`（含 Proguard keep
与 `<receiver>` 清单项）。Rust 新增命令 `media_session_update(json_text)`，安卓分支通过
Activity 的 ClassLoader 取 `MediaBridge` 并调 `update`；桌面分支是空操作。
前端在 `10-desktop-bridge-tail.js` 里每 600ms 推一次状态（标题/播放态变化立即推，
纯位置 3 秒一次），系统按键（MediaSession callback / 通知栏三颗按钮 / 耳机键）统一回灌到
`window.__mtMediaCmd(cmd,arg)`，和桌面 `myt://media` 走同一组动作。

实测（MuMu Android 15）：本地音频播放后
`dumpsys media_session` 出现 `MyTranscript … state=PLAYING(3)`、metadata
`speech, 本地文件, MyTranscript`；`dumpsys notification` 出现 id 4102、
`channel=myt-playback`、`category=transport`、`actions=3`。`KEYCODE_MEDIA_PAUSE` →
`paused=true` 且 PlaybackState=PAUSED，`KEYCODE_MEDIA_PLAY` → 恢复播放。
`POST_NOTIFICATIONS` 在 Android 13+ 用运行时授权，首次播放时问一次；清单里原本已声明。

**踩坑（release 才炸）**：`patch_android.py` 原来只在「没有 `# myt:android-bridge` 标记」
时写 keep 块。新增 `MediaBridge` 后旧块还在，新规则永远不落盘，R8 把 `update` 改名，
启动即 `NoSuchMethodError: no static method MediaBridge.update`（debug 包不复现，因为
debug 不跑 R8）。现在改为按标记到块尾整段替换，并把差异纳入 `patch_android.py --check`。
release 包复测：`dumpsys media_session` PLAYING/PAUSED 正常，通知 id 4102、`actions=3`。

**仍然不收敛的（平台本质，不是欠账）**：

- `systemAudioCapture`：Android 的 `AudioPlaybackCapture` 抓不到本应用自己播的声音，
  桌面 WASAPI loopback 没有这个限制；安卓电台字幕已用 `radio_caption.rs` 流内解码替代。
- `floatingCaptions`：安卓没有独立悬浮字幕窗，实时字幕在页面内（live row）与电台字幕条
  （`#radioCaption`）里出；要做系统级悬浮窗得申请 `SYSTEM_ALERT_WINDOW` 并维护独立 View。
- `miniWindow` / `tray`：移动端没有托盘与迷你窗语义。
- `localFiles`：分区存储下不能扫任意目录，安卓走 SAF 选择器把文件拷进
  `files/Import` 再 `local_scan`（这就是 `local_import_dir` 那条路）。

`mediaKeys` 在安卓仍报 false（没有硬件媒体键这一说），但通知栏/锁屏/耳机键的控制已经
由上面的 MediaSession 覆盖。

## 2026-12-05 · 跨端收敛（续）：安卓系统级悬浮字幕 `overlayCaptions`

桌面有独立字幕窗口（`floatingCaptions`），安卓没有多窗口，于是新开一条能力键
`overlayCaptions`（第 15 个键）：`platform.rs` 的 `CAP_KEYS` 扩到 `[&str; 15]`，
`caps_value()` 报 `cfg!(target_os = "android")`；`18-platform.js` 的 `BOOL_KEYS`/`BASE`
同步；`tests/platform-caps.test.mjs` 夹具断言安卓 true、`floatingCaptions` 仍 false。

**实现**：`android-overlay/kotlin/CaptionOverlay.kt` 用 `WindowManager` +
`TYPE_APPLICATION_OVERLAY`（<26 回 `TYPE_PHONE`）、`FLAG_NOT_FOCUSABLE|NOT_TOUCHABLE|
LAYOUT_IN_SCREEN`，贴在底部导航上方（`y=150dp`，宽 92% 屏宽），圆角 14dp、底色
`0xF20B0F17`、描边 `0x33FFFFFF`，英文 15sp / 中文 13sp 各最多 3 行。Rust 新增
`overlay_caption_update(json_text)`、`overlay_caption_permission(request)`（`Settings.
canDrawOverlays`，未授权时跳系统设置），经 `android_bridge::app_class()` 取类；`MainActivity
.onCreate` 调 `CaptionOverlay.attach(this)`。`patch_android.py` 的 `KOTLIN_FILES`/keep 块/
`PERMISSIONS` 同步加 `CaptionOverlay.kt`、keep 类与 `SYSTEM_ALERT_WINDOW`。

**前端**：`10-desktop-bridge-tail.js` 的 `pushOverlayCaption()` 只在
`cap('overlayCaptions')` 为真时跑；实时识别开着就把最后一行字幕 + `zhText` 推过去，
关掉识别推一次 `{show:false}`；首次推送顺带请求一次悬浮窗权限。与媒体会话共用 600ms
节拍。

**两个实测坑（都已修）**：

1. **实时行没有 `.t`**：`LIVE.rows` 的 word 是 `{el,s,e}`，文字只在 DOM span 的
   `textContent` 里。第一版 `map(w => w.t).join(' ')` 推上去的是纯空格串（`en=23` 但全空白），
   悬浮层看着「什么都不显示」。现在 `w.t ?? w.el.textContent` 兜底并折叠空白。
2. **叠加层不刷新**：只 `setText` 不重新下发 `WindowManager.LayoutParams` 时，窗口停在
   上一帧（实测 webview 宿主下 en 长度在变、画面不动）。现在每次文本变化都
   `updateViewLayout(card, params)` + `invalidate()`；同时去掉 `elevation`（阴影在
   overlay 上会吞掉背景绘制），窗口 `alpha=1f` 显式声明。

**验收（MuMu Android 15 / x86_64，debug 包带 WebView 调试口）**：
点首页播放 → `#liveBtn` 开启实时识别，logcat 看到 `apply text=162`，页面内与回到桌面后
均可见三行实时英文（`after say that you recognize israel as the jewish democratic state…`），
点 `liveStopBtn` 后 `hide()` 且桌面截图无残留。release 包启动、`dumpsys media_session`
PLAYING、dex 里 `CaptionOverlay` 符号保留（keep 生效）。截图：`D:\tmp\p8.png`（应用内）、
`D:\tmp\p9.png`（桌面可见）、`D:\tmp\p10.png`（停止后消失）。

**能力表现状**：Android 15 项中 true 9 项（`nativeAsr / localTranscribe / clipTranscribe /
videoAsr / overlayCaptions / media / offline / assetProtocol / llm`），false 6 项
（`systemAudioCapture / floatingCaptions / miniWindow / tray / mediaKeys / localFiles`）。
`floatingCaptions` 在安卓继续为 false，语义由 `overlayCaptions` 承担。

## 2026-12-05 · 跨端收敛（三）：分享接收 / 平板布局 / 外接键盘

三件"安卓缺但 Windows 有"的事一次补齐，只在前端 + Kotlin，不新增页面。

**1）系统分享接收（能力键 `shareTarget`，第 16 个）**

- Kotlin：新 `ShareBridge.kt`（`com.myt.transcript.desktop.ShareBridge`，`@JvmStatic push/take`，
  `synchronized` 暂存、取一次清空）。`MainActivity.handleIntent` 先看 `ACTION_SEND`：取
  `EXTRA_TEXT`（回落 `EXTRA_SUBJECT`），含 `http` 就 `ShareBridge.push` 并 return；`ACTION_VIEW`
  的 http(s) 也进桥；`content://` 音频仍走原来的 `ImportBridge`。
- 清单：`patch_android.py` 在 `<!-- myt:android-share -->` 下幂等注入
  `ACTION_SEND` + `text/plain` 的 filter；**不注册 http(s) 的 VIEW**，避免抢浏览器。
- Rust：`android_bridge::share_take()`（取类 → `call_static_method("take")` → `JString`）+
  `lib.rs` 的 `#[tauri::command] fn share_take()`，非安卓恒 `Ok(None)`。
- 能力表：`CAP_KEYS` 16 键，`shareTarget = cfg!(target_os="android")`；`18-platform.js`
  的 `BOOL_KEYS`/`BASE` 与 `tests/platform-caps.test.mjs` 同步。
- 前端：`pullSharedTarget()`（`cap('shareTarget')` 门控、防重入，800ms 首拉 + 3s 轮询 +
  `visibilitychange`）→ `handleSharedTarget(raw)`：正则抽首个链接 → `normalizeFeedUrl` →
  命中内置 feed 或路径像 feed（`.xml/.rss/.atom`、`/feed|/rss`）就 `addFeedFromUrl`，
  否则填进「添加播客」对话框让用户确认。
- **要认原始 feed 地址，`site/shows.json` 每条新增 `origin`**（发布方原始 feed_url，
  来自 `feeds.json`）。`findBuiltinByFeed()` 现在同时比 `feed`（站点镜像）和 `origin`；
  否则从别的 App 分享 `https://rss.amperwave.net/...` 会被当成"站外"重复订阅（实测：
  站外 129 集、无文字稿；认成内置后 124 集双语词级）。
- 冷启动竞态：`app.builtinShows` 是异步拉 `shows.json` 的，首帧为空。`decide(attempt)`
  每 200ms 重试、最多 2s 再下结论。实测冷启动分享内置 feed → 直接进节目页 +
  「已订阅 How We Made Your Mother」。截图 `D:\tmp\share4.png`。

**2）平板 / 分屏布局（纯 CSS）**

`site/player-mobile.css` 末尾第 11 段 `@media (min-width: 840px)`：底栏改左轨
（`.mobile-bottom` 竖排 84px、`--nav-rail`）、`body:not(.player-open) .app` 让出左轨、
迷你条/停靠面板/顶栏跟着内缩、内容上限 1040px 居中、`.pod-grid` 4 列、设置页芯片 4 列、
「更多」侧栏从左轨起 400px。手机竖屏（<840px）零改动。预览：
`D:\tmp\tab-home.png`（1024×1366）、`tab-lib.png`（1280×800）、`tab-set.png`、
`ph-home.png`（375×834 回归）。**未做**：设置页左菜单 + 右面板、阅读页双栏。

**3）外接键盘映射**

全局快捷键本来就在 `05` 的 `document.addEventListener('keydown')`。这次补三处：

- **`e.code` 在安卓上经常是空串**：`adb shell input keyevent` 合成的按键（以及不少外接
  键盘/远程输入）只有 `e.key` / `keyCode`，`e.code === ''`。实测 `ArrowRight` 事件到达
  页面但 `defaultPrevented=false`。现在统一 `const navCode = e.code || (e.key === ' ' ?
  'Space' : e.key)`，range/跳转分支全用它；`17-mobile-nav.js` 的首按提示也加了 `key`
  兜底。
- **焦点停在按钮上会被"保护"掉**：原逻辑遇到 `button/a` 直接 return（怕空格去按按钮）。
  现在媒体控件区（`.dock/.docksheet/.mini-player/.player/.playbar`）与整个安卓端放行，
  先 `blur()` 再执行；桌面保持浏览器默认。
- Esc 链尾：面板都关完后调 `window.__mtAndroidBack()`，等同系统返回（桌面无此函数，
  行为不变）。首次按键弹一次
  「⌨ 空格 播放/暂停 · ←→ −15/+30s · ↑↓ 逐句 · M 静音 · / 搜本集」，
  `sessionStorage['myt-key-hint']` 记忆。
- 实测（MuMu，`dumpsys media_session` + 页面 `audio.currentTime`）：Space 暂停/继续、
  ArrowRight +30s、ArrowLeft −15s、M 静音、Esc 从播客页回 `#/home`、首按提示出现
  （`D:\tmp\kb4.png`）。

**门禁**：`check_layers.py` / `check_arch.py`（16 键两端一致）/ `platform-caps.test.mjs` /
`check_theme_specificity.mjs` / `test_player.py`（110 tests OK）/ `cargo test --lib` 全绿。

### 2026-12-05 · 平板双栏（设置 / 阅读）与分享分支收口

**设置页**：`#page-settings` 在 ≥840dp 变成 `216px + 1fr` 两栏——手机那排
`.settings-anchors` 芯片竖成左侧菜单（sticky，贴在顶栏下），右栏只显示激活面板；
`.settings-gtitle`（手机上给每组加的分组标题）隐藏，避免和左菜单重复。

**阅读页**：`body.player-open` 下把 `.reader-series` / `.reader-notes` 从底部抽屉
改成固定左右栏（300 / 320dp，`top: safe-t + 76px`），正文区 `.reader` 随开合让位，
`#transcript` 行宽上限 760px 居中；`#readerTop` 不换行、节目名右对齐省略；
`.dock` 让出侧栏宽度（left 310 / right 330），不再压在侧栏下面。
手机 UI ≥840dp 时默认展开剧集栏（`09` 的 `bindLedgerUI`：`mobileWide && name === 'series'`），
笔记栏仍由用户手动开——1024dp 三栏会把正文挤成一条。
顺手修 `.shell-main`：桌面 `main{margin:0 auto}` 在手机壳里把它变成 fit-content
（1024 上只有 757px），平板要 `margin-left/right: 0` 撑满再让 `.page` 自己居中。

**分享分支**（上一轮遗留的两个走查项）：

1. **无链接文本**：`MainActivity` 原来只在文本含 `http` 时推进 `ShareBridge`，纯文字被静默吞掉。
   现在 `ACTION_SEND` 且没有 `EXTRA_STREAM` 时一律推给前端，前端提示
   「收到分享内容，但里面没有链接。」（实测冷启动 4 秒内可见）。
2. **content:// 音频**：实测直接 `openInputStream` 报
   `SecurityException: has no access to content://media/external/audio/media/...`——应用没读媒体权限。
   `patch_android.py` 补 `READ_MEDIA_AUDIO / READ_MEDIA_VIDEO / READ_EXTERNAL_STORAGE`；
   `MainActivity` 先按 MIME 判权限，没授权就 `RequestPermission` 并把 uri 挂在
   `pendingImport`，回调授予后补拷。授权后实测 `import -> .../Import/clip3m.wav (5760142 bytes)`。
3. **冷启动扫描空档**：`local-import` 事件比 WebView 里的监听早，而扫盘原来只挂在
   「本地」页渲染里，分享完停在首页像什么都没发生。`07` 在注册监听后 `1200ms` 补一次
   `scheduleImportSync()`，新文件走 `mergeLocalFiles` 的「已自动导入 N 个音频文件」提示。

验收截图：`D:\tmp\tab-set5.png`（设置两栏）、`D:\tmp\tab-reader2.png`（阅读双栏）、
`D:\tmp\ph-reader.png`（375dp 回归）、`D:\tmp\share-nolink2.png`、`D:\tmp\share-perm.png`、
`D:\tmp\share-import2.png`。

### 2026-12-05 · 主题解耦：安卓内置主题锁定，自定义主题保留

**目标**：桌面保留整套内置主题（13 套 + 主题包）与自定义主题；安卓的内置主题只留随包
那一套（`news`，手机版式按它调过），但**自定义主题（CSS/HTML）仍然可用**；两端主题互不影响。

**能力表**：新增第 17 个布尔键 `themeSwitch`——Rust `platform.rs`
`!cfg!(target_os = "android")`，`18-platform.js` 的 BASE 默认 `true`（浏览器/桌面壳都开）。
它只表示「能不能切换内置主题」，不代表不能自定义。注意 `normalizeCaps` 改成按壳返回的
布尔值原样落库：旧实现只接受 `true`，安卓报的 `false` 会被 BASE 的 `true` 覆盖，锁不住。

**锁定实现（`13-theme.js`）**

- `LOCKED_THEME = 'news'`；`themeSwitchOff()` = 能力表已水合且 `!cap('themeSwitch')`。
- `lockedThemeAllows(id)`：放行 `news` 与用户自建主题（`ct-xxxx`）；挡住其它内置 id 和
  随包主题包（`ct-pack-xxxx`，它们也算内置）。
- `setTheme`：锁定端用户侧切换到不允许的主题直接 return；启动/恢复时强制 `news`。
  自定义主题卡、编辑器「保存并应用」不受影响。
- `applyCustomTheme` 保持正常工作，不再清 `ctStyle` / `ctMobileStyle`；自定义主题在锁定期
  照常注入并生效。
- `bootCustomTheme` 先 `await loadPlatformCaps()` 再决定；锁定时 `lockTheme()` 把
  `data-theme` 钉在 `news`、写 `data-theme-locked="1"`、把陈旧的其它内置主题
  `myt-theme` 归一（否则老用户每次冷启动会先闪一下旧主题）。如果旧配置的 `activeId`
  指向随包主题包，会清掉它，避免 `applyCustomTheme` 把包注入回来。

**入口收敛**：设置页「外观与主题」保留，芯片条保留；`site/player-mobile.css` 在
`html[data-theme-locked="1"]` 下只隐藏 `.swatch[data-theme]:not([data-theme="news"])`
（其它内置主题卡）、`[data-custom-builtin]`（随包主题包卡）、`#themePop`、`#themeTopBtn`、
`#themeBtn`（明暗切换）。「更多」面板的「主题」快捷入口恢复。

**数据同步**：`10-desktop-bridge-tail.js` 导出对象只在 `cap('themeSwitch')` 为真时
写 `theme` / `customTheme`；导入时 `customTheme` 同样按能力表判断。安卓导出的 JSON
只有订阅/进度/队列/书签/笔记/收藏/偏好，桌面导入不会改主题；反过来桌面导出的主题
安卓也不会应用。手机上的自定义主题只存本机。

**验收**：MuMu（Android 15）实测 `platform=android`、`data-theme=news`、
`data-theme-locked=1`；设置页芯片含「外观与主题」，面板里内置主题仅「报纸」一张、
「存为自定义主题」入口可见；点被隐藏的 `plate` 色卡仍是 `news`；在手机 CSS 里写
`--accent:#c2185b` 点「保存并应用」后计算值生效（`#2f5fe0 → #c2185b`）、主题落到自建
`ct-*` 且显示「已切换到… · 手机端」；点「停用」回到 `#2f5fe0`、主题回到 `news`、面板状态
回到「未启用」；导出 JSON 的 key 不含 `theme`、`customTheme`；把 `myt-theme` 改成
`plate` 再 reload 仍落回 `news` 且写回 `news`。桌面主题网格与切换不受影响。
门禁：`check_layers` / `check_arch`（17 键一致）/ `platform-caps` /
`check_theme_specificity` / 全部 Python 测试通过；`arch_baseline.json` 里
`13-theme.js` 的 localStorage 直连为 24（锁定主题时归一陈旧值那一次写）。

### 2026-12-05 · 安卓放开主题切换 + 玻璃唱片（安卓专属主题包）

**反转上一条的锁定**：`platform.rs` 的 `themeSwitch` 从 `!cfg!(target_os = "android")`
改成恒 `true`——安卓要能选「玻璃唱片」这类只给手机写的主题包。锁定机制（`LOCKED_THEME` /
`themeSwitchOff()` / `lockedThemeAllows()` / `lockTheme()` / `data-theme-locked` 的 CSS）
原样留在前端：哪天某个端要退回单套主题，把它报回 `false` 就够，不用再动 JS。
`18-platform.js` 的 BASE 没改（本来就是 `true`），`tests/platform-caps.test.mjs`
与 `tests/test_theme_lock.py` 的安卓期望同步改成 `true`。

**玻璃唱片改成 mobileOnly**：`themes/glass-record.json` 加 `"mobileOnly": true`，
`glass-record-mobile.css` 的内容整体成为 `glass-record.css`（那份文件被删），
主题只剩手机这一层——没有 Windows 版，桌面上连卡片都不出现：

- `isPack` / `renderThemePopPacks` / `renderCustomThemeGrid` / `setTheme` 都按
  `mobileOnly && !isMobileUI()` 挡掉，和 `celadon` 同路；
- `mobileThemeCss(picked, mobileOnly)`：mobileOnly 包注入 `css`（不是 `cssMobile`），
  所以手机层必须写在 `.css` 里、`cssMobile` 留空；
- 选择器统一写成 `html[data-theme][data-ui="mobile"] …`——`test_custom_themes.py`
  要求包里出现 `html[data-theme` 子串，且这和 `[data-ui="mobile"][data-theme]`
  权重相同（0,2,0），手机端仍是靠后注入所以赢；
- 拼贴墙的 2 栏大格加了 `:nth-last-child(n + 5)` 护栏：尾巴剩不到 4 格时不放大格，
  订阅只有三四个时最后一行不会顶出半行空洞。

**验收**：`check_theme_specificity`（14 个 CSS）/ `check_layers` / `check_arch`（17 键）/
`test_custom_themes` / `test_theme_lock` / `test_theme_specificity` / `platform-caps`
全过；`preview_mobile --theme ct-pack-glass-record` 下播客库、播放页、设置页正常；
DOM 探针在手机形态拿到 8 张内置卡（含「玻璃唱片」），桌面形态按 `isMobileUI()` 过滤掉。

### 2026-12-05 · 安卓 UI/UX 第二轮 13 条收口
清单与逐条落地见 `docs/android-ux-2026-12-05-round2.md`。这一轮**改动只在手机样式表与两个前端分片**，
没有动 Kotlin/Rust；为真机复核重编了 debug 包，release 未出。

**播放传输条（P0）**：标题 clamp 从 3 降到 2，`.pcontrols` 加 4px 间距，`−15″/+30″` 字号 11.5；
进度条 `.track` 高度 44、用 `margin:-13px 0` 把多出来的高度吃掉（视觉仍是 3px 细线，`#seek`
实测 52px 命中），`#dockToolsBtn` 40→44。

**裸挂元素**：`.folia-locate` 只在桌面表里有 `display:none`，手机端补同一条，按钮不再在
视口底边外可点。

**首页引导**：三步从 div 改成 button（`data-route` 走全局委派），点任意一步跳到当前 route；
删掉「跳过/去发现节目」两个等宽按钮，改成一行说明 + ghost「不再提示」，卡高约 360→172。
「继续收听」空态去掉重复的「去发现节目」主按钮。

**触控与空态**：后期覆盖块把 chip 压回 36px 的那条改回 `var(--tap)`，搜索按钮 40→44；
`.switch` 视觉 52×32 但 `::before{inset:-6px -4px}` 已是 44 命中（复核过，不要为了探针数字改视觉）；
搜索/本地页空态去掉 `surface-2` 底色，避免看起来像第二个输入框。

**入口**：`route=settings` 时隐藏顶栏 `#settingsTopBtn`（`17` 的 `syncMoreActive`），
设置页不再有指向自己的入口；没有把它换成主题按钮——安卓已锁定随包主题。

## 手机壳 v2（2026-12-05，`21-mobile-shell.js`）

按 `docs/android-redesign-2026-12-05.md` 重做手机壳的第一批（B1）。桌面一行不动：
新节点全部只在 `html[data-ui="mobile"]` 下显示，桌面端 `.mt-home-head` 由 `player.css` 显式 `display:none`。

- **壳型按页面层级切**：`data-mt-layout=primary`（home/library/radio/discover/me）时 `.topbar` 整条收起，
  页面自己出大标题；其余页面是 `detail`，顶栏变成「返回 + 页面名 + 设置」。返回键 `#mtBack`
  先走 `history.back()`，没有历史才 `navigate('home')`。
- **底栏固定五项**：`home/library/radio/discover/me`，不再有「更多」，旧的 `myt-bottom-nav` 槽位配置
  读取路径已删（键仍会被清掉）。其余目的地从「我的 → 全部功能」打开原 sheet。
- **新增路由 `me`**：`PAGE_NAMES`、`BACK_PAGES` 都要有它；`#page-me` 放在 `home` 区域之后、
  `shell-main` 里，不进 `shell` 区域——主题整块换 shell 也丢不掉这一页。
- **我的页计数**：`meSubCount/meListenedCount/meQueueCount/...` 在切页时由 `paintMeCounts()` 填，
  数据源是 `app.subs/queue/favorites/notes/inbox/bookmarks` 与 `readAllProgress()`，不引新存储。
- **验收**：`node scripts/check_android_shell.mjs`（A1–A18，见 `docs/android-shell-baseline.md`）；
  纯 CSS 用 `preview_mobile.mjs`，带 `--demo` 会有进度数据。
- **顺手修的既有缺陷**：≥840dp 时 `#page-settings { display:grid }` 会把设置页顶到别的页面下面
  （用 `.page:not(.active){display:none!important}` 兜住）；非播放页在横屏/平板会浮出
  `#seriesRail`「当前节目」，已按 `body:not(.player-open)` 收起。

### 手机壳 v2 · B2–B8（2026-12-05 收口）

- **主题结构（B1.5）**：新壳节点放在 `<!--@region:*-->` 区域之外，主题整块覆盖区域也换不掉；
  骨架引导脚本改成**区域级回落**（`regionAnchors` / `mergeChecked`），缺锚点只回落该区域并记
  `root.dataset.skeletonDropped`。主题包 id 是 `ct-pack-<slug>`。验收 A19–A21 扫 a/b/c 变体与 6 套包。
- **更多面板（B2）**：`bindSheetDrag` 三档（`SHEET_DETENTS = [0, .34, .62]`）+ 纯函数
  `detentAfter()`（`19-motion-physics.js`，单测在 `tests/test_motion_physics.py`）；
  位移写 `style.translate`（面板动画只过渡 `transform`），合成 PointerEvent 的
  `setPointerCapture` 要 try/catch。
- **播放页（B3）**：`coverAccent(url)` 24×24 采样取主色 → `--accent-runtime`；
  读不到像素（跨域/透明/加载失败）回落主题 `--accent`。封面缩略由 `ensurePlayerCover()` 插进
  `#readerTop .reader-top-left`。进度条 `#seek` 命中 48dp、轨道外观不变。
  `window.__mtShell` 只暴露 `coverAccent/paintPlayerAccent/syncMobileShell` 给验收脚本用。
- **阅读页（B4）**：`.cue`/`.word` 类名一个没改（词级高亮、词卡、实时跟随都挂在这上面），
  只调容器间距；手机 `followMode()` 返回 `anchor`，当前句贴内容区 35%；未听句淡到 72%。
- **一级页（B5）**：`.page-head` 统一大标题层级 + 副标题两行截断；动作按钮横滑不换行；
  电台直播卡强调色描边、发现三视图改段控。
- **列表（B6）**：行高 64dp、分隔线、按下状态、空态中置。左滑动作集未做（见 baseline「还没做」）。
- **设置（B7）**：一级 13 行列表（名称 + 摘要 + 箭头），点进分组独占面板并出「‹ 返回设置列表」；
  系统返回键先退设置列表。桌面把 `reader/study/models` 改落到 `plugins` 时，返回条按实际分组显示。
- **状态（B8）**：骨架呼吸、减少动态、横屏矮屏封面 28dp；四尺寸 × 六路由横向零溢出（A31）。

### 手机壳 v2 · 收尾补丁（2026-12-05）

- **列表行左滑**（`16-mobile-gestures.js`）：`SWIPE_ACTIONS` 把每页已有的那枚按钮当成动作——
  队列 `[data-remove-queue]`=移除、收藏 `[data-fav-episode]`=取消收藏、收件箱
  `[data-inbox-remove]`=忽略、书签/下载同理。左滑过程中行 `translate` 跟手（`mt-swiping` 关过渡），
  松手过 55% 停在 -88px 露出红块，否则 200ms 归位。左滑后 100ms 内的 click 会被吞掉，
  避免 Chromium 合成的那一下点击顺手把单集播起来。
- **离线条**（`21-mobile-shell.js`）：`syncNetBar()` 监听 `offline/online`，32dp + 安全区，
  `body.mt-offline` 给 `.shell-main` 让 34dp，二级页顶栏下移同样距离。`syncNetBar(true/false)`
  可强制指定（验收模拟断网用，`navigator.onLine` 在 headless 里改不了）。
- **封面共享元素**：`markCoverOrigin()` 在 `pointerdown/click` 捕获阶段记住被点单集的 `.ep-art`
  矩形，进播放页时 `playSharedCover()` 让 `#mtPlayerCover` 从那个位置 `animate()` 到顶栏缩略位
  （420ms，`prefers-reduced-motion` 直接跳过）。深链进播放页没有源图，就不做。
- **规格文档三行已改**（`docs/android-redesign-2026-12-05.md` §2.1/§5/§8）：
  `#page-player` 不存在、电台已可播放、滚动条已全局隐藏。

### 安卓：`:focus-visible` 在 WebView 里会误命中（2026-12-12）

真机反馈「点了搜索框 / 按钮，外面多一圈大白框」。安卓 WebView 的 `:focus-visible` 判定和桌面
浏览器不同：**文本控件只要获得焦点就命中**（规范如此），关浮层时脚本 `.focus()` 还原焦点也可能命中，
于是 `player-mobile.css` 第 51 节的 2px 焦点环（主题里是 `#fff`）就变成一只白框——安卓应用没有
这种「焦点框」，看着像版式错位。

改成**按输入模态画环**：

- `21-mobile-shell.js` 的 `mtBindFocusModality()`（`initMobileShell` 里调用）只在键盘导航键
  （Tab / 方向键 / Home / End / PageUp / PageDown / Escape）后写 `<html data-mt-kbd="1">`；
  `pointerdown` / `touchstart` 一按下就 `delete`。**不认字符键**：软键盘打字也会发 `keydown`，
  拿它当键盘态会让「输入完关浮层」又闪回白框。
- `player-mobile.css` 第 54 节：`html[data-ui="mobile"]:not([data-mt-kbd="1"])` 下的
  `:focus-visible` 一律 `outline: none`。权重 (0,5,1) 高于第 51 节 (0,4,1) 和主题的
  `button:focus-visible` (0,3,2)，所以触摸态连主题那圈纯白也一起收掉；键盘用户仍有 2px 环。
- 守卫：`check_mobile_ui --only=focus`（键盘有环 / 摘 `data-mt-kbd` 后无环 / 真触摸摘态 /
  字符键不点亮 / 搜索框触摸聚焦无白框）与 `tests/test_mobile_shell_guards.py::TouchFocusRingTests`。
  主题焦点环以后**不许加 `!important`**，否则第 54 节压不回来。
- 真机（2407FRK8EC，Android 16）2026-12-13 已复核：手指点搜索框白框消失（近白像素
  3429 → 195）、`input keyevent 61`（Tab）后「取消」仍有 2px 环、订阅与收听记录未动。
  release 包的 WebView 不开 devtools，真机验收走 screencap + 物理按键，别指望 CDP。

### cover-tint 三段底栏的收回 / 长按契约（2026-12-13，两轮反馈后定稿）

真机与用户反馈把底栏定成这套规则：

- **展开态结构**：胶囊在上、三格标签在下（播客 / 电台 / 搜索）；两枚圆钮都收起
  （主题第 20 节 `[data-dock="tabs"] > .mt-ib { display: none }`）。**没有下箭头收起钮**。
- **收回**：`23-cover-tint.js` 的 `DOCK_AUTOCOLLAPSE_MS = 5000`；`syncDock()` 在 `tabs`
  态调 `armDockIdle()`，任何点在底栏上的动作（`pointerdown`）、导航（`hashchange`）、
  菜单关闭都会重新计时；到点自动 `tabs → compact`。二级菜单开着时不收。
  点当前标签收起（原型 `S.route === 目标`）保留，作为即时退出口。
- **长按菜单**：胶囊有 `data-dockkey="pill"`（`ensureDock()` 补，宿主骨架没有）；
  三格各有 `data-dockkey`（`ctTabsHTML()` 的 `keyOf`：播客→library、电台→radio、
  搜索→search）。`bindDock()` 除了 460ms 计时器，还监听 capture `contextmenu`
  （安卓长按 500ms 先发它，部分机型随后 `pointercancel`）。
- **禁止选中**：底栏基础规则 `-webkit-user-select: none; user-select: none;
  -webkit-touch-callout: none`。否则长按胶囊时 WebView 会先把标题选中，菜单上面再叠
  一条原生「复制 / 全选 / 网页搜索 / 分享」选择条（真机实拍）。
- **顶栏圆钮间距**：`html[data-ui="mobile"] .mt-tb-actions { gap: 8px }`（原型 `.hdr-acts`）。

**菜单与点击规则（2026-12-13 晚补，原型 app.js 549-668 / 2545-2554 / 2640-2651）**：

- **行**：播客组标题「浏览」（封面墙 / 网格 / 列表 / 发现 / 排行榜 / 本周收听）；
  胶囊组「正在播放」（睡眠定时 / 播放速度 / 收藏这一集 / 加入队列 / 看文字稿 / 分享），
  右侧当前值读真实状态——`sleepMenuValue()` / `rateMenuValue()`，收藏行按 `isFavorite` 写
  「取消收藏这一集」。**在听直播时整组换成「正在直播」**：电台详情 / 排行榜 / 分享
  （`liveStation()` = `state.stream`）。
- **行动作**：睡眠 / 倍速走 `mtPcAction('sleep'|'rate')`（`mtPcSheet` 不再要求播放页存在）；
  收藏直接 `toggleFavorite`；分享走 `mtPcAction('share')`；清空搜索走 `mtClearRecentSearches()`
  （键是 `myt-search-recent`）；电台详情走 `ctStationOpen()`。
- **菜单开着时的点击**：任何菜单外点击 → 只收菜单并**吞掉这次点击**，必须
  `stopImmediatePropagation()`（21 / 23 都挂在 document 上，`stopPropagation` 挡不住同节点委托）。
- **Esc / 安卓返回**：`17-mobile-nav.js` 的 `closeTopOverlay()` 先看 `#mtCtMenu`，只收菜单。
- **胶囊本体**：点它 = 原型 `data-act="openPlayer"` → 有直播进直播页（`ctLiveOpen`），
  否则进当前这一集的 `#/player/<slug>/<ep>`。
- **aria**：`setDockMenuAria(key)` 让 `[data-dockkey]` 的 `aria-expanded` 只跟着按住那颗。

门禁：`check_mobile_ui --only=dockpill` 59 条（两钮收起 / 胶囊满宽 / 三格菜单键 /
胶囊与三格长按 / 5 秒自动收回 / 操作顺延 / 点当前格收起 / 搜索圆钮保形态 / 菜单外点击吞掉 /
Esc 与返回键只收菜单 / 胶囊菜单六行与真实值 / 收藏翻转 / 清空搜索 / 直播态三行与分享 /
胶囊本体回播放页或直播页）；静态守卫 `CoverTintDockContractTests` 五条 +
`CoverTintDockMenuBehaviorTests` 八条拦回退。

**主题浮层的返回/Esc 收口（2026-12-13 深夜补）**：

- 21 画的浮层（分享 `.mt-sht` / 睡眠 `#mtPcSheet` / 榜单 `#mtChartSheet` /
  台详情 `#mtStation` / 直播 `#mtLive` / 笔记 `#mtNoteSheet` / 添加电台 `#mtRadioAdd`）
  **都不在** 17 的 `OVERLAY_IDS` 里。以前按返回会把页面退掉、浮层留在 body 上
  （实测分享抽屉：`#/player/…` → `#/home`，`.mt-sht` 仍在）。现在 17 的
  `closeTopOverlay()` 在宿主 id 之前调 `lazyCloseShellSheet()` =
  `21` 的 `mtCloseTopSheet()`，按原型顺序（底栏菜单 → 抽屉 → 笔记 → 添加电台 →
  直播 → 台详情 → 榜单 → 睡眠）**一次收一层**；Esc 也走同一个 `closeTopOverlay()`。
- 新增浮层必须在这两个地方各登记一处（21 的 `mtCloseTopSheet` + 静态守卫
  `MobileShellOverlayBackTests.test_every_shell_sheet_has_a_close_path`），
  否则「返回键吃了页面、浮层还在」会重演。

**手机不弹原生 confirm（2026-12-13 深夜补）**：

- 退订（`[data-sub-toggle]` 已订阅态）原来弹 `confirm`。WebView 的系统确认框会阻塞
  渲染线程（与播放列表 `playPlaylist` 同一个坑），而原型是点一下立刻切换、撤销靠 toast。
  10 层现在按 `document.documentElement.dataset.ui !== 'mobile'` 分流：手机直接退订 +
  「已取消订阅…撤销」toast；桌面保持确认。`data-remove-sub`（设置页）不在此列。
- 下载页顶栏「刷新下载」原来只是 `refreshOffline()`（异步读本机文件、无反馈）：列表没变
  时就是死键。现在等读完再 `paintDownloadsMobile()` 并 toast「已刷新 · 本机有 N 集下载 /
  还没有下载到本机的单集。」；无在播单集时汇总卡那颗「下载当前单集」按原型置灰
  （`disabled`），不是死键。
- 电台页顶栏「＋（添加电台）」在非墙态原来打开播客的「添加订阅」抽屉（标签与落点不符）；
  现在按路由分流：`#/radio` → `mtRadioAddSheet()`（搜索 / 按城市 / 直播流 / OPML）。

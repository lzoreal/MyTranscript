# Android 本地转写改造清单

范围：只动 Android 端（Tauri 2 + Rust，同一套 `apps/windows/src-tauri` 源码交叉编译），不动 Windows，不动 CI 批量管线。
目标：让 Android 具备“整集本地转写”能力；实时字幕作为后续可选项，不跟整集转写绑在一起。

## 一、现状基线

- `apps/windows/src-tauri/src/asr_stub.rs` 在非 Windows 直接返回“安卓版未内置本地 ASR 引擎”。
- `platform.rs` 里 `nativeAsr / localTranscribe / clipTranscribe / videoAsr / systemAudioCapture` 全部按 `cfg!(windows)` 报 `false`；Android 没有本地转写入口。
- `models.rs::models_root()` 硬编码 `ProgramData` / `C:\ProgramData`，Android 上不可写，模型下载/查找直接失败。
- `build.rs` 只在 Windows 链接 `vendor/sherpa/lib` 的 DLL；APK 里没有 sherpa/onnxruntime 的 `.so`。
- Android 包由 `.github/workflows/android.yml` 每次 `tauri android init` 生成 `gen/android`，不在仓库里保存；任何 Manifest/Service 改动必须在 CI 里打补丁。
- 现有输出契约是 `<audio>.transcript.json`：`audio_seconds / complete / native / source / segments[{start,end,text,words[[token,startMs,durMs]]}]`，无 `speaker`、无 `schema_version`。

## 二、目标架构

```text
播放页 / 预转写入口（localTranscribe）
        ↓ Tauri command
offline_asr.rs（Rust，编排：解码 → VAD 切块 → 识别 → 词级组装 → 落盘）
        ↓ C API
libsherpa-onnx-c-api.so + libonnxruntime.so（arm64-v8a / x86_64）
        ↓
模型目录：app_data_dir()/models/<id>（运行时下载，不进 APK）
```

- 引擎统一走 **sherpa-onnx C API**，和 Windows 现有 `asr.rs` 同一套接口风格；不引入第二个推理框架。
- Android 第一版只做“整集离线转写”，不承诺实时字幕；实时另开 `nativeAsr`，等流式 zipformer 上机再说。
- 模型不打包进 APK；首次使用时下载、校验、落 `app_data`。

## 三、模型选型（先 A/B，再定默认）

| 模型 | 体积量级 | 适合 | 注意 |
| --- | --- | --- | --- |
| Whisper `tiny.en` / `base.en` / `small.en`（sherpa-onnx ONNX） | 几十 MB～几百 MB | 英文播客精度优先 | 越大越慢；`small.en` 在 4GB 机上要实测 |
| SenseVoice int8 30 秒 | 约 239 MB | 中文/多语种、速度优先 | 英文播客精度大概率不如 Whisper base/small |
| 流式 zipformer 20M / 69M | 41 MB / 69 MB | 后续实时字幕 | 第一版不装，避免把 `nativeAsr` 提前打开 |

建议默认：**英文播客用 `base.en` 起步**，弱机降 `tiny.en`，追求精度再让用户切 `small.en`；SenseVoice 作为“多语种/中文”可选档。
不要上 large-v3-turbo：1.6 GB 模型，手机内存和下载都不合适。

## 四、P0：让 Android 真正能转一集

> 实施状态（2026-12-03）：P0-1 ~ P0-6 已接入并在本机 MuMu x86_64 跑通整集，详见第七节“本地 x86_64 实机验收”。
> `android.yml` 解包 sherpa v1.13.8 的 `.so` 并在 APK 里断言；`offline_asr` 对 Android 启用；
> 模型根走 `app_data_dir/models`；能力表拆开 `nativeAsr` 与 `localTranscribe`。
> 本地验收覆盖 x86_64/4 KB page、前台服务与通知、SAF/外部投递两条导入入口、偏好镜像；arm64 真机、16 KB 真机、OEM 后台策略仍留给 CI/真机。

- [x] **P0-1 把 `.so` 打进 APK**
  - 用 sherpa-onnx 官方 Android 包，**钉 `v1.13.8`**：Rust 侧 `OfflineRecognizerConfig` 等结构体就是按这一版 C API 对齐的；换版本必须同步重核结构体，否则会读越界。`sherpa-onnx-v1.13.8-android.tar.bz2` 内含 `jniLibs/arm64-v8a/{libsherpa-onnx-c-api.so, libonnxruntime.so, libsherpa-onnx-cxx-api.so}` 等。
  - 在 `android.yml` 的 `tauri android init` 之后、`tauri android build` 之前，把对应 ABI 的 `jniLibs/*` 拷到 `gen/android/app/src/main/jniLibs/<abi>/`。
  - `build.rs` 增加 Android 分支：`rustc-link-search=native=.../jniLibs/<abi>`、`rustc-link-lib=dylib=sherpa-onnx-c-api`，必要时再链 `onnxruntime`。
  - 验收：`unzip -l apk | grep -E 'lib/(arm64-v8a|x86_64)/libsherpa-onnx-c-api.so'` 有输出；`libonnxruntime.so` 也在；安装后不崩“找不到 so”。

- [x] **P0-2 替换 stub**
  - 新增 `asr_android.rs`（或把 `asr.rs` 泛化），用 sherpa `OfflineRecognizer` 创建 Whisper/SenseVoice 识别器；保留 `asr_stub` 只给 iOS/macOS 等未支持端。
  - 解码复用 `symphonia`；统一 16 kHz 单声道；线程数按 big core 数量取 2～4，不要 `nproc` 全开。
  - 验收：10 秒 fixture 在真机出词；30 秒 fixture 出词级时间；无网络也能跑。

- [x] **P0-3 模型目录改到 app_data**
  - `models_root()` 不再硬编码 `ProgramData`；在 `lib.rs setup` 里用 `app.path().app_data_dir()` 设置全局模型根（可参照现有 `plugins::set_root` 的写法）。
  - 保留 Windows 的 `ProgramData` 行为，Android/iOS 走 `app_data_dir()/models`。
  - 验收：Android 首次启动能创建目录；下载/导入/删除都落在这个目录；重启后还能找到模型。

- [x] **P0-4 30 秒 VAD 切块**
  - 先 VAD 判人声，再按停顿切：目标 30 秒、硬上限 30 秒（Whisper 窗口），优先 ≥0.2 秒停顿；硬切重叠 1 秒。
  - 不要用 20 秒小块的 TaoSheng 参数直接套 Whisper；Whisper 需要接近 30 秒的上下文。
  - 参考：TaoSheng `PauseChunks` 的“向前找停顿 + 最晚硬切 + 重叠”思路，窗口改成 30 秒。
  - 验收：合成音频单测覆盖短句、连续讲话、硬切、尾静音；块边界不丢样本。

- [x] **P0-5 词级 JSON 与版本**
  - 复用现有 `segments[{start,end,text,words[[token,startMs,durMs]]}]`；`startMs` 相对整集。
  - 新增 `schema_version`（新文件为 1，旧文件缺字段视为 0）、`engine`、`model`；`speaker` 可选。
  - 写入用临时文件 + rename；失败不破坏旧 transcript。
  - 验收：播放器点词、字幕跳转、导出都不回归；旧 JSON 仍能打开；改结构同步 `docs/handover.md`。

- [x] **P0-6 能力表拆开**
  - `nativeAsr` 只表示“流式实时引擎可用”：Windows true，Android P0 false。
  - `localTranscribe / clipTranscribe / videoAsr` 表示“离线整集可用”：Windows true，Android P0 true。
    **视频旁路例外**：`video_asr.rs` 目前仍调用流式 `Asr`，Android P0 先保持 `videoAsr=false`，
    等把视频旁路改到 `offline_asr` 再开。
  - `systemAudioCapture` 继续只 Windows true。
  - 同步改 `platform.rs` 的 `CAP_KEYS` 值、`18-platform.js` 的 `BOOL_KEYS`（键不变，值来自 Rust）、`platform.rs` 测试；Android 不再断言 `localTranscribe=false`。
  - 前端 `liveEnable` 加 `cap('nativeAsr')` 守卫；Android 不显示实时入口，而不是点了才报错。
  - 验收：`python scripts/check_arch.py` 通过；Android 只出现“整集转写”入口；Windows 实时入口不变。

## 五、P1：后台与可靠性

- [x] **P1-1 前台服务**
  - 现状（2026-12-03）：先加了 `PARTIAL_WAKE_LOCK`（`src/wake_lock.rs`，JNI 调 `PowerManager`，转写线程进出各一次）。实测熄屏（`Display State=OFF`、`mWakefulness=Asleep`）60 秒内进程 CPU 时间推进 22,340 jiffies/60s、断点文件持续更新——熄屏不再掉速。随后补上前台服务 + 常驻通知 + 停止按钮（见下）。
  - 实现：`foregroundServiceType="dataSync"`；`apps/windows/android-overlay/kotlin/TranscribeService.kt` 里 `onCreate` 即 `startForeground(4101, …)`，`ACTION_PROGRESS` 用 `EXTRA_TEXT` 更新文案，`ACTION_STOP` 先 JNI `nativeCancel()` 再 `stopSelf()`；通知 `ONGOING|NO_CLEAR|ONLY_ALERT_ONCE`、内容点回 `MainActivity`、「停止」是 `PendingIntent.getService`。Manifest 补 `FOREGROUND_SERVICE`、`FOREGROUND_SERVICE_DATA_SYNC`、`WAKE_LOCK`、`POST_NOTIFICATIONS`。
  - Rust `android_bridge.rs`：`start_service()` 在转写线程开头（紧跟 `wake_lock::acquire()`），`stop_service()` 在 `match result` 之后（成功/失败/取消都收）；`progress(done,total,pct)` 挂在 `localasr.rs` 两处每秒上报块，内部 6 秒节流出“整集转写 47% · 00:02:50 / 00:06:00”。
  - 两个必踩的坑：① `Intent.setClassName` 要 Java 点号写法（`com.myt.transcript.desktop.TranscribeService`），照 JNI 的斜杠写会 `Unable to start service … not found`；② release 走 R8，`@JvmStatic` 会被改名，必须在 `app/proguard-rules.pro` 追加 keep（`ImportBridge`/`TranscribeService`/`native <methods>`，标记 `# myt:android-bridge`），否则点按钮就 `NoSuchMethodError` 崩回桌面。
  - `gen/android` 每次重建，Service/Kotlin 与 Manifest 补丁都在 `apps/windows/android-overlay/` + `scripts/patch_android.py`（幂等，`--check` 返回 1 表示没打进），`build_android.ps1` 在 cargo build 前调用，`android.yml` 也在编前跑一次。
  - 验收（2026-12-03，MuMu Android 15 / x86_64）：`dumpsys activity services` 出现 `isForeground=true foregroundId=4101 types=0x00000001`；通知栏文案与进度同步（`android.text=整集转写 47% · 00:02:50 / 00:06:00`、`actions=1`）；点「停止」→ 服务记录消失、通知消失、`asr-checkpoints/` 清空、UI 回「重新预转写」；完整跑完 clip6m（6:00）服务自停、`clip6m.wav.transcript.json` 29,518 B 落盘。
  - 仍未验：真机 OEM ROM 的后台限制／`POST_NOTIFICATIONS` 运行时申请（MuMu 默认放行，没走弹窗路径）。

- [x] **P1-2 断点续转**
  - 实现：`localasr.rs` 的 `checkpoint_path/load/save`，按块写 `app_data_dir()/asr-checkpoints/<audio+size+model 哈希>.json`，原子写、成功删除、换模型不复用。
  - 验收（2026-12-03，MuMu x86_64）：整集跑到 33%（`识别中 33% · 21:25`）时 `am force-stop`，断点 140,798 B 保留；重启后重按“整集预转写”，直接从 `35% · 23:04` 续跑，没有从头再来。

- [x] **P1-3 模型下载器**
  - 走 HTTPS + `reqwest`（rustls）；临时文件 + SHA-256 + 原子替换；支持断点 Range；默认仅 Wi-Fi，用户可改。
  - 下载前检查剩余空间（模型体积 × 1.2）；显示进度、可取消；失败保留明确错误，不留半包。
  - 支持导入本地模型目录；使用中禁止删除；显示 license/来源。
  - 实现（2026-12-03）：`ModelSpec` 增 `bytes_hint`/`license`，`spec_source()` 拼 HF 仓库 URL 并随 manifest 落盘（`source`/`license` 两键）；`needed_bytes()` = 剩余体积×1.2 + 20 MB，不足给可读报错；`asr_prepare(wifi_only)` 在 `isActiveNetworkMetered` 为真时拒；`asr_remove` 在 `in_use`（含实时字幕占用的 `LIVE_ENGINES`）时拒删；`list_models` 下发 license/source/in_use/bytes_hint。前端模型行第二行显示 `Apache-2.0`/`MIT（OpenAI Whisper 权重）` + 仓库地址，Wi‑Fi 开关落 `prefs.wifiOnlyDownload`。
  - 验收（2026-12-03，MuMu Android 15 / x86_64）：设备行「内存 3.8 GB·弱机，默认 Tiny · 剩余空间 101.6 GB · 仅 Wi‑Fi 下载：开」；点「下载」出「下载中 0% + 取消」，点取消变「已下载 2 MB，可续传」并 toast；Wi‑Fi 开关可切「关/开」并各自 toast；点 Whisper Base「使用」后该行变「使用中」、删除变灰、Tiny 的「使用中」消失。证据 `docs/design-pass-assets/android-p1-2026-12-03/01..07`。
  - 仍未验：真断网/SHA 错包/真空间不足三类错误只在单测层覆盖，设备上没造出（网络在 MuMu 是桥接 NAT，不方便单点掐断）。

- [x] **P1-4 电量/温度/内存保护**
  - 电量 <20% 且未充电时暂停；充电或用户手动继续再跑。
  - 监听 Android thermal status（JNI 或现有插件），过热降线程/暂停；不要硬扛到系统杀进程。
  - 4GB 机型默认 `tiny.en`/`base.en`，不要默认 `small.en`；同时在跑任务时禁止再开第二个。
  - 验收：低电暂停/恢复；高温不崩；内存峰值可记录。
  - 实现（2026-12-03）：新增 `device_guard.rs`（`Snapshot` + `start_block`/`runtime_stop` 纯函数 + 6 单测）；开跑前 20% 闸（`force` 只越电量）、跑动中每 15 秒 15% 闸（命中 `return Err("已暂停：…")` 且**不清断点**）；`thermal >= SEVERE(3)` 一律停；4 GB（<4500 MB）默认 `whisper-tiny-en` 由 `device_status.recommend_offline` 下发；`localasr` 已有 `running` 锁挡住第二个任务。读数走 JNI：BatteryManager `getIntProperty(4)` + `isCharging`、PowerManager `getCurrentThermalStatus`、ConnectivityManager `isActiveNetworkMetered`。
  - 踩坑：MuMu/部分机型 `getIntProperty(CAPACITY)` 返回不可用值，只靠它会「电量读不到 → 永不拦」；改为粘性广播 `ACTION_BATTERY_CHANGED`（level/scale/status/plugged）兜底后正常。每个服务调用后必须 `clear_exception`，否则 `isActiveNetworkMetered` 的 SecurityException 直接杀进程（清单同时补 `ACCESS_NETWORK_STATE`）。
  - 验收（2026-12-03，MuMu，电量用 `dumpsys battery set` 伪造，用毕 `reset`）：12% + unplug 点整集 → 「已拦下：电量只剩 12%…」+「仍然继续」；点「仍然继续」跑完落稿；25% 开跑后中途降到 14% → 15 秒内「已暂停：电量降到 14%；进度已保留…」、按钮变「继续预转写」、`asr-checkpoints/*.json` 仍在；插线后点「继续预转写」从 `08:07 / 1:05:05` 续跑。证据 `08..11`。
  - 仍未验：MuMu 无 thermal HAL，`getCurrentThermalStatus` 读不到 → 过热只按单测保证（`severe_heat_pauses_running_job`）；内存峰值未采样（只做了弱机默认档）。

## 六、P2：可选增强

- [x] **P2-1 实时字幕**：装流式 zipformer 20M/69M，打开 Android `nativeAsr`，复用现有实时字幕前端；先用 20M 验证帧率/延迟。
  - 实现：`platform.rs` 的 `native_asr` 改为 `cfg!(any(windows, android))`（`videoAsr` 仍仅 Windows，安卓视频旁路未接）；`lib.rs` 的 `mod asr` 对 android 编真实现，其他端才走 `asr_stub`。前端 `03-native-asr-service-worker.js` 新增 `mountLiveQuick()`：`platformReady()` 就绪后在阅读页 `.reader-top-right` 插「◉ 实时识别」按钮（20×600ms 重试），点击切 `liveEnable()/liveDisable()`，用 `MutationObserver` 跟随 `#liveBtn` 同步；顺带删掉 `site/player.css` 里 P0 时对安卓硬藏的 `.live-row`、把 `player-mobile.css` 的 `.livebar` 改成 `[hidden]` 才隐藏。
  - 验收（2026-12-03，MuMu x86_64）：设置 → 模型管理装「英文·迷你」`sherpa-onnx-streaming-zipformer-en-20M`（42 MB）→ The Daily 44:14 集点「◉ 实时识别」，正文实时被流式英文行替换（如 "which was set in this fictional version of my …"），chip 变「■ 停止实时」；再点即 toast「已停止实时识别」、原文中文字稿恢复。截图见 `docs/design-pass-assets/android-p2-2026-12-03/01..03`。
  - 质量：20M 迷你模型错字偏多，属预期；69M 未测。
- [x] **P2-3 批量队列**：多集排队 + 约束感知的挂起/续跑；长任务仍由前台服务承载。
  - 实现：① 本地文件页「⚡ 批量预转写」——遍历 `app.local`，先用 `local_transcript_load` 探已有稿跳过，其余 `enqueueTranscribe(key, path, null, true)` 入队；② `pumpTranscribe` 遇 `res.hold` 回退 attempt 并 `holdTranscribe()`（每 15 秒 `device_status` 复查，条件恢复续跑同一集，被停止则 settle）；③ `local_transcribe_start` 抛错含「已拦下」、轮询 `local_transcribe_status` 的 `st.error` 以「已暂停」开头都算 hold；④ 状态文案（挂起/进行中/排队）内联在「N 个文件」行，每 2 秒自绘，并用 `myt:transcribe-activity` 事件做跨模块重绘；⑤ 去掉 `pumpTranscribe` 里 `subtitlePluginOn()` 清空队列的旧守卫。
  - 验收（2026-12-03，MuMu）：电量 12% 未充电点批量 → toast「⏸ 批量转写已挂起：电量只剩 12%…」+ 行内状态；`dumpsys battery set ac 1` 后 15 秒内自动续跑，验收四/验收五两份样本各落 `transcript.json`（308 B），上一轮第二段/第三段同样 11:13 落稿。
  - 踩坑记录：① 只改 `site/` 时 cargo 报 Fresh，`.so` 不更新，APK 里仍是旧前端——必须删 `D:\tmp\myt-android-target\x86_64-linux-android\release\.fingerprint\mytranscript-*` 再构建（60s+，看 `.so` mtime 才算进包）；② `device_guard.rs` 文案缺「已拦下：/已暂停：」前缀会被 JS 当成可重试失败静默 settle；③ `05` 用了 `localDiarizeSpeakersValue()` 却漏 import，ReferenceError 让队列静默结束；④ MuMu 的 `BatteryManager.isCharging()` 在 `AC powered:false` 时仍为 true，需 `dumpsys battery set status 3`。
- [x] **P2-2 分人**：整集转完后跑 `OfflineSpeakerDiarization`，默认关闭。
  - 实现：`diarize.rs` / `diarize_gmm.rs` / `diarization.rs` 的 `cfg` 从 `windows` 放宽到 `windows + android`（sherpa 的 C API 符号两个 ABI 都在）；分割模型 1.5 MB 用 `include_bytes!` 编进二进制，首次用到时落盘到 `app_data_dir()/diarization/segmentation.onnx`（Android 读不到 APK 资源路径）；说话人向量模型仍首次下载（39,593,762 B，实测在 MuMu 上从 GitHub 直连下载约 45 秒，落盘后 SHA-256 通过）。
  - 验收（2026-12-03）：65:05 整集勾选 4 人 → `S1 297 / S2 206 / S3 295 / S4 478` 段，18 段落在说话人切换缝隙里仍为 `None`；正文与不开分人时逐字一致（1294 段 / 12,050 词 / 60,501 字符）；UI 每段上方显示 `S1..S4`。
  - 耗时：不开分人整集约 10 分钟；开分人（4 人 kmeans，151 块 embedding）整集约 21 分钟，其中分人阶段约 10 分钟。手机 CPU 跑 90 分钟节目会更慢，所以保持“默认关闭、用户手选”。
- [x] **P2-4 文件导入**
  - 实现（2026-12-03，两条入口一起开）：① 应用内「＋ 选择音频」走 SAF `ActivityResultContracts.OpenMultipleDocuments()`（`audio/*,video/*`），选中后 `ContentResolver` 拷进 `files/Import`；② Manifest 给 `MainActivity` 加 VIEW/SEND + `audio/*`、`video/*` intent-filter，支持“用其他应用打开 / 分享到”，`onNewIntent` 直接收 `content://` 或 `file://`。两条都按文件名去重（同名加 `1_` 前缀）。
  - 只写应用自己的 `files/Import`，不申请全盘存储权限（Android 11+ 普通用户也进不去 `Android/data/`，所以两条入口是“能不能投喂音频”的必答题，不是锦上添花）。
  - 前端：`ImportBridge.markImported()` → JNI `nativeImported(count)` → Rust `emit('local-import')` → 本地页 `importSyncAt=0; scheduleImportSync()` 自动刷新并 toast；Android 上按钮文案改成「＋ 选择音频」。
  - 验收（2026-12-03，MuMu）：点按钮拉起 DocumentsUI（`mCurrentFocus=com.android.documentsui/.picker.PickActivity`），在「下载」选中音频后 Import 出现 `1_外来音频.wav`（去重生效）；外部投递 `第二段.wav`/`第三段.wav` 后本地页 3 → 6 个文件，toast「已自动导入 3 个音频文件。」（事件回调前列表不刷新是首版 bug，已由上面的 emit 修掉）。
- [x] **P2-6 手机壳 UI 缺陷**（顺手修，2026-12-03）
  - `#drawer` 幽灵面板：`player.css` 在 `data-ui="mobile"` 时整张被禁用，`#drawer` 只剩 `.anim-drawer` 空类名，没有定位/背景/遮罩，按文档流铺在正文上就是一块透明、文字重叠的面板（点空白处的播放键 → `openDrawer()` 时必现）。`player-mobile.css` 追加 `#drawer, .scrim { display: none !important; }`；`05` 的播放键加手机分支：无 current 时 `navigate('library')` + toast「先在「播客」里选一集，再播放。」，桌面仍 `openDrawer()`。
  - 工具面板图标黑块：`.dstile svg / .dspill svg / .dsmute svg / .dshead svg` 的 `fill:none;stroke:currentColor;stroke-width:1.7` 只写在 `player.css`（桌面）里，手机端整张失效 → `<use>` 图标退回 SVG 默认 `fill:black`，面板里是一排黑疙瘩。在 `player-mobile.css` 的 `.ds*` 段补同一组描边规则（tile 26dp、pill/mute/head 18dp）。
  - 「实时识别」pill 折行：`svg{display:block}` 把图标顶成新行，`.dspill` 又是 `display:block`，四个字被折成两行；改 `inline-flex + gap + white-space:nowrap`（宽 80 → 104，一行放下）。
  - 验收（Edge headless + CDP，Android UA 412×915，MuMu 关闭时代用）：移动 UA 点 `#play` → `#drawer` 计算样式 `display:none`、hash 跳 `#/library`；桌面 UA 仍 `on=true` 正常开抽屉。工具面板 `.dstile svg` 计算样式 `fill:none / stroke:rgb(...) / 26px`，pill `nowrap` 单行。截图 `07-mobile-drawer-fixed.png`、`08-mobile-tools-sheet.png`。
  - 踩坑：`Start-Process -ArgumentList` 会把含空格的 `--user-agent=` 拆散，UA 必须走 CDP `Emulation.setUserAgentOverride`；`--dump-dom` 在 headless 下常空返/卡死，用 `Runtime.evaluate` + `Page.captureScreenshot`。

- [x] **P2-7 底部面板内部结构**（详情 / 阅读排版 / 章节，2026-12-03）
  - 现象：三个面板能弹出，但内部结构全散。`#details` 的 `Episode notes`、标题、统计格、偏移行、配色 swatch 全是裸文本，内容还溢出面板；`#chapterSheet` 的「章节 / 无章节 / ✕」挤成一行；`#typeSheet` 的「实验数据」行把标签、两个按钮和说明挤成竖排；三个面板的关闭按钮都渲染成黑色实心块（`.btn-ico` 在桌面靠各组件写 `stroke`，手机端没有）。
  - 实现：`player-mobile.css` 新增 11.7 段，按手机节奏重排——`#details` 改 `flex` + `8px 16px` 内边距 + `max-height: 86dvh` 内部滚动；`.dhead2` 回 flex 行、`.dtitle` 19px、`.dstats` 四宫格（`--surface-2` 圆角块）、`.drow` 双列网格 + 36px 输入/下拉（下拉 `min-width: 132px`，否则「当前句居中」被截成「当前」）、`.swatch` 竖排色卡并补回 6 组 `--sw-bg/--sw-accent`（桌面那份在 player.css 里，手机读不到）；`.chapter-sheet/.study-sheet/.word-panel header` 补 flex 行 + 36px 圆形关闭按钮；`.typesheet .importrow` 改 `flex column`（标签、按钮、说明三行）；所有面板 `.btn-ico/.iconbtn svg` 统一 `fill:none;stroke:currentColor;stroke-width:1.8`；`.typesheet/.chapter-sheet/.study-sheet/.word-panel` 加 `max-height: 86dvh; overflow-y:auto`。
  - 验收（Edge headless + CDP，Android UA 412×915）：`details` 的 `dhead2` 为 flex、`dstats` 为 grid、关闭按钮 `blackSvg` 计数 0；`typeSheet` 实验数据三行排开、×  可见；`chapterSheet` 头部 flex 56px、标题与关闭分开。截图 `09-mobile-details-sheet.png`、`10-mobile-type-sheet.png`、`11-mobile-chapter-sheet.png`。
  - 学习/生词两个面板：网页版这档节目是「音频播放模式」，没有词级稿，正常入口点不出来；强制置 `hidden=false + .on` 只核外壳——`#studySheet` header 56px（`AI 学英语 / — / 圆形关闭`）+ 六个 tab chip 一行排开不溢出（截图 `12-mobile-study-sheet.png`）；`#wordPanel` header 56px、关闭按钮 36px（截图 `13-mobile-word-panel.png`）。面板内部的卡片（当前句/整集/问答/复习/生词本、词义卡）要等桌面端带字幕的一集才能核，这里不算验收。

- [x] **P2-8 播放页的顶栏与传输条会压住逐字稿**（真机发现，2026-12-03）
  - 现象（MuMu x86_64，横屏 698×393dp，自定义主题）：播完一集进播放页，逐字稿最后两句压在悬浮传输条下面；顶部第一句又钻进「实时识别」那一行里，还能看见句子从药丸中间穿过。
  - 根因两条，都是「chrome 的实际高度」和 CSS 里写死的留白对不上：
    - `.dock` 固定 bottom，高度随标题行数变（`.ptitle` 允许 clamp 到 3 行，实测 95dp），而 `.reader` 的底部留白写死 `92px`、横屏媒体查询里只有 `72px + safe-b`。
    - `#readerTop` 是「返回 + 三个药丸」一行、「正在播放」一行的两行结构（`.reader-top-right { flex: 0 0 100% }` 强制换行），但 CSS 把高度写死成 `76px`、横屏写死 `48px`；内容实际 92dp，超出的 16dp 溢出到逐字稿上方。主题的顶栏是半透明时，就越过药丸看见正文。
  - 实现：
    - `player-mobile.css` 11.8 段：`body.player-open .reader { padding-top: var(--reader-top-h, 76px); padding-bottom: calc(var(--rail-bottom, 92px) + 10px) }`，选择器带 `body.player-open` 后特异性高于 06 段与横屏媒体查询里那三处写死的值。
    - `#readerTop` 改 `height: auto` + `min-height`，横屏媒体查询里同步改成 `min-height`，让它按内容长。
    - `10-desktop-bridge-tail.js` 新增 `publishReaderTopH()`（和已有的 `syncRailBottom()` 一个路子）：量 `#readerTop` 实际高度写进 `--reader-top-h`，`resize` / `hashchange` / `ResizeObserver` 三处触发；没进播放页时写回 76px。函数名不能叫 `syncReaderTop`——`09-player-integration.js` 里已有同名函数，`check_layers` 的跨片重名检查会红。
  - 验收（Edge headless + CDP，Android UA 698×393 横屏，The Daily 超长标题）：`--reader-top-h=92px`、`--rail-bottom=103px`，顶栏 `h=92`、传输条 `top=290/h=95`，`.transcript` 顶边正好 92（= 顶栏底边），与顶栏/传输条相交的 cue 数都是 0。真机截图 `14-mobile-reader-chrome.png`。

- [x] **P2-9 工具 / 学习 / 生词面板在手机上全透，逐字稿直接穿上来**（真机发现，2026-12-03）
  - 现象：点传输条 `•••` 打开「更多」，剧集信息 / 全部单集 / 本集章节 / 睡眠 / 沉浸阅读 / 视图 全浮在逐字稿上，句子从图标和文字之间穿过去。
  - 根因：主题把 `--surface-1` 做成带 alpha 的玻璃质感，桌面靠 `backdrop-filter` 兜底，手机端没有这层模糊，`background: var(--surface-1)` 就等于全透（`.anim-sheet` 本身的 background 规则是有的，是令牌带 alpha）。
  - 实现：`player-mobile.css` 11.9 段，`.anim-sheet / body.player-open .dock / #readerTop` 先 `background-color: var(--bg)` 再叠 `linear-gradient(var(--surface-1), var(--surface-1))`——半透明主题变实色，实色主题不受影响。
  - 验收：真机面板变纯黑实底，逐字稿不再透出（截图 `23-tool-sheet-scroll.png`）。

- [x] **P2-10 词义卡在触屏上根本打不开**（真机发现，2026-12-03）
  - 现象：正文点词只会跳时间，长按什么都不出；`+ 生词本`、复习、生词本的入口因此都进不去。
  - 根因两条：
    - `12-subtitle.js` 把 `lookupWord` 绑到 `04-local-audio-plugin-host`，但 04 从来没导出这个名字，`host.lookupWord` 是个永远抛错的 lazyFn——所以连桌面端的 alt+click / 右键其实也一起失效。
    - 词义卡只有 alt+click 和右键两条路，安卓触屏没有这两种事件。
  - 实现：
    - `12-subtitle.js`：`lazyFn('05-transport-transcript-nav', 'lookupWord')`。
    - `subtitles/view.js`：词 span 加 450ms 长按（`touchstart` 起定时器、位移 >10px 才取消；安卓长按识别时会发 `pointercancel`，所以不在 `pointercancel` 上清定时器），触发后置 `dataset.looked` 拦掉紧随的 click seek；打开前 `getSelection().removeAllRanges()`，否则蓝底和选区手柄会浮在词义卡上。
  - 验收：长按 `reporting` → 词义卡（词头 / 词性释义 / 学习中·已掌握·忽略·+生词本 / 本集出现 1 处 / ▶原句 / 朗读 / AI 查这个词），点 `+ 生词本` 出 toast「已加入生词本：reporting（已排入复习）」，学习面板「复习」角标 +1（截图 `22-word-card.png`）。

- [x] **P2-11 生词本 / 复习卡在手机端没有样式**（真机发现，2026-12-03）
  - 现象：生词本条目录成一整段「reporting学习中To relate details of…例：…本地文件 · episode 下次复习：现在 · 复习 0 次」。
  - 根因：`.study-vocab` 的卡框、`small{display:block}`、`.study-grade` 四列网格都只写在 `player.css`，手机端这套没跟着走。
  - 实现：`player-mobile.css` 补 `.study-vocab`（grid + 圆角卡 + 分行）、`.study-review-word / .study-review-meta / .study-grade`。
  - 验收：词条卡正常分行（`21-study-vocab-card.png`）；复习卡展开四档评分（`20-study-review-grade.png`）。

- [x] **P2-12 工具面板一屏放不下又滑不动，学习入口点不到**（真机发现，2026-12-03）
  - 现象：横屏 393dp 高只放得下「播放」组两行，底下「视图 / 学习与 AI」在 1080 处被切掉，上滑没反应，AI 学英语进不去。
  - 根因：`.anim-sheet` 是 `overflow: hidden`，而 `#dockSheet` 没进 11.7 那批 `max-height + overflow-y:auto` 的名单；另外 `.dstile` 的底色是 `color-mix(ink 3%)`，本主题下几乎等于背景，一排图标看不出是可点的块。
  - 实现：`#dockSheet { overflow-y: auto; overscroll-behavior: contain }`；`.anim-sheet .dstile/.dspill/.dsmute` 给常驻 7% ink 底 + `--line` 描边。
  - 验收：上滑能看到阅读排版 / 外观与主题 / 壁纸模式 / 悬浮窗 / 学习与 AI / 导出字幕 / 分享当前句（`23-tool-sheet-scroll.png`）。

- [x] **学习面板内部六张卡（真机验收，2026-12-03）**
  - 取数：网页版拿不到词级稿（`body` 恒 `subs-off study-off`，`subtitleKernel()` 为空），改用阅读排版 → 实验数据 →「导入 JSON / VTT」，把 The Daily / GTA 那期（705 段、带 words）push 到 `/sdcard/Download` 后用系统选择器选中。
  - 验收：当前句（`16-study-card-current.png`）、整集（`17-study-episode.png`）、问答（`18-study-ask.png`）、练习（`19-study-practice.png`）、复习（`20-study-review-grade.png`）、生词本（`21-study-vocab-card.png`）六张卡都能正常渲染并联动「复习 N」角标；词义卡见 P2-10。
  - 未覆盖：整集摘要 / 问答的实际生成依赖在线模型 key，本轮只验到「未配 key 时的缓存未命中提示 + 入口齐备」。
  - 顺带修：学习面板标题预览按 34 字符硬截，会出现「Hillary Clinton i」这种半截词，改成按词边界截断 + 省略号。

- [x] **P2-13 360dp 竖屏下学习面板 tab 溢出，「生词本」点不到**（真机发现，2026-12-03）
  - 现象：MuMu 切 360dp × 640dp 竖屏（`wm density 480`，physical 1080×1920）后，学习面板 tab 行只显示 5 个 chip，第 6 个「生词本」被挤出右边界；`.study-tabs` 的 `overflow-x: auto` 在 WebView 里横滑不跟手，等于生词本不可达。
  - 根因：tab 行是单行 `nowrap`，360dp 宽度放不下六个 chip；chip 底用的是 `var(--surface-2)`，本主题下与背景分不开，chip 看着像纯文本。
  - 实现：`.study-tabs { flex-wrap: wrap }`、去掉 `overflow-x`；chip 补 `1px var(--line)` 描边 + `color-mix(ink 7%)` 底。
  - 验收：六个 chip 自动两行（当前句/整集/问答/复习 1 + 练习/生词本），生词本可达且词条卡正常（`24-portrait-*.png`、`29-portrait-vocab.png`）。

- [x] **P2-14 长按查词被系统原生文本选择抢走，词义卡出不来**（真机发现，2026-12-03）
  - 现象：长按正文单词 → 整句变蓝底（「And」被选中），浮出「复制 / 全选 / 网页搜索」气泡和两个灰色选区手柄，词义卡不出现；手柄还会盖在卡标题上。
  - 根因：只调长按阈值治不了根本。Chromium 约 500ms 就把文本变成可选中状态并画选区与手柄，我们的定时器（450→560ms）抢不过它，`getSelection().removeAllRanges()` 也只能清一次。
  - 实现：手机端对 `#transcript .word / .cue / .cue-text` 直接 `-webkit-user-select: none`（逐字稿不需要原生选择），系统不进入选择态，长按只落到我们的定时器；阈值提到 560ms；`subtitleOpenWord()` 打开前清选区、90ms 后再清一次，兜住桌面 alt+click / 右键。
  - 取舍：手机端不能再长按选中复制逐字稿文本，复制走词义卡「本集出现」、学习面板与导出入口。
  - 验收：长按直接出词义卡，无系统气泡、无蓝底、无手柄（`30-portrait-word-card.png`）。

- [x] **P2-15 词义卡底部状态行在手机端挤成一串**（真机发现，2026-12-03）
  - 现象：`学习中已掌握忽略＋ 生词本` 连成一片纯文字，看不出是四个按钮。
  - 根因：`.word-status` 的 flex 布局与按钮样式只写在 `player.css`，手机端 `--ctl-h-xs`、`--fs-micro`、`--line2` 都没有定义，整行退化成裸文本。
  - 实现：`player-mobile.css` 补 `.word-status`（flex-wrap、gap 6px、顶部细线、32px 高 999px 圆角胶囊、accent 16% 选中底）。
  - 验收：四枚胶囊 + 分割线，选中态有描边与底色差异（`30-portrait-word-card.png`）。

- [x] **360dp 竖屏整套复查（真机验收，2026-12-03）**
  - 切竖屏：MuMu 的 `cmd window user-rotation` / `tool func rotate` / `wm size` 全部无效，可行路径是 `MuMuManager setting -v 0 -k resolution_mode -val phone.1` → shutdown → launch，再 `adb shell wm density 480`（`sw360dp w360dp h640dp`、`ROTATION_0`）。
  - 结论：首页 / 播放页 / 阅读排版面板 / 工具面板在 360dp 都排得开；顶栏四个入口（← 主页 / 剧集 / 笔记 / 精听）全在，**没有挤压**（与早前 Edge headless 360×780 量到的「精听被挤出」不一致，以真机为准）。
  - 六卡竖屏验收：当前句 `24-portrait-current.png`、整集 `25-portrait-episode.png`、问答 `26-portrait-ask.png`、练习 `27-portrait-practice.png`、复习 `28-portrait-review.png`、生词本 `29-portrait-vocab.png`；词义卡 `30-portrait-word-card.png`。

- [ ] **P2-5 模型加速**：QNN/NNAPI 作为可选后端，按 SoC 分发；参考 TaoSheng，但不要放进第一版。
  - 探查（2026-12-03）：随包 endor/sherpa-android/*/libsherpa-onnx-c-api.so 里确实带 
napi / qnn 两个 provider 名，但 QNN 要求 --provider=qnn + 专用离线 transducer 产物（*.qnn-context-binary 或 *.so），每个 SoC 都要单独转模型；NNAPI 在 Android 15（API 35）已弃用，且 x86_64 模拟器上是软件翻译，测不出真实收益。结论：没有 arm64 真机前不动，仍按「不放进第一版」处理。

## 七、CI 与验收

`android.yml` 需要新增的步骤（顺序不能反）：

1. `tauri android init --ci`
2. 下载并解包固定版本 sherpa-onnx Android 包
3. 拷 `jniLibs/<abi>` 到 `gen/android/app/src/main/jniLibs/<abi>`
4. 运行 `scripts/patch_android.py`：写 Manifest 权限/Service、拷 `TranscribeService.kt` 模板
5. `tauri android build --target ... --apk`
6. APK 静态断言：
   - `unzip -l apk | grep libsherpa-onnx-c-api.so`
   - `unzip -l apk | grep libonnxruntime.so`
   - `aapt2 dump badging apk | grep -E 'FOREGROUND_SERVICE|WAKE_LOCK'`
   - APK 内不得出现 `.onnx` / 模型权重
   - 打印 APK 大小，超过阈值（例如 150 MB）告警

本地/仓库测试：

```powershell
cd D:\MyTranscript
python scripts/check_layers.py
python scripts/check_arch.py
python scripts/check_android_apk.py   # 新增：静态检查 libs/manifest/模型不打包
```

Windows 侧回归仍跑：

```powershell
cd apps\windows\src-tauri
cargo test --bin mytranscript-desktop
```

真机验收（CI 没有设备时只能人工/设备农场）：

- 安装 APK，首次下载 `base.en`，转一集 30 分钟播客，前后台切换、锁屏、通知停止、杀进程续转各一次。
- 记录：耗时、峰值内存、电量下降、机身温度、转写词级时间是否可用于点词。
- Android 15 设备额外确认 16 KB page size 兼容；`.so` 不兼容会装不上或启动崩。

本地 x86_64 实机验收（2026-12-03，MuMu Android 15，页面 4096 B）：

- 产物：`app-x86_64-release.apk` 61,550,026 B；含 `libsherpa-onnx-c-api.so`、`libonnxruntime.so`、`libc++_shared.so`，APK 内无 `.onnx`；`apksigner verify` 通过，安装启动无 `UnsatisfiedLinkError`。
- 模型根实测是 `/data/user/0/com.myt.transcript.desktop/models`（Tauri 的 `app_data_dir` 在 Android 直接落在 data 根，不是 `files/models`）。模型放错位置时 UI 会卡在“准备模型…”，日志里能看到 `decoder.onnx.part`。
- 整集来源：Windows 基线同一条 SmartLess「Stephen Colbert」65:05 WAV（124,963,250 B）。
- 结果：1294 段 / 12,050 词 / 60,501 字符，`complete=true`、`engine=offline-whisper`、`model=whisper-base-en`、`native=true`；首句 `Hey sean, my name's jason.`；重复标点 0、前导横杠 0、标点前空格 0；末段时间轴到 3902.7 秒。
- 墙钟：02:47 启动，02:56 落盘完整 JSON，约 9–10 分钟，约 6.5× 实时。
- 未勾选“区分说话人”：`speaker` 全为 `None`；4 人选择器与入口已在 UI 显示。P0 不把分人算通过。
- Android 系统文件夹选择器在 Tauri dialog 里仍是 `Folder picker is not implemented on mobile`，P0 改为扫描专用目录 `/storage/emulated/0/Android/data/com.myt.transcript.desktop/files/Import`；SAF 与外部投递两条入口已在 P2-4 补上。

第二轮本机验收（2026-12-03 03:1x–04:0x，同一台 MuMu Android 15 x86_64）：

- **16 KB page size**：`llvm-readelf -l` 逐个看 `libsherpa-onnx-c-api.so`、`libonnxruntime.so`、`libc++_shared.so`、`libmytranscript_desktop_lib.so`，全部 LOAD 段 `p_align = 0x4000`（16384），静态兼容。arm64 包同样为 `0x4000`。MuMu 自身 `page_size=4096`，所以只能做静态断言，真机未验证。
- **后台**：回桌面 50 秒，断点文件 mtime 从 03:21:30 推到 03:22:15，进程 pid 不变——切后台不掉。
- **熄屏**：加锁前 `input keyevent 26` 后约 7 秒断点就停更；加锁后 `input keyevent 223`（真睡眠，`Display State=OFF` / `mWakefulness=Asleep`）60 秒内 utime 增 22,340 jiffies、断点照常写；`dumpsys power` 能看到 `PARTIAL_WAKE_LOCK 'MyTranscript:asr'`。注意 MuMu 的电源键不一定真睡屏，判断以 `Display State` 为准。
- **杀进程续转**：见 P1-2。
- **分人**：见 P2-2，第一次在 Android 上跑通 4 人。
- **arm64**：本机 `-Target aarch64` 出包 `app-arm64-release.apk`，sherpa aarch64 静态库来自 `sherpa-onnx-v1.13.8-android-aarch64-termux-shared.tar.bz2`（16,451,109 B，8 段 Range 下完，合并后大小与 API 报的一致）；MuMu 的 `ro.product.cpu.abilist` 含 `arm64-v8a` 但那是翻译层，arm64 只做了“能装能起”的验证，真机性能未知。
- **偏好镜像（已修）**：`localDiarize` 这类偏好走 WebView `localStorage`，`am force-stop` 时最后一次写可能还没刷盘。现在改设置时另落一份原子副本 `app_data/prefs.json`（`{"schema_version":1,"saved_at":<ms>,"prefs":{…}}`，先写 `.tmp` 再 rename），启动时按 `saved_at` 比新旧、只回填 `localDiarize/localDiarizeSpeakers/asrModel/offlineAsrModel` 四个键（避免异步回来把已渲染的开关拨乱）。启动期在恢复跑完之后再补写一份，所以“一次设置都没改就强杀”也有副本。
  - 验收（2026-12-03，MuMu）：启动后 `/data/user/0/com.myt.transcript.desktop/prefs.json` 生成（772 B）；`am force-stop` 后把副本改成 `localDiarize:true, localDiarizeSpeakers:3`、`saved_at` 拨大，重启后副本自己又写成 `localDiarize:true / speakers:3`——回填与再落盘都走通。
  - 注意 `scripts/check_arch.py` 用正则计“网页存储直连”次数，注释里出现 `localStorage` 也会被计数（97 处是基线）。
- **文档同步**：`docs/handover.md` 的 Android “未验证”清单本轮已按实测改写（前台服务、导入、偏好镜像转成已验证；arm64 真机 / 16 KB 真机 / OEM 后台策略仍挂未验）。

## 八、必须同步的边界

1. **平台能力表**：只改值不改键；`nativeAsr`（流式）与 `localTranscribe`（离线）必须分开，不能再用一个布尔值代表两种能力。
2. **模块耦合**：`offline_asr` 不读 UI 状态；模型下载/校验只在 `models.rs`；`localasr.rs` 只做编排；Service 只管保活和通知，不碰识别逻辑。
3. **数据迁移**：`schema_version` 从 1 起；旧文件缺字段按 0；升级先写新文件再替换；改 `transcript.json` 必须更新 `docs/handover.md`。
4. **构建**：APK 正式出包仍走 GitHub Actions；本地验收可用 `scripts/build_android.ps1 -Target x86_64 -Profile release`，`CARGO_TARGET_DIR` 指到仓库外（如 `D:\tmp\myt-android-target`），避免 proc-macro 清理失败；`gen/android` 的改动必须落到模板/补丁脚本，不能手改生成目录。
5. **Tauri 配置**：`bundle.resources` 里继续只放 Windows DLL；Android `.so` 走 `jniLibs`，不要混用。

## 九、里程碑与粗估

| 阶段 | 内容 | 单人粗估 |
| --- | --- | --- |
| M1 | P0：`.so` + 离线引擎 + 模型目录 + 切块 + 词级 JSON + 能力表 | 5～8 人日 |
| M2 | P1：前台服务 + 断点 + 下载器 + 电量/温度 | 5～8 人日 |
| M3 | P2：实时字幕 / 分人 / 批量 | 6～10 人日 |
| M4 | P2：文件导入、模型加速、真机矩阵调优 | 5～8 人日 |

粗估不含模型 A/B 调参、OEM 后台限制适配和 Play 上架合规。

## 十、明确不做

- 不把 1.6 GB 的 large-v3-turbo 放进 Android；手机默认 tiny/base。
- 不把模型权重打进 APK；一律运行时下载，避免 APK 膨胀和更新困难。
- 不在 P0 开 `nativeAsr`（实时）；先把离线整集跑通，实时另开。
- 不照抄 TaoSheng 的 24 小时收音、睡眠、梦话、QNN 全 SoC 分发；只借它的切块、续转、前台服务思路。
- 不默认开分人；手机 CPU 跑 90 分钟分人会明显拖慢。
- 不为了 Android 改 CI 批量管线，也不在本地出 APK。
- 不在 `gen/android` 里手改后提交；CI 每次都会重建。

## 十一、风险

1. **后台限制**：Android 14/15 对 `dataSync` 前台服务有时长限制，OEM（小米/华为/OPPO）还会额外杀后台；必须做断点续转，不能假设服务一定活。
2. **16 KB page size**：目标 SDK 36 下，`.so` 必须 16 KB 对齐；用 NDK r28/AGP 8.5+ 的产物，装 Android 15 真机验证。
3. **ABI 依赖**：`libsherpa-onnx-c-api.so` 可能还依赖 `libc++_shared.so`/`libonnxruntime.so`；打包前 `readelf -d` 查 NEEDED，缺一个就启动崩。
4. **模型精度**：英文播客上 SenseVoice 可能明显弱于 Whisper base/small；默认档必须用真实 3 集 A/B 决定，不要凭模型名猜。
5. **内存/温度**：`small.en` 在 4GB 机上可能 OOM 或热降频；默认按设备内存分档。
6. **模型许可**：Whisper MIT、sherpa-onnx Apache-2.0，但具体模型仓库的 license 要逐个核对并在设置页写明。


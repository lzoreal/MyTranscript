# Windows 本地转写改造清单

范围：只动 Windows 桌面端（Tauri 2 + Rust），不动 Android、不动 CI 批量管线。
目标：保留现有流式 zipformer 实时字幕，给“整集预转写”补一条离线模型路径，并补上分人、断点续转和模型管理。

## 一、现状基线

- 实时字幕 + 整集预转写共用 `apps/windows/src-tauri/src/asr.rs` 的流式 zipformer（四档，CPU，greedy，`enable_endpoint=0`）。
- 整集预转写由 `localasr.rs` 驱动：整集音频解成单声道，按半秒左右喂给同一条流，最后 `build_doc` 出词级 JSON。
- 同一时间只允许一个整集任务；没有断点，取消或崩溃只能重跑。
- 没有分人，`speaker` 不存在；英文靠可选 `punct-en` + 句长/停顿规则切句。
- 输出文件是 `<audio>.transcript.json`，字段：`audio_seconds / complete / native / source / segments[{start,end,text,words[[token,startMs,durMs]]}]`。

## 二、参考仓库与用途

| 参考 | 抄什么 | 不抄什么 |
| --- | --- | --- |
| `thewh1teagle/vibe` | Tauri 命令分层、模型下载/校验/切换、GPU 后端选择、批量队列、稳定时间戳、分人结果合并 | 不要照搬它的全部产品面 |
| `cjpais/Handy` | Silero VAD、录音状态机、全局快捷键、粘贴交互 | 它是听写工具，不是整集字幕 |
| `ggml-org/whisper.cpp` / `tazz4843/whisper-rs` | 离线 Whisper 引擎、词时间戳、VAD、Vulkan/CUDA | 不要用它替掉实时流式链路 |
| `k2-fsa/sherpa-onnx` | 离线 SenseVoice、`OfflineSpeakerDiarization`、VAD、标点；Tauri 打包方式 | 不要为了它重写现有流式 ASR |
| `0xCoach/TaoSheng` | 停顿切块、块级断点续转、逐字时间贴说话人 | 不要抄 24 小时收音/睡眠/梦话 |
| `SubtitleEdit/subtitleedit` | 句长、阅读速度、合并/拆分、字幕校对规则 | 不要引入 .NET 运行时 |
| `chidiwilliams/buzz` / `m-bain/whisperX` / `modelscope/FunASR` | 语音分离、词级对齐、分人、标点流水线的产品思路 | 不要把 Python 运行时塞进安装包 |

## 三、决策先定

1. **实时链路不换**：流式 zipformer 继续负责实时字幕；离线模型只服务整集预转写。
2. **离线模型优先级**：Whisper large-v3-turbo（英文精度优先）> SenseVoice（轻量/多语种备选）。先做 Whisper，模型可切。
3. **分人整集做**：整集转完后跑一次 diarization，再按词时间贴标签；不做每 5 分钟独立聚类。
4. **GPU 后置**：先 CPU 把正确性和数据契约跑通，再加 Vulkan；GPU 不可用必须静默回 CPU。
5. **数据版本**：transcript JSON 增加 `schema_version`，旧读取器必须兼容缺字段。

## 四、P0：先把离线整集路径跑通

- [x] **P0-1 抽象引擎接口**
  - 在 Rust 侧拆出 `StreamingAsr` / `OfflineAsr` 两类能力，Tauri 命令只暴露统一入口。
  - 现有 `asr.rs` 保持不动或只加 trait 适配；新增 `offline_asr.rs`，不要让 `localasr.rs` 继续承担所有模型类型。
  - 参考：sherpa-onnx 的 `OnlineRecognizer` / `OfflineRecognizer` 分层；whisper-rs 的 `WhisperContext`。
  - 验收：现有实时字幕行为不变；`cargo test --bin mytranscript-desktop` 通过。

- [x] **P0-2 离线模型接入**
  - M1 实际选 sherpa-onnx `OfflineRecognizer`（复用随包 `sherpa-onnx-c-api.dll`），模型 Whisper tiny/base/small int8；large-v3-turbo 留作后续高精度档，不再引入 whisper.cpp/whisper-rs 第二套运行时。
  - 采样率统一 16 kHz 单声道；解码复用现有 `symphonia`，不要新引入第二套解码器。
  - 参考：sherpa-onnx `OfflineRecognizer` 示例；whisper.cpp `whisper_full_params` 的 `language / beam_size / word_timestamps / vad` 作为后续对齐参考。
  - 验收：一集 90 分钟播客能出词级 JSON；CPU 可跑；无 GPU 不报错。

- [x] **P0-3 停顿切块**
  - M1 先用 50 ms RMS 找 24～30 秒窗口内的最安静点；Silero VAD 留 P1，避免首版引入新依赖。
  - 不要把整集直接喂离线模型；也不要切到 10 秒以下，避免上下文碎片化。
  - 参考：TaoSheng `PauseChunks`（把 20 秒改成 30 秒）；whisper.cpp 的 VAD 示例。
  - 验收：合成音频单测覆盖“无人声、短句、连续讲话、硬切、尾静音”；样本不丢。

- [x] **P0-4 词级输出契约**
  - 离线结果映射到现有 `segments[{start,end,text,words[[token,startMs,durMs]]}]`；`startMs` 相对整集，不是块内。
  - 保留 `punct-en` 只作用于英文；中英混合按语言开关。
  - 新增可选 `speaker`、`engine`、`model`、`schema_version`；旧字段不删。
  - 验收：播放器点词、字幕跳转、导出 JSON 三条链路都不回归；加一个 schema 快照测试。

- [x] **P0-5 断点续转**
  - 每完成一个块，把“块索引 + 音频哈希 + 模型哈希 + 参数 + 已解码文本/时间”原子写入 checkpoint（临时文件 + rename）。
  - 启动时若音频/模型/参数哈希一致，从下一块继续；成功后删除 checkpoint；用户取消时清理。
  - checkpoint 放 `app_data_dir()/asr-checkpoints/`（实际实现），不要污染用户音频目录；内容含原文，按隐私数据对待。
  - 参考：TaoSheng `LocalResume*`；不要把整个 PCM 存进 JSON。
  - 验收：任务中途 kill 进程，重启能从下一块继续；模型换档后不复用旧 checkpoint。

- [x] **P0-6 单任务与进度**
  - 保留现有“同时只允许一个整集任务”的锁；补充阶段进度：`decode → segment → asr → align → punct → done`。
  - 取消要在 2 秒内生效；离线解码线程要检查取消标志。
  - 验收：第二个任务被拒绝；取消后不残留临时文件；UI 进度不倒退。

## 五、P1：补能力和体验

- [x] **P1-1 整集分人（已接 UI，可开关、可选人数）**
  - 已接 `OfflineSpeakerDiarization`：pyannote segmentation 3.0 + 3D-Speaker embedding，FastClustering；句级 segment 按最大时间重叠写 `speaker: "S1"/"S2"`。
  - 分割模型 1.54 MB 随包；说话人向量模型 39.59 MB 首次点选时下载，校验 SHA-256 后原子落盘。UI 在「整集预转写」上方提供「区分说话人（实验）」开关和「自动（实验） / 2 / 3 / 4 人」下拉，默认 4 人；偏好记 `prefs.localDiarize` / `prefs.localDiarizeSpeakers`（0=自动）。
  - 自动人数：`num_clusters=-1` + `threshold=0.99`。随包 sherpa v1.12.15 的 Rust FFI 在 10 分钟片段出 15 人；最新 Python 绑定同片段 4 人，但 90 分钟整集 0.99 出 13 人、0.999 仍 11 人。升级 v1.13.8 后 10 分钟自动仍 15 人、90 分钟 `compute_confidence` 仍 13 人；置信度只是聚类后的逐段质量分，压不掉过分裂。**自动人数已收口为实验项，不再投入**；UI 默认 4 人，保留 2/3/4 手动覆盖。
  - GMM BIC 实验分支：`MYT_DIARIZE_GMM_BIC=1` 时走 `diarize_gmm.rs`，按 1.2 秒窗 / 0.6 秒步长重提 3D-Speaker embedding，PCA 8 维 + 满协方差 GMM + BIC（默认惩罚系数 0.85）。10 分钟选 K=4（39/26/33/44 段，159 秒）；90 分钟选 K=8（162/154/313/181/111/216/223/118 段，1,298 秒）。BIC 在长节目仍单调偏向更多簇，仅 BIC 不足以自动定 4 人；实验分支保留，不接默认路径。
  - 固定 4 人回归门禁：`MYT_DIARIZE_CLUSTERS=4` 跑 `diarize_90min_episode_profile` 时断言恰好 4 个 speaker。10 分钟实测 128 段（48/33/7/40）、79 次切换、145.9 秒；后续优先修这个档位的分段质量与转写主链路。
  - v1.13.8 运行期：新版 `sherpa-onnx-c-api.dll` 请求 ORT API 28，`System32\onnxruntime.dll` 1.17.1 会抢先加载并访问冲突；必须把新版 ORT 放 exe 同目录。`build.rs` 已改成源文件更新就覆盖旧副本，`fetch-deps.ps1` 已指向 `v1.13.8` 的 `shared-MD-Release-no-tts` 资产。
  - 默认关闭；批量/单集转写都会在开关打开时先检查并下载模型，再以 `diarize: true`、`diarizeSpeakers: 0`（自动）或 2～8（显式）启动。全量音频常驻约 345 MB（16k f32×5400 秒）。
  - 90 分钟旧验收（强制 2 人，样本实为 4 人，仅作性能参考）：`D:\tmp\ab\90min.wav`，2 个 speaker，segment 560/547，583 次切换，最长单段 67.9 秒，分人耗时 1,233 秒（约 20.5 分钟），进程峰值内存 683 MB。
  - 10 分钟旧固定 4：128 段，4 个 speaker（48/33/7/40），79 次切换，145.9 秒；第三簇只有 7 段。
  - 固定 4 人新默认：固定 4 边界 + 单中心窗 embedding + 多起点 KMeans + 去无置信度嵌套段。10 分钟 **94 段（23/14/22/35）、65 次切换、109 秒**；90 分钟循环样本 **976 段（247/168/289/272）、635 次切换、899 秒**；完整真实节目（65 分钟原集）**507 段（98/114/142/153）、310 次切换、679 秒，最小簇 19.3%、切换 61.1%**。第三簇不再过小，切换和耗时都下降；`MYT_DIARIZE_KMEANS=0` 可退回旧 FastClustering。门禁同时断言最小簇至少 10% 段数、切换不超过段数的 75%。
  - 3 人参数在 10 分钟片段返回 3 个簇（67/47/7 段）；该片段真实为 4 人，第三簇不是完整第三人，不能作为 3 人精度验收。自动 4 人整集复测见 `docs/windows-90min-ab-2026-12-02.md`。

- [ ] **P1-2 GPU 后端（DirectML/CUDA 均受阻）**
  - 先 CPU 正确性，再加 GPU；运行时探测失败回 CPU。
  - DirectML 尝试：换成 `onnxruntime-directml 1.17.1` + `DirectML.dll` 后 C API 可加载、CPU 路径正常；但 `provider="directml"` 仍打印 “DirectML is for Windows only. Fallback to cpu!”——随包 `sherpa-onnx-c-api.dll` 未带 DirectML 编译，只有运行时不解决问题。
  - CUDA 尝试：官方 v1.12.15 CUDA 包只含 `onnxruntime_providers_cuda/tensorrt`，本机无 CUDA toolkit/cuDNN，需额外分发数 GB 运行库；不适合当前安装包。
  - 结论：要真正 GPU，需要在 CI 重编带 DirectML 的 sherpa-onnx C API，或接受 CUDA 运行库体积；本轮不假装 GPU 已可用。
  - 验收：有/无 GPU 两种机器都能出结果；GPU 结果与 CPU 词时间差异在容差内。

- [x] **P1-3 稳定时间戳（Silero 已校正，能量 VAD 兜底）**
  - 用 VAD 边界约束词时间，减少字幕句首尾抖动；只对离线整集生效，不影响实时。
  - Silero：随包 sherpa-onnx v1.12.15 的 `Detected` 实测固定滞后 1 秒，`vad.rs` 已统一减 1 秒并留 0.05 秒边界余量；3 秒音频中间 1 秒 tone 的区域落在约 `(0.98,1.98)`，ignored 真模型测试通过。
  - 兜底：Silero 模型缺失、失败或返回空区域时，回退 50 ms RMS 能量 VAD；token 只摊到说话区，首尾扩 0.05 秒、合并 <0.2 秒空隙、丢弃 <0.15 秒碎片。
  - 验收：同一集重复跑，句边界抖动明显减少；不改变文本。长音频/多人重叠语音的边界稳定性仍待 90 分钟样本实测。

- [ ] **P1-4 模型管理**
  - `models.rs` 扩展模型元数据：id、类型（streaming/offline）、文件、大小、SHA-256、license、镜像；下载走临时文件 + 校验 + 原子替换。
  - 支持导入本地目录、删除（使用中禁止）、显示磁盘占用。
  - 参考：Vibe / Handy 的模型管理；保留现有 hf-mirror 回退。
  - 验收：断网/半包/哈希错误都有明确报错；删除不影响正在使用的模型。

- [ ] **P1-5 诊断与日志（基础版完成）**
  - 记录每阶段耗时（decode/segment/asr/align/punct/diarize）、模型 id、线程数、是否 GPU；不记录音频内容和完整原文。
  - 已做：`load/decode/asr/punct/diarize` 阶段耗时、模型、线程、块数、进度；导出 `diagnostics/local-asr.json`，不含路径/原文/错误文本；前端无稿页可「导出诊断」。
  - 未做：`segment/align` 独立耗时（当前切句和标点共用 `punct`），GPU 标记只有 `provider: "cpu"`。
  - 验收：出问题能定位到阶段；日志可导出且不含密钥/路径敏感信息。

## 六、P2：产品化

- [ ] **P2-1 批量队列**：多集顺序转写，单任务锁改成队列；支持暂停/取消当前、跳过失败集。
- [ ] **P2-2 监听文件夹/拖入即转**：参考 Buzz 的 watch folder；只在用户显式开启时扫描。
- [ ] **P2-3 字幕校对**：句长/阅读速度/合并拆分规则参考 Subtitle Edit；仍以你现有 180 字符、35 词、0.35/0.8 秒阈值为基线。
- [ ] **P2-4 导出**：JSON/SRT/VTT/TXT 统一从同一份词级母版生成，避免多套时间轴。

## 七、必须同步的边界

1. **平台能力表**：如果新增独立入口，必须同时改 Rust `platform.rs` 的 `CAP_KEYS`、前端 `18-platform.js` 的 `BOOL_KEYS`、`scripts/check_arch.py` 的跨语言比对；Android 保持 `false`。
2. **模块耦合**：`offline_asr` 不直接读 UI 状态；模型下载/校验只在 `models.rs`；`localasr.rs` 只做编排。
3. **数据迁移**：`schema_version` 从 1 起（旧文件无字段视为 0）；旧字段按默认处理；升级不删旧文件，先写新文件再替换；改 `transcript.json` 结构必须同步 `docs/handover.md`。
4. **命令**：新增 Tauri 命令要登记到 `lib.rs` 的 `generate_handler!`，并补 Rust 单测。
5. **不改 CI**：本清单只动 Windows 端；CI 的 turbo 管线保持原样。

## 八、验收命令

```powershell
cd D:\MyTranscript\apps\windows\src-tauri
cargo test --bin mytranscript-desktop

cd D:\MyTranscript
python scripts/check_layers.py
python scripts/check_arch.py
python scripts/build_player_js.py
node scripts/check_ui.mjs --launch --diff
```

前端分片有改动时，先 `python scripts/build_player_js.py` 再跑 UI；布局基线变了才用 `--update-baseline`。

## 九、粗估与里程碑

| 阶段 | 内容 | 单人粗估 |
| --- | --- | --- |
| M1 | P0-1～P0-4：离线引擎 + 切块 + 词级契约 | 4～6 人日 |
| M2 | P0-5～P0-6：断点、进度、取消 | 2～3 人日 |
| M3 | P1-1～P1-2：分人、GPU | 5～8 人日 |
| M4 | P1-3～P1-5 + P2 | 5～8 人日 |

粗估不含模型下载耗时、真机兼容测试和字幕质量调参。

## 十、明确不做

- 不把实时流式 zipformer 换成离线 Whisper；实时链路只做稳定性修复。
- 不把 Buzz/WhisperX/FunASR 的 Python 运行时打进 Tauri 安装包；需要就 sidecar，且单独评估。
- 不用 Const-me/Whisper 作为新主线：实现老、模型旧、只适合无 CUDA 的兜底参考。
- 不每 5 分钟独立分人；不在实时链路跑分人。
- 不为离线路径改 Android 能力表；Android 另开清单。
- 不在没有 A/B 数据前改现有字幕句长/合并阈值。

## 十一、风险

1. **模型体积**：turbo 约 1.6 GB，下载/磁盘/内存都要产品化处理；弱机默认 `medium` 或让用户选。
2. **分人耗时**：90 分钟整集 CPU 分人可能明显慢于转写；必须可选、可跳过。
3. **GPU 兼容**：Vulkan 在旧 Intel/AMD 驱动上可能崩；保底 CPU 构建，运行时探测。
4. **断点隐私**：checkpoint 含原文，放应用数据目录，成功后删除；导出诊断时不要带上。
5. **契约回归**：任何字段改动先加测试，再改读取方；旧 `transcript.json` 必须还能打开。

## 十二、M1 实现记录（2026-12-02）

这一版先把“能跑通、能断点、能验收”做出来，和上面原始清单的差异如下：

| 项 | 实际落地 | 原因 |
| --- | --- | --- |
| 离线引擎 | sherpa-onnx `OfflineRecognizer`（复用随包的 `sherpa-onnx-c-api.dll`） | 不再引入 whisper.cpp/whisper-rs 第二套运行时和构建链；现有 DLL 已导出离线接口 |
| 模型 | `whisper-tiny.en` / `base.en` / `small.en`，int8，CPU | 直接走现有 hf-mirror 下载与模型管理；实测约 99 / 153 / 358 MB |
| 默认档 | `whisper-base-en` | 精度/速度折中；可在设置里切 tiny/small |
| 切块 | 24～30 秒窗口，50 ms RMS 找最安静点，1 秒重叠 | 没有引入 Silero VAD，先用零依赖的 RMS 停顿；VAD 留 P1 |
| 时间戳 | 优先用模型返回的 token 时间；Whisper 离线 JSON 的 `timestamps` 为空时，用 50 ms 能量 VAD 找说话区，再按 token 字符权重只摊到说话区 | sherpa Whisper 当前不返回 token 级时间；先跳过静音、保证单调，Silero VAD/强制对齐留后续 |
| 断点 | 每块完成写 `app_data_dir()/asr-checkpoints/<hash>.json`，成功/取消清理 | 不污染音频目录；含原文，按隐私数据处理 |
| 取消 | 解码循环和块循环都检查取消标志 | 单任务锁保留 |
| 前端 | 实时模型与离线模型分开选；离线模型首次使用自动 `asr_prepare` 下载 | 避免把 Whisper 混进实时字幕列表 |

已验证：

- `cargo check --bin mytranscript-desktop` 通过；`cargo test --lib` 51 项通过、8 项 ignored（含 `pick_cut`、能量 VAD 说话区、Silero 真模型区间、Whisper `Ġ` 分词、原子覆盖、断点模型隔离、坏文件校验后删除、分人 speaker 分配、随包分割模型哈希、90 分钟分人验收）。
- `fetch-deps.ps1 -Force` 实跑通过：下载 DLL 包、`silero_vad.onnx`（643,854 字节）和 `segmentation.onnx`（1,540,506 字节），两模型 SHA-256 均与清单一致；CI 已改为跑 `cargo test --lib`。
- 真实 `whisper-base.en` + sherpa `test_wavs/0.wav` 单段识别通过；66 秒重复音频跨 3 块，词级时间单调且末词超过 40 秒。
- `python scripts/check_layers.py`、`python scripts/check_arch.py`、`python scripts/build_player_js.py` 通过。

已完成补充：

- P0-6 阶段进度已细分 `load → decode → asr → punct → done`，取消按块检查。
- 断点续转已做真实杀进程手工验证：5 分钟音频强杀时 checkpoint 为 2 块，重启后推进到 4 块，未从头覆盖。
- 三档 Whisper 的 encoder/decoder/tokens 已加 SHA-256 校验；下载完成和复用已安装文件都会校验，不匹配删除并报错。流式 zipformer 暂未加哈希（老模型没有稳定哈希清单）。真实重新下载 `base.en` 三个文件后核对，SHA-256 与清单完全一致。P1-5 诊断已先落 `engine/model/provider/threads/chunks/loadMs/asrMs/punctMs/totalMs` 到任务状态，UI 完成文案会显示引擎、模型、CPU 后端、线程数、块数和总耗时；无文字稿页提供「导出诊断」，写入 `app_data_dir()/diagnostics/local-asr.json`，只含引擎/模型/阶段耗时/块数/进度，不含原文、音频路径和文档路径。decode/segment/align/diarize 的细分耗时仍未做。
- P1-3 已升级：Silero `Detected` 实测固定滞后 1 秒，已统一减 1 秒并留边界余量；真模型 3 秒 tone 测试通过，模型缺失时回退能量 VAD。
- P1-1 分人已补 UI 和分发：分割模型随包，39.59 MB 的 3D-Speaker embedding 首次按需下载并校验；单集/批量转写读取 `prefs.localDiarize` / `localDiarizeSpeakers`，句级 segment 写 `speaker:"S1"/"S2"`。自动人数用 `num_clusters=-1` + `threshold=0.99`，但随包 v1.12.15 在 10 分钟片段出 15 人、90 分钟整集 13 人；升级 v1.13.8 并读取 `compute_confidence` 后仍是 10 分钟 15 人、90 分钟 13 人，置信度过滤不改变选簇。GMM BIC 实验 10 分钟可选 4、90 分钟仍选 8；AHC 等轻量 embedding 重聚类也不能自动选出真实 4 人。VBx 需要 PLDA 资产和标注训练集，当前仓库没有匹配模型，不落地。UI 默认 4 人，自动仅实验项。90 分钟旧 2 人结果仅作性能参考（560/547 段、583 次切换、峰值 683 MB、耗时 1,233 秒），样本实为 4 人。

尚未完成（下一轮）：

- P1-2 GPU 仍阻塞：DirectML 运行时换上后 sherpa c-api 仍回 CPU（C API 未带 DML 编译）；CUDA 包需额外数 GB 运行库。需要 CI 重编 sherpa-onnx（DirectML）或单独评估 CUDA 分发。
- P1-3 长音频/多人重叠语音的句边界稳定性仍待 90 分钟样本实测；强制对齐级词时间未做。
- P1-5 `segment/align` 未独立计时，分人耗时已加 `diarizeMs`。
- P1-1 分人 90 分钟内存/耗时已实测；UI 已可选自动/3/4 人，默认 4。10 分钟自动 0.99 为 15 人（v1.13.8 同），90 分钟整集自动 13 人；`compute_confidence` 只给逐段质量分，过滤后仍不能压到 4，自动人数继续实验。
- 90 分钟真实英文播客 tiny/base A/B 已跑（见下）；当前音频由 65 分钟单集循环补到 90 分钟。

## 十三、90 分钟 A/B 实测（2026-12-02）

- 音频：SmartLess「Stephen Colbert」单集（65 分钟，128 kbps MP3），用 ffmpeg 循环补到 5400 秒、16k 单声道 PCM WAV；这是真实英文多人播客，但后 25 分钟是重复内容，只用于速度/稳定性对比。
- 工具：`cargo test --release --lib offline_ab_90min -- --ignored --nocapture`，环境变量 `MYT_AB_MODEL`、`MYT_AB_WAV`；固定 30 秒不重叠切块，只统计识别文本和墙钟，不跑标点/分人。
- tiny.en int8：180 块，加载 1,037 ms，识别 405,449 ms（6 分 45 秒），RTF 0.075，输出 83,415 字符。
- base.en int8：180 块，加载 1,668 ms，识别 1,127,414 ms（18 分 47 秒），RTF 0.209，输出 83,691 字符。
- 相对速度：base 是 tiny 的 2.78 倍墙钟；tiny RTF 0.075、base 0.209。
- 文本：以 base 输出为伪参考（无人工 ground truth），tiny 词级匹配 12,980 / 15,981，词准确率 0.8122，WER 0.1804；两者开头 40 词基本一致，tiny 有 `tidy wides`/`matcha` 之类拼写差异。不能把 0.18 当绝对 WER，只说明 tiny 与 base 的差异量级。
- 结论：默认 `whisper-base-en` 保持；90 分钟 CPU 约 19 分钟，可接受；tiny 约 7 分钟，适合快速出稿，但词错更多。测试只覆盖识别，不含 1 秒重叠、标点、分人。






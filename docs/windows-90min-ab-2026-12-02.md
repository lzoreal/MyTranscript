# Windows 离线 Whisper 90 分钟 A/B（2026-12-02）

## 目的

验证 `whisper-tiny.en` / `whisper-base.en` int8 在真实长播客上的 CPU 速度与文本差异，给默认档位提供依据。只测离线识别，不跑标点、分人、重叠切块。

## 素材与工具

- 音频：SmartLess「Stephen Colbert」单集，128 kbps MP3，原长 65 分钟；用 ffmpeg `-stream_loop -1 -t 5400` 补到 5400 秒，16k 单声道 PCM WAV。
- 后 25 分钟是重复内容，只用于长时稳定性/速度，不代表独立内容精度。
- 模型：`csukuangfj/sherpa-onnx-whisper-tiny.en` / `base.en` 的 int8 encoder/decoder + tokens，从 hf-mirror 下载。
- 测试：`cargo test --release --lib offline_ab_90min -- --ignored --nocapture`，固定 30 秒不重叠块，180 块；环境变量 `MYT_AB_MODEL`、`MYT_AB_WAV`。

## 结果

| 模型 | 加载 | 识别墙钟 | RTF | 输出字符 |
| --- | --- | --- | --- | --- |
| tiny.en int8 | 1,037 ms | 405,449 ms（6 分 45 秒） | 0.075 | 83,415 |
| base.en int8 | 1,668 ms | 1,127,414 ms（18 分 47 秒） | 0.209 | 83,691 |

- base 是 tiny 的 **2.78 倍**墙钟；tiny 约 7 分钟，base 约 19 分钟。
- 以 base 输出为伪参考（无人工 ground truth），tiny 词级匹配 12,980 / 15,981，词准确率 **0.8122**，WER **0.1804**。
- 两者开头 40 词基本一致；tiny 出现 `tidy wides`（base 为 `tidy whities`）、`matcha`（base 为 `macha`）等差异。0.18 只能说明相对差异，不是绝对 WER。

## 结论

- 默认保持 `whisper-base-en`：90 分钟约 19 分钟，精度优先。
- `whisper-tiny-en` 适合快速出稿/弱机，约 7 分钟，但专有名词和拼写错误更多。
- 本轮未测：1 秒重叠、标点模型、分人、GPU；不能把本表直接等同于 UI 端到端耗时。

## 分人补测（同一 90 分钟音频）

- 样本更正：这是 SmartLess 300 期「Stephen Colbert」，主持为 Jason Bateman / Sean Hayes / Will Arnett，加嘉宾 Stephen Colbert，**共 4 人**；之前把它叫「双主持」是验收口径错误。
- 旧强制 2 人：1107 个 segment，2 个 speaker（560 / 547 段），583 次切换，最长单段 67.9 秒，总说话覆盖 5,631.3 秒；耗时 **1,233 秒（20.5 分钟）**，进程峰值内存 **683 MB**。该结果只说明 90 分钟 CPU 分人的资源量，不代表人数正确。
- 固定 4 人（10 分钟）：128 段，4 个 speaker（48 / 33 / 7 / 40 段），79 次切换，最长 44.9 秒，耗时 153 秒；显式人数能稳定返回 4 簇，但第三簇只有 7 段，仍可能是短发言/嘉宾片段，不能当作完整 4 人精度。
- 自动人数：`num_clusters=-1`。随包 sherpa v1.12.15 的 Rust FFI 在 10 分钟片段 `threshold=0.99` 出 **15 人**（142 段，121 秒）；另一套最新 Python 绑定同片段出 **4 人**，但同一 90 分钟整集 `0.99` 出 **13 人**（1,408 段，1,050 次切换），`0.999` / `0.9999` 仍出 **11 人**（1,406 段，1,038 次切换）。版本与阈值差异都很大，阈值-only 在长节目上不可靠。
- 升级 v1.13.8 后（2026-12-02）：C API 已带 `compute_confidence`，Rust FFI 能正常读取每段 `confidence`。同一 10 分钟片段自动 `0.99` 仍是 **15 人 / 142 段 / 106 次切换**，固定 4 人仍是 **4 人 / 128 段（48/33/7/40）/ 79 次切换 / 134 秒**；升级没有改变聚类结果。
- 90 分钟 `compute_confidence=True`：仍是 **13 人 / 1,408 段**。各簇 confidence 均值从 -0.937 到 +0.359，最大的几簇（312/164/158/128/142/134 段）均值在 -0.638～+0.085，和真实 4 人没有稳定对应；按均值/低置信度删簇无法把 13 压到 4。`compute_confidence` 是聚类完成后的逐段质量分，不参与选簇，不能解决过分裂。
- 运行时坑：新版 `sherpa-onnx-c-api.dll` 请求 ORT API 28，但 Windows `System32\onnxruntime.dll` 是 1.17.1，会先于应用目录被加载并直接 `0xc0000005`；必须把新版 `onnxruntime.dll` 放在 exe 同目录（测试还要放 `deps`）。`build.rs` 已改成源文件更新就覆盖旧副本。
- GMM BIC 实验（`MYT_DIARIZE_GMM_BIC=1`，`diarize_gmm.rs`，不接默认路径）：先按自动结果拿片段，再按 1.2 秒窗 / 0.6 秒步长重提 3D-Speaker embedding，PCA 到 8 维，满协方差 GMM，K=2～8，BIC 加 0.85 惩罚系数。
  - 10 分钟：1,004 个窗口 / 135 个片段有 embedding，选 **K=4**（39/26/33/44 段），总耗时 159 秒；K=3 只差 9.1 BIC，说明第四人信号很弱。
  - 90 分钟：8,921 个窗口 / 1,383 段有 embedding，BIC 从 K=2 一路降到 K=8，最终选 **K=8**（162/154/313/181/111/216/223/118 段），总耗时 1,298 秒。把惩罚系数抬到约 2.2 才会选 4，但同一个系数在 10 分钟会退到 2～3 人，不能同时适配长短节目。
  - 结论：GMM BIC 对 10 分钟可调到 4，但对 90 分钟仍过分裂；仅靠 BIC 不可靠，默认仍固定 4。若继续只能试 VBx/PLDA 或按节目类型限制 K，但当前没有 PLDA 资产，见下节。

## VBx / embedding 级重聚类结论

- VBx 需要 PLDA 后端（通常是两协方差 PLDA，可能还要与 embedding 匹配的 x-vector 模型和说话人标注训练集）。当前仓库只有 512 维 3D-Speaker embedding ONNX，没有任何 PLDA 资产；用单集自己的聚类结果估 PLDA，等于拿待测结果当训练标签，不能解决“选几个 K”。
- 轻量替代也试过：对 132 个 10 分钟片段均值做 AHC（average / complete / Ward + cosine）。轮廓系数最佳 K 是 6～8，Ward 合并距离最大跳变选 K=3，都不是真实 4 人；固定 K=4 才稳定。说明“换一种 embedding 聚类”本身不能替代人工人数。
- 因此 VBx 不落地：不引入 PLDA 新模型依赖，自动人数继续只作实验项，默认 4；要真正做 VBx，需先接受外部 PLDA/标注集资产和相应许可，属于新模型引入，不是当前分人链路的补丁。
- 固定 4 人门禁：`MYT_DIARIZE_CLUSTERS=4` 跑 `diarize_90min_episode_profile` 时断言恰好 4 个 speaker；10 分钟实测 128 段（48/33/7/40）、79 次切换、145.9 秒。后续优先修这个档位的分段质量和转写主链路。

## 固定 4 人：embedding KMeans 替代 FastClustering（2026-12-02）

- 默认路径改为：固定 4 人时先按 4 人分段，再为每段取一个中心 1.2 秒窗提 3D-Speaker embedding，L2 归一化后跑多起点 KMeans，最后丢掉“无置信度且被更长段完整包住”的嵌套碎片。`MYT_DIARIZE_KMEANS=0` 可退回旧 FastClustering。
- 10 分钟同一片段：**94 段，23/14/22/35，65 次切换，109 秒**；旧 FastClustering 是 128 段、48/33/7/40、79 次切换、146 秒。第三簇从 7 段提升到 22 段，切换少 14 次，耗时还降了 37 秒。
- 门禁同时检查：固定 4 时最小簇至少占 10% 段数、切换数不超过段数的 75%；10 分钟为 14/94（14.9%）和 65/94（69%），通过。
- 90 分钟循环补长样本：**976 段，247/168/289/272，635 次切换，899 秒（约 15 分钟）**；4 个 speaker 保持完整，没有小簇。该样本只验证长时稳定性，完整真实节目见下节。
- 对照：KMeans 用自动分段边界（142 段）会得到 37/34/22/49，但切换升到 90；多窗 embedding 是 30/20/32/46、76 次切换、142 秒。最终选“固定 4 边界 + 单中心窗”，因为它同时改善簇平衡、切换和耗时。
- 旧的重叠裁剪实验（`MYT_DIARIZE_RESOLVE_OVERLAPS=1`）会把 128 段切成 149 段、切换 148 次，已确认不能作为默认，只保留环境变量做诊断。

## 真实完整集验收：SmartLess「Stephen Colbert」65 分钟（2026-12-02）

- 素材不再循环补长：`D:\tmp\ab\episode.mp3` 原始 3,905.1 秒，转 16k 单声道 16bit WAV 后直接跑整集；`MYT_DIARIZE_CLUSTERS=4`、`MYT_DIARIZE_EXPECT_SECS=3905`。
- 结果：**507 段，4 speaker（98 / 114 / 142 / 153 段），310 次切换，说话覆盖 3,799.2 秒，最长单段 107.6 秒，耗时 679 秒（约 11.3 分钟）**。
- 簇平衡：最小簇 98/507 = **19.3%**，各簇 speech 占比 21.0% / 12.2% / 21.4% / 45.4%。嘉宾簇占 45.4%，其余三位主持分摊，和节目结构一致；没有 10 分钟旧结果的 7 段小簇。
- 切换：310/507 = **61.1%**，低于 75% 门禁；逐段 confidence 无 `< -0.5`，最低簇均值 +0.015。门禁 `diarize_90min_episode_profile` 通过。
- 结论：固定 4 人 KMeans 在完整真实节目上保持平衡，之前的 90 分钟指标（循环样本）只作长时稳定性参考，不再作为真实节目验收依据。

## 复现

```powershell
cd D:\MyTranscript\apps\windows\src-tauri
$env:CARGO_TARGET_DIR="$env:TEMP\myt-target"
$env:MYT_AB_MODEL='D:\tmp\ab\whisper-base-en'
$env:MYT_AB_WAV='D:\tmp\ab\90min.wav'
cargo test --release --lib offline_ab_90min -- --ignored --nocapture
```

GMM BIC 复跑：

```powershell
$env:MYT_DIARIZE_WAV='D:\tmp\ab\90min.wav'
$env:MYT_DIARIZE_SEG='D:\tmp\d90\segmentation.onnx'
$env:MYT_DIARIZE_EMB='D:\tmp\d90\embedding.onnx'
$env:MYT_GMM_BIC_ALPHA='0.85'
cargo test --release --lib gmm_bic_profile -- --ignored --nocapture
```

输出文本写到 `<wav>.ab.txt`。

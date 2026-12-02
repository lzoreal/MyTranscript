# Windows GPU 后端探测记录（2026-12-02）

## 目标

把离线 Whisper 从 CPU 切到 GPU，优先 DirectML（Windows 无额外 CUDA 运行库），失败再评估 CUDA。

## DirectML 探测

- 替换 `vendor/sherpa/lib/onnxruntime.dll` 为 `Microsoft.ML.OnnxRuntime.DirectML 1.17.1`（13,552,168 字节），加 `DirectML.dll`（Microsoft.AI.DirectML 1.15.4，18,527,776 字节）。
- 替换后 C API 可加载，30 秒 tiny.en 识别正常，说明 ABI 兼容。
- 显式传 `provider="directml"` 后日志：

```
DirectML is for Windows only. Fallback to cpu!
```

- 结论：随包 `sherpa-onnx-c-api.dll` 没有编进 DirectML provider，换运行时不会生效。当前二进制仍会安全回 CPU。

## CUDA 探测

- 官方 `sherpa-onnx-v1.12.15-win-x64-cuda.tar.bz2`（约 220 MB）包含：
  - `onnxruntime_providers_cuda.dll`
  - `onnxruntime_providers_tensorrt.dll`
  - `onnxruntime.dll`
- 本机有 RTX 5060 Laptop，但没有 CUDA toolkit / cuDNN：
  - `cudart64_12.dll`、`cublas64_12.dll`、`cudnn64_9.dll` 均缺失。
- 结论：要走 CUDA 需要再分发数 GB 运行库，安装包不可接受；本轮不接。

## 下一步（真正可做的路径）

1. 在 GitHub Actions 用 Visual Studio + CMake 编译 `SHERPA_ONNX_ENABLE_DIRECTML=ON` 的 `sherpa-onnx-c-api.dll`，替换现有 DLL；运行时继续用 DirectML 版 onnxruntime + DirectML.dll。
2. 或单独做 CUDA 可选运行库包，用户显式下载，不塞进主安装包。
3. 无论哪条，验收都要同一段音频 CPU/GPU 各跑一次，比较 RTF 和词时间差；失败必须回 CPU，不能静默假 GPU。

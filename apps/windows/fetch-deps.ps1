# 抓构建/运行所需的 sherpa-onnx Windows 二进制与随包 VAD/分人分割模型（不进仓库）。
#
#   pwsh -File fetch-deps.ps1           # 只在缺文件时下
#   pwsh -File fetch-deps.ps1 -Force    # 重下
#   pwsh -File fetch-deps.ps1 -Mirror https://ghproxy.example/sherpa-onnx
#
# 识别模型不在这里管：首次开实时识别时由 asr_prepare 自动下到
# %ProgramData%\MyTranscript\sherpa-en-20M（sherpa 不认中文路径）。
param(
  [switch]$Force,
  [string]$Mirror = ""
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$vendor = Join-Path $root "src-tauri\vendor\sherpa\lib"
$sherpa = Join-Path $root "src-tauri\vendor\sherpa"
$tmp = Join-Path $env:TEMP "myt-deps"
$dlls = @("sherpa-onnx-c-api.dll", "sherpa-onnx-c-api.lib", "onnxruntime.dll", "onnxruntime_providers_shared.dll")

New-Item -ItemType Directory -Force -Path $vendor, $tmp, (Join-Path $sherpa "diarization") | Out-Null

function Get-Verified($url, $out, $sha, $label) {
  Write-Host "下载 $label：$url"
  & curl.exe -L --retry 5 --retry-delay 2 -o $out $url
  if ($LASTEXITCODE -ne 0) { throw "下载失败：$url（可给 -Mirror 换源）" }
  $got = (Get-FileHash -Algorithm SHA256 -LiteralPath $out).Hash.ToLower()
  if ($got -ne $sha) { throw "$label 校验失败：$got != $sha" }
  Write-Host "  -> $label OK"
}

$needDlls = $Force -or -not (Test-Path -LiteralPath (Join-Path $vendor "sherpa-onnx-c-api.lib"))
if ($needDlls) {
  # v1.13.8 起 win-x64 shared 包改名为 shared-MD-Release-no-tts；
  # 只有这个版本开始 C API 才带 compute_confidence。
  $ver = "1.13.8"
  $asset = "sherpa-onnx-v$ver-win-x64-shared-MD-Release-no-tts.tar.bz2"
  $url = if ($Mirror) { "$Mirror/releases/download/v$ver/$asset" } else { "https://github.com/k2-fsa/sherpa-onnx/releases/download/v$ver/$asset" }
  $tar = Join-Path $tmp $asset
  Write-Host "下载 $url"
  & curl.exe -L --retry 5 --retry-delay 2 -o $tar $url
  if ($LASTEXITCODE -ne 0) { throw "下载失败：$url（可给 -Mirror 换源，或手动把 DLL 放进 $vendor）" }

  $ex = Join-Path $tmp "sherpa-extract"
  Remove-Item -LiteralPath $ex -Recurse -Force -ErrorAction SilentlyContinue
  New-Item -ItemType Directory -Force -Path $ex | Out-Null
  & tar.exe -xjf $tar -C $ex
  if ($LASTEXITCODE -ne 0) { throw "解包失败：$tar" }

  foreach ($f in $dlls) {
    $from = Get-ChildItem -LiteralPath $ex -Recurse -File -Filter $f | Select-Object -First 1
    if (-not $from) { throw "压缩包里没有 $f" }
    Copy-Item -LiteralPath $from.FullName -Destination (Join-Path $vendor $f) -Force
    Write-Host "  -> $f"
  }
} else {
  Write-Host "DLL 已存在，跳过：$vendor"
}

$vad = Join-Path $sherpa "silero_vad.onnx"
if ($Force -or -not (Test-Path -LiteralPath $vad)) {
  $url = if ($Mirror) { "$Mirror/releases/download/asr-models/silero_vad.onnx" } else { "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx" }
  Get-Verified $url "$vad.part" "9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6" "silero_vad.onnx"
  Move-Item -LiteralPath "$vad.part" -Destination $vad -Force
}

$seg = Join-Path $sherpa "diarization\segmentation.onnx"
if ($Force -or -not (Test-Path -LiteralPath $seg)) {
  $asset = "sherpa-onnx-pyannote-segmentation-3-0.tar.bz2"
  $url = if ($Mirror) { "$Mirror/releases/download/speaker-segmentation-models/$asset" } else { "https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-segmentation-models/$asset" }
  $tar = Join-Path $tmp $asset
  & curl.exe -L --retry 5 --retry-delay 2 -o $tar $url
  if ($LASTEXITCODE -ne 0) { throw "下载失败：$url（可给 -Mirror 换源）" }
  $ex = Join-Path $tmp "seg-extract"
  Remove-Item -LiteralPath $ex -Recurse -Force -ErrorAction SilentlyContinue
  New-Item -ItemType Directory -Force -Path $ex | Out-Null
  & tar.exe -xjf $tar -C $ex
  if ($LASTEXITCODE -ne 0) { throw "解包失败：$tar" }
  $model = Get-ChildItem -LiteralPath $ex -Recurse -File -Filter "model.int8.onnx" | Select-Object -First 1
  if (-not $model) { throw "压缩包里没有 model.int8.onnx" }
  $got = (Get-FileHash -Algorithm SHA256 -LiteralPath $model.FullName).Hash.ToLower()
  if ($got -ne "d582f4b4c6b48205de7e0643c57df0df5615a3c176189be3fc461e9d18827b5d") { throw "分割模型校验失败：$got" }
  Copy-Item -LiteralPath $model.FullName -Destination $seg -Force
  Write-Host "  -> segmentation.onnx OK"
}

Write-Host "完成：$vendor"

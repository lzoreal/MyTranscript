# 把最新一次成功的安卓 CI 产物拉到本机，可选直接装进模拟器并截图。
# 凭据取自 ~/.git-credentials 里的 GitHub PAT（只读，不打印）。
#
#   .\scripts\fetch_ci_apk.ps1                       # 只下载，打印 apk 路径
#   .\scripts\fetch_ci_apk.ps1 -Install              # 下载 + 覆盖安装到已连接的设备
#   .\scripts\fetch_ci_apk.ps1 -Install -Shots       # 再跑一遍四页截图（verify_android.ps1）

param(
  [string]$Repo = "lzoreal/MyTranscript",
  [string]$Workflow = "android.yml",
  [string]$ArtifactName = "mytranscript-android-aarch64",
  [string]$OutRoot = "",
  [switch]$Install,
  [switch]$Shots
)

$ErrorActionPreference = "Stop"

function Get-Token {
  $p = Join-Path $env:USERPROFILE ".git-credentials"
  if (-not (Test-Path $p)) { throw "没有 $p，无法取 GitHub 凭据" }
  foreach ($line in Get-Content $p) {
    if ($line -match '^https://[^:]+:([^@]+)@github\.com') { return $Matches[1] }
  }
  throw "~/.git-credentials 里没有 github.com 条目"
}

$pat = Get-Token
$h = @{ Authorization = "token $pat"; "User-Agent" = "myt-fetch"; Accept = "application/vnd.github+json" }

$runs = Invoke-RestMethod -Headers $h -Uri "https://api.github.com/repos/$Repo/actions/workflows/$Workflow/runs?per_page=5"
$run = $runs.workflow_runs | Where-Object { $_.conclusion -eq 'success' } | Select-Object -First 1
if (-not $run) { throw "没有成功的 run" }
Write-Host "run $($run.id)  $($run.head_sha.Substring(0,8))  $($run.created_at)"

$arts = Invoke-RestMethod -Headers $h -Uri "https://api.github.com/repos/$Repo/actions/runs/$($run.id)/artifacts"
$art = $arts.artifacts | Where-Object { $_.name -eq $ArtifactName } | Select-Object -First 1
if (-not $art) { throw "run $($run.id) 没有 artifact $ArtifactName" }

if (-not $OutRoot) { $OutRoot = Join-Path (Split-Path $PSScriptRoot -Parent) ".tmp-mob\ci" }
$dir = Join-Path $OutRoot "$($run.id)"
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$zip = Join-Path $dir "artifact.zip"

$haveZip = $false
if (Test-Path $zip) {
  $len = (Get-Item $zip).Length
  # 上一次下载若被中断会留下截断的 zip，按 metadata 里的字节数校验
  if ($len -eq [int64]$art.size_in_bytes) { $haveZip = $true }
  else { Write-Host "本地 zip 不完整（$len / $($art.size_in_bytes)），重新下载"; Remove-Item $zip -Force }
}
if (-not $haveZip) {
  Write-Host "下载 $($art.name) ($([math]::Round($art.size_in_bytes/1MB,2)) MB) ..."
  curl.exe -sSL -H "Authorization: token $pat" -H "User-Agent: myt-fetch" -o $zip "https://api.github.com/repos/$Repo/actions/artifacts/$($art.id)/zip"
  if ($LASTEXITCODE -ne 0) { throw "下载失败：curl $LASTEXITCODE" }
} else {
  Write-Host "复用已下载的 $zip"
}
if ((Get-Item $zip).Length -eq 0) { throw "zip 是空的（多半是凭据失效）" }

$apkDir = Join-Path $dir "apk"
Expand-Archive -Path $zip -DestinationPath $apkDir -Force
$apk = Get-ChildItem $apkDir -Recurse -Filter *.apk | Where-Object { $_.Name -notmatch 'unsigned' } | Select-Object -First 1
if (-not $apk) { throw "artifact 里没有已签名的 apk" }

Write-Host "apk: $($apk.FullName)  $([math]::Round($apk.Length/1MB,2)) MB"
Write-Host "sha256: $((Get-FileHash $apk.FullName -Algorithm SHA256).Hash.Substring(0,16))"

if ($Install -or $Shots) {
  $verify = Join-Path $PSScriptRoot "verify_android.ps1"
  & $verify -Apk $apk.FullName
}
if ($Shots) { Write-Host "截图已写入 .tmp-mob\verify" }

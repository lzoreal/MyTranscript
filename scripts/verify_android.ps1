param(
  [Parameter(Mandatory = $true)][string]$Apk,
  [string]$OutDir = "D:\MyTranscript\.tmp-mob\verify",
  [string]$Serial = ""
)
$ErrorActionPreference = "Stop"
$Pkg = "com.myt.transcript.desktop"
$Activity = "$Pkg/.MainActivity"

# adb：优先模拟器自带的，其次 SDK 的
$adbCandidates = @(
  "D:\Program Files\Netease\MuMu\nx_main\adb.exe",
  "D:\Program Files\Netease\MuMu\nx_device\15.0\shell\adb.exe",
  "D:\JDK\platform-tools\adb.exe"
)
$adb = $adbCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $adb) { throw "找不到 adb.exe" }
Write-Host "adb: $adb"

if (-not $Serial) {
  foreach ($p in 16384, 7555, 5555) { & $adb connect "127.0.0.1:$p" | Out-Null }
  & $adb devices
  $line = (& $adb devices) | Select-String "device$" | Select-Object -First 1
  if (-not $line) { throw "没有可用设备：接真机开 USB 调试，或先运行 MuMuManager.exe api -v 0 launch_player" }
  $Serial = ($line -split "\s+")[0]
}
Write-Host "device: $Serial"

# 竖屏 + 固定方向（模拟器默认横屏，App 是竖屏设计）
& $adb -s $Serial shell settings put system accelerometer_rotation 0 | Out-Null
& $adb -s $Serial shell settings put system user_rotation 0 | Out-Null

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
Write-Host "install ..."
& $adb -s $Serial install -r -g $Apk
if ($LASTEXITCODE -ne 0) { throw "安装失败：$LASTEXITCODE" }

& $adb -s $Serial shell am force-stop $Pkg
& $adb -s $Serial shell am start -n $Activity | Out-Null
Start-Sleep -Seconds 10

# 按屏幕尺寸算坐标，真机/模拟器通用
# wm size 可能同时给出 Physical 与 Override，按 Override 算；多行要先拼成一个字符串，
# 数组直接 -match 不会填 $Matches（会抛 null 数组下标错误）
$sizeOut = (& $adb -s $Serial shell wm size) -join ' '
if ($sizeOut -match 'Override size:\s*(\d+)x(\d+)') { $W = [int]$Matches[1]; $H = [int]$Matches[2] }
elseif ($sizeOut -match '(\d+)x(\d+)') { $W = [int]$Matches[1]; $H = [int]$Matches[2] }
else { $W = 1080; $H = 1920 }
Write-Host "screen: ${W}x${H}"

function Shoot([string]$name) {
  $tmp = Join-Path $OutDir "$name.png"
  & $adb -s $Serial exec-out screencap -p > $tmp
  Write-Host "  shot $tmp"
}
function Tap([int]$x, [int]$y) { & $adb -s $Serial shell input tap $x $y | Out-Null }

Shoot "01-home"

# 顶栏左上角菜单 → 抽屉
Tap ([int]($W * 0.053)) ([int]($H * 0.03))
Start-Sleep -Seconds 2
Shoot "02-drawer"
Tap ([int]($W * 0.85)) ([int]($H * 0.5))   # 点遮罩关抽屉：抽屉是内部 overlay，不响应返回键
Start-Sleep -Seconds 1

# 底栏第二项（播客库）
Tap ([int]($W * 0.3)) ($H - 85)
Start-Sleep -Seconds 3
Shoot "03-library"

# 底栏第三项（发现）
Tap ([int]($W * 0.5)) ($H - 85)
Start-Sleep -Seconds 3
Shoot "04-discover"

(& $adb -s $Serial shell dumpsys package $Pkg | Select-String "versionName") | Select-Object -First 1
Write-Host "done -> $OutDir"

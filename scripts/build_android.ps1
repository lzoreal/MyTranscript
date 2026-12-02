param(
    [string]$Target = "aarch64",
    [string]$Profile = "release"
)

$ErrorActionPreference = "Stop"

$Repo = "D:\MyTranscript"
$TauriDir = Join-Path $Repo "apps\windows\src-tauri"
$AndroidDir = Join-Path $TauriDir "gen\android"

$Sdk = "D:\JDK"
$Ndk = Join-Path $Sdk "ndk\28.2.13676358"
$Jdk = "C:\Program Files\Eclipse Adoptium\jdk-21.0.12.8-hotspot"
$Strip = Join-Path $Ndk "toolchains\llvm\prebuilt\windows-x86_64\bin\llvm-strip.exe"

if (-not (Test-Path "C:\rustup\toolchains")) {
    cmd /c "mklink /J C:\rustup `"$env:USERPROFILE\.rustup`"" | Out-Null
}
if (-not (Test-Path "C:\cargo\registry")) {
    cmd /c "mklink /J C:\cargo `"$env:USERPROFILE\.cargo`"" | Out-Null
}

$env:RUSTUP_HOME = "C:\rustup"
$env:CARGO_HOME = "C:\cargo"
$env:PATH = "C:\rustup\toolchains\stable-x86_64-pc-windows-msvc\bin;$env:PATH"
$env:RUSTFLAGS = "--sysroot=C:/rustup/toolchains/stable-x86_64-pc-windows-msvc"
$env:ANDROID_HOME = $Sdk
$env:ANDROID_SDK_ROOT = $Sdk
$env:NDK_HOME = $Ndk
$env:JAVA_HOME = $Jdk
if (-not $env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR = Join-Path $Repo "target" }

$NdkBin = Join-Path $Ndk "toolchains\llvm\prebuilt\windows-x86_64\bin"
$env:CC_aarch64_linux_android = Join-Path $NdkBin "aarch64-linux-android24-clang.cmd"
$env:CXX_aarch64_linux_android = Join-Path $NdkBin "aarch64-linux-android24-clang++.cmd"
$env:AR_aarch64_linux_android = Join-Path $NdkBin "llvm-ar.exe"
$env:CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER = $env:CC_aarch64_linux_android
$env:CC_x86_64_linux_android = Join-Path $NdkBin "x86_64-linux-android24-clang.cmd"
$env:CXX_x86_64_linux_android = Join-Path $NdkBin "x86_64-linux-android24-clang++.cmd"
$env:AR_x86_64_linux_android = Join-Path $NdkBin "llvm-ar.exe"
$env:CARGO_TARGET_X86_64_LINUX_ANDROID_LINKER = $env:CC_x86_64_linux_android
$env:PATH = "$NdkBin;$env:PATH"

$targetAbi = switch ($Target) {
    "aarch64" { "arm64-v8a" }
    "armv7" { "armeabi-v7a" }
    "i686" { "x86" }
    "x86_64" { "x86_64" }
}
$libcxxTriple = switch ($Target) {
    "aarch64" { "aarch64-linux-android" }
    "armv7" { "arm-linux-androideabi" }
    "i686" { "i686-linux-android" }
    "x86_64" { "x86_64-linux-android" }
}
$jniDir = Join-Path $AndroidDir "app\src\main\jniLibs\$targetAbi"
$vendorDir = Join-Path $TauriDir "vendor\sherpa-android\$targetAbi"
New-Item -ItemType Directory -Force -Path $jniDir | Out-Null
foreach ($name in @("libsherpa-onnx-c-api.so", "libonnxruntime.so")) {
    $dst = Join-Path $jniDir $name
    if (-not (Test-Path $dst)) {
        $candidate = Join-Path $vendorDir $name
        if (-not (Test-Path $candidate)) {
            throw "缺少 $name：先下载 sherpa-onnx v1.13.8 Android 包并解到 $vendorDir"
        }
        Copy-Item $candidate $dst -Force
    }
}
$libcxx = Join-Path $Ndk "toolchains\llvm\prebuilt\windows-x86_64\sysroot\usr\lib\$libcxxTriple\libc++_shared.so"
$libcxxDst = Join-Path $jniDir "libc++_shared.so"
if (-not (Test-Path $libcxxDst)) {
    if (-not (Test-Path $libcxx)) { throw "NDK 缺少 libc++_shared.so：$libcxx" }
    Copy-Item $libcxx $libcxxDst -Force
}

Push-Location $TauriDir
# 清单与 MainActivity 每次 `tauri android init` 都可能被重建：WAKE_LOCK 单独补（见 src/wake_lock.rs），
# 前台服务 / 导入桥的清单项与 Kotlin 叠加层统一交给 scripts/patch_android.py（幂等）。
$manifest = Join-Path $AndroidDir "app\src\main\AndroidManifest.xml"
if (Test-Path $manifest) {
    $xml = [IO.File]::ReadAllText($manifest)
    if ($xml -notmatch 'android\.permission\.WAKE_LOCK') {
        $xml = $xml.Replace('<uses-permission android:name="android.permission.INTERNET" />',
            '<uses-permission android:name="android.permission.INTERNET" />' + "`r`n    " + '<uses-permission android:name="android.permission.WAKE_LOCK" />')
        [IO.File]::WriteAllText($manifest, $xml, (New-Object System.Text.UTF8Encoding($false)))
    }
}
python (Join-Path $Repo "scripts\patch_android.py")
if ($LASTEXITCODE -ne 0) { Pop-Location; throw "patch_android.py 失败：$LASTEXITCODE" }
if ($Profile -eq "release") { cargo build --release --target "$Target-linux-android" --features "tauri/custom-protocol" --lib } else { cargo build --target "$Target-linux-android" --features "tauri/custom-protocol" --lib }
$code = $LASTEXITCODE
Pop-Location
if ($code -ne 0) { throw "cargo build 失败：$code" }

$abi = switch ($Target) {
    "aarch64" { "arm64-v8a" }
    "armv7" { "armeabi-v7a" }
    "i686" { "x86" }
    "x86_64" { "x86_64" }
}
$apkFlavor = switch ($Target) {
    "aarch64" { "arm64" }
    "armv7" { "armv7" }
    "i686" { "x86" }
    "x86_64" { "x86_64" }
}
$soSrc = Join-Path $env:CARGO_TARGET_DIR "$Target-linux-android\$Profile\libmytranscript_desktop_lib.so"
$soDstDir = Join-Path $AndroidDir "app\src\main\jniLibs\$abi"
New-Item -ItemType Directory -Force -Path $soDstDir | Out-Null
Copy-Item $soSrc (Join-Path $soDstDir "libmytranscript_desktop_lib.so") -Force
& $Strip --strip-debug (Join-Path $soDstDir "libmytranscript_desktop_lib.so")

$settings = Join-Path $AndroidDir "tauri.settings.gradle"
$text = [IO.File]::ReadAllText($settings)
$text = $text.Replace("$env:USERPROFILE\.cargo".Replace("\", "\\"), "C:\\cargo")
[IO.File]::WriteAllText($settings, $text, (New-Object System.Text.UTF8Encoding($false)))

Push-Location $AndroidDir
Remove-Item "app\build\outputs\apk" -Recurse -Force -ErrorAction SilentlyContinue
$archCap = switch ($Target) {
    "aarch64" { "Arm64" }
    "armv7" { "Armv7" }
    "i686" { "X86" }
    "x86_64" { "X86_64" }
}
$profileCap = if ($Profile -eq "release") { "Release" } else { "Debug" }
cmd /c "gradlew.bat assemble${archCap}${profileCap} -x rustBuild${archCap}${profileCap} -x rustBuildUniversal${profileCap} --console=plain"
$code = $LASTEXITCODE
Pop-Location
if ($code -ne 0) { throw "gradle 失败：$code" }

$outDir = Join-Path $AndroidDir "app\build\outputs\apk\$apkFlavor\$Profile"
$unsigned = Join-Path $outDir "app-$apkFlavor-$Profile-unsigned.apk"
$signed = Join-Path $outDir "app-$apkFlavor-$Profile.apk"
if (Test-Path $unsigned) {
    Copy-Item $unsigned $signed -Force
    $apksigner = (Get-ChildItem (Join-Path $Sdk "build-tools\*\apksigner.bat") | Sort-Object FullName -Descending | Select-Object -First 1).FullName
    & $apksigner sign --ks "$env:USERPROFILE\.android\debug.keystore" --ks-pass pass:android --ks-key-alias androiddebugkey --key-pass pass:android $signed
    if ($LASTEXITCODE -ne 0) { throw "签名失败：$LASTEXITCODE" }
}

Get-ChildItem $outDir -Filter *.apk |
    Select-Object FullName, @{ n = "MB"; e = { [math]::Round($_.Length / 1MB, 1) } }

#!/usr/bin/env pwsh
# 回收站口径：编译到底往里扔了多少。
#
# 2026-12-04 实测更正（旧版这个脚本的前提是错的）：
#   「cargo/rustc 走 unlink、Remove-Item 直删，都不进回收站」——不成立。
#   在这台机器上，**任何删除都进回收站**：
#     [System.IO.File]::Delete() 删一个 30MB 测试文件 → 回收站 +1 条 30MB（C 盘同理）；
#     Clear-RecycleBin -DriveLetter D 回报成功但一个字节没释放（大条目删不动），
#     直接 Remove-Item 回收站里的 $R* 文件 → Access denied。
#   所以 cargo build / gradle assemble / cargo clean 每删一份中间产物，就是往回收站里存一份副本：
#   一轮 Android 侧 cargo clean 实测 546 条 / 3.39GB，Windows 侧 release 目录 1010 条 / 1.49GB。
#
# 结论：别 clean，少全量重编；回收站只能由用户手动清空（agent 对 $Recycle.Bin 没有 DELETE 权限）。
#
#   pwsh -File scripts/check_recycle_quiet.ps1              # 总量 + 按来源分组（默认 -Status）
#   pwsh -File scripts/check_recycle_quiet.ps1 -Snapshot    # 编译前记基线
#   pwsh -File scripts/check_recycle_quiet.ps1 -Check       # 编译后对比（有新条目 → 退出码 1）
#
# 基线与快照放在 .tmp-ui-audit/（已被 .gitignore 的 .tmp-* 覆盖）。

param(
    [switch]$Snapshot,
    [switch]$Check,
    [switch]$Status,
    [string]$Baseline = ''
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if (-not $Baseline) { $Baseline = Join-Path $root '.tmp-ui-audit/recycle-baseline.json' }

# 读所有盘符下 $Recycle.Bin 的 $I* 元数据：条目名 + 原始路径 + 删除时间 + 原始大小
# $I 结构（v2）：0..7 版本(=2) / 8..15 原始字节数 / 16..23 删除时间(FILETIME) / 24..27 路径字符数 / 28.. UTF-16 路径
function Get-RecycleEntries {
    $out = [ordered]@{}
    foreach ($drive in (Get-PSDrive -PSProvider FileSystem)) {
        $bin = Join-Path ($drive.Name + ':\') '$Recycle.Bin'
        if (-not (Test-Path -LiteralPath $bin)) { continue }
        foreach ($sid in (Get-ChildItem -LiteralPath $bin -Force -Directory -ErrorAction SilentlyContinue)) {
            foreach ($f in (Get-ChildItem -LiteralPath $sid.FullName -Force -Filter '$I*' -ErrorAction SilentlyContinue)) {
                try {
                    $b = [System.IO.File]::ReadAllBytes($f.FullName)
                    if ($b.Length -lt 30) { continue }
                    $ver = [BitConverter]::ToInt64($b, 0)
                    $size = [BitConverter]::ToInt64($b, 8)
                    $when = [DateTime]::FromFileTime([BitConverter]::ToInt64($b, 16))
                    $path = if ($ver -eq 2) {
                        [System.Text.Encoding]::Unicode.GetString($b, 28, $b.Length - 28)
                    } else {
                        [System.Text.Encoding]::Default.GetString($b, 24, $b.Length - 24)
                    }
                    $out[$f.Name] = [pscustomobject]@{
                        Path = $path.TrimEnd([char]0)
                        When = $when.ToString('yyyy-MM-dd HH:mm:ss')
                        Size = [double]$size
                    }
                } catch { }
            }
        }
    }
    return $out
}

function Get-SourceRoot([string]$path) {
    if (-not $path) { return '(未知)' }
    $parts = $path -split '\\'
    if ($parts.Count -ge 3) { return ($parts[0..2] -join '\') }
    return $path
}

function Show-Grouped($rows, [string]$title) {
    $groups = @{}
    foreach ($r in $rows) {
        $k = Get-SourceRoot $r.Path
        if (-not $groups.ContainsKey($k)) { $groups[$k] = [pscustomobject]@{ Root = $k; N = 0; B = 0.0 } }
        $groups[$k].N++
        $groups[$k].B += [double]$r.Size
    }
    Write-Host $title
    $groups.Values | Sort-Object B -Descending | Select-Object -First 12 | ForEach-Object {
        Write-Host ("  {0,6} 条  {1,9:N1} MB  {2}" -f $_.N, ($_.B / 1MB), $_.Root)
    }
}

$entries = Get-RecycleEntries
$all = @($entries.Values)
$totalBytes = ($all | Measure-Object Size -Sum).Sum
if (-not $totalBytes) { $totalBytes = 0 }

# $I 记录里的「原始大小」不一定还占着盘：Clear-RecycleBin 之后 $R 数据没了、$I 索引还在，
# Explorer 照旧显示原大小。真正能释放多少只看 $Recycle.Bin 下的实际文件字节。
function Get-BinRealBytes {
    $sum = 0.0
    foreach ($drive in (Get-PSDrive -PSProvider FileSystem)) {
        $bin = Join-Path ($drive.Name + ':\') '$Recycle.Bin'
        if (-not (Test-Path -LiteralPath $bin)) { continue }
        $sum += (Get-ChildItem -LiteralPath $bin -Force -Recurse -File -ErrorAction SilentlyContinue |
                 Measure-Object Length -Sum).Sum
    }
    if (-not $sum) { return 0 }
    return $sum
}
$realBytes = Get-BinRealBytes

if ($Status -or (-not $Snapshot -and -not $Check)) {
    Write-Host ("回收站当前 {0} 条记录，实际占用 {1:N2} GB（记录里的原始大小合计 {2:N2} GB）" -f $all.Count, ($realBytes / 1GB), ($totalBytes / 1GB))
    if ($all.Count) { Show-Grouped $all '按来源分组（按 $I 记录里的原始路径，含已无数据的孤儿记录）：' }
    Write-Host '（agent 没有 $Recycle.Bin 的 DELETE 权限，清空需要用户在资源管理器里手动做）'
    exit 0
}

if ($Snapshot) {
    $dir = Split-Path -Parent $Baseline
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $payload = [pscustomobject]@{ takenAt = (Get-Date).ToString('s'); entries = $entries }
    $payload | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $Baseline -Encoding utf8
    Write-Host ("已记录基线：{0} 条（实际占用 {1:N2} GB）→ {2}" -f $all.Count, ($realBytes / 1GB), $Baseline)
    exit 0
}

if ($Check) {
    if (-not (Test-Path -LiteralPath $Baseline)) {
        Write-Host "没有基线，先跑一次 -Snapshot"
        exit 2
    }
    $base = (Get-Content -LiteralPath $Baseline -Raw -Encoding utf8 | ConvertFrom-Json).entries
    $known = @{}
    foreach ($p in $base.PSObject.Properties) { $known[$p.Name] = $p.Value }

    $new = @()
    foreach ($k in $entries.Keys) {
        if (-not $known.ContainsKey($k)) {
            $new += [pscustomobject]@{ Name = $k; Path = $entries[$k].Path; When = $entries[$k].When; Size = $entries[$k].Size }
        }
    }

    if ($new.Count -eq 0) {
        Write-Host ("[ok] 回收站没有新增条目（当前 {0} 条，实际占用 {1:N2} GB，基线 {2} 条）" -f $all.Count, ($realBytes / 1GB), $known.Count)
        exit 0
    }

    $newBytes = ($new | Measure-Object Size -Sum).Sum
    if (-not $newBytes) { $newBytes = 0 }
    Write-Host ("[x] 这次操作往回收站扔了 {0} 条（记录里的原始大小合计 {1:N1} MB，实际占用 {2:N2} GB）：" -f $new.Count, ($newBytes / 1MB), ($realBytes / 1GB)) -ForegroundColor Red
    Show-Grouped $new '  按来源：'
    Write-Host '  清理只能手动：资源管理器 → 回收站 → 清空（agent 对 $Recycle.Bin 没有 DELETE 权限）。'
    exit 1
}

#!/usr/bin/env pwsh
# 编译前后对比回收站条目，用来证明「编译往回收站扔垃圾」是不是错觉。
#
# 背景：cargo / rustc 删旧产物走 unlink，PowerShell Remove-Item 也是直接删，
# 两者都不进回收站；只有 shell 的 IFileOperation（资源管理器删除、部分应用自己的清理）
# 才会把文件送进 $Recycle.Bin。真正会涨的是 OneAuth 那类后台服务的临时文件。
# 所以要看的是「凭空多了哪些条目」，而不是总量。
#
#   pwsh -File scripts/check_recycle_quiet.ps1 -Snapshot   # 编译前
#   pwsh -File scripts/check_recycle_quiet.ps1 -Check      # 编译后（有新条目 → 退出码 1）
#   pwsh -File scripts/check_recycle_quiet.ps1 -Status     # 只看当前总量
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

# 读所有盘符下 $Recycle.Bin 的 $I* 元数据：条目名 + 原始路径 + 删除时间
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
                    $when = [DateTime]::FromFileTime([BitConverter]::ToInt64($b, 16))
                    $path = if ($ver -eq 2) {
                        [System.Text.Encoding]::Unicode.GetString($b, 28, $b.Length - 28)
                    } else {
                        [System.Text.Encoding]::Default.GetString($b, 24, $b.Length - 24)
                    }
                    $out[$f.Name] = [pscustomobject]@{
                        Path = $path.TrimEnd([char]0)
                        When = $when.ToString('yyyy-MM-dd HH:mm:ss')
                    }
                } catch { }
            }
        }
    }
    return $out
}

$entries = Get-RecycleEntries

if ($Status -or (-not $Snapshot -and -not $Check)) {
    Write-Host "回收站当前 $($entries.Count) 条"
    exit 0
}

if ($Snapshot) {
    $dir = Split-Path -Parent $Baseline
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $payload = [pscustomobject]@{ takenAt = (Get-Date).ToString('s'); entries = $entries }
    $payload | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $Baseline -Encoding utf8
    Write-Host "已记录基线：$($entries.Count) 条 → $Baseline"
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
        if (-not $known.ContainsKey($k)) { $new += [pscustomobject]@{ Name = $k; Path = $entries[$k].Path; When = $entries[$k].When } }
    }

    if ($new.Count -eq 0) {
        Write-Host "[ok] 回收站没有新增条目（当前 $($entries.Count) 条，基线 $($known.Count) 条）"
        exit 0
    }

    Write-Host "[x] 这次操作往回收站扔了 $($new.Count) 条：" -ForegroundColor Red
    foreach ($n in ($new | Sort-Object When)) {
        Write-Host ("    {0}  {1}" -f $n.When, $n.Path)
    }
    Write-Host "如果里面出现构建产物路径，说明有人用资源管理器/应用清理删了 target，改回 Remove-Item 或 cargo clean。"
    exit 1
}

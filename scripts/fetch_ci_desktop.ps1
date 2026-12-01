param(
  [string]$Repo = "lzoreal/MyTranscript",
  [string]$Workflow = "app-build.yml",
  [string]$Ref = "wallpaper-transition",
  [string]$ArtifactName = "mytranscript-windows",
  [string]$OutRoot = "",
  [switch]$Dispatch,
  [switch]$Watch
)

$ErrorActionPreference = "Stop"

function Get-Token {
  $p = Join-Path $env:USERPROFILE ".git-credentials"
  foreach ($line in Get-Content $p) {
    if ($line -match '^https://[^:]+:([^@]+)@github\.com') { return $Matches[1] }
  }
  throw "no github token"
}

$pat = Get-Token
$h = @{ Authorization = "token $pat"; "User-Agent" = "myt-wp"; Accept = "application/vnd.github+json" }
$base = "https://api.github.com/repos/$Repo"

if ($Dispatch) {
  $body = @{ ref = $Ref } | ConvertTo-Json
  Invoke-RestMethod -Method Post -Uri "$base/actions/workflows/$Workflow/dispatches" -Headers $h -ContentType "application/json" -Body $body | Out-Null
  Write-Output "dispatched $Workflow on $Ref"
  Start-Sleep -Seconds 6
}

if ($Watch) {
  $run = $null
  for ($i = 0; $i -lt 200; $i++) {
    $runs = (Invoke-RestMethod -Uri "$base/actions/workflows/$Workflow/runs?branch=$Ref&per_page=5" -Headers $h).workflow_runs
    if ($runs.Count -gt 0) { $run = $runs[0] }
    if ($run) {
      Write-Output ("[{0}] {1} status={2} conclusion={3} id={4}" -f $i, $run.head_sha.Substring(0,8), $run.status, $run.conclusion, $run.id)
      if ($run.status -eq "completed") { break }
    }
    Start-Sleep -Seconds 20
  }
  if (-not $run) { throw "no run found" }
  Write-Output ("RUN_ID={0} CONCLUSION={1}" -f $run.id, $run.conclusion)
  if ($run.conclusion -ne "success") {
    $jobs = (Invoke-RestMethod -Uri "$base/actions/runs/$($run.id)/jobs" -Headers $h).jobs
    foreach ($j in $jobs) {
      Write-Output ("job {0}: {1}/{2}" -f $j.name, $j.status, $j.conclusion)
      foreach ($s in $j.steps) {
        if ($s.conclusion -and $s.conclusion -ne "success" -and $s.conclusion -ne "skipped") {
          Write-Output ("  step FAIL {0}: {1}" -f $s.name, $s.conclusion)
        }
      }
    }
    exit 2
  }

  if ($OutRoot) {
    $arts = (Invoke-RestMethod -Uri "$base/actions/runs/$($run.id)/artifacts" -Headers $h).artifacts
    $art = $arts | Where-Object { $_.name -eq $ArtifactName } | Select-Object -First 1
    if (-not $art) { throw "artifact $ArtifactName not found" }
    New-Item -ItemType Directory -Force -Path $OutRoot | Out-Null
    $zip = Join-Path $OutRoot "$ArtifactName.zip"
    Invoke-WebRequest -Uri $art.archive_download_url -Headers $h -OutFile $zip
    Write-Output ("artifact -> {0} ({1} bytes)" -f $zip, (Get-Item $zip).Length)
  }
}

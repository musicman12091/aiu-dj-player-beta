# Bounded browser verification for the deck (index.html) and submit.html on Windows PowerShell 5.1.
# Drives local Chrome over CDP on port 9343 (no installs) and always stops that Chrome afterwards.
# Logs, screenshots and results go to scratch\ (git-ignored).
#
# Server: a server already answering HTTP 200 on the port for both /aiu-dj-player-beta/ and
# /aiu-zur-visualizer/ is reused and left running. If the port is closed, tests\static-server.mjs is
# started from the parent folder (it serves the two sibling project folders only) and stopped at the
# end. A server on the port that does not serve both folders is never stopped here: the script exits 3.
#
#   powershell -ExecutionPolicy Bypass -File tests\run-browser-verify.ps1                 (software GL)
#   powershell -ExecutionPolicy Bypass -File tests\run-browser-verify.ps1 -Gpu d3d11      (ANGLE D3D11)
#   ... -Only alpha        run only the ALPHA v5.1 stage scenarios
#   ... -Zur real|stub     alpha-zur scenarios against the real sibling ZUR repo (default with -Gpu d3d11) or not
#   ... -ZurLive           let the github.io ZUR stage (?zurUrl= / fallback URL) load instead of the stub
param(
  [ValidateSet('off', 'd3d11')][string]$Gpu = 'off',
  [string]$Only = '',
  [ValidateSet('', 'stub', 'real')][string]$Zur = '',
  [switch]$ZurLive,
  [int]$Port = 8765,
  [int]$TimeoutSec = 420
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
Set-Location $repo
New-Item -ItemType Directory -Force -Path (Join-Path $repo 'scratch') | Out-Null

if (-not $env:CHROME) {
  $candidates = @(
    "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
    "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
    "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe"
  )
  $env:CHROME = ($candidates | Where-Object { Test-Path $_ } | Select-Object -First 1)
}
if (-not $env:CHROME) { Write-Error 'Chrome not found. Set $env:CHROME to chrome.exe.'; exit 2 }

function Stop-DebugChrome {
  Get-CimInstance Win32_Process -Filter "Name = 'chrome.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like '*--remote-debugging-port=9343*' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}

function Get-HttpStatus([string]$Url) {
  try {
    return [int](Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec 5).StatusCode
  } catch {
    if ($_.Exception.Response) { return [int]$_.Exception.Response.StatusCode }
    return 0
  }
}

function Test-PortOpen([int]$PortNumber) {
  $client = New-Object System.Net.Sockets.TcpClient
  try { $client.Connect('127.0.0.1', $PortNumber); return $true } catch { return $false } finally { $client.Close() }
}

node tests/make-fixtures.mjs
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Stop-DebugChrome
$deckUrl = "http://127.0.0.1:$Port/aiu-dj-player-beta/index.html"
$zurUrl = "http://127.0.0.1:$Port/aiu-zur-visualizer/"
$server = $null
if (Test-PortOpen $Port) {
  $deckStatus = Get-HttpStatus $deckUrl
  $zurStatus = Get-HttpStatus $zurUrl
  if ($deckStatus -ne 200 -or $zurStatus -ne 200) {
    Write-Error "Port $Port is in use, but its server answers $deckStatus for /aiu-dj-player-beta/ and $zurStatus for /aiu-zur-visualizer/ (both must be 200). Stop it, or pass -Port."
    exit 3
  }
  Write-Output "Reusing the server on port $Port (HTTP 200 for both folders)."
} else {
  $server = Start-Process -FilePath 'node' -ArgumentList @("`"$(Join-Path $repo 'tests\static-server.mjs')`"", "$Port") `
    -WorkingDirectory (Split-Path -Parent $repo) -PassThru -WindowStyle Hidden
  $deadline = (Get-Date).AddSeconds(10)
  while ((Get-Date) -lt $deadline -and (Get-HttpStatus $deckUrl) -ne 200) { Start-Sleep -Milliseconds 200 }
  if ((Get-HttpStatus $deckUrl) -ne 200) {
    if (-not $server.HasExited) { Stop-Process -Id $server.Id -Force -ErrorAction SilentlyContinue }
    Write-Error "The static server did not answer on port $Port."
    exit 3
  }
  Write-Output "Started the static server on port $Port."
}
$log = Join-Path $repo 'scratch\browser-verify.log'
$env:DECK_GPU = $Gpu
$env:DECK_ONLY = $Only
$env:DECK_ZUR = $Zur
$env:DECK_HARD_STOP_MS = "$(($TimeoutSec - 10) * 1000)"
$env:ZUR_LIVE = $(if ($ZurLive) { '1' } else { '' })
$status = 1
try {
  $nodeArgs = @('tests/verify-browser.mjs', '--port', "$Port")
  $p = Start-Process -FilePath 'node' -ArgumentList $nodeArgs -NoNewWindow -PassThru `
    -RedirectStandardOutput $log -RedirectStandardError (Join-Path $repo 'scratch\browser-verify.err.log')
  $null = $p.Handle # PowerShell 5.1: without the cached handle, ExitCode stays empty and failures exit 0
  if (-not $p.WaitForExit($TimeoutSec * 1000)) {
    Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
    Add-Content -Path $log -Value "TIMEOUT: verification exceeded $TimeoutSec s"
    $status = 124
  } else {
    $status = $p.ExitCode
  }
} finally {
  if ($server -and -not $server.HasExited) { Stop-Process -Id $server.Id -Force -ErrorAction SilentlyContinue }
  Stop-DebugChrome
}
Get-Content $log
$err = Join-Path $repo 'scratch\browser-verify.err.log'
if ((Test-Path $err) -and (Get-Item $err).Length -gt 0) { Get-Content $err }
exit $status

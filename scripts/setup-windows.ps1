<#!
Steam WebRTC Video - Windows setup helper.

What it does:
- Locates Steam install path (HKCU:\Software\Valve\Steam / SteamPath).
- Creates/updates a Desktop shortcut "Steam (WebRTC Video)" that launches Steam with
  CEF flags required for getUserMedia/screen capture in Steam chat webviews.
- Copies the built plugin (.star) into Millennium's plugins directory
  (%LOCALAPPDATA%\millennium\plugins).

Safe to run multiple times (idempotent).
#>

[CmdletBinding()]
param(
  [string]$PluginStarPath = "",
  [string]$SteamPath = ""
)

$ErrorActionPreference = "Stop"

function Write-Info([string]$msg) { Write-Host "[info] $msg" -ForegroundColor Cyan }
function Write-Ok([string]$msg) { Write-Host "[ok]   $msg" -ForegroundColor Green }
function Write-Warn([string]$msg) { Write-Host "[warn] $msg" -ForegroundColor Yellow }

function Get-SteamPath {
  if ($SteamPath) {
    $resolved = (Resolve-Path $SteamPath -ErrorAction SilentlyContinue)
    if ($resolved) { return $resolved.Path }
    if (Test-Path $SteamPath) { return $SteamPath }
    throw "Steam path '$SteamPath' does not exist."
  }
  $regPath = "HKCU:\Software\Valve\Steam"
  if (Test-Path $regPath) {
    $p = (Get-ItemProperty -Path $regPath -Name SteamPath -ErrorAction SilentlyContinue).SteamPath
    if ($p) {
      $resolved = (Resolve-Path $p -ErrorAction SilentlyContinue)
      if ($resolved) { return $resolved.Path }
      return $p
    }
  }
  $fallbacks = @(
    "${env:ProgramFiles(x86)}\Steam",
    "${env:ProgramFiles}\Steam",
    "C:\Steam"
  )
  foreach ($f in $fallbacks) { if (Test-Path $f) { return $f } }
  throw "Could not locate Steam installation. Pass -SteamPath or install Steam."
}

function New-OrUpdate-SteamShortcut([string]$steamExe) {
  $desktop = [Environment]::GetFolderPath("Desktop")
  $lnkPath = Join-Path $desktop "Steam (WebRTC Video).lnk"
  $wsh = New-Object -ComObject WScript.Shell
  $shortcut = $wsh.CreateShortcut($lnkPath)
  $shortcut.TargetPath = $steamExe
  $shortcut.WorkingDirectory = Split-Path $steamExe -Parent
  # Steam passes unknown -cef-* args through to CEF/Chromium.
  $shortcut.Arguments = '-noverifyfiles -cef-enable-media-stream -cef-use-fake-ui-for-media-stream -cef-enable-usermedia-screen-capturing -cef-auto-select-desktop-capture-source="Entire screen"'
  $shortcut.IconLocation = "$steamExe,0"
  $shortcut.Description = "Steam with CEF media flags for Steam WebRTC Video plugin"
  $shortcut.Save()
  Write-Ok "Shortcut created/updated: $lnkPath"
  Write-Info "Launch Steam using this shortcut for camera/mic/screen sharing."
}

function Copy-PluginStar([string]$steamPath) {
  # Millennium stores plugins under %LOCALAPPDATA%\millennium\plugins on
  # Windows (the XDG data dir equivalent of ~/.local/share on Linux).
  $millenniumPlugins = if ($env:LOCALAPPDATA) {
    Join-Path $env:LOCALAPPDATA "millennium\plugins"
  } else {
    Join-Path $env:USERPROFILE ".local\share\millennium\plugins"
  }
  if (-not (Test-Path $millenniumPlugins)) { New-Item -ItemType Directory -Path $millenniumPlugins -Force | Out-Null }

  $candidate = $PluginStarPath
  if (-not $candidate) {
    $repoRoot = Split-Path $PSScriptRoot -Parent
    $candidate = Join-Path $repoRoot "com.local.steamwebrtc.star"
  }
  # Also check Millennium auto output location patterns.
  if (-not (Test-Path $candidate)) {
    $alt = Join-Path $millenniumPlugins "com.local.steamwebrtc.star"
    if (Test-Path $alt) { $candidate = $alt }
  }
  if (-not (Test-Path $candidate)) {
    $legacy = Join-Path $env:USERPROFILE ".local\share\millennium\plugins\com.local.steamwebrtc.star"
    if (Test-Path $legacy) { $candidate = $legacy }
  }

  if (-not (Test-Path $candidate)) {
    Write-Warn "Plugin .star not found at '$candidate'. Build with 'bun run build' first, then rerun."
    return
  }

  $dest = Join-Path $millenniumPlugins "com.local.steamwebrtc.star"
  Copy-Item -Path $candidate -Destination $dest -Force
  Write-Ok "Plugin copied to: $dest"
}

try {
  Write-Host "Steam WebRTC Video - Windows setup" -ForegroundColor White
  $steamPath = Get-SteamPath
  Write-Info "Steam path: $steamPath"

  $steamExe = Join-Path $steamPath "steam.exe"
  if (-not (Test-Path $steamExe)) { $steamExe = Join-Path $steamPath "Steam.exe" }
  if (-not (Test-Path $steamExe)) { throw "steam.exe not found in $steamPath" }

  New-OrUpdate-SteamShortcut -steamExe $steamExe
  Copy-PluginStar -steamPath $steamPath

  Write-Ok "Done. Fully restart Steam and use the 'Steam (WebRTC Video)' desktop shortcut."
  Write-Info "If camera/screen still fails, also ensure Windows privacy settings allow desktop apps to access Camera/Microphone/Screen recording."
}
catch {
  Write-Host "[error] $($_.Exception.Message)" -ForegroundColor Red
  exit 1
}

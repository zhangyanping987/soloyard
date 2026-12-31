# One-line installer for soloyard (Windows 10/11 PowerShell, zero Admin required).
# Automatically checks/installs suitable Node.js LTS (>= 18.15), Git (>= 2.37),
# with optional tools and optional AI self-checks. Run a saved script with
# .\install.ps1 -WithTools -WithSelfCheck (or -Full). For piped input set
# AGENT_FLEET_WITH_TOOLS / AGENT_FLEET_WITH_SELF_CHECK / AGENT_FLEET_FULL to 1 first.
#
# Usage:
#   irm https://raw.githubusercontent.com/zhangyanping987/soloyard/main/scripts/install.ps1 | iex
param(
  [string]$Mode = "worker",
  [string]$RelayUrl = "",
  [string]$Token = "",
  [switch]$WithTools,
  [switch]$WithSelfCheck,
  [switch]$Full,
  [switch]$SkipAgentSetup,
  [switch]$NoOpen
)

if ($Full -or $env:AGENT_FLEET_FULL -eq "1") {
  $WithTools = $true
  $WithSelfCheck = $true
}
if ($env:AGENT_FLEET_WITH_TOOLS -eq "1") { $WithTools = $true }
if ($env:AGENT_FLEET_WITH_SELF_CHECK -eq "1") { $WithSelfCheck = $true }
if ($SkipAgentSetup) { $env:AGENT_FLEET_SKIP_AGENT_SETUP = "1" }
if ($NoOpen) { $env:AGENT_FLEET_NO_OPEN = "1" }

$ErrorActionPreference = "Stop"

$RepoSlug = if ($env:AGENT_FLEET_SLUG) { $env:AGENT_FLEET_SLUG } else { "zhangyanping987/soloyard" }
$RepoUrl = if ($env:AGENT_FLEET_REPO) { $env:AGENT_FLEET_REPO } else { "https://github.com/$RepoSlug.git" }
$InstallDir = if ($env:AGENT_FLEET_HOME) { $env:AGENT_FLEET_HOME } else { Join-Path $env:USERPROFILE ".agent-fleet" }
$BinDir = if ($env:AGENT_FLEET_BIN_DIR) { $env:AGENT_FLEET_BIN_DIR } else { Join-Path $env:USERPROFILE ".local\bin" }
$NodeDir = Join-Path $env:USERPROFILE ".local\node"
$NodeLtsVer = if ($env:AGENT_FLEET_NODE_VERSION) { $env:AGENT_FLEET_NODE_VERSION } else { "22.14.0" }

function Refresh-Path {
  $u = [Environment]::GetEnvironmentVariable("Path", "User")
  $m = [Environment]::GetEnvironmentVariable("Path", "Machine")
  $env:Path = "$u;$m;$env:Path"
}

function Add-UserPath([string]$Dir) {
  if (-not $Dir -or -not (Test-Path $Dir)) { return }
  $UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
  if (-not $UserPath) { $UserPath = "" }
  $parts = $UserPath.Split(";") | Where-Object { $_ -ne "" }
  if ($parts -notcontains $Dir) {
    [Environment]::SetEnvironmentVariable("Path", ($UserPath.TrimEnd(";") + ";" + $Dir).TrimStart(";"), "User")
    $env:Path = "$Dir;$env:Path"
    Write-Host "    Added $Dir to user PATH."
  }
}

function Test-NodeOk([string]$Exe) {
  if (-not $Exe -or -not (Test-Path $Exe)) { return $false }
  try {
    & $Exe -e "const [maj,min]=process.versions.node.split('.').map(Number);process.exit((maj>18||(maj===18&&min>=15))?0:1);" 2>$null
    return ($LASTEXITCODE -eq 0)
  } catch { return $false }
}

function Find-ExistingNode {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd -and (Test-NodeOk $cmd.Source)) { return $cmd.Source }
  $candidates = @(
    (Join-Path $NodeDir "node.exe"),
    "C:\Program Files\nodejs\node.exe",
    "$env:LOCALAPPDATA\Programs\nodejs\node.exe",
    "$env:APPDATA\nvm\current\node.exe",
    "$env:USERPROFILE\scoop\shims\node.exe"
  )
  foreach ($c in $candidates) {
    if (Test-NodeOk $c) { return $c }
  }
  return $null
}

# Checksums of the default version, from https://nodejs.org/dist/v22.14.0/SHASUMS256.txt.
# Kept here so that a mirror can only ever deliver the official file.
$NodeSha256 = @{
  "node-v22.14.0-win-x64.zip"   = "55b639295920b219bb2acbcfa00f90393a2789095b7323f79475c9f34795f217"
  "node-v22.14.0-win-arm64.zip" = "2d71f5f9b2fffa33baa108c07d74b0d24e0c3dd8f441d567772ae0e3dd4b1a22"
}

# Not Get-FileHash: Windows PowerShell cannot find it when it was started from PowerShell 7.
function Get-Sha256([string]$File) {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  $stream = [System.IO.File]::OpenRead($File)
  try { return ([BitConverter]::ToString($sha.ComputeHash($stream)) -replace "-", "").ToLower() }
  finally { $stream.Dispose(); $sha.Dispose() }
}

function Get-NodeSha256([string]$Name) {
  if ($NodeSha256.ContainsKey($Name)) { return $NodeSha256[$Name] }
  $list = [string](Invoke-WebRequest -Uri "https://nodejs.org/dist/v$NodeLtsVer/SHASUMS256.txt" -UseBasicParsing -TimeoutSec 60).Content
  foreach ($line in $list.Split("`n")) {
    $p = $line.Trim() -split "\s+"
    if ($p.Count -eq 2 -and $p[1] -eq $Name) { return $p[0] }
  }
  throw "Could not get the official checksum of $Name. Please install Node.js LTS (>= 18.15) manually."
}

function Install-PortableNode {
  $arch = if ($env:PROCESSOR_ARCHITECTURE -eq "ARM64") { "arm64" } else { "x64" }
  $zipName = "node-v$NodeLtsVer-win-$arch.zip"
  $url1 = "https://nodejs.org/dist/v$NodeLtsVer/$zipName"
  $url2 = "https://npmmirror.com/mirrors/node/v$NodeLtsVer/$zipName"
  $tmpZip = Join-Path $env:TEMP "$PID-$zipName"
  # Next to where it ends up: the last step is then a rename, also when TEMP is on another drive.
  $tmpExt = "$NodeDir.new-$PID"

  try {

    Write-Host "==> Downloading portable Node.js v$NodeLtsVer (win-$arch, zero Admin)..."
    $want = Get-NodeSha256 $zipName
    $downloaded = $false
    foreach ($url in @($url1, $url2)) {
      try {
        Invoke-WebRequest -Uri $url -OutFile $tmpZip -UseBasicParsing -TimeoutSec 120
      } catch {
        Write-Host "    Download failed: $url"
        continue
      }
      if ((Get-Sha256 $tmpZip) -eq $want) { $downloaded = $true; break }
      Write-Host "    The file from $url does not match the official checksum, not using it."
    }
    if (-not $downloaded) {
      throw "Failed to download Node.js v$NodeLtsVer. Please install Node.js LTS (>= 18.15) manually."
    }

    # Unpacked and tried first; the old folder only makes way for one that runs.
    if (Test-Path $tmpExt) { Remove-Item -Recurse -Force $tmpExt }
    New-Item -ItemType Directory -Force -Path (Split-Path $NodeDir) | Out-Null
    # Not Expand-Archive: like Get-FileHash it can be missing when started from PowerShell 7.
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [System.IO.Compression.ZipFile]::ExtractToDirectory($tmpZip, $tmpExt)
    $inner = Get-ChildItem -Path $tmpExt -Directory | Select-Object -First 1
    if (-not $inner -or -not (Test-NodeOk (Join-Path $inner.FullName "node.exe"))) {
      throw "The downloaded Node.js does not run on this computer; nothing was changed."
    }
    $old = "$NodeDir.old-$(Get-Date -Format yyyyMMddHHmmss)"
    $hadOld = Test-Path $NodeDir
    if ($hadOld) {
      Move-Item -Path $NodeDir -Destination $old
      Write-Host "    The previous $NodeDir was kept as $old"
    }
    try {
      Move-Item -Path $inner.FullName -Destination $NodeDir
    } catch {
      Write-Host "    Could not put the new Node.js in place: $_"
      if ($hadOld -and -not (Test-Path $NodeDir)) { Move-Item -Path $old -Destination $NodeDir }
      throw
    }
  } finally {
    Remove-Item -Force $tmpZip -ErrorAction SilentlyContinue
    Remove-Item -Recurse -Force $tmpExt -ErrorAction SilentlyContinue
  }
  Add-UserPath $NodeDir
}

function Ensure-Node {
  $exe = Find-ExistingNode
  if ($exe) {
    Write-Host "    Found Node.js: $exe"
    return $exe
  }
  Write-Host "==> Node.js >= 18.15 not found, installing automatically..."
  if (Get-Command winget -ErrorAction SilentlyContinue) {
    try {
      winget install --id OpenJS.NodeJS.LTS -e --scope user --silent --accept-package-agreements --accept-source-agreements
      Refresh-Path
    } catch { }
    $exe = Find-ExistingNode
    if ($exe) { return $exe }
  }
  Install-PortableNode
  $exe = Find-ExistingNode
  if (-not $exe) { throw "Node.js installation failed (need >= 18.15)." }
  return $exe
}

function Find-ExistingGit {
  $cmd = Get-Command git -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  foreach ($c in @("C:\Program Files\Git\cmd\git.exe", "$env:LOCALAPPDATA\Programs\Git\cmd\git.exe")) {
    if (Test-Path $c) { return $c }
  }
  return $null
}

function Ensure-Git {
  $gitExe = Find-ExistingGit
  if ($gitExe) {
    Add-UserPath (Split-Path $gitExe)
    Write-Host "    Found Git: $gitExe"
    return $gitExe
  }
  Write-Host "==> Git not found, installing automatically..."
  if (Get-Command winget -ErrorAction SilentlyContinue) {
    try {
      winget install --id Git.Git -e --scope user --silent --accept-package-agreements --accept-source-agreements
      Refresh-Path
    } catch { }
    $gitExe = Find-ExistingGit
    if (-not $gitExe) {
      try {
        winget install --id Git.Git -e --silent --accept-package-agreements --accept-source-agreements
        Refresh-Path
      } catch { }
      $gitExe = Find-ExistingGit
    }
  }
  if (-not $gitExe) {
    throw "Git is not installed and automatic installation failed. Please install Git for Windows >= 2.37 first."
  }
  Add-UserPath (Split-Path $gitExe)
  return $gitExe
}

function Format-CmdPath([string]$Target) {
  $norm = $Target.Replace('/', '\')
  $homePrefix = if ($env:USERPROFILE) { $env:USERPROFILE.Replace('/', '\').TrimEnd('\') } else { "" }
  if ($homePrefix -and ($norm.Equals($homePrefix, [System.StringComparison]::OrdinalIgnoreCase) -or $norm.StartsWith("$homePrefix\", [System.StringComparison]::OrdinalIgnoreCase))) {
    $rest = $norm.Substring($homePrefix.Length).Replace('%', '%%')
    return "%USERPROFILE%$rest"
  }
  return $norm.Replace('%', '%%')
}

function Write-CmdShim([string]$Path, [string]$NodePath, [string]$AppDir) {
  $nodeRef = Format-CmdPath $NodePath
  $entryRef = Format-CmdPath (Join-Path $AppDir "bin\agent-fleet.mjs")
  $cmdLine = "`"$nodeRef`" `"$entryRef`" %*"
  $header = if ($cmdLine -match '[^\x00-\x7F]') { "@echo off`r`nchcp 65001 >nul`r`n" } else { "@echo off`r`n" }
  [System.IO.File]::WriteAllText($Path, "$header$cmdLine`r`n", (New-Object System.Text.UTF8Encoding($false)))
}

Write-Host "==> Checking prerequisites (node >= 18.15, git >= 2.37)..."
$NodeExe = Ensure-Node
$null = Ensure-Git

Write-Host "==> Installing soloyard into $InstallDir..."
if (Test-Path (Join-Path $InstallDir ".git")) {
  git -C $InstallDir pull --ff-only --quiet
} elseif (Test-Path (Join-Path $InstallDir "bin\agent-fleet.mjs")) {
  Write-Host "    Existing installation found at $InstallDir, keeping files."
} else {
  if (Get-Command gh -ErrorAction SilentlyContinue) {
    gh repo clone $RepoSlug $InstallDir -- --depth 1
    if ($LASTEXITCODE -ne 0) { git clone --depth 1 $RepoUrl $InstallDir }
  } else {
    git clone --depth 1 $RepoUrl $InstallDir
  }
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path (Join-Path $InstallDir "bin\agent-fleet.mjs"))) {
    throw "Could not download soloyard. Check the network and run this again."
  }
}

New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
$ShimPath = Join-Path $BinDir "soloyard.cmd"
Write-CmdShim -Path $ShimPath -NodePath $NodeExe -AppDir $InstallDir
Add-UserPath $BinDir

if ($WithTools) {
  Write-Host "==> Installing optional basic tools (git-lfs, gh, ripgrep) into $BinDir, no Admin..."
  try { & $NodeExe (Join-Path $InstallDir "bin\agent-fleet.mjs") env install } catch { }
} else {
  Write-Host "==> Base install complete (skipping optional downloads). Install git-lfs / gh / ripgrep / plugins anytime via click in http://127.0.0.1:4310/guide"
}

function Create-DesktopShortcut {
  if ($env:AGENT_FLEET_NO_SHORTCUT -eq "1") { return }
  try {
    $desktop = [Environment]::GetFolderPath("Desktop")
    if ($desktop -and (Test-Path $desktop)) {
      $urlFile = Join-Path $desktop "Soloyard Console.url"
      "[InternetShortcut]`r`nURL=http://127.0.0.1:4310/`r`n" | Set-Content -Path $urlFile -Encoding ASCII
      Write-Host "    Created desktop shortcut: $urlFile"
    }
  } catch { }
}

function Open-UrlIfDesktop([string]$Url) {
  if ($env:AGENT_FLEET_NO_OPEN -eq "1" -or $env:SSH_CONNECTION) { return }
  try { Start-Process $Url | Out-Null } catch { }
}

if ($Mode -eq "join" -and $RelayUrl -and $Token) {
  & $NodeExe (Join-Path $InstallDir "bin\agent-fleet.mjs") join $RelayUrl $Token
  try {
    & $NodeExe (Join-Path $InstallDir "bin\agent-fleet.mjs") install
    if ($LASTEXITCODE -eq 0) {
      Create-DesktopShortcut
      Write-Host "    Setup Wizard (first-time): http://127.0.0.1:4310/guide"
      Write-Host "    Control UI: http://127.0.0.1:4310 (you can close this terminal safely)"
      Open-UrlIfDesktop "http://127.0.0.1:4310/guide"
    }
  } catch {
    Write-Host "    Run: soloyard up   # Setup Wizard: http://127.0.0.1:4310/guide"
  }
} else {
  Write-Host "==> Installed successfully! Enabling background auto-start..."
  try {
    & $NodeExe (Join-Path $InstallDir "bin\agent-fleet.mjs") install
    if ($LASTEXITCODE -eq 0) {
      Create-DesktopShortcut
      Write-Host "    Setup Wizard (first-time): http://127.0.0.1:4310/guide"
      Write-Host "    Control UI: http://127.0.0.1:4310 (you can close this terminal safely)"
      Open-UrlIfDesktop "http://127.0.0.1:4310/guide"
    } else {
      throw "install exited with code $LASTEXITCODE"
    }
  } catch {
    Write-Host "    NOTE: Auto-start could not be enabled automatically."
    Write-Host "    Run: soloyard up   # Setup Wizard: http://127.0.0.1:4310/guide"
  }
}

if ($env:AGENT_FLEET_SKIP_AGENT_SETUP -ne "1") {
  try {
    & $NodeExe (Join-Path $InstallDir "bin\agent-fleet.mjs") setup-agent --quiet
  } catch { }
}

# Optional initial self-check (off by default for lean base install; opt in with -WithSelfCheck or -Full).
if ($WithSelfCheck -and $env:AGENT_FLEET_SKIP_SELF_CHECK -ne "1") {
  try {
    & $NodeExe (Join-Path $InstallDir "bin\agent-fleet.mjs") self-check --if-new
  } catch { }
}

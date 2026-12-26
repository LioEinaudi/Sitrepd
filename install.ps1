<#
.SYNOPSIS
Install Sitrepd on Windows with required SHA256SUMS.txt verification.

.PARAMETER Version
Install a pinned release tag such as v0.7.0. Defaults to latest when omitted.

.PARAMETER VerifyAttestation
Verify GitHub build provenance with gh before extraction on attested releases. Fails before extraction if gh is unavailable or verification fails.

.PARAMETER NoModifyPath
Skip adding the install directory to the user PATH.

.EXAMPLE
.\install.ps1 -Version v0.7.0

.EXAMPLE
.\install.ps1 -Version $Tag -VerifyAttestation

.EXAMPLE
.\install.ps1 -Version v0.7.0 -NoModifyPath
#>
[CmdletBinding()]
param(
  [string]$Version = $env:SITREPD_VERSION,
  [string]$InstallDir = $env:SITREPD_INSTALL_DIR,
  [string]$BaseUrl = $env:SITREPD_BASE_URL,
  [switch]$NoModifyPath,
  [switch]$VerifyAttestation
)

$ErrorActionPreference = 'Stop'

try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {}

$Repo = 'LioEinaudi/Sitrepd'
$Target = 'x86_64-pc-windows-msvc'

if ($VerifyAttestation) {
  $gh = Get-Command gh -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $gh) {
    throw 'GitHub CLI (gh) is required for -VerifyAttestation.'
  }
}

if (-not $NoModifyPath -and $env:SITREPD_NO_MODIFY_PATH -eq '1') {
  $NoModifyPath = $true
}

if ([string]::IsNullOrWhiteSpace($InstallDir)) {
  $localAppData = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $HOME 'AppData\Local' }
  $InstallDir = Join-Path $localAppData 'sitrepd\bin'
}

$arch = $env:PROCESSOR_ARCHITECTURE
if ($arch -and $arch -notin @('AMD64', 'ARM64')) {
  throw "Unsupported Windows architecture '$arch'. Build from source: https://github.com/$Repo#build-from-source"
}

if ([string]::IsNullOrWhiteSpace($Version)) {
  if (-not [string]::IsNullOrWhiteSpace($BaseUrl)) {
    throw 'SITREPD_VERSION (or -Version) must be set when using SITREPD_BASE_URL.'
  }
  $req = [System.Net.HttpWebRequest]::Create("https://github.com/$Repo/releases/latest")
  $req.Method = 'HEAD'
  $req.AllowAutoRedirect = $false
  $req.UserAgent = 'sitrepd-installer'
  $resp = $req.GetResponse()
  try {
    $location = $resp.Headers['Location']
  } finally {
    $resp.Close()
  }
  if (-not $location -or $location -notmatch '/releases/tag/([^/?#]+)') {
    throw "Could not resolve latest release tag from '$location'."
  }
  $Version = $Matches[1]
}

if ($Version -cnotmatch '^v[0-9A-Za-z._+-]+$') {
  throw "Invalid release tag '$Version'."
}

if ([string]::IsNullOrWhiteSpace($BaseUrl)) {
  $BaseUrl = "https://github.com/$Repo/releases/download/$Version"
} else {
  $BaseUrl = $BaseUrl.TrimEnd('/')
}

$prefix = "sitrepd-$Version-$Target"
$archive = "$prefix.zip"
$tempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("sitrepd-install-" + [System.Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tempDir -Force | Out-Null

try {
  $archivePath = Join-Path $tempDir $archive
  $sumsPath = Join-Path $tempDir 'SHA256SUMS.txt'
  $extractDir = Join-Path $tempDir 'extract'

  Write-Host "Downloading $archive ($Version)..."
  $prevProgress = $ProgressPreference
  $ProgressPreference = 'SilentlyContinue'
  try {
    Invoke-WebRequest -Uri "$BaseUrl/$archive" -OutFile $archivePath -UseBasicParsing
    Invoke-WebRequest -Uri "$BaseUrl/SHA256SUMS.txt" -OutFile $sumsPath -UseBasicParsing
  } finally {
    $ProgressPreference = $prevProgress
  }

  $expectedSha = $null
  foreach ($line in Get-Content -LiteralPath $sumsPath) {
    if ($line -match '^\s*([0-9a-fA-F]{64})\s+\*?(.+?)\s*$') {
      if ($Matches[2] -eq $archive) {
        $expectedSha = $Matches[1].ToLowerInvariant()
        break
      }
    }
  }
  if (-not $expectedSha) {
    throw "SHA-256 entry for '$archive' not found in SHA256SUMS.txt."
  }

  $sha = [System.Security.Cryptography.SHA256]::Create()
  $stream = [System.IO.File]::OpenRead($archivePath)
  try {
    $actualSha = ([System.BitConverter]::ToString($sha.ComputeHash($stream)) -replace '-', '').ToLowerInvariant()
  } finally {
    $stream.Dispose()
    $sha.Dispose()
  }
  if ($actualSha -ne $expectedSha) {
    throw "SHA-256 checksum mismatch for '$archive' (expected $expectedSha, got $actualSha)."
  }

  if ($VerifyAttestation) {
    & $gh.Source attestation verify $archivePath --repo $Repo
    if ($LASTEXITCODE -ne 0) {
      throw "Attestation verification failed for '$archive'."
    }
  }

  Add-Type -AssemblyName System.IO.Compression.FileSystem
  [System.IO.Compression.ZipFile]::ExtractToDirectory($archivePath, $extractDir)
  $extracted = Join-Path $extractDir "$prefix\sitrepd.exe"
  if (-not (Test-Path -LiteralPath $extracted -PathType Leaf)) {
    throw 'Extracted sitrepd.exe was not found in archive.'
  }

  & $extracted --help | Out-Null
  if ($LASTEXITCODE -ne 0) {
    throw 'Extracted sitrepd.exe failed self-check (--help).'
  }

  New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
  $dest = Join-Path $InstallDir 'sitrepd.exe'
  try {
    Copy-Item -LiteralPath $extracted -Destination $dest -Force
  } catch {
    throw "Could not replace '$dest'. If a Sitrepd daemon is running, stop it with 'sitrepd down' first, then re-run this installer. ($($_.Exception.Message))"
  }

  Write-Host "Installed Sitrepd $Version to $dest (SHA-256 verified)."

  if (-not $NoModifyPath) {
    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    $entries = @()
    if ($userPath) {
      $entries = $userPath.Split(';') | Where-Object { $_ -ne '' }
    }
    $normalized = $InstallDir.TrimEnd('\')
    $present = $entries | Where-Object { $_.TrimEnd('\') -ieq $normalized }
    if (-not $present) {
      $nextPath = if ($entries.Count -gt 0) { ($entries + $InstallDir) -join ';' } else { $InstallDir }
      [Environment]::SetEnvironmentVariable('Path', $nextPath, 'User')
      Write-Host "Added $InstallDir to your User PATH."
    }
    $sessionEntries = ($env:Path -split ';') | Where-Object { $_ -ne '' }
    if (-not ($sessionEntries | Where-Object { $_.TrimEnd('\') -ieq $normalized })) {
      $env:Path = "$InstallDir;$env:Path"
    }
  }

  Write-Host "Try the interactive demo: sitrepd serve --temp --demo --seed --lang en"
} finally {
  Remove-Item -LiteralPath $tempDir -Recurse -Force -ErrorAction SilentlyContinue
}

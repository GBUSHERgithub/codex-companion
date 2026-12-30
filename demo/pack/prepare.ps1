# First use on a fresh Windows x64 build machine. Build machines need PowerShell 7
# and Node. The installer and the portable app include their own runtime.
$ErrorActionPreference='Stop'
Push-Location -LiteralPath $PSScriptRoot
try {
  if (!(Test-Path -LiteralPath './node_modules')) {
    npm ci --cache "$PSScriptRoot/npm-cache" --ignore-scripts --no-fund --no-audit
    if ($LASTEXITCODE) {throw 'Build dependency installation failed'}
  }
  $dist=Join-Path $PSScriptRoot 'downloads'
  New-Item -Path $dist -ItemType Directory -Force|Out-Null
  function Get-VerifiedCompanionTool([string]$Url,[string]$Digest) {
    $name=Split-Path -Leaf $Url
    $file=Join-Path $dist $name
    if (!(Test-Path -LiteralPath $file)) {
      $temp="$file.$([Guid]::NewGuid().ToString('N')).partial"
      curl.exe --proto '=https' --proto-redir '=https' --max-time 480 --retry 2 -fLsS $Url -o $temp
      if ($LASTEXITCODE -or (Get-FileHash -LiteralPath $temp).Hash -ne $Digest){ throw "Unverified download $name" }
      [IO.File]::Move($temp,$file)
    }
    if ((Get-FileHash -LiteralPath $file).Hash -ne $Digest) {throw "Unexpected hash for $name"}
    Write-Output "Verified $name"
  }
  # Independent references are electron@45.0.0 checksums.json and
  # app-builder-lib@26.15.3 nsisChecksums, toolset 1.2.1.
  Get-VerifiedCompanionTool 'https://github.com/electron/electron/releases/download/v45.0.0/electron-v45.0.0-win32-x64.zip' 'ae53887a23bb640369c93dbd38c408a2af5c0deb86f2fa76c6c244cb444b7f47'
  Get-VerifiedCompanionTool 'https://github.com/electron-userland/electron-builder-binaries/releases/download/nsis%401.2.1/nsis-bundle-3.12.tar.gz' '56997fdefe25e7928a1a68b4583d08b240b66cf660234053b20131a74cc082f4'
  if (!(Test-Path -LiteralPath "$PSScriptRoot/nsis")) {
    New-Item -Path "$PSScriptRoot/nsis" -ItemType Directory|Out-Null
    tar.exe -xzf "$dist/nsis-bundle-3.12.tar.gz" -C "$PSScriptRoot/nsis"
    if ($LASTEXITCODE) {throw 'NSIS extraction failed'}
  }
} finally {Pop-Location}

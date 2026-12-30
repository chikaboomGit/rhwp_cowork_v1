# Windows version of scripts/build-exe.sh: builds packages\desktop\release\rhwp-cowork-<version>.exe
# natively on Windows 10/11, without Docker (Windows PowerShell 5.1 or PowerShell 7).
#
#   powershell -ExecutionPolicy Bypass -File scripts\build-exe.ps1 -Wasm         # release build (hours the first time)
#   powershell -ExecutionPolicy Bypass -File scripts\build-exe.ps1 -Wasm -DevWasm # quicker WASM, for testing
#   powershell -ExecutionPolicy Bypass -File scripts\build-exe.ps1 -Dev          # reuse pkg, version <next>-dev
#   powershell -ExecutionPolicy Bypass -File scripts\build-exe.ps1               # release with the kept release WASM
# A WASM build is kept in .cache\wasm per rhwp commit and patch set (scripts\wasm-cache.mjs): -Wasm takes it from
# there instead of building again, and a release build (no -Dev) stops unless pkg is the release WASM of this rhwp
# and patch set. To build again although a build is kept, delete its folder under .cache\wasm.
#   ... -RelayDefault host[:port] -ManifestUrl https://host/path/   override this build's organisation
#       defaults ('' = none); the defaults live in site-defaults.json (scripts\site-defaults.mjs)
#
# Steps: (optional) rhwp WASM -> editor bundle -> desktop bundle (+ trust server default) -> hash list
# of the served files -> electron-builder (portable, x64; our launcher packages\desktop\nsis\portable.nsi
# swapped in for electron-builder's template during the build) -> trust server file release\<version>.json
# (with the exe hash), the relay launcher rhwp-cowork-relay.bat (docs/relay-server.md) -> one exe per
# build (user decision 2026-12-23): electron-builder's rhwp-cowork.exe becomes rhwp-cowork-<version>.exe and
# older exes in release\ are deleted (the .bat starts the newest rhwp*.exe next to it).
# Needs: Node 24+, vendor\rhwp (scripts\fetch-rhwp.ps1); for -Wasm also rustup (the toolchain
# pinned in vendor\rhwp\rust-toolchain.toml is installed on first use) and wasm-pack 0.15.0
# (cargo install wasm-pack@0.15.0 --locked). The first run downloads npm packages, crates and
# Electron, so it needs network access; the exe it produces runs offline.
#
# This file is ASCII only on purpose: Windows PowerShell 5.1 reads BOM-less scripts in the
# system code page.
[CmdletBinding()]
param(
    # Build the rhwp WASM package first (otherwise vendor\rhwp\pkg is reused when present).
    [switch]$Wasm,
    # With -Wasm: skip upstream's link-time optimisation (minutes instead of hours). Not for releases.
    # Implies -Dev.
    [switch]$DevWasm,
    # Test build: the exe reports version "<next>-dev-build<YYYYMMDDHHMMSS>" (scripts\dev-version.mjs). Use it whenever
    # vendor\rhwp\pkg comes from a -DevWasm build.
    [switch]$Dev,
    # Trust server for manifests (docs/relay-server.md); '' builds without one.
    [AllowEmptyString()]
    [string]$ManifestUrl,
    # Relay offered in the share panel (host[:port]); '' builds without one.
    [AllowEmptyString()]
    [string]$RelayDefault
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$root = Split-Path -Parent $PSScriptRoot
$rhwp = Join-Path $root 'vendor\rhwp'
$pkg = Join-Path $rhwp 'pkg'
$desktop = Join-Path $root 'packages\desktop'

function Assert-Command([string]$Name, [string]$Hint) {
    if (-not (Get-Command $Name -ErrorAction SilentlyContinue)) {
        throw "$Name was not found. $Hint"
    }
}

function Invoke-Checked([string]$What, [scriptblock]$Block) {
    Write-Host "==> $What"
    & $Block
    if ($LASTEXITCODE -ne 0) { throw "$What failed with exit code $LASTEXITCODE" }
}

# ---------------------------------------------------------------- checks
Assert-Command 'node' 'Install Node.js 24 or later and open a new PowerShell window.'
# no double quotes in native arguments: Windows PowerShell 5.1 strips them
$nodeMajor = [int]((& node -p 'parseInt(process.versions.node, 10)').Trim())
if ($nodeMajor -lt 24) { throw "Node.js 24 or later is required (found $(& node --version))." }
Assert-Command 'npm' 'npm comes with Node.js.'
if (-not (Test-Path -LiteralPath (Join-Path $rhwp 'rhwp-studio\package.json'))) {
    throw 'vendor\rhwp is missing: run scripts\fetch-rhwp.ps1 first.'
}

# ---------------------------------------------------------------- rhwp WASM
$wasmCache = Join-Path $root 'scripts\wasm-cache.mjs'
$wasmProfile = if ($DevWasm) { 'quick' } else { 'release' }
$wasmBuild = $false
if ($Wasm -or -not (Test-Path -LiteralPath (Join-Path $pkg 'rhwp_bg.wasm'))) {
    # exit code 3: no build of this rhwp and patch set is kept
    & node $wasmCache restore $wasmProfile
    if ($LASTEXITCODE -eq 3) { $wasmBuild = $true } elseif ($LASTEXITCODE -ne 0) { throw 'scripts\wasm-cache.mjs failed' }
} else {
    Write-Host '==> reusing vendor\rhwp\pkg (pass -Wasm to rebuild it)'
}
if ($wasmBuild) {
    Assert-Command 'cargo' 'Install Rust with rustup (https://rustup.rs) and open a new PowerShell window.'
    Assert-Command 'wasm-pack' 'Install it with: cargo install wasm-pack@0.15.0 --locked'
    $saved = @{}
    if ($DevWasm) {
        foreach ($name in 'CARGO_PROFILE_RELEASE_LTO', 'CARGO_PROFILE_RELEASE_CODEGEN_UNITS') {
            $saved[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
        }
        $env:CARGO_PROFILE_RELEASE_LTO = 'off'
        $env:CARGO_PROFILE_RELEASE_CODEGEN_UNITS = '8'
        Write-Host 'WASM: development profile (no LTO). Do not ship this build.'
    } else {
        Write-Host 'WASM: upstream release profile. This takes a long time (hours on a typical PC).'
    }
    Push-Location $rhwp
    try {
        # a wasm-pack run that was interrupted leaves *-opt.wasm behind; it must not become an input
        Get-ChildItem -LiteralPath $pkg -Filter '*-opt.wasm' -ErrorAction SilentlyContinue | Remove-Item -Force
        Invoke-Checked 'rhwp WASM (wasm-pack)' { & (Join-Path $rhwp 'scripts\wasm-pack-locked.ps1') --target web --out-dir pkg }
    } finally {
        Pop-Location
        foreach ($name in $saved.Keys) {
            [Environment]::SetEnvironmentVariable($name, $saved[$name], 'Process')
        }
    }
    Invoke-Checked 'keep the WASM (.cache\wasm)' { & node $wasmCache save $wasmProfile }
}

# ---------------------------------------------------------------- npm packages
# @noble/ciphers: the editor's WebSocket encryption (added in a later version than older checkouts)
if (-not (Test-Path -LiteralPath (Join-Path $root 'node_modules\electron-builder\cli.js')) -or
    -not (Test-Path -LiteralPath (Join-Path $root 'node_modules\@noble\ciphers\package.json'))) {
    Push-Location $root
    try {
        Invoke-Checked 'npm ci (workspace: esbuild, electron-builder, @noble)' { & npm ci --no-audit --no-fund }
    } finally {
        Pop-Location
    }
}

# ---------------------------------------------------------------- bundles and exe
$builderArgs = @()
if ($PSBoundParameters.ContainsKey('ManifestUrl')) { $env:RHWP_MANIFEST_URL = $ManifestUrl }
if ($PSBoundParameters.ContainsKey('RelayDefault')) { $env:RHWP_RELAY_DEFAULT = $RelayDefault }
if ($Dev -or $DevWasm) {
    $version = (& node (Join-Path $root 'scripts\dev-version.mjs')).Trim()
    if ($LASTEXITCODE -ne 0) { throw 'scripts\dev-version.mjs failed' }
    $builderArgs = @("-c.extraMetadata.version=$version")
    Write-Host "==> development build: version $version"
} else {
    $version = (& node (Join-Path $root 'scripts\dev-version.mjs') --release).Trim()
    if ($LASTEXITCODE -ne 0) { throw 'scripts\dev-version.mjs failed' }
}
if ($Dev -or $DevWasm) {
    Invoke-Checked 'WASM in vendor\rhwp\pkg' { & node $wasmCache status }
} else {
    # a release exe carries upstream's release WASM of this rhwp and patch set only
    & node $wasmCache restore release
    if ($LASTEXITCODE -eq 3) { throw 'a release exe needs the release WASM: run with -Wasm (hours the first time), or build a test exe with -Dev' }
    if ($LASTEXITCODE -ne 0) { throw 'scripts\wasm-cache.mjs failed' }
}
# only with updateKeys in site-defaults.json: a release that cannot be signed stops here, not after the build
Invoke-Checked 'update signature' { & node (Join-Path $root 'scripts\update-key.mjs') check --app $version }
Invoke-Checked 'editor bundle' { & node (Join-Path $root 'scripts\build-client.mjs') }
Invoke-Checked 'desktop bundle' { & node (Join-Path $root 'scripts\build-desktop.mjs') }
Invoke-Checked 'hash list (manifest)' { & node (Join-Path $root 'scripts\build-manifest.mjs') --app $version }

# our launcher (keeps the app and checks it before every start) replaces electron-builder's template for
# this build only; the original is put back afterwards, also after a build that was interrupted before
$template = Join-Path $root 'node_modules\app-builder-lib\templates\nsis\portable.nsi'
$templateKept = "$template.orig"
if (Test-Path -LiteralPath $templateKept) { Move-Item -LiteralPath $templateKept -Destination $template -Force }
Copy-Item -LiteralPath $template -Destination $templateKept
Copy-Item -LiteralPath (Join-Path $desktop 'nsis\portable.nsi') -Destination $template -Force
# 7z level 5 instead of 9: half the time for +1.2 % size (2026-12-19, 380 MB app: 57 s / 140.9 MB against 110 s / 139.2 MB)
$env:ELECTRON_BUILDER_COMPRESSION_LEVEL = '5'
Push-Location $desktop
try {
    Invoke-Checked 'electron-builder (portable exe)' {
        & node (Join-Path $root 'node_modules\electron-builder\cli.js') --win portable --x64 --config electron-builder.yml --publish never @builderArgs
    }
} finally {
    Pop-Location
    Move-Item -LiteralPath $templateKept -Destination $template -Force
}

$release = Join-Path $desktop 'release'
$built = Join-Path $release 'rhwp-cowork.exe'
if (-not (Test-Path -LiteralPath $built)) { throw "the build finished but $built is missing" }
$size = [math]::Round((Get-Item -LiteralPath $built).Length / 1MB)
Copy-Item -LiteralPath (Join-Path $desktop 'relay\rhwp-cowork-relay.bat') -Destination $release -Force
Copy-Item -LiteralPath (Join-Path $desktop 'relay\run_config.ini.example') -Destination $release -Force
Invoke-Checked 'trust server file' { & node (Join-Path $root 'scripts\build-manifest.mjs') --app $version --exe $built }
Invoke-Checked 'site defaults' { & node (Join-Path $root 'scripts\site-defaults.mjs') }
# one exe per build, named after its version (user decision 2026-12-23); the hash in <version>.json is of these bytes
$exeName = "rhwp-cowork-$version.exe"
$exe = Join-Path $release $exeName
Move-Item -LiteralPath $built -Destination $exe -Force
foreach ($old in @(Get-ChildItem -LiteralPath $release -File | Where-Object { $_.Name -like 'rhwp*' -and $_.Extension -eq '.exe' -and $_.Name -ne $exeName })) {
    try {
        Remove-Item -LiteralPath $old.FullName -Force
        Write-Host "removed older exe: $($old.Name)"
    } catch {
        Write-Warning "could not remove $($old.Name) (still running?): $($_.Exception.Message)"
    }
}
Write-Host "done: $exe ($size MB)"
Write-Host "give packages\desktop\release\$version.json to the administrator to take in and upload to the trust server"

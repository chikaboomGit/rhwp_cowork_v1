# Windows version of scripts/build-exe.sh: builds packages\desktop\release\rhwp-cowork.exe
# natively on Windows 10/11, without Docker (Windows PowerShell 5.1 or PowerShell 7).
#
#   powershell -ExecutionPolicy Bypass -File scripts\build-exe.ps1 -Wasm         # release build (hours)
#   powershell -ExecutionPolicy Bypass -File scripts\build-exe.ps1 -Wasm -DevWasm # quicker WASM, for testing
#   powershell -ExecutionPolicy Bypass -File scripts\build-exe.ps1               # reuse vendor\rhwp\pkg
#
# Steps: (optional) rhwp WASM -> editor bundle -> desktop bundle -> electron-builder (portable, x64).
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
    [switch]$DevWasm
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
if ($Wasm -or -not (Test-Path -LiteralPath (Join-Path $pkg 'rhwp_bg.wasm'))) {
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
} else {
    Write-Host '==> reusing vendor\rhwp\pkg (pass -Wasm to rebuild it)'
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
Invoke-Checked 'editor bundle' { & node (Join-Path $root 'scripts\build-client.mjs') }
Invoke-Checked 'desktop bundle' { & node (Join-Path $root 'scripts\build-desktop.mjs') }

Push-Location $desktop
try {
    Invoke-Checked 'electron-builder (portable exe)' {
        & node (Join-Path $root 'node_modules\electron-builder\cli.js') --win portable --x64 --config electron-builder.yml --publish never
    }
} finally {
    Pop-Location
}

$exe = Join-Path $desktop 'release\rhwp-cowork.exe'
if (-not (Test-Path -LiteralPath $exe)) { throw "the build finished but $exe is missing" }
$size = [math]::Round((Get-Item -LiteralPath $exe).Length / 1MB)
Write-Host "done: $exe ($size MB)"

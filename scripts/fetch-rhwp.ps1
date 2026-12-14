# Windows version of scripts/fetch-rhwp.sh (Windows PowerShell 5.1 or PowerShell 7).
# Checks out the pinned upstream rhwp (vendor/rhwp.lock) into vendor/rhwp without the
# multi-GB history and sample corpus (blob-less partial clone + sparse checkout).
#
#   powershell -ExecutionPolicy Bypass -File scripts\fetch-rhwp.ps1           # build set
#   powershell -ExecutionPolicy Bypass -File scripts\fetch-rhwp.ps1 -Studio   # web editor sources only
#
# Needs Git for Windows. This file is ASCII only on purpose: Windows PowerShell 5.1 reads
# BOM-less scripts in the system code page.
[CmdletBinding()]
param(
    [switch]$Studio
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$root = Split-Path -Parent $PSScriptRoot
$lock = Join-Path $root 'vendor\rhwp.lock'
$dest = Join-Path $root 'vendor\rhwp'

function Get-LockValue([string]$Key) {
    $line = Get-Content -LiteralPath $lock | Where-Object { $_ -match "^$Key=" } | Select-Object -First 1
    if (-not $line) { throw "vendor/rhwp.lock has no '$Key=' line" }
    return $line.Substring($Key.Length + 1).Trim()
}

# Arguments go in one array so that git options such as -C / -c are never taken for
# PowerShell parameters.
function Invoke-Git([string[]]$GitArgs) {
    & git @GitArgs
    if ($LASTEXITCODE -ne 0) { throw "git $($GitArgs -join ' ') failed with exit code $LASTEXITCODE" }
}

if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
    throw 'git was not found. Install Git for Windows and open a new PowerShell window.'
}

$url = Get-LockValue 'url'
$tag = Get-LockValue 'tag'
$commit = Get-LockValue 'commit'

if (-not (Test-Path -LiteralPath (Join-Path $dest '.git'))) {
    # core.symlinks: rhwp-studio/public/fonts is a symlink. Without Developer Mode Git writes it
    # as a small text file instead; scripts/build-client.mjs copies the fonts in that case.
    # core.longpaths: some upstream paths are deep.
    Invoke-Git @('-c', 'core.symlinks=true', '-c', 'core.longpaths=true', 'clone', '--filter=blob:none', '--no-checkout', '--depth', '1', '--branch', $tag, $url, $dest)
    Invoke-Git @('-C', $dest, 'config', 'core.longpaths', 'true')
    Invoke-Git @('-C', $dest, 'config', 'core.symlinks', 'true')
}

if ($Studio) {
    # assets/fonts: rhwp-studio/public/fonts points to it (offline fonts)
    Invoke-Git @('-C', $dest, 'sparse-checkout', 'set', '--cone', 'rhwp-studio', 'src', 'npm/editor', 'npm/hwpctrl-ocx', 'rhwp-shared', 'vendor/npm', 'assets/fonts', 'assets/font-rules')
} else {
    # Heavy folders not needed to build the WASM package and rhwp-studio (same list as fetch-rhwp.sh).
    Invoke-Git @('-C', $dest, 'sparse-checkout', 'set', '--no-cone', '/*',
        '!/samples/', '!/pdf/', '!/gym/', '!/fuzz/', '!/saved/*.hwpx',
        '!/rhwp-chrome/', '!/rhwp-firefox/', '!/rhwp-safari/', '!/rhwp-ios/', '!/rhwp-vscode/',
        '!/rhwp-desk/', '!/apps/', '!/mydocs/', '/mydocs/manual/', '/mydocs/tech/agent_roadmap/')
}

Invoke-Git @('-C', $dest, 'checkout', '-q', $commit)
$actual = (& git -C $dest rev-parse HEAD).Trim()
if ($actual -ne $commit) {
    throw "vendor/rhwp is at $actual, expected $commit"
}
# Minimal rhwp-cowork patches (patches\*.patch, see CLAUDE.md), applied once.
$patchDir = Join-Path $root 'patches'
if (Test-Path -LiteralPath $patchDir) {
    foreach ($patch in (Get-ChildItem -LiteralPath $patchDir -Filter '*.patch' | Sort-Object Name)) {
        # Windows PowerShell 5.1 turns native stderr into a terminating error under 'Stop'.
        $ErrorActionPreference = 'Continue'
        & git -C $dest apply --reverse --check $patch.FullName 2>$null
        $applied = ($LASTEXITCODE -eq 0)
        $ErrorActionPreference = 'Stop'
        if ($applied) {
            Write-Host "patch already applied: $($patch.Name)"
        } else {
            Invoke-Git @('-C', $dest, 'apply', $patch.FullName)
            Write-Host "patch applied: $($patch.Name)"
        }
    }
}
$mode = 'build'
if ($Studio) { $mode = 'studio' }
Write-Host "vendor/rhwp at $tag ($commit), mode $mode"

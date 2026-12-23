# build-installer.ps1 - Build Lumina Chat and package the Windows NSIS installer.
# Output: release\build\LuminaChat-1.0.0-x64-Setup.exe
#
# Notes:
# - Needs Node 22.x and pnpm 10.33.0 on PATH (package.json engines / packageManager).
# - Turns off Node's built-in TypeScript loading for the build: with it on, Node 22.18+
#   loads electron.vite.config.ts itself and electron-vite reports
#   "config must export or return an object".
# - electron-builder unpacks winCodeSign, which contains symlinks: needs Windows
#   Developer Mode (Settings > System > For developers) or an admin shell.
# - --config.npmRebuild=false avoids the MSVC rebuild step (per verified build sequence).

$ErrorActionPreference = 'Stop'

# Bake Run History, the tool admission gate, budgets and recovery into the build.
$env:VITE_RUN_HISTORY = '1'
$env:LUMINA_MAIN_BASIC_CHAT='1'

$RepoRoot  = 'H:\Lumina Chat'
$SetupPath = Join-Path $RepoRoot 'release\build\LuminaChat-1.0.0-x64-Setup.exe'

if ($env:NODE_OPTIONS -notmatch 'no-experimental-strip-types') {
    $env:NODE_OPTIONS = ("$env:NODE_OPTIONS --no-experimental-strip-types").Trim()
}

$nodeVersion = (& node -v) 2>$null
if ($nodeVersion -notmatch '^v22\.') { throw "Node 22.x is required (found: $nodeVersion)" }

Push-Location $RepoRoot
try {
    Write-Host '== [1/3] pnpm run build ==' -ForegroundColor Cyan
    pnpm run build
    if ($LASTEXITCODE -ne 0) { throw "pnpm run build failed (exit code $LASTEXITCODE)" }

    Write-Host '== [2/3] electron-builder (win nsis, x64) ==' -ForegroundColor Cyan
    pnpm exec electron-builder --config electron-builder.wao.yml --win nsis --x64 --publish never --config.npmRebuild=false
    if ($LASTEXITCODE -ne 0) { throw "electron-builder failed (exit code $LASTEXITCODE)" }

    Write-Host '== [3/3] verify installer artifact ==' -ForegroundColor Cyan
    if (Test-Path $SetupPath) {
        $file = Get-Item $SetupPath
    } else {
        $found = Get-ChildItem (Join-Path $RepoRoot 'release\build') -Filter 'LuminaChat-*-x64-Setup.exe' -ErrorAction SilentlyContinue |
                 Sort-Object LastWriteTime -Descending | Select-Object -First 1
        if (-not $found) { throw "Installer not found in release\build (expected $SetupPath)" }
        Write-Warning "Expected file not found; using newest: $($found.Name)"
        $file = $found
    }

    $hash = (Get-FileHash $file.FullName -Algorithm SHA256).Hash
    Write-Host 'PASS' -ForegroundColor Green
    Write-Host "  Path : $($file.FullName)"
    Write-Host "  Size : $([math]::Round($file.Length / 1MB, 1)) MB"
    Write-Host "  SHA256: $hash"
} finally {
    Pop-Location
}
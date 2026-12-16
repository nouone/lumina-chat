# build-installer.ps1 - Build Lumina Chat and package the Windows NSIS installer.
# Output: release\build\LuminaChat-1.0.0-x64-Setup.exe
#
# Notes:
# - Prepends the fnm Node v22.23.4 install to PATH so pnpm's engines check passes
#   (pnpm requires Node 22.x; the default host Node may be newer).
# - --config.npmRebuild=false avoids the MSVC rebuild step (per verified build sequence).

$ErrorActionPreference = 'Stop'

# Bake Run History, the tool admission gate, budgets and recovery into the build.
$env:VITE_RUN_HISTORY = '1'
$env:LUMINA_MAIN_BASIC_CHAT='1'

$RepoRoot  = 'H:\Lumina Chat'
$NodePath  = 'C:\Users\nou1\AppData\Roaming\fnm\node-versions\v22.23.4\installation'
$NodePath  = 'C:\Users\nou1\AppData\Roaming\fnm\node-versions\v22.24.0\installation'

$SetupPath = Join-Path $RepoRoot 'release\build\LuminaChat-1.0.0-x64-Setup.exe'

if (-not (Test-Path $NodePath)) {
    Write-Warning "Node path not found: $NodePath (continuing with current PATH)"
} else {
    $env:Path = "$NodePath;$env:Path"
}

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
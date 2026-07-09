# Claude Monitor — build/run the widget on the Windows side.
#
# Building directly on \\wsl.localhost is slow and flaky for cargo, so this
# script mirrors widget/ to a local folder and builds there.
#
#   dev run :  powershell -ExecutionPolicy Bypass -File \\wsl.localhost\<distro>\<path-to-repo>\run.ps1
#   release :  powershell -ExecutionPolicy Bypass -File \\wsl.localhost\<distro>\<path-to-repo>\run.ps1 -Build

param([switch]$Build)

$ErrorActionPreference = "Stop"

# rustup adds ~\.cargo\bin to the user PATH registry key, but shells opened
# before the install never pick it up — prepend it ourselves.
$cargoBin = Join-Path $env:USERPROFILE ".cargo\bin"
if (-not (Get-Command cargo -ErrorAction SilentlyContinue) -and (Test-Path (Join-Path $cargoBin "cargo.exe"))) {
    $env:PATH = "$cargoBin;$env:PATH"
}
if (-not (Get-Command cargo -ErrorAction SilentlyContinue)) {
    throw "cargo not found. Install Rust first: https://rustup.rs (rustup-init -y)"
}

$src = Join-Path $PSScriptRoot "widget"
$dst = Join-Path $env:LOCALAPPDATA "ClaudeMonitor\build"

Write-Host "Syncing $src -> $dst"
robocopy $src $dst /MIR /XD node_modules target gen /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { throw "robocopy failed with code $LASTEXITCODE" }

Push-Location $dst
try {
    if (-not (Test-Path (Join-Path $dst "node_modules"))) {
        Write-Host "Installing @tauri-apps/cli..."
        npm install
        if ($LASTEXITCODE -ne 0) { throw "npm install failed" }
    }

    if ($Build) {
        npm run tauri build
        if ($LASTEXITCODE -ne 0) { throw "tauri build failed" }
        Write-Host ""
        Write-Host "Done. Executable:"
        Write-Host "  $dst\src-tauri\target\release\claude-monitor.exe"
        Write-Host "Installer (optional):"
        Get-ChildItem "$dst\src-tauri\target\release\bundle\nsis\*.exe" -ErrorAction SilentlyContinue |
            ForEach-Object { Write-Host "  $($_.FullName)" }
    }
    else {
        npm run tauri dev
    }
}
finally {
    Pop-Location
}

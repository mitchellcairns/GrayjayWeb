# [GrayjayWeb] Builds a ready-to-run Grayjay Web bundle for one platform:
#   out/GrayjayWeb-<rid>/grayjay-tray(.exe)        tray app (double-click this)
#   out/GrayjayWeb-<rid>/server/GrayjayWebServer   self-contained .NET server (no .NET install needed)
#   out/GrayjayWeb-<rid>/server/app/               the PWA
# Usage:  ./build-web.ps1 [-Rid win-x64|linux-x64|linux-arm64|osx-arm64|osx-x64]
param(
    [string]$Rid = "win-x64"
)
# Native tools write warnings to stderr; rely on exit codes instead of $ErrorActionPreference = "Stop".
$ErrorActionPreference = "Continue"
$root = $PSScriptRoot
$out = Join-Path $root "out/GrayjayWeb-$Rid"

# Cloned without Git LFS, the native binaries are small text files: the build would work and the result wouldn't.
Get-ChildItem (Join-Path $root "Grayjay.ClientServer/deps/$Rid") -File -ErrorAction SilentlyContinue | Where-Object { $_.Length -lt 1000 } | ForEach-Object {
    if ((Get-Content $_.FullName -TotalCount 1) -match "git-lfs") { throw "$($_.Name) is a Git LFS pointer, not the real file. Run: git lfs install; git lfs pull   then build again." }
}

Write-Host "==> Building PWA" -ForegroundColor Cyan
Push-Location (Join-Path $root "Grayjay.Web.App")
npm ci
if ($LASTEXITCODE -ne 0) { throw "npm ci failed" }
npm run build
if ($LASTEXITCODE -ne 0) { throw "PWA build failed" }
Pop-Location

Write-Host "==> Publishing server ($Rid)" -ForegroundColor Cyan
if (Test-Path $out) { Remove-Item -Recurse -Force $out }
dotnet publish (Join-Path $root "Grayjay.Web.Host/Grayjay.Web.Host.csproj") -c Release -r $Rid --self-contained true -p:JustCefSkipRuntimeDownload=true -o (Join-Path $out "server")
if ($LASTEXITCODE -ne 0) { throw "dotnet publish failed" }
$ffmpeg = Join-Path $out "server/ffmpeg"
if ((Test-Path $ffmpeg) -and (Get-Command chmod -ErrorAction SilentlyContinue)) { chmod 755 $ffmpeg }
Copy-Item (Join-Path $root "LICENSE.md") (Join-Path $out "LICENSE.md")

Write-Host "==> Building tray app" -ForegroundColor Cyan
Push-Location (Join-Path $root "Grayjay.Web.Tray")
$target = switch ($Rid) {
    "win-x64"     { "x86_64-pc-windows-msvc" }
    "linux-x64"   { "x86_64-unknown-linux-gnu" }
    "linux-arm64" { "aarch64-unknown-linux-gnu" }
    "osx-x64"     { "x86_64-apple-darwin" }
    "osx-arm64"   { "aarch64-apple-darwin" }
}
cargo build --release --target $target
if ($LASTEXITCODE -ne 0) { throw "cargo build failed" }
$exe = if ($Rid.StartsWith("win")) { "grayjay-tray.exe" } else { "grayjay-tray" }
Copy-Item (Join-Path "target/$target/release" $exe) (Join-Path $out $exe)
Pop-Location

Write-Host "==> Done: $out" -ForegroundColor Green

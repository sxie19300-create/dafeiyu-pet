# 抓取整屏截图（用于核验透明窗口是否真的与桌面合成，而不是盖一块黑底）。
# 由 DPI 感知的原生截图夹具执行，避免 Windows PowerShell 的 DPI 虚拟化只截到左上角。
# 用法：powershell -File scripts/capture-desktop.ps1 -Path <输出png>

param([Parameter(Mandatory)][string]$Path)

$ErrorActionPreference = 'Stop'
$exe = Join-Path (Split-Path -Parent $PSScriptRoot) 'dist\native\screen-capture.exe'
if (-not (Test-Path -LiteralPath $exe)) {
    throw "missing screen-capture.exe，请先运行 pnpm run app:build 或 node scripts/build-native.mjs"
}
$directory = Split-Path -Parent $Path
if ($directory -and -not (Test-Path -LiteralPath $directory)) {
    New-Item -ItemType Directory -Force -Path $directory | Out-Null
}
& $exe $Path
if ($LASTEXITCODE -ne 0) { throw "screen-capture failed: exit $LASTEXITCODE" }

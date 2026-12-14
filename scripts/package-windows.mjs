// Windows V1 发布打包脚本（v1_1.md Phase 9 / SPEC 22 章）。
// 产出：dist/release/dafeiyu-pet-v<version>-win-x64/
// 包含：Electron 运行时、最小发布应用产物（不含 local-data/源码/开发机路径）、
//       release-manifest.json（SHA-256 校验表）与 install/upgrade/rollback/uninstall.ps1。

import { createHash } from 'node:crypto'
import { cpSync, renameSync, readdirSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const version = pkg.version
const releaseName = `dafeiyu-pet-v${version}-win-x64`
const outDir = join(root, 'dist', 'release', releaseName)
const appDest = join(outDir, 'resources', 'app')
const electronDist = join(root, 'node_modules', 'electron', 'dist')

function sha256(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function assertExists(filePath) {
  if (!existsSync(filePath)) {
    throw new Error(`missing-build-artifact:${filePath}（请先执行 pnpm run app:build）`)
  }
}

assertExists(join(electronDist, 'electron.exe'))
assertExists(join(root, 'dist', 'app', 'electron', 'main', 'app-main.js'))
assertExists(join(root, 'dist', 'app', 'renderer', 'index.html'))
assertExists(join(root, 'dist', 'app', 'renderer', 'settings.html'))
assertExists(join(root, 'dist', 'native', 'desktop-observer.exe'))

rmSync(outDir, { recursive: true, force: true })
mkdirSync(outDir, { recursive: true })

// 1. 复制 Electron 运行时，使用产品文件名，确保 Electron 能正确识别打包状态。
cpSync(electronDist, outDir, { recursive: true })
renameSync(join(outDir, 'electron.exe'), join(outDir, 'dafeiyu-pet.exe'))
const defaultAsar = join(outDir, 'resources', 'default_app.asar')
if (existsSync(defaultAsar)) rmSync(defaultAsar, { force: true })

// 2. 复制最小运行产物到 resources/app（绝不含 local-data、tests、docs 或开发机路径）。
mkdirSync(join(appDest, 'dist', 'native'), { recursive: true })
cpSync(join(root, 'dist', 'app'), join(appDest, 'dist', 'app'), { recursive: true })
cpSync(join(root, 'dist', 'native', 'desktop-observer.exe'), join(appDest, 'dist', 'native', 'desktop-observer.exe'))

const runtimePkg = {
  name: pkg.name,
  version,
  private: true,
  type: 'module',
  description: pkg.description,
  main: 'dist/app/electron/main/app-main.js',
}
writeFileSync(join(appDest, 'package.json'), `${JSON.stringify(runtimePkg, null, 2)}\n`, 'utf8')

// A lightweight app marker avoids a recursive manifest checksum.
writeFileSync(join(appDest, 'release-manifest.json'), JSON.stringify({ name: pkg.name, version }) + '\n')
cpSync(join(root,'scripts','windows-maintenance.ps1'), join(outDir,'windows-maintenance.ps1'))
const bom = '\uFEFF'
function writePs(name, lines) {
  writeFileSync(join(outDir, name), bom + lines.join('\r\n') + '\r\n', 'utf8')
}
function maintenanceForward(action, extra = '') {
  return [
    '$fwd = @{ Action = "' + action + '"; InstallDir = $InstallDir }',
    'if ($SkipShortcuts) { $fwd.SkipShortcuts = $true }',
    'if ($DesktopDir) { $fwd.DesktopDir = $DesktopDir }',
    'if ($StartMenuDir) { $fwd.StartMenuDir = $StartMenuDir }',
    ...(extra ? [extra] : []),
    '& (Join-Path $PSScriptRoot "windows-maintenance.ps1") @fwd',
  ]
}
function gracefulStopLines() {
  return [
    '  $running = @(Get-Process -Name "dafeiyu-pet" -ErrorAction SilentlyContinue)',
    '  if ($running.Count -gt 0) {',
    '    foreach ($proc in $running) { try { $proc.CloseMainWindow() | Out-Null } catch {} }',
    '    for ($i = 0; $i -lt 30; $i++) {',
    '      Start-Sleep -Milliseconds 100',
    '      if (-not (Get-Process -Name "dafeiyu-pet" -ErrorAction SilentlyContinue)) { break }',
    '    }',
    '    Get-Process -Name "dafeiyu-pet" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue',
    '    Start-Sleep -Milliseconds 200',
    '  }',
  ]
}
writePs('install.ps1', [
  'param([string]$InstallDir = "$env:LOCALAPPDATA\\DafeiyuPet", [switch]$SkipShortcuts, [string]$DesktopDir = "", [string]$StartMenuDir = "", [switch]$Interactive)',
  '$ErrorActionPreference = "Stop"',
  'if (-not $Interactive) {',
  ...maintenanceForward('install').map(l => '  ' + l),
  '  exit 0',
  '}',
  'try {',
  '  Write-Host "正在校验并安装大肥鱼桌面生命体..." -ForegroundColor Cyan',
  ...gracefulStopLines(),
  ...maintenanceForward('install').map(l => '  ' + l),
  '  $exe = Join-Path $InstallDir "current\\dafeiyu-pet.exe"',
  '  Start-Process -FilePath $exe -WorkingDirectory (Split-Path -Parent $exe)',
  '  Write-Host "`n安装完成！已创建桌面与开始菜单快捷方式，并已启动大肥鱼桌宠。" -ForegroundColor Green',
  '  Write-Host "提示：桌宠在连续采集安全样本后约 1 秒自动现身；右键右下角托盘图标可设置或退出。"',
  '} catch {',
  '  Write-Host "`n安装失败：$($_.Exception.Message)" -ForegroundColor Red',
  '}',
  'Read-Host "`n按回车键关闭此窗口" | Out-Null',
])
writePs('uninstall.ps1', [
  'param([string]$InstallDir = "$env:LOCALAPPDATA\\DafeiyuPet", [switch]$PurgeData, [switch]$SkipShortcuts, [string]$DesktopDir = "", [string]$StartMenuDir = "", [switch]$Interactive)',
  '$ErrorActionPreference = "Stop"',
  'if (-not $Interactive) {',
  ...maintenanceForward('uninstall', 'if ($PurgeData) { $fwd.PurgeData = $true }').map(l => '  ' + l),
  '  exit 0',
  '}',
  'try {',
  '  $confirm = Read-Host "确认卸载大肥鱼桌面生命体吗？输入 Y 确认"',
  '  if ($confirm -notin @("Y", "y")) { Write-Host "已取消卸载。"; exit 0 }',
  '  $purgeInput = Read-Host "是否同时删除个人存档和记忆数据？默认保留 (y/N)"',
  '  if ($purgeInput -in @("Y", "y")) { $PurgeData = $true }',
  ...gracefulStopLines(),
  ...maintenanceForward('uninstall', 'if ($PurgeData) { $fwd.PurgeData = $true }').map(l => '  ' + l),
  '  Write-Host "`n已卸载大肥鱼桌面生命体并清理快捷方式。" -ForegroundColor Green',
  '} catch {',
  '  Write-Host "`n卸载失败：$($_.Exception.Message)" -ForegroundColor Red',
  '}',
  'Read-Host "`n按回车键关闭此窗口" | Out-Null',
])
for (const action of ['upgrade', 'rollback']) {
  writePs(action + '.ps1', [
    'param([string]$InstallDir = "$env:LOCALAPPDATA\\DafeiyuPet", [switch]$SkipShortcuts, [string]$DesktopDir = "", [string]$StartMenuDir = "")',
    '$ErrorActionPreference = "Stop"',
    ...maintenanceForward(action),
  ])
}
writeFileSync(join(outDir, '安装大肥鱼.cmd'), '@echo off\r\npowershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" -Interactive\r\n', 'ascii')
writeFileSync(join(outDir, '卸载大肥鱼.cmd'), '@echo off\r\npowershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0uninstall.ps1" -Interactive\r\n', 'ascii')
const checksums = {}
for (const file of readdirSync(outDir, { recursive: true, withFileTypes: true })) {
  if (file.isDirectory()) continue
  if (!file.isFile()) throw Error('Unexpected link in release')
  const path = join(file.parentPath, file.name)
  const rel = path.slice(outDir.length + 1).replaceAll('\\', '/')
  checksums[rel] = sha256(path)
}
const manifest = {
  schemaVersion: 2, name: pkg.name, version, platform: 'win32', arch: 'x64',
  builtAt: new Date().toISOString(), sandboxEnforced: true, checksums,
}
writeFileSync(join(outDir, 'release-manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
console.log('packaged', outDir, Object.keys(checksums).length)

// 发布包完整性、脱敏路径扫描与安装/升级/回滚/卸载端到端验证（v1_1.md Phase 9）。

import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { cpSync, writeFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const releaseDir = join(root, 'dist', 'release', `dafeiyu-pet-v${pkg.version}-win-x64`)

function fail(msg) {
  process.stderr.write(`VERIFY_FAIL: ${msg}\n`)
  process.exit(1)
}

if (!existsSync(releaseDir)) fail(`release dir missing: ${releaseDir}`)
if (existsSync(join(releaseDir, 'local-data')) || existsSync(join(releaseDir, 'resources', 'app', 'local-data'))) {
  fail('release bundle contains local-data')
}

// 1. 校验 manifest SHA-256。
const manifest = JSON.parse(readFileSync(join(releaseDir, 'release-manifest.json'), 'utf8'))
if (manifest.sandboxEnforced !== true) fail('manifest.sandboxEnforced must be true')
for (const [rel, expected] of Object.entries(manifest.checksums)) {
  const full = join(releaseDir, rel)
  if (!existsSync(full)) fail(`missing tracked file: ${rel}`)
  const actual = createHash('sha256').update(readFileSync(full)).digest('hex')
  if (actual !== expected) fail(`checksum mismatch: ${rel}`)
}
process.stdout.write(`PASS  checksums (${Object.keys(manifest.checksums).length} files)\n`)

const observer = readFileSync(join(releaseDir,'resources/app/dist/native/desktop-observer.exe'))
for (const symbol of ['GetWindowText', 'SetCursorPos', 'SendInput']) {
  if (observer.includes(symbol)) fail('Test input API in production: ' + symbol)
}
console.log('PASS  production observer excludes title and input APIs')

// 2. 扫描发布应用文本产物，确保零开发机绝对路径泄漏。
const forbiddenPatterns = [
  /[A-Z]:[\\/]+Users[\\/]+[^\\/\s"']+/i,
  /[A-Z]:[\\/]+AI[\\/]+[^\\/\s"']*/i,
  /[A-Z]:[\\/]+(?:[^\\/\s"']+[\\/]+)*dafeiyu-pet[\\/][^\\/\s"']*/i,
]
const textExts = new Set(['.js', '.cjs', '.mjs', '.html', '.css', '.json', '.ps1', '.cmd'])

function walk(dir) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    const st = statSync(full)
    if (st.isDirectory()) {
      walk(full)
    } else {
      const ext = entry.slice(entry.lastIndexOf('.')).toLowerCase()
      if (!textExts.has(ext)) continue
      const content = readFileSync(full, 'utf8')
      for (const pattern of forbiddenPatterns) {
        if (pattern.test(content)) fail(`dev-path leak in ${full}: ${pattern}`)
      }
    }
  }
}
walk(join(releaseDir, 'resources', 'app'))
for (const ps of ['install.ps1', 'upgrade.ps1', 'rollback.ps1', 'uninstall.ps1', 'windows-maintenance.ps1', '安装大肥鱼.cmd', '卸载大肥鱼.cmd', 'release-manifest.json']) {
  const content = readFileSync(join(releaseDir, ps), 'utf8')
  for (const pattern of forbiddenPatterns) {
    if (pattern.test(content)) fail(`dev-path leak in ${ps}: ${pattern}`)
  }
}
process.stdout.write('PASS  zero developer absolute path leakage\n')

// Use a synthetic older build with the same manifest format, in an isolated tree.
const scratch = mkdtempSync(join(tmpdir(), 'dafeiyu-verify-'))
const target = join(scratch, 'install')
const older = join(scratch, 'older')
const desktopDir = join(scratch, 'desktop')
const startMenuDir = join(scratch, 'startmenu')
const desktopLink = join(desktopDir, '大肥鱼桌宠.lnk')
const startMenuLink = join(startMenuDir, '大肥鱼桌宠.lnk')
const run = (name, src = releaseDir, dir = target) => execFileSync('powershell.exe', [
  '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(src, name + '.ps1'),
  '-InstallDir', dir, '-DesktopDir', desktopDir, '-StartMenuDir', startMenuDir,
], { encoding:'utf8', windowsHide:true, stdio:'pipe', timeout:90000 })
function denied(fn) {
  try { fn() } catch (e) { if (e.status === 1) return; throw e }
  throw Error('Expected maintenance refusal')
}
function versionAt(slot) {
  return JSON.parse(readFileSync(join(target,slot,'release-manifest.json'))).version
}
try {
  cpSync(releaseDir, older, { recursive:true })
  execFileSync('powershell.exe', ['-NoProfile', '-Command', `New-Item -ItemType Directory -Force -Path '${desktopDir}' | Out-Null`], { windowsHide: true })
  const keepDesktop = join(desktopDir, 'keep-desktop.txt')
  writeFileSync(keepDesktop, 'keep')
  const old = structuredClone(manifest)
  old.version = '0.1.0'
  for (const rel of ['resources/app/package.json', 'resources/app/release-manifest.json']) {
    const path = join(older,rel)
    const info = JSON.parse(readFileSync(path))
    writeFileSync(path, JSON.stringify({...info,version:old.version}))
    old.checksums[rel] = createHash('sha256').update(readFileSync(path)).digest('hex')
  }
  writeFileSync(join(older,'release-manifest.json'), JSON.stringify(old))
  const unrelated = join(scratch,'unrelated.txt')
  writeFileSync(unrelated,'keep')
  denied(() => run('uninstall', releaseDir, scratch))
  if (readFileSync(unrelated,'utf8') !== 'keep') throw Error('Unrelated data removed')
  run('install', older)
  if (versionAt('current') !== old.version) throw Error('Bad install')
  if (!existsSync(desktopLink) || !existsSync(startMenuLink)) throw Error('Shortcuts not created')
  const sentinel = join(target, 'keep.txt')
  writeFileSync(sentinel, 'keep')
  denied(() => run('upgrade', older))
  const payload = 'resources/app/dist/app/renderer/settings.html'
  const original = readFileSync(join(older,payload))
  writeFileSync(join(older,payload),'damage')
  denied(() => run('install', older))
  if (versionAt('current') !== old.version) throw Error('Failed install lost current')
  run('upgrade')
  if (versionAt('current') !== pkg.version || versionAt('previous') !== old.version) throw Error('Bad upgrade')
  const installed = join(target, 'current')
  const env = { ...process.env, APPDATA: scratch }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.NODE_OPTIONS
  execFileSync(join(installed, 'dafeiyu-pet.exe'), ['--probe','--duration-ms=5000','--report=packaged'], {
    cwd: installed, env, timeout: 20000, windowsHide: true, stdio: 'pipe',
  })
  const profile = join(scratch, 'dafeiyu-pet')
  const report = JSON.parse(readFileSync(join(profile,'reports','packaged.json')))
  if (report.args.unsandboxed || report.strategy !== 'B' || report.observerFailure !== null ||
      !readFileSync(join(profile,'logs','app.log'),'utf8').includes('mask-uploaded:64')) {
    throw Error('Packaged startup failed')
  }
  console.log('PASS  packaged sandbox startup, observer, renderer mask',report.safety.phase,report.safety.hideCause)
  const backup = join(target,'previous',payload)
  writeFileSync(backup,'damage')
  denied(() => run('rollback'))
  if (versionAt('current') !== pkg.version) throw Error('Lost current on failed rollback')
  writeFileSync(backup, original)
  run('rollback')
  if (versionAt('current') !== old.version || versionAt('previous') !== pkg.version) throw Error('Bad rollback')
  const unknown = join(target,'current','unrelated.txt')
  writeFileSync(unknown,'keep')
  denied(() => run('uninstall'))
  if (readFileSync(unknown,'utf8') !== 'keep') throw Error('Unknown data removed')
  rmSync(unknown)
  run('uninstall')
  if (existsSync(join(target,'current')) || existsSync(join(target,'previous')) ||
      existsSync(join(target,'.dafeiyu-install')) || readFileSync(sentinel,'utf8') !== 'keep' ||
      existsSync(desktopLink) || existsSync(startMenuLink) || existsSync(startMenuDir) ||
      readFileSync(keepDesktop, 'utf8') !== 'keep') throw Error('Unsafe uninstall')
  console.log('PASS  install, shortcuts, version change, failed install, damaged rollback, rollback, safe uninstall')
} finally {
  rmSync(scratch, {recursive:true,force:true})
}

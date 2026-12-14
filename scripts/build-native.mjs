// 编译 native/ 下的 C# 辅助进程为 dist/native/*.exe。
//
// 选择 .NET Framework 自带的 csc.exe：Windows 10 1903+ / Windows 11 默认预装 .NET Framework 4.8，
// 因此不引入 npm 原生模块，也不需要 MSVC 构建链。若目标机缺少 .NET Framework 4.x，
// 该脚本会以明确错误退出，不做静默降级。
//
// 产物：
//   dist/native/desktop-observer.exe   全屏保护策略 B 的只读采样器（产品运行期依赖）
//   dist/native/fullscreen-fixture.exe 验收用的前台全屏夹具（仅测试使用）

import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const outDir = join(root, 'dist', 'native')

const TARGETS = [
  {
    name: 'desktop-observer',
    source: join(root, 'native', 'desktop-observer', 'Observer.cs'),
    references: [],
  },
  {
    name: 'input-fixture',
    source: join(root, 'native', 'desktop-observer', 'Observer.cs'),
    references: [], defines: ['INPUT_FIXTURE'],
  },
  {
    name: 'fullscreen-fixture',
    source: join(root, 'native', 'fullscreen-fixture', 'FullscreenFixture.cs'),
    references: ['System.Windows.Forms.dll', 'System.Drawing.dll'],
  },
  {
    name: 'screen-capture',
    source: join(root, 'native', 'screen-capture', 'Capture.cs'),
    references: ['System.Windows.Forms.dll', 'System.Drawing.dll'],
  },
]

function findCompiler() {
  const windir = process.env.WINDIR ?? process.env.SystemRoot ?? 'C:\\Windows'
  const candidates = [
    join(windir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    join(windir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw new Error('missing-csc: .NET Framework 4.x csc.exe not found; native helpers require .NET Framework 4.8')
}

function findCCompiler() {
  for (const bin of ['clang', 'gcc']) {
    try {
      execFileSync(bin, ['--version'], { stdio: 'ignore', timeout: 5_000 })
      return bin
    } catch { /* 继续检测下一个 */ }
  }
  return null
}

const cCompiler = findCCompiler()
const cObserverSrc = join(root, 'native', 'desktop-observer-c', 'observer.c')
const compiler = findCompiler()
mkdirSync(outDir, { recursive: true })
const scratch = mkdtempSync(join(tmpdir(), 'dafeiyu-native-'))
try {
  for (const target of TARGETS) {
    if (!existsSync(target.source)) throw new Error(`missing-source: ${target.source}`)
    const outFile = join(outDir, `${target.name}.exe`)
    if (target.name === 'desktop-observer' && cCompiler !== null && existsSync(cObserverSrc)) {
      execFileSync(
        cCompiler,
        ['-O2', '-Wall', '-Wextra', cObserverSrc, '-o', outFile, '-luser32', '-ldwmapi', '-lshell32', '-lpsapi'],
        { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 },
      )
      const bytes = readFileSync(outFile)
      const digest = createHash('sha256').update(bytes).digest('hex').toUpperCase()
      process.stdout.write(`native: dist/native/${target.name}.exe ${bytes.length} bytes sha256=${digest} backend=c-win32(${cCompiler})\n`)
      continue
    }
    const args = [
      '/nologo', '/target:exe',
      '/platform:x64', '/optimize+', '/warn:4', '/warnaserror+', '/utf8output',
      `/out:${outFile}`, ...(target.defines ?? []).map(name => '/define:' + name), ...target.references.map(name => `/reference:${name}`), target.source,
    ]
    const output = execFileSync(compiler, args, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { SystemRoot: process.env.SystemRoot ?? 'C:\\Windows', TEMP: scratch, TMP: scratch },
      timeout: 180_000,
    })
    if (output.trim().length > 0) process.stdout.write(output)
    const bytes = readFileSync(outFile)
    const digest = createHash('sha256').update(bytes).digest('hex').toUpperCase()
    process.stdout.write(`native: dist/native/${target.name}.exe ${bytes.length} bytes sha256=${digest} backend=dotnet-4.8\n`)
  }
} finally {
  rmSync(scratch, { recursive: true, force: true })
}

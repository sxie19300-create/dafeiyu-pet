// 诊断脚本：验证 native Observer 能否识别"前台无边框全屏窗口"。
//
// 用途：在把全屏判定接进产品路径之前，先用真实窗口做一次独立核验。
// 用法：node scripts/check-fullscreen-detection.mjs [持续毫秒]
//
// 输出：夹具就绪 -> 采样 -> 关闭夹具 -> 再采样，两次采样都是真实 Win32 读数。

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const observerExe = join(root, 'dist', 'native', 'desktop-observer.exe')
const fixtureExe = join(root, 'dist', 'native', 'fullscreen-fixture.exe')

if (!existsSync(observerExe) || !existsSync(fixtureExe)) {
  process.stderr.write('缺少 native 产物，先运行 node scripts/build-native.mjs\n')
  process.exit(2)
}

function cleanEnv() {
  const env = { ...process.env }
  delete env['ELECTRON_RUN_AS_NODE']
  return env
}

/** 与产品路径相同的启停方式：一行一条 JSON，读满一帧即关闭。 */
async function sampleOnce() {
  const observer = spawn(observerExe, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: cleanEnv() })
  let buffer = ''
  const sample = await new Promise((resolveSample, reject) => {
    const timer = setTimeout(() => reject(new Error('observer-timeout')), 8000)
    observer.stdout.setEncoding('utf8')
    observer.stdout.on('data', chunk => {
      buffer += chunk
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        if (line.length === 0) continue
        const frame = JSON.parse(line)
        if (frame.type === 'ready') {
          observer.stdin.write(`${JSON.stringify({ v: 1, type: 'poll', seq: 1 })}\n`)
        } else if (frame.type === 'sample') {
          clearTimeout(timer)
          resolveSample(frame)
        }
      }
    })
    observer.stdin.write(`${JSON.stringify({ v: 1, type: 'init', own: [] })}\n`)
  })
  try { observer.stdin.write(`${JSON.stringify({ v: 1, type: 'stop' })}\n`) } catch { /* 已退出 */ }
  observer.kill()
  return sample
}

function summarize(sample) {
  const fg = sample.fg
  return {
    quns: sample.quns,
    layout: sample.layout,
    screenCount: sample.screenCount,
    screens: sample.screens.map(screen => `${screen.name} ${screen.w}x${screen.h}@${screen.dpi}dpi`),
    foreground: fg === null ? null : {
      class: fg.class,
      exe: fg.exe,
      visible: fg.visible,
      maximized: fg.maximized,
      caption: fg.caption,
      rect: fg.rect,
      frame: fg.frame,
      monitor: fg.monitor,
      fullscreen: fg.fullscreen,
      shell: fg.shell,
      own: fg.own,
    },
    fgFullscreen: sample.fgFullscreen,
    dwmWorkingSet: sample.dwmWorkingSet,
  }
}

const lifetime = Number.parseInt(process.argv[2] ?? '6000', 10)

const baseline = await sampleOnce()
process.stdout.write(`基线：${JSON.stringify(summarize(baseline))}\n`)

const fixture = spawn(fixtureExe, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: cleanEnv() })
let fixtureOut = ''
fixture.stdout.setEncoding('utf8')
fixture.stdout.on('data', chunk => { fixtureOut += chunk })
await delay(1800)

const during = await sampleOnce()
process.stdout.write(`全屏中：${JSON.stringify(summarize(during))}\n`)

try { fixture.stdin.write('\n') } catch { /* 已退出 */ }
try { fixture.kill() } catch { /* 已退出 */ }
await delay(1200)

const after = await sampleOnce()
process.stdout.write(`关闭后：${JSON.stringify(summarize(after))}\n`)

const detected = during.fgFullscreen === true || during.quns === 2 || during.quns === 3 || during.quns === 4
const cleared = after.fgFullscreen === false && after.quns === 5
process.stdout.write(`夹具输出：${fixtureOut.trim() || '(none)'}\n`)
process.stdout.write(`结论：检测到全屏=${detected} 关闭后恢复=${cleared}\n`)
process.stdout.write(`${detected && cleared ? 'PASS' : 'FAIL'}\n`)
void lifetime
process.exit(detected && cleared ? 0 : 1)

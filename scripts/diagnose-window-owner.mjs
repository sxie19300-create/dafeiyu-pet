// 一次性诊断：确认 WindowFromPoint 返回的顶层窗口到底属于哪个进程。
// 用法：node scripts/diagnose-window-owner.mjs

import { execFileSync, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const electronExe = join(root, 'node_modules', 'electron', 'dist', 'electron.exe')
const entry = join(root, 'dist', 'app', 'electron', 'main', 'app-main.js')
const observerExe = join(root, 'dist', 'native', 'desktop-observer.exe')
const logFile = join(root, 'local-data', 'app-profile', 'logs', 'app.log')

function env() {
  const next = { ...process.env }
  delete next['ELECTRON_RUN_AS_NODE']
  return next
}

function readLog() {
  try { return execFileSync('cmd.exe', ['/c', 'type', logFile], { encoding: 'utf8', windowsHide: true }) } catch { return '' }
}

const child = spawn(electronExe, ['--no-sandbox', entry, '--strategy=B', '--allow-unsandboxed', '--probe', '--frozen', '--duration-ms=25000'], {
  cwd: root, env: env(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
})
let stdout = ''
child.stdout.setEncoding('utf8')
child.stdout.on('data', chunk => { stdout += chunk })

await delay(9000)
const logText = readLog()
const probeLines = logText.split('\n').filter(line => line.includes('probe:win='))
const geometry = probeLines[probeLines.length - 1] ?? ''
process.stdout.write(`spawnedPid=${child.pid}\n`)
process.stdout.write(`probe=${geometry.trim()}\n`)

const match = /probe:win=(-?\d+),(-?\d+),(\d+),(\d+):mask=(-?\d+),(-?\d+),(\d+),(\d+):hit=(\d)/.exec(geometry)
if (match === null) {
  process.stdout.write('未取到几何行\n')
  child.kill()
  process.exit(1)
}
const window = { x: Number(match[1]), y: Number(match[2]), width: Number(match[3]), height: Number(match[4]) }
const mask = { x: Number(match[5]), y: Number(match[6]), width: Number(match[7]), height: Number(match[8]) }
const scale = 2
const points = {
  body: [Math.round((window.x + mask.x + mask.width / 2) * scale), Math.round((window.y + mask.y + mask.height / 2) * scale)],
  corner: [Math.round((window.x + 6) * scale), Math.round((window.y + 6) * scale)],
  outside: [Math.round((window.x - 40) * scale), Math.round((window.y + 100) * scale)],
}

const observer = spawn(observerExe, [], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: env() })
const replies = []
observer.stdout.setEncoding('utf8')
let buffer = ''
let seq = 0
observer.stdout.on('data', chunk => {
  buffer += chunk
  const lines = buffer.split('\n')
  buffer = lines.pop() ?? ''
  for (const line of lines) if (line.length > 0) replies.push(JSON.parse(line))
})

function send(payload) {
  seq += 1
  observer.stdin.write(`${JSON.stringify({ v: 1, seq, ...payload })}\n`)
}

observer.stdin.write(`${JSON.stringify({ v: 1, type: 'init', own: [] })}\n`)
await delay(300)

for (const [name, [px, py]] of Object.entries(points)) {
  send({ type: 'cursor', x: px, y: py })
  await delay(500)
  send({ type: 'windowAt', x: px, y: py })
  await delay(300)
  send({ type: 'stackAt', x: px, y: py })
  await delay(400)
  const at = replies.filter(reply => reply.type === 'windowAt').pop()
  const stack = replies.filter(reply => reply.type === 'stackAt').pop()
  process.stdout.write(`${name} px=(${px},${py}) windowAt=${JSON.stringify(at)}\n`)
  const windows = (stack?.windows ?? []).slice(0, 6).map(item =>
    `pid=${item.pid} class=${item.class} transparent=${item.transparent} topmost=${item.topmost} rect=${item.rect} title=${item.title}`)
  process.stdout.write(`  stack(z序前6):\n${windows.map(line => `    ${line}`).join('\n')}\n`)
}

// 用 tasklist 找出相关进程名，便于把 pid 对上号。
const taskRows = execFileSync('tasklist.exe', ['/FI', 'IMAGENAME eq electron.exe', '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true })
process.stdout.write(`electron进程:\n${taskRows}\n`)
process.stdout.write(`app.log 尾部:\n${readLog().split('\n').slice(-12).join('\n')}\n`)

send({ type: 'stop' })
observer.kill()
try { child.kill() } catch { /* 已退出 */ }
await delay(500)

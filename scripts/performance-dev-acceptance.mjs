// 表演系统真实桌面验收（仅非打包开发参数）。
//
// 用法：node scripts/performance-dev-acceptance.mjs <landing|cuddle|peek-right|peek-left|drag-bottom|all>
// 前置：pnpm run app:build。脚本启动仓库内 Electron（隔离 probe-profile），通过原生 input-fixture
// 发送真实光标/鼠标事件，按 app-main 日志、probe 几何与桌面截图判定；不会操作其他桌宠进程。

import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const electronExe = join(root, 'node_modules', 'electron', 'dist', 'electron.exe')
const fixtureExe = join(root, 'dist', 'native', 'input-fixture.exe')
const outDir = join(root, '..', 'outputs', 'performance-acceptance')
const captureExe = join(root, 'dist', 'native', 'screen-capture.exe')
const mode = process.argv[2] ?? 'all'

if (!existsSync(electronExe)) throw Error('missing-electron: ' + electronExe)
if (!existsSync(fixtureExe)) throw Error('missing-input-fixture: ' + fixtureExe)
mkdirSync(outDir, { recursive: true })

const results = []
const artifacts = []
let scenarioPrefix = ''

/** 桌面 DIP 工作区（Windows 上非 DPI 感知的 PowerShell 返回与 Electron 一致的逻辑坐标）。 */
function readWorkAreaDip() {
  try {
    const raw = execFileSync('powershell.exe', [
      '-NoProfile', '-Command',
      "Add-Type -AssemblyName System.Windows.Forms; $r=[System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea; Write-Output ('{0},{1},{2},{3}' -f $r.X,$r.Y,$r.Width,$r.Height)",
    ], { encoding: 'utf8', timeout: 8000, windowsHide: true }).trim()
    const [x, y, width, height] = raw.split(',').map(Number)
    if ([x, y, width, height].every(Number.isFinite) && width > 0 && height > 0) {
      return { x, y, width, height }
    }
  } catch { /* 退回当前验收机默认值 */ }
  return { x: 0, y: 0, width: 1280, height: 752 }
}
const WORK_DIP = readWorkAreaDip()

function record(name, ok, detail, evidence = {}) {
  results.push({ name, ok, detail, evidence })
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${detail}\n`)
}

function parseLogTime(line) {
  const m = /\[dafeiyu\] (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d+Z)/.exec(line)
  return m ? Date.parse(m[1]) : Number.NaN
}

function childEnv() {
  const env = { ...process.env }
  delete env['ELECTRON_RUN_AS_NODE']
  delete env['NODE_OPTIONS']
  delete env['NODE_PATH']
  return env
}

class AppRun {
  constructor(tag, extraArgs = []) {
    this.tag = tag
    this.stdout = ''
    this.stderr = ''
    this.reportName = `${tag}-${Date.now()}`
    const args = [
      '--no-sandbox', '.', '--strategy=B', '--probe', '--performance-dev=fast',
      '--allow-unsandboxed', '--duration-ms=90000', `--report=${this.reportName}`,
      ...extraArgs,
    ]
    this.child = spawn(electronExe, args, {
      cwd: root, env: childEnv(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: false,
    })
    this.pid = this.child.pid
    /** 由 windowAt(自有 HWND) 反查出的桌宠顶层窗口 PID（用于 input-fixture button 的归属校验）。 */
    this.petPid = null
    this.child.stdout.setEncoding('utf8')
    this.child.stderr.setEncoding('utf8')
    this.child.stdout.on('data', chunk => { this.stdout += chunk })
    this.child.stderr.on('data', chunk => { this.stderr += chunk })
    this.lastSearch = 0
  }

  lines() { return this.stdout.split('\n').filter(Boolean) }

  find(pattern, fromIndex = 0) {
    const sliced = this.stdout.slice(fromIndex)
    const re = new RegExp(pattern)
    const m = re.exec(sliced)
    if (!m || m.index === undefined) return null
    const index = fromIndex + m.index
    const lineStart = this.stdout.lastIndexOf('\n', index - 1) + 1
    let lineEnd = this.stdout.indexOf('\n', index)
    if (lineEnd < 0) lineEnd = this.stdout.length
    const line = this.stdout.slice(lineStart, lineEnd)
    return { match: m, index, end: fromIndex + m.index + m[0].length, line, at: parseLogTime(line) }
  }

  async waitFor(pattern, timeoutMs, fromIndex = 0) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const hit = this.find(pattern, fromIndex)
      if (hit) return hit
      await delay(40)
    }
    return null
  }

  latestProbe() {
    let found = null
    const re = /probe:win=(-?\d+),(-?\d+),(\d+),(\d+):mask=(-?\d+),(-?\d+),(\d+),(\d+):hit=([01])(?::hwnd=(0x[0-9a-f]+))?.*?:dpi-scale=([\d.]+)/i
    for (const line of this.lines()) {
      if (!line.includes('probe:win=')) continue
      const m = re.exec(line)
      if (!m) continue
      found = {
        line,
        at: parseLogTime(line),
        window: { x: Number(m[1]), y: Number(m[2]), width: Number(m[3]), height: Number(m[4]) },
        mask: { x: Number(m[5]), y: Number(m[6]), width: Number(m[7]), height: Number(m[8]) },
        hit: m[9] === '1',
        hwnd: m[10] ?? '',
        scale: Number(m[11]),
      }
    }
    return found
  }

  async waitProbe(predicate, timeoutMs) {
    const deadline = Date.now() + timeoutMs
    let latest = null
    while (Date.now() < deadline) {
      latest = this.latestProbe()
      if (latest && predicate(latest)) return latest
      await delay(80)
    }
    return latest
  }

  async stop() {
    try { execFileSync('taskkill.exe', ['/PID', String(this.pid), '/T', '/F'], { stdio: 'ignore', timeout: 8000 }) } catch { /* 已退出 */ }
    await delay(700)
    writeFileSync(join(outDir, `${this.tag}-stdout.log`), this.stdout, 'utf8')
    writeFileSync(join(outDir, `${this.tag}-stderr.log`), this.stderr, 'utf8')
  }
}

class InputFixture {
  constructor() {
    this.child = spawn(fixtureExe, [], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: childEnv() })
    this.pending = new Map()
    this.buffer = ''
    this.ready = false
    this.seq = 0
    this.child.stdout.setEncoding('utf8')
    this.child.stdout.on('data', chunk => {
      this.buffer += chunk
      const lines = this.buffer.split('\n')
      this.buffer = lines.pop() ?? ''
      for (const line of lines) {
        if (!line) continue
        let frame
        try { frame = JSON.parse(line) } catch { continue }
        if (frame.type === 'ready') { this.ready = true; this.pending.get('ready')?.(frame); continue }
        const waiter = this.pending.get(frame.seq)
        if (waiter) { this.pending.delete(frame.seq); waiter(frame) }
      }
    })
  }
  send(payload, key = null, timeoutMs = 3000) {
    return new Promise(resolveSend => {
      const seq = ++this.seq
      const pendingKey = key ?? seq
      const timer = setTimeout(() => { if (this.pending.delete(pendingKey)) resolveSend(null) }, timeoutMs)
      this.pending.set(pendingKey, frame => { clearTimeout(timer); resolveSend(frame) })
      this.child.stdin.write(`${JSON.stringify({ v: 1, seq, ...payload })}\n`)
    })
  }
  async init() {
    if (this.ready) return true
    this.pending.set('ready', frame => { this.ready = frame?.type === 'ready' })
    this.child.stdin.write(`${JSON.stringify({ v: 1, seq: ++this.seq, type: 'init', own: [] })}\n`)
    const deadline = Date.now() + 4000
    while (!this.ready && Date.now() < deadline) await delay(40)
    return this.ready
  }
  cursor(x, y) { return this.send({ type: 'cursor', x: Math.round(x), y: Math.round(y) }) }
  windowAt(x, y) { return this.send({ type: 'windowAt', x: Math.round(x), y: Math.round(y) }) }
  button(action, pid) { return this.send({ type: 'button', action, pid }) }
  nudge(dx = 1, dy = 0) { return this.send({ type: 'nudge', dx, dy }) }
  close() { try { this.child.stdin.write(`${JSON.stringify({ v: 1, type: 'stop' })}\n`) } catch { /* 已退出 */ } try { this.child.kill() } catch { /* 已退出 */ } }
}

function toPhysical(geometry, localX, localY) {
  return { x: Math.round((geometry.window.x + localX) * geometry.scale), y: Math.round((geometry.window.y + localY) * geometry.scale) }
}

function bodyCenterPhysical(geometry) {
  return toPhysical(geometry, geometry.mask.x + geometry.mask.width / 2, geometry.mask.y + geometry.mask.height / 2)
}

function capture(name) {
  const file = join(outDir, name)
  try {
    execFileSync(captureExe, [file], { cwd: root, stdio: 'ignore', timeout: 15000 })
    artifacts.push(file)
    return file
  } catch (error) {
    record(`截图 ${name}`, false, String(error?.message ?? error).slice(0, 120))
    return null
  }
}

async function bringPetUnderCursor(app, fixture, label) {
  const attempts = []
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const geo = await app.waitProbe(p => p.hit !== null, 4000)
    if (!geo) return null
    const center = bodyCenterPhysical(geo)
    await fixture.cursor(center.x, center.y)
    await primeSystemInput(fixture)
    await delay(160)
    const target = await fixture.windowAt(center.x, center.y)
    const fresh = app.latestProbe()
    const owned = target && fresh && fresh.hwnd &&
      String(target.rootHwnd).toLowerCase() === fresh.hwnd.toLowerCase()
    if (owned && fresh.hit) {
      app.petPid = target.rootPid
      return { geo: fresh, center, pid: target.rootPid }
    }
    attempts.push(`尝试${attempt + 1}: rootHwnd=${target?.rootHwnd ?? 'null'} 期望=${fresh?.hwnd ?? 'n/a'} hit=${fresh?.hit ?? 'n/a'}`)
    await delay(250)
  }
  record(`${label}：定位角色中心`, false, attempts.join(' | '))
  return null
}

async function moveSlowly(fixture, from, to, steps, stepDelayMs) {
  for (let i = 1; i <= steps; i += 1) {
    const k = i / steps
    await fixture.cursor(from.x + (to.x - from.x) * k, from.y + (to.y - from.y) * k)
    await delay(stepDelayMs)
  }
}

/**
 * 用真实 SendInput 事件重置 Windows 系统空闲计时。
 * SetCursorPos 不会更新 GetLastInputInfo，只有 SendInput 的鼠标/键盘事件才算系统输入。
 * 这里发送无副作用的抬起事件（当前未按下任何键）；若不重置，自动化机长时间空闲会让快速窥边在启动首帧抢跑。
 */
async function primeSystemInput(fixture) {
  // SendInput 1px 微移两次（去→回），只重置系统空闲，不点击、不按键、不弹出菜单。
  await fixture.nudge(1, 0)
  await fixture.nudge(-1, 0)
}

async function runLanding(fixture) {
  const app = new AppRun('landing')
  const stderrBefore = () => app.stderr
  try {
    // 启动瞬间用真实输入重置系统空闲，避免验收机长时间无输入让快速窥边抢跑。
    await fixture.cursor(Math.round(WORK_DIP.width * 0.72) * 2, Math.round(WORK_DIP.height * 0.64) * 2)
    await primeSystemInput(fixture)
    const shown = await app.waitFor('show:shown:3', 15000)
    record('落地：桌宠显示', shown !== null, shown?.line ?? '15s 内未显示')
    if (!shown) return
    await app.waitFor('mask-uploaded:64:atlas=', 5000)

    // 子用例 1：慢拖向下 100 DIP，停 250ms 再松手 → 只能是 stagger（F1）。
    let cursor = await bringPetUnderCursor(app, fixture, '慢拖')
    record('落地：光标命中自有窗口', cursor !== null, cursor ? `windowAt=own hwnd=${cursor.geo.hwnd} pid=${cursor.pid}` : '未命中')
    if (!cursor) return
    let geo = cursor.geo
    const startD = { x: (geo.window.x + geo.mask.x + geo.mask.width / 2), y: (geo.window.y + geo.mask.y + geo.mask.height / 2) }
    // 若下方空间不足（按当前角色画布缩放推导的安全边距），先把角色缓慢向上搬 120 DIP 并等待其 stagger 结束。
    const landingScale = (geo.mask.width || 176) / 176
    const landingMargin = Math.max(92, Math.ceil(88 * landingScale + 2))
    if (startD.y + 100 > WORK_DIP.y + WORK_DIP.height - landingMargin) {
      const from = bodyCenterPhysical(geo)
      const to = { x: from.x, y: from.y - 240 }
      let down = await fixture.button('down', cursor.pid)
      if (!down?.ok) return record('落地：预置拖动按下', false, JSON.stringify(down))
      await moveSlowly(fixture, from, to, 20, 55)
      await delay(240)
      await fixture.button('up')
      await app.waitFor('performance:tumble:cleared:', 3000)
      await delay(300)
    }
    cursor = await bringPetUnderCursor(app, fixture, '慢拖复测')
    if (!cursor) return
    geo = cursor.geo
    const from = bodyCenterPhysical(geo)
    const down = await fixture.button('down', cursor.pid)
    record('落地：慢拖按下被 Renderer 接受', down?.ok === true, JSON.stringify(down))
    if (!down?.ok) return
    const searchFrom = app.stdout.length
    await moveSlowly(fixture, from, { x: from.x, y: from.y + Math.round(100 * geo.scale) }, 20, 55)
    await delay(260)
    const releasedAt = Date.now()
    await fixture.button('up')
    const started = await app.waitFor('performance:tumble:(soft|stagger|tumble)', 3000, searchFrom)
    const severity = started?.match?.[1] ?? null
    record('F1 慢拖向下 100 DIP + 静置 250ms → stagger（不误判完整 tumble）', severity === 'stagger',
      started ? `${severity} · ${started.line.trim().slice(-90)}` : '3s 内没有表演开始',
      { severity, msToStart: started ? started.at - releasedAt : null })
    const landed = app.find('interact:landed', searchFrom)
    record('慢拖松手后立即上报落地（无陈旧滑行）', landed !== null && landed.at - releasedAt < 500,
      landed ? `landed→start Δ=${started ? started.at - landed.at : 'n/a'}ms，松手→landed=${landed.at - releasedAt}ms` : '未看到 landed')
    await app.waitFor('performance:tumble:cleared:', 3000, searchFrom)
    await fixture.cursor(from.x - 40, from.y - 20)
    await delay(260)

    // 子用例 2：快速横拖 80 DIP 后保持不动 250ms 再松手 → 速度陈旧为 0，stagger 且立即落地（F2）。
    cursor = await bringPetUnderCursor(app, fixture, '停顿释放')
    if (!cursor) return
    geo = cursor.geo
    const from2 = bodyCenterPhysical(geo)
    const search2 = app.stdout.length
    const down2 = await fixture.button('down', cursor.pid)
    if (!down2?.ok) return record('落地：停顿释放按下', false, JSON.stringify(down2))
    await moveSlowly(fixture, from2, { x: from2.x + Math.round(80 * geo.scale), y: from2.y }, 4, 14)
    await delay(260)
    const releasedAt2 = Date.now()
    await fixture.button('up')
    const started2 = await app.waitFor('performance:tumble:(soft|stagger|tumble)', 2500, search2)
    const landed2 = await app.waitFor('interact:landed', 600, search2)
    const severity2 = started2?.match?.[1] ?? null
    record('F2 快拖 80 DIP 后停住 250ms 再松手 → 不抛出、判 stagger', severity2 === 'stagger',
      started2 ? `${severity2}，松手→tumble 开始 ${started2.at - releasedAt2}ms` : '未看到表演开始',
      { landedDelay: landed2 ? landed2.at - releasedAt2 : null, severity2 })
    record('F2 松手后已在停顿中，landed 不被旧速度推迟', landed2 !== null && landed2.at - releasedAt2 < 350,
      landed2 ? `松手→landed=${landed2.at - releasedAt2}ms` : '未看到 landed')
    await app.waitFor('performance:tumble:cleared:', 3000, search2)
    await fixture.cursor(from2.x - 40, from2.y - 20)
    await delay(280)

    // 子用例 3：快速左甩 ≥420 DIP/s → 完整 tumble，约 1.7s 后自动清除。
    cursor = await bringPetUnderCursor(app, fixture, '快甩')
    if (!cursor) return
    geo = cursor.geo
    const from3 = bodyCenterPhysical(geo)
    const search3 = app.stdout.length
    // 左甩前光标正在角色身体中心；按下后 5 步 × 12ms 左移 150 DIP。
    if (from3.x - Math.round(150 * geo.scale) < Math.round(170 * geo.scale) + 20) {
      // 太靠左时改为向右快速甩出，保证有足够位移。
      const down3 = await fixture.button('down', cursor.pid)
      if (!down3?.ok) return record('落地：快甩按下', false, JSON.stringify(down3))
      await moveSlowly(fixture, from3, { x: from3.x + Math.round(150 * geo.scale), y: from3.y - 20 }, 5, 12)
      await fixture.button('up')
    } else {
      const down3 = await fixture.button('down', cursor.pid)
      if (!down3?.ok) return record('落地：快甩按下', false, JSON.stringify(down3))
      await moveSlowly(fixture, from3, { x: from3.x - Math.round(150 * geo.scale), y: from3.y }, 5, 12)
      await fixture.button('up')
    }
    const started3 = await app.waitFor('performance:tumble:(soft|stagger|tumble)', 3500, search3)
    const severity3 = started3?.match?.[1] ?? null
    record('快速甩出触发完整 tumble', severity3 === 'tumble',
      started3 ? started3.line.trim().slice(-95) : '3.5s 内未看到表演开始')
    capture(`${scenarioPrefix}tumble-start.png`)
    const cleared3 = await app.waitFor('performance:tumble:cleared:expired', 4500, search3)
    const duration3 = cleared3 && started3 ? cleared3.at - started3.at : null
    record('完整 tumble 自动到期清除（约 1.7s）', duration3 !== null && duration3 >= 1400 && duration3 <= 2200,
      duration3 === null ? '未看到到期清除' : `tumble→clear=${duration3}ms`)
    capture(`${scenarioPrefix}tumble-after.png`)
  } finally {
    await app.stop()
  }
}

async function waitCuddleApproach(app, cursorDip, targetDip, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let latest = null
  while (Date.now() < deadline) {
    latest = app.latestProbe()
    if (latest) {
      const cx = latest.window.x + latest.mask.x + latest.mask.width / 2
      const cy = latest.window.y + latest.mask.y + latest.mask.height / 2
      if (Math.hypot(cx - targetDip.x, cy - targetDip.y) <= 14) return { geo: latest, center: { x: cx, y: cy } }
    }
    await delay(80)
  }
  return null
}

async function runCuddle(fixture) {
  const app = new AppRun('cuddle')
  try {
    await fixture.cursor(Math.round(WORK_DIP.width * 0.7) * 2, Math.round(WORK_DIP.height * 0.6) * 2)
    await primeSystemInput(fixture)
    const shown = await app.waitFor('show:shown:3', 15000)
    record('抱鼠标：桌宠显示', shown !== null, shown?.line ?? '未显示')
    if (!shown) return
    await app.waitFor('mask-uploaded:64:atlas=', 5000)
    const scale = app.latestProbe()?.scale ?? 2
    const cursorDip = { x: Math.round(WORK_DIP.width * 0.664), y: Math.round(WORK_DIP.height * 0.532) }
    const cursorPhys = { x: Math.round(cursorDip.x * scale), y: Math.round(cursorDip.y * scale) }
    await fixture.cursor(cursorPhys.x, cursorPhys.y)
    await primeSystemInput(fixture)
    const started = await app.waitFor('performance:cuddle:start', 6000)
    if (!started) {
      record('抱鼠标：光标静止 1.5s（fast）后触发', false, '6s 内未看到 cuddle:start；最近日志：' + app.lines().slice(-3).join(' | ').slice(0, 240))
      return
    }
    record('抱鼠标：光标静止后自动触发', true, started.line.trim().slice(-95))
    const side = /side=(\w+)/.exec(started.line)?.[1]
    const locked = /cursor=(-?\d+),(-?\d+)/.exec(started.line)
    const lock = locked ? { x: Number(locked[1]), y: Number(locked[2]) } : cursorDip
    const cuddleScale = (app.latestProbe()?.mask.width ?? 176) / 176
    const cuddleDx = cuddleScale <= 1 ? 86 : Math.max(86, Math.ceil(88 * cuddleScale + 4))
    const target = side === 'left'
      ? { x: lock.x - cuddleDx, y: lock.y + 34 }
      : { x: lock.x + cuddleDx, y: lock.y + 34 }
    const arrived = await waitCuddleApproach(app, lock, target, 4000)
    record('抱鼠标：可见地走到光标侧旁（窗口中心到目标 ±14 DIP）', arrived !== null,
      arrived ? `side=${side} center=${arrived.center.x},${arrived.center.y} target=${target.x},${target.y}` : '4s 内未到达目标附近',
      { target, side })
    // 让 holding 姿势至少出现 0.4s 再截图。
    await delay(450)
    capture(`${scenarioPrefix}cuddle-holding.png`)
    const geo = arrived?.geo ?? app.latestProbe()
    if (geo) {
      const probeWin = await fixture.windowAt(cursorPhys.x, cursorPhys.y)
      const petHwnd = geo.hwnd.toLowerCase()
      const hitsOwnWindow = probeWin !== null && String(probeWin.rootHwnd).toLowerCase() === petHwnd
      record('抱鼠标：光标处窗口强制穿透（命中下层而非桌宠）', probeWin !== null && !hitsOwnWindow,
        `cursorWindow rootHwnd=${probeWin?.rootHwnd ?? 'null'} rootClass=${probeWin?.rootClass ?? ''} petHwnd=${geo.hwnd}`,
        { probeWin })
      if (probeWin && !hitsOwnWindow) {
        // 真实点击下层（光标位于桌面空白区）；点击会重置系统空闲并应唤醒/退出抱抱。
        await delay(120)
        const search = app.stdout.length
        const down = await fixture.button('down', probeWin.rootPid)
        await delay(60)
        const up = await fixture.button('up')
        record('抱鼠标：真实按下穿透到下层应用', down?.ok === true && up?.ok === true, `down=${JSON.stringify(down)} up=${JSON.stringify(up)}`)
        const cleared = await app.waitFor('performance:cuddle:cleared:user-input', 1500, search)
        record('抱鼠标：用户输入在一个 tick 级窗口内结束抱抱', cleared !== null,
          cleared ? cleared.line.trim().slice(-85) : '未看到 cuddle:cleared:user-input')
        await delay(260)
      }
    }
    // 等 Renderer 收到 null 后回到普通移动；移动光标到角色中心应恢复命中。
    await delay(350)
    const restored = await bringPetUnderCursor(app, fixture, '抱抱后命中恢复')
    record('抱鼠标：结束后命中恢复，可再次抓住角色', restored !== null,
      restored ? `hit=1 hwnd=${restored.geo.hwnd} pid=${restored.pid}` : '未恢复命中')
    capture(`${scenarioPrefix}cuddle-after.png`)
  } finally {
    await app.stop()
  }
}

async function runPeek(fixture, sideWanted) {
  const tag = sideWanted === 'left' ? 'peek-left' : 'peek-right'
  scenarioPrefix = `${tag}-`
  const app = new AppRun(tag)
  try {
    await fixture.cursor(Math.round(WORK_DIP.width * 0.7) * 2, Math.round(WORK_DIP.height * 0.6) * 2)
    await primeSystemInput(fixture)
    const shown = await app.waitFor('show:shown:3', 15000)
    record(`${tag}：桌宠显示`, shown !== null, shown?.line ?? '未显示')
    if (!shown) return
    await app.waitFor('mask-uploaded:64:atlas=', 5000)
    const scale = app.latestProbe()?.scale ?? 2
    // 先把角色搬到目标半区（拖拽会重新重置系统空闲），再把光标放到不可达角落，
    // 这样 cuddle 的 chooseCuddleTarget 返回 null，不会抢在 peek 前靠近并改变角色半区。
    const placedX = sideWanted === 'left' ? Math.round(WORK_DIP.width * 0.3) : Math.round(WORK_DIP.width * 0.84)
    let cursor = await bringPetUnderCursor(app, fixture, `${tag} 摆放角色`)
    if (!cursor) return
    let geo = cursor.geo
    const centerX = geo.window.x + geo.mask.x + geo.mask.width / 2
    if (Math.abs(centerX - placedX) > 60) {
      const from = bodyCenterPhysical(geo)
      const moveSearch = app.stdout.length
      const down = await fixture.button('down', cursor.pid)
      if (!down?.ok) return record(`${tag}：摆放角色按下`, false, JSON.stringify(down))
      await moveSlowly(fixture, from, { x: from.x + Math.round((placedX - centerX) * geo.scale), y: from.y }, 18, 48)
      await delay(260)
      await fixture.button('up')
      await app.waitFor('performance:tumble:cleared:', 3000, moveSearch)
      await delay(260)
      geo = app.latestProbe() ?? geo
      cursor = await bringPetUnderCursor(app, fixture, `${tag} 摆放确认`)
      if (!cursor) return
      geo = cursor.geo
    }
    const finalCenterX = geo.window.x + geo.mask.x + geo.mask.width / 2
    record(`${tag}：角色位于${sideWanted === 'left' ? '左' : '右'}半区`, Math.abs(finalCenterX - placedX) <= 70,
      `centerX=${finalCenterX} 目标≈${placedX} 工作区中线=${WORK_DIP.x + WORK_DIP.width / 2}`)
    const cornerDip = { x: WORK_DIP.x + 4, y: WORK_DIP.y + 4 }
    const cursorPhys = { x: Math.round(cornerDip.x * scale), y: Math.round(cornerDip.y * scale) }
    await fixture.cursor(cursorPhys.x, cursorPhys.y)
    await primeSystemInput(fixture)
    const peekSearch = app.stdout.length
    const peekStart = await app.waitFor('performance:peek:start', 30000, peekSearch)
    if (!peekStart) {
      record(`${tag}：系统空闲达到阈值后开始窥边`, false, '未看到 peek:start')
      return
    }
    const side = /side=(\w+)/.exec(peekStart.line)?.[1]
    record(`${tag}：空闲阈值后选择目标边缘（期望 ${sideWanted}）`, side === sideWanted,
      `${peekStart.line.trim().slice(-90)}（角色 centerX=${finalCenterX}）`)
    const hidden = await app.waitFor('performance:peek:phase:approach->hidden:arrived', 6500, peekStart.end)
    record(`${tag}：approach 到达并可验证地切到 hidden`, hidden !== null,
      hidden ? `${hidden.line.trim().slice(-90)}（${hidden.at - peekStart.at}ms 到达）` : '6.5s 内未收到 peek-arrived')
    if (!hidden) return
    await delay(500)
    const geoHidden = await app.waitProbe(p => p.at >= hidden.at, 3000)
    if (geoHidden) {
      const rightClampX = sideWanted === 'right' ? WORK_DIP.x + WORK_DIP.width - 320 : WORK_DIP.x
      const topY = WORK_DIP.y
      record(`${tag}：稳态原生窗口仍夹在工作区内（x=${rightClampX},y=${topY}）`,
        geoHidden.window.x === rightClampX && geoHidden.window.y === topY && geoHidden.window.width === 320 && geoHidden.window.height === 336,
        `win=${geoHidden.window.x},${geoHidden.window.y},${geoHidden.window.width},${geoHidden.window.height}（工作区 DIP ${WORK_DIP.x},${WORK_DIP.y},${WORK_DIP.width}×${WORK_DIP.height}）`,
        { geoHidden })
      capture(`${scenarioPrefix}hidden.png`)
      // 记录 hidden 起点后约 1.35 秒内所有 probe 窗口坐标：覆盖首次局部探头时段，窗口必须不动。
      const hiddenStart = Date.now()
      const samples = []
      while (Date.now() - hiddenStart < 1350) {
        const p = app.latestProbe()
        if (p) samples.push({ at: Date.now(), x: p.window.x, y: p.window.y })
        await delay(120)
      }
      const unique = [...new Set(samples.map(s => `${s.x},${s.y}`))]
      record(`${tag}：稳态期间窗口不随局部探头移动`, unique.length <= 1,
        `采样 ${samples.length} 个点，窗口坐标集合=[${unique.join(' ')}]`)
      capture(`${scenarioPrefix}hidden-late.png`)
    } else {
      record(`${tag}：读取 hidden 探针几何`, false, '未取到 probe 行')
    }
    // 光标移动 >3 DIP 唤醒：应切到 retreat，并在超时前由 Renderer 回报清除。
    const wakeSearch = app.stdout.length
    const wakeAt = Date.now()
    await fixture.cursor(cursorPhys.x + Math.round(12 * scale), cursorPhys.y)
    const retreat = await app.waitFor('performance:peek:phase:hidden->retreat:', 2000, wakeSearch)
    record(`${tag}：光标移动 >3 DIP 在下一 tick 转入 retreat`, retreat !== null,
      retreat ? `${retreat.line.trim().slice(-90)}（移动后 ${retreat.at - wakeAt}ms）` : '2s 内未看到 enter retreat')
    const cleared = await app.waitFor('performance:peek:cleared:retreated', 4500, wakeSearch)
    const retreatMs = cleared && retreat ? cleared.at - retreat.at : null
    record(`${tag}：Renderer 撤回完成并清除计划`, cleared !== null,
      cleared ? `retreat→retreated clear ${retreatMs}ms` : '4.5s 内未收到 retreated',
      { retreatMs })
    if (retreatMs !== null) {
      record(`${tag}：撤回耗时达到约 0.4–0.6s 的醒来目标`, retreatMs >= 350 && retreatMs <= 720,
        `实测 retreat→clear=${retreatMs}ms（0.4–0.6s 目标，含 100ms tick/RPC 余量放至 ≤720ms；超时兜底 fast=2000ms）`, { retreatMs })
    }
    await delay(420)
    const geoAfter = app.latestProbe()
    if (geoAfter) {
      record(`${tag}：清除后角色回到正常活动区（窗口仍在工作区，渲染恢复完整）`,
        geoAfter.window.x >= WORK_DIP.x && geoAfter.window.y >= WORK_DIP.y &&
        geoAfter.window.x + geoAfter.window.width <= WORK_DIP.x + WORK_DIP.width &&
        geoAfter.window.y + geoAfter.window.height <= WORK_DIP.y + WORK_DIP.height,
        `win=${geoAfter.window.x},${geoAfter.window.y},${geoAfter.window.width},${geoAfter.window.height}`)
    }
    capture(`${scenarioPrefix}after-retreat.png`)
    // 移动光标到角色中心，验证命中已恢复。
    const restored = await bringPetUnderCursor(app, fixture, `${tag} 撤回后命中恢复`)
    record(`${tag}：撤回后角色可再次命中`, restored !== null,
      restored ? `hit=1 hwnd=${restored.geo.hwnd} pid=${restored.pid}` : '未恢复命中')
    const secondPeek = app.find('performance:peek:start', wakeSearch)
    record(`${tag}：醒来后冷却期内不立刻重新躲藏`, secondPeek === null, secondPeek ? secondPeek.line.trim().slice(-80) : '未在本次运行内重复触发')
  } finally {
    scenarioPrefix = ''
    await app.stop()
  }
}

function probeCenterDip(probe) {
  return probe
    ? { x: probe.window.x + probe.mask.x + probe.mask.width / 2, y: probe.window.y + probe.mask.y + probe.mask.height / 2 }
    : null
}

/**
 * 拖拽下边界/角落回归：真实按住角色拖到工作区底部与左右下角，确认可见角色能贴近任务栏上沿，
 * 并且松手、表演结束后不会弹回旧的保守边界（旧实现中心最低只能到 workBottom-160 DIP）。
 * 当前默认角色缩放 1.0×，画布 176 DIP，允许中心到达工作区边缘内 92 DIP（4 DIP 安全余量）。
 */
async function runDragBounds(fixture) {
  scenarioPrefix = 'drag-bounds-'
  const app = new AppRun('drag-bounds')
  try {
    await fixture.cursor(Math.round(WORK_DIP.width * 0.7) * 2, Math.round(WORK_DIP.height * 0.6) * 2)
    await primeSystemInput(fixture)
    const shown = await app.waitFor('show:shown:3', 15000)
    record('拖拽边界：桌宠显示', shown !== null, shown?.line ?? '未显示')
    if (!shown) return
    await app.waitFor('mask-uploaded:64:atlas=', 5000)
    const scale = app.latestProbe()?.scale ?? 2
    const characterScale = (app.latestProbe()?.mask.width ?? 176) / 176
    const margin = Math.max(92, Math.ceil(88 * characterScale + 2))
    const cases = [
      { name: '底部中央', desired: { x: WORK_DIP.x + WORK_DIP.width / 2, y: WORK_DIP.y + WORK_DIP.height + 24 }, expect: { x: WORK_DIP.x + WORK_DIP.width / 2, y: WORK_DIP.y + WORK_DIP.height - margin } },
      { name: '左下角', desired: { x: WORK_DIP.x + 20, y: WORK_DIP.y + WORK_DIP.height + 24 }, expect: { x: WORK_DIP.x + margin, y: WORK_DIP.y + WORK_DIP.height - margin } },
      { name: '右下角', desired: { x: WORK_DIP.x + WORK_DIP.width - 20, y: WORK_DIP.y + WORK_DIP.height + 24 }, expect: { x: WORK_DIP.x + WORK_DIP.width - margin, y: WORK_DIP.y + WORK_DIP.height - margin } },
    ]
    for (const item of cases) {
      const cursor = await bringPetUnderCursor(app, fixture, `拖拽边界 ${item.name}`)
      if (!cursor) return
      const startCenter = probeCenterDip(cursor.geo)
      const from = bodyCenterPhysical(cursor.geo)
      const to = { x: Math.round(item.desired.x * scale), y: Math.round(item.desired.y * scale) }
      const search = app.stdout.length
      const down = await fixture.button('down', cursor.pid)
      if (!down?.ok) {
        record(`拖拽边界 ${item.name}：按下`, false, JSON.stringify(down))
        continue
      }
      await moveSlowly(fixture, from, to, 28, 18)
      await delay(260)
      const during = await app.waitProbe(p => {
        const c = probeCenterDip(p)
        return c !== null && Math.hypot(c.x - item.expect.x, c.y - item.expect.y) <= 10
      }, 900)
      const duringCenter = probeCenterDip(during)
      const duringOk = duringCenter !== null &&
        Math.hypot(duringCenter.x - item.expect.x, duringCenter.y - item.expect.y) <= 10
      record(`拖拽边界 ${item.name}：可见角色到达工作区下边界附近`, duringOk,
        duringCenter ? `期望中心≈(${item.expect.x},${item.expect.y})，实际≈(${duringCenter.x},${duringCenter.y})，起点=(${startCenter.x},${startCenter.y})` : '未取到 probe',
        { expected: item.expect, observed: duringCenter, window: during?.window, mask: during?.mask })
      if (during?.window) {
        const insideWork = during.window.x >= WORK_DIP.x && during.window.y >= WORK_DIP.y &&
          during.window.x + during.window.width <= WORK_DIP.x + WORK_DIP.width &&
          during.window.y + during.window.height <= WORK_DIP.y + WORK_DIP.height
        record(`拖拽边界 ${item.name}：原生窗口仍在工作区内`, insideWork,
          `win=${during.window.x},${during.window.y},${during.window.width},${during.window.height}`)
      }
      await delay(80)
      await fixture.button('up')
      await app.waitFor('performance:tumble:cleared:', 3500, search)
      await delay(420)
      const afterProbe = app.latestProbe()
      const afterCenter = probeCenterDip(afterProbe)
      const afterOk = afterCenter !== null && duringCenter !== null &&
        Math.hypot(afterCenter.x - duringCenter.x, afterCenter.y - duringCenter.y) <= 12
      record(`拖拽边界 ${item.name}：松手与表演结束后不弹回旧边界`, afterOk,
        afterCenter && duringCenter
          ? `松手后=(${afterCenter.x},${afterCenter.y})，松手前=(${duringCenter.x},${duringCenter.y})，位置差≈${Math.round(Math.hypot(afterCenter.x - duringCenter.x, afterCenter.y - duringCenter.y))} DIP`
          : '缺少位置采样')
      await fixture.cursor(to.x - 20, Math.max(0, to.y - 40))
      await primeSystemInput(fixture)
      await delay(180)
    }
  } finally {
    scenarioPrefix = ''
    await app.stop()
  }
}

const fixture = new InputFixture()
const ready = await fixture.init()
if (!ready) {
  console.error('input-fixture 未 ready')
  process.exit(2)
}
try {
  if (mode === 'landing' || mode === 'all') await runLanding(fixture)
  if (mode === 'cuddle' || mode === 'all') await runCuddle(fixture)
  if (mode === 'peek-right' || mode === 'all') await runPeek(fixture, 'right')
  if (mode === 'peek-left' || mode === 'all') await runPeek(fixture, 'left')
  if (mode === 'drag-bottom' || mode === 'all') await runDragBounds(fixture)
} finally {
  fixture.close()
}
const summary = {
  mode, at: new Date().toISOString(), total: results.length,
  passed: results.filter(r => r.ok).length, failed: results.filter(r => !r.ok).length,
  results, artifacts,
}
writeFileSync(join(outDir, `summary-${mode.replace(/[^a-z-]/g, '')}.json`), JSON.stringify(summary, null, 2), 'utf8')
process.stdout.write(`\nSUMMARY ${summary.passed}/${summary.total} passed, ${summary.failed} failed\n`)
process.exit(summary.failed === 0 ? 0 : 1)

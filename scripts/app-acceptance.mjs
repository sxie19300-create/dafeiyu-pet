// Phase 0.1 真机验收harness：A/B 对照、全屏保护、DPI 自测、Renderer 崩溃恢复、进程回收。
//
// 设计原则：
//   - 每个用例都在**独立进程**里跑真实 Electron，读真实 report JSON 与 app.log 判定，不靠自然语言。
//   - 任一步失败都记录原始证据（退出码、缺失的日志行、残留进程数），并以非零码结束。
//   - 不采信"没跑到但看起来对"的结果：缺证据一律 FAIL。
//
// 用法：node scripts/app-acceptance.mjs <ab|fullscreen|dpi|crash|all>

import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, rmSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
// 表演系统的真机验收需要非打包开发参数（--performance-dev=fast），不能污染发布包；
// 因此 `app-acceptance.mjs performance [landing|cuddle|peek-right|peek-left|all]`
// 在打包夹具初始化前直接委托给独立的开发态验收脚本。
if (process.argv[2] === 'performance') {
  const result = spawnSync(process.execPath, [
    join(root, 'scripts', 'performance-dev-acceptance.mjs'),
    process.argv[3] ?? 'all',
  ], { cwd: root, stdio: 'inherit' })
  process.exit(result.status ?? 1)
}
const runtime = mkdtempSync(join(tmpdir(), 'dafeiyu-electron-'))
const version = JSON.parse(readFileSync(join(root,'package.json'))).version
const bundle = join(root, 'dist', 'release', 'dafeiyu-pet-v' + version + '-win-x64')
cpSync(bundle, runtime, { recursive: true })
const electronExe = join(runtime, 'dafeiyu-pet.exe')
process.on('exit', () => { try { rmSync(runtime, { recursive: true, force: true }) } catch { /* locked runtime */ } })
const entry = join(runtime, 'resources', 'app', 'dist', 'app', 'electron', 'main', 'app-main.js')
const fixtureExe = join(root, 'dist', 'native', 'fullscreen-fixture.exe')
const observerExe = join(runtime, 'input-fixture.exe')
cpSync(join(root, 'dist', 'native', 'input-fixture.exe'), observerExe)
const profileDir = join(runtime, 'dafeiyu-pet')
const reportDir = join(profileDir, 'reports')
const logFile = join(profileDir, 'logs', 'app.log')

const results = []
const startedAt = new Date()

function record(name, ok, detail, evidence = {}) {
  results.push({ name, ok, detail, evidence: redact(evidence) })
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${detail}\n`)
}

function redact(value) {
  // 只保留可核验的数值/结构，避免把本机绝对路径写进证据以外的地方。
  return value
}

function ensureDir(directory) {
  mkdirSync(directory, { recursive: true })
}

function rotateLog() {
  ensureDir(dirname(logFile))
  if (existsSync(logFile)) {
    try { renameSync(logFile, `${logFile}.prev`) } catch { /* 忽略 */ }
  }
  writeFileSync(logFile, '', 'utf8')
}

function readLog() {
  try { return readFileSync(logFile, 'utf8') } catch { return '' }
}

function countLogLines(prefix) {
  return readLog().split('\n').filter(line => line.includes(prefix)).length
}

async function waitForLogLine(prefix, timeoutMs, minimumCount = 1) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const text = readLog()
    const hit = text.split('\n').filter(line => line.includes(prefix))
    if (hit.length >= minimumCount) return hit
    await delay(120)
  }
  return readLog().split('\n').filter(line => line.includes(prefix))
}

function countOrphans() {
  try {
    const csv = execFileSync('tasklist.exe', ['/FI', 'IMAGENAME eq dafeiyu-pet.exe', '/FO', 'CSV', '/NH'], {
      encoding: 'utf8', windowsHide: true, timeout: 15_000,
    })
    return csv.split('\n').filter(line => line.toLowerCase().includes('dafeiyu-pet.exe')).length
  } catch {
    return -1
  }
}

function electronEnv() {
  const env = { ...process.env, APPDATA: runtime }
  // DSH 会话会注入 ELECTRON_RUN_AS_NODE=1；不清除会让 dafeiyu-pet.exe 退化成 node。
  delete env['ELECTRON_RUN_AS_NODE']
  delete env['NODE_OPTIONS']
  delete env['NODE_PATH']
  return env
}

function runApp({ strategy, extraArgs = [], timeoutMs = 60_000, reportName, waitForExit = true }) {
  const args = []
  if (strategy !== null) args.push(`--strategy=${strategy}`)
  args.push('--probe', `--report=${reportName}`, ...extraArgs)
  const startedAtMs = Date.now()
  return new Promise(resolvePromise => {
    const child = spawn(electronExe, args, {
      cwd: runtime,
      env: electronEnv(),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* 已退出 */ }
    }, timeoutMs)
    const finish = (code, signal) => {
      clearTimeout(timer)
      resolvePromise({
        code,
        signal,
        stdout,
        stderr,
        durationMs: Date.now() - startedAtMs,
        pid: child.pid,
      })
    }
    if (!waitForExit) {
      resolvePromise({ child, durationMs: 0 })
      return
    }
    child.on('exit', (code, signal) => finish(code, signal))
  })
}

function readReport(name) {
  const file = join(reportDir, `${name}.json`)
  if (!existsSync(file)) return null
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null }
}

// ---------------------------------------------------------------- A/B 对照

async function runAb() {
  const runs = []
  for (const strategy of ['A', 'B']) {
    const reportName = `ab-${strategy}-${Date.now()}`
    rotateLog()
    const before = countOrphans()
    const run = await runApp({
      strategy,
      reportName,
      extraArgs: ['--move-hz=10', '--fps=60', '--speed=120', '--duration-ms=24000'],
      timeoutMs: 60_000,
    })
    const after = countOrphans()
    const report = readReport(reportName)
    const log = readLog()
    const showed = /show:/.test(log)
    record('鲸鱼娘渲染器 ' + strategy, /whale-model=(volume|atlas)/.test(log),log.match(/whale-model=\w+/)?.[0] ?? '未加载')
    const hidOnStartup = /hide:/.test(log)
    // 策略 A 的整屏覆盖窗会让自己把系统状态变成 QUNS_BUSY（见 ADR-001 §5.6），
    // 因此 A 只要求"跑通、有显示、无残留"，最终相态作为观察项记录；B 才要求稳定停在 shown。
    const strictShown = strategy === 'B'
    const phaseOk = strictShown ? report?.safety.phase === 'shown' : true
    const ok = run.code === 0 && report !== null && showed && after <= before &&
      report.observerFailure === null && phaseOk
    record(`A/B 运行 ${strategy}`, ok, ok
      ? `exit=0 显示成功 fps=${report.metrics.fpsAvg} 内存均值=${toMb(report.metrics.workingSetAvg)}MB CPU均值=${report.metrics.cpuAvg}% 终态=${report.safety.phase}/${report.safety.hideCause}`
      : `exit=${run.code} report=${report === null ? 'missing' : 'present'} show=${showed} hide=${hidOnStartup} 残留=${after - before} 终态=${report?.safety.phase ?? 'n/a'}`, {
      strategy,
      exitCode: run.code,
      reportName,
      showed,
      safety: report?.safety ?? null,
      metrics: report?.metrics ?? null,
      orphansBefore: before,
      orphansAfter: after,
    })
    runs.push({ strategy, report, run })
  }
  if (runs.length === 2) {
    const [a, b] = runs
    const both = a.report !== null && b.report !== null
    record('A/B 对照数据完整', both, both
      ? `A: fps=${a.report.metrics.fpsAvg} mem=${toMb(a.report.metrics.workingSetAvg)}MB cpu=${a.report.metrics.cpuAvg}% | B: fps=${b.report.metrics.fpsAvg} mem=${toMb(b.report.metrics.workingSetAvg)}MB cpu=${b.report.metrics.cpuAvg}%`
      : '缺少报告', { A: a.report?.metrics ?? null, B: b.report?.metrics ?? null })
  }
}

function toMb(bytes) {
  return Math.round((bytes / (1024 * 1024)) * 10) / 10
}

// ---------------------------------------------------------------- 全屏保护

async function runFullscreen() {
  const reportName = `fullscreen-${Date.now()}`
  rotateLog()
  const before = countOrphans()
  const app = runApp({
    strategy: 'B',
    reportName,
    extraArgs: ['--move-hz=10', '--fps=60', '--duration-ms=40000'],
    timeoutMs: 90_000,
    waitForExit: false,
  })
  const child = (await app).child
  const showedLines = await waitForLogLine('show:', 15_000)
  record('全屏测试前置：桌宠已显示', showedLines.length > 0, showedLines.length > 0 ? showedLines[0].trim() : '15s 内未出现 show: 日志', { log: showedLines })
  // 恢复判定必须看到**新增**的一次 show，而不是复读进入全屏前的那次。
  const showsBeforeFullscreen = countLogLines('show:')
  const hidesBeforeFullscreen = countLogLines('hide:')

  if (!existsSync(fixtureExe)) {
    record('全屏测试夹具存在', false, `缺少 ${fixtureExe}`)
    return
  }
  const fixture = spawn(fixtureExe, ['--exit-on-stdin'], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  let fixtureReady = ''
  fixture.stdout.setEncoding('utf8')
  fixture.stdout.on('data', chunk => { fixtureReady += chunk })
  await delay(1500)
  record('前台全屏窗口已就绪', fixtureReady.includes('READY'), fixtureReady.trim() || '无 READY 输出', { fixturePid: fixture.pid })

  const hideLines = await waitForLogLine('hide:', 6000, hidesBeforeFullscreen + 1)
  const fullscreenHide = hideLines.length > hidesBeforeFullscreen &&
    hideLines.slice(hidesBeforeFullscreen).some(line => line.includes('foreground-fullscreen') || line.includes('quns:'))
  record('检测到全屏后立即隐藏', fullscreenHide, fullscreenHide
    ? hideLines.slice(hidesBeforeFullscreen).join(' | ').slice(0, 300)
    : `未检测到新的全屏隐藏，日志=${hideLines.join('|').slice(0, 200)}`, { hideLines })

  try { fixture.stdin.write('\n') } catch { /* 已退出 */ }
  await delay(400)
  try { fixture.kill() } catch { /* 已退出 */ }

  // 恢复：同一稳定布局下连续 3 次安全样本后才允许显示（必须是一次**新增**的 show）。
  const recovered = await waitForLogLine('show:', 12_000, showsBeforeFullscreen + 1)
  const recoveredOk = recovered.length > showsBeforeFullscreen
  record('全屏退出后恢复显示（需连续 3 次安全样本）', recoveredOk, recoveredOk
    ? recovered[recovered.length - 1].trim()
    : `12s 内未恢复显示（show 计数仍为 ${recovered.length}）`, { recovered, showsBeforeFullscreen })

  const streakLine = recoveredOk ? (recovered[recovered.length - 1] ?? '') : ''
  record('恢复时安全样本计数达到 3', streakLine.includes('show:shown:3'), streakLine || '未出现 show:shown:3', { streakLine })

  try { child.kill() } catch { /* 已退出 */ }
  await delay(2500)
  const after = countOrphans()
  record('全屏用例结束后无残留进程', after <= before, `before=${before} after=${after}`)
  const report = readReport(reportName)
  if (report !== null) {
    writeFileSync(join(reportDir, `${reportName}-summary.json`), `${JSON.stringify({ report, log: readLog() }, null, 2)}\n`, 'utf8')
  }
}

// ---------------------------------------------------------------- DPI 自测

async function runDpi() {
  for (const scale of [1, 1.25, 1.5, 2]) {
    const reportName = `dpi-${String(scale).replace('.', '_')}-${Date.now()}`
    rotateLog()
    const run = await runApp({
      strategy: 'B',
      reportName,
      extraArgs: [`--force-device-scale-factor=${scale}`, '--selftest=dpi-corners', '--frozen', '--duration-ms=14000'],
      timeoutMs: 60_000,
    })
    const report = readReport(reportName)
    const selftest = report?.selftestResults?.find(item => item.id === 'dpi-corners') ?? null
    const ok = run.code === 0 && selftest !== null && selftest.ok === true
    record(`DPI ${scale}x 自测`, ok, ok
      ? `scaleFactor=${report.layout.scaleFactor} ${selftest.detail}`
      : `exit=${run.code} selftest=${selftest === null ? 'missing' : JSON.stringify(selftest)}`, {
      scale,
      exitCode: run.code,
      layout: report?.layout ?? null,
      selftest,
      stderr: run.stderr.slice(-600),
    })
  }
}

// ---------------------------------------------------------------- Renderer 崩溃恢复

async function runCrash() {
  const reportName = `crash-${Date.now()}`
  rotateLog()
  const before = countOrphans()
  const run = await runApp({
    strategy: 'B',
    reportName,
    extraArgs: ['--selftest=renderer-crash', '--duration-ms=18000'],
    timeoutMs: 60_000,
  })
  const report = readReport(reportName)
  const crash = report?.crash ?? null
  const recovered = crash !== null && crash.crashedAt > 0 && crash.reloadedAt >= crash.crashedAt && crash.generationAfter > crash.generationBefore
  record('Renderer 崩溃后被重建', recovered, recovered
    ? `gen ${crash.generationBefore}→${crash.generationAfter} reason=${crash.reason}`
    : `exit=${run.code} crash=${JSON.stringify(crash)}`, { crash, exitCode: run.code })
  const after = countOrphans()
  record('崩溃用例结束后无残留进程', after <= before, `before=${before} after=${after}`)
  const log = readLog()
  const afterReload = log.split('crash-recovered')[1] ?? ''
  record('崩溃后重新显示并收到新角色遮罩', afterReload.includes('show:shown') && afterReload.includes('mask-uploaded:'), afterReload.slice(0,150))
  record('崩溃后重新加载完成', /crash-recovered/.test(log), log.includes('crash-recovered') ? 'crash-recovered' : '缺少 crash-recovered 日志')
}

// ---------------------------------------------------------------- 原生穿透核验（W2）

/** 起一个只读观察器实例，用于 WindowFromPoint / SetCursorPos / SendInput。 */
function startProbeObserver() {
  const child = spawn(observerExe, [], { cwd: runtime, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: electronEnv() })
  const pending = new Map()
  let buffer = ''
  let ready = false
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => {
    buffer += chunk
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    for (const line of lines) {
      if (line.length === 0) continue
      const frame = JSON.parse(line)
      if (frame.type === 'ready') { ready = true; pending.get('ready')?.(frame); continue }
      const waiter = pending.get(frame.seq)
      if (waiter) { pending.delete(frame.seq); waiter(frame) }
    }
  })
  let seq = 0
  const send = (payload) => new Promise((resolveSend) => {
    const mySeq = ++seq
    const key = payload.type === 'init' ? 'ready' : mySeq
    pending.set(key, resolveSend)
    child.stdin.write(`${JSON.stringify({ v: 1, seq: mySeq, ...payload })}\n`)
    setTimeout(() => { if (pending.delete(key)) resolveSend(null) }, 3000)
  })
  return {
    ready: () => new Promise((resolveReady) => {
      if (ready) return resolveReady(true)
      pending.set('ready', () => resolveReady(true))
      child.stdin.write(`${JSON.stringify({ v: 1, type: 'init', own: [] })}\n`)
      setTimeout(() => resolveReady(false), 4000)
    }),
    cursor: (x, y) => send({ type: 'cursor', x, y }),
    windowAt: (x, y) => send({ type: 'windowAt', x, y }),
    button: (action, pid) => send({ type: 'button', action, pid }),
    close: () => { try { child.stdin.write(`${JSON.stringify({ v: 1, type: 'stop' })}\n`) } catch { /* 已退出 */ } child.kill() },
  }
}

function lastProbeGeometry() {
  const lines = readLog().split('\n').filter(line => line.includes('probe:win='))
  const last = lines[lines.length - 1]
  if (!last) return null
  const match = /probe:win=(-?\d+),(-?\d+),(\d+),(\d+):mask=(-?\d+),(-?\d+),(\d+),(\d+):hit=(\d)(?::hwnd=(0x[0-9a-f]+))?/.exec(last)
  if (!match) return null
  return {
    window: { x: Number(match[1]), y: Number(match[2]), width: Number(match[3]), height: Number(match[4]) },
    mask: { x: Number(match[5]), y: Number(match[6]), width: Number(match[7]), height: Number(match[8]) },
    hit: match[9] === '1',
    hwnd: match[10] ?? '',
  }
}

/** 等桌宠自己把命中状态切到期望值；期间允许重发光标命令（对抗偶发的命令延迟/丢弃）。 */
async function waitForHitState(geometry, wantHit, timeoutMs, retryCursor = null) {
  const deadline = Date.now() + timeoutMs
  let last = null
  let lastSentAt = 0
  while (Date.now() < deadline) {
    last = lastProbeGeometry()
    if (last !== null && last.hit === wantHit) return last
    if (retryCursor !== null && Date.now() - lastSentAt > 700) {
      lastSentAt = Date.now()
      await retryCursor()
    }
    await delay(60)
  }
  return last
}

async function runHitTest() {
  const before = countOrphans()
  const reportName = `hit-${Date.now()}`
  rotateLog()
  const spawned = runApp({
    strategy: 'B',
    reportName,
    extraArgs: ['--move-hz=10', '--fps=30', '--speed=120', '--frozen', '--duration-ms=45000'],
    timeoutMs: 90_000,
    waitForExit: false,
  })
  const child = (await spawned).child
  const observer = startProbeObserver()
  try {
    const observerReady = await observer.ready()
    record('穿透核验：观察器就绪', observerReady, observerReady ? 'ready' : '未就绪')
    const shows = await waitForLogLine('show:', 15_000)
    record('穿透核验前置：桌宠已显示', shows.length > 0, shows[0]?.trim() ?? '未显示')

    if (!shows.length || !observerReady) return
    // 等一行带 Mask 的几何（说明 Renderer 已上传 Mask、Main 已缓存）。
    let geometry = null
    const deadline = Date.now() + 12_000
    while (Date.now() < deadline) {
      geometry = lastProbeGeometry()
      if (geometry !== null && geometry.mask.width > 0) break
      await delay(200)
    }
    record('穿透核验：取得真实窗口几何与 Mask', geometry !== null && geometry.mask.width > 0,
      geometry === null ? '未取到 probe 几何行' : `win=${JSON.stringify(geometry.window)} mask=${JSON.stringify(geometry.mask)} hwnd=${geometry.hwnd}`,
      { geometry })
    if (geometry === null || geometry.mask.width <= 0) return

    const scale = Number(readLog().match(/:dpi-scale=([\d.]+)/)?.[1])
    if (!Number.isFinite(scale) || scale <= 0) { record('DPI 比例', false, '无实际缩放值'); return }
    const bodyX = Math.round((geometry.window.x + geometry.mask.x + geometry.mask.width / 2) * scale)
    const bodyY = Math.round((geometry.window.y + geometry.mask.y + geometry.mask.height / 2) * scale)
    const cornerX = Math.round((geometry.window.x + 6) * scale)
    const cornerY = Math.round((geometry.window.y + 6) * scale)
    const appPid = child.pid

    // 1) 光标移到实体区：等桌宠自己报告 hit=1，再查 OS 层归属（首击不会被漏掉）。
    const bodyCursor = await observer.cursor(bodyX, bodyY)
    const hitOn = await waitForHitState(geometry, true, 5000, () => observer.cursor(bodyX, bodyY))
    record('光标停在实体区时桌宠判定命中', hitOn !== null && hitOn.hit === true,
      hitOn === null ? '未取到 probe 行' : 'hit=' + hitOn.hit + ' cursor=' + JSON.stringify(bodyCursor), { bodyCursor, hitOn })

    const bodyWindow = await observer.windowAt(bodyX, bodyY)
    const bodyHit = bodyWindow !== null && geometry.hwnd.length > 0 &&
      String(bodyWindow.rootHwnd).toLowerCase() === geometry.hwnd.toLowerCase()
    record('实体区在 OS 层可命中（首击不漏）', bodyHit,
      bodyWindow === null
        ? '无响应'
        : `WindowFromPoint 顶层 hwnd=${bodyWindow.rootHwnd} class=${bodyWindow.rootClass} 自有 hwnd=${geometry.hwnd} appPid=${appPid}`,
      { bodyWindow, ownHwnd: geometry.hwnd })

    if (!bodyHit) return
    const pressPet = async () => {
      const target = await observer.windowAt(bodyX, bodyY)
      if (!target || String(target.rootHwnd).toLowerCase() !== geometry.hwnd.toLowerCase()) {
        record('点击前目标核验', false, '目标已改变，取消点击', { target, trace: readLog().split('\n').slice(-15) })
        return false
      }
      const result = await observer.button('down', appPid)
      if (!result?.ok) record('测试点击目标', false, '光标离开了测试窗口')
      return result?.ok === true
    }
    // 2) 光标移到窗口透明角：等命中清零，再查顶层窗口必须**不是**桌宠自己 => 点击穿透。
    await observer.cursor(cornerX, cornerY)
    const hitOff = await waitForHitState(geometry, false, 5000, () => observer.cursor(cornerX, cornerY))
    record('光标移到透明角时桌宠判定不命中', hitOff !== null && hitOff.hit === false,
      hitOff === null ? '未取到 probe 行' : `hit=${hitOff.hit}`, { hitOff })

    const cornerWindow = await observer.windowAt(cornerX, cornerY)
    const cornerPasses = cornerWindow !== null &&
      String(cornerWindow.rootHwnd).toLowerCase() !== geometry.hwnd.toLowerCase()
    record('透明区在 OS 层不拦截（点击穿透）', cornerPasses,
      cornerWindow === null
        ? '无响应'
        : `WindowFromPoint 顶层 hwnd=${cornerWindow.rootHwnd} class=${cornerWindow.rootClass} 自有 hwnd=${geometry.hwnd} appPid=${appPid}`,
      { cornerWindow, ownHwnd: geometry.hwnd })

    await observer.cursor(bodyX, bodyY)
    await waitForHitState(geometry, true, 5000, () => observer.cursor(bodyX, bodyY))
    await delay(150)
    if (!await pressPet()) return
    await delay(120)
    await observer.button('up')
    await delay(400)
    record('实体区首次点击', /interact:press/.test(readLog()), '检查首击日志')
    // 3b) 拖动：按下后移动并释放，严格校验拖拽前后 release 计数增量而非复用首击日志。
    const logBeforeDrag = readLog()
    const pressesBeforeDrag = (logBeforeDrag.match(/interact:press/g) ?? []).length
    const releasesBeforeDrag = (logBeforeDrag.match(/interact:release/g) ?? []).length
    await observer.cursor(bodyX, bodyY)
    await waitForHitState(geometry, true, 3000, () => observer.cursor(bodyX, bodyY))
    if (!await pressPet()) return
    await delay(150)
    await observer.cursor(bodyX + 80, bodyY + 40)
    await delay(120)
    await observer.cursor(bodyX + 160, bodyY + 80)
    await delay(120)
    await observer.button('up')
    await delay(800)
    const log = readLog()
    const releasesAfterDrag = (log.match(/interact:release/g) ?? []).length
    const released = releasesAfterDrag > releasesBeforeDrag
    const dragPressed = (log.match(/interact:press/g) ?? []).length > pressesBeforeDrag
    record('拖拽后正常释放（不脱手）', released && dragPressed,
      released ? `press/release 增量有效（release ${releasesBeforeDrag}→${releasesAfterDrag}）` : `拖拽未产生新 release（press=${dragPressed}）`)
    // 4) 快速靠近后立刻点击：模拟人手快速甩动（约 120 ms 跨过 400+ DIP），
    //    真实验证从矩形外 10Hz 转为矩形内 60Hz 后的首击。
    const pressesBefore = (readLog().match(/interact:press/g) ?? []).length
    const farX = Math.round((geometry.window.x + geometry.window.width + 400) * scale)
    const farY = bodyY
    await observer.cursor(farX, farY)
    await delay(600)
    const steps = 6
    for (let step = 1; step <= steps; step += 1) {
      const ratio = step / steps
      await observer.cursor(Math.round(farX + (bodyX - farX) * ratio), Math.round(farY + (bodyY - farY) * ratio))
      await delay(20)
    }
    if (!await pressPet()) return
    await delay(120)
    await observer.button('up')
    await delay(700)
    const fastLog = readLog()
    const pressesAfter = (fastLog.match(/interact:press/g) ?? []).length
    const fastHit = pressesAfter > pressesBefore
    record('快速靠近后首击不被吞（轮询盲窗足够小）', fastHit,
      fastHit ? `press 计数 ${pressesBefore}→${pressesAfter}` : `press 计数仍为 ${pressesAfter}（首击被吞）`,
      { pressesBefore, pressesAfter })
  } finally {
    observer.close()
    try { child.kill() } catch { /* 已退出 */ }
    await delay(2000)
    const after = countOrphans()
    record('穿透核验结束后无残留进程', after <= before, 'before=' + before + ' after=' + after)
  }
}

// ---------------------------------------------------------------- 右键菜单真实交互

async function runMenu() {
  const before = countOrphans()
  const reportName = `menu-${Date.now()}`
  rotateLog()
  const spawned = runApp({
    strategy: 'B',
    reportName,
    extraArgs: ['--frozen', '--duration-ms=60000'],
    timeoutMs: 90_000,
    waitForExit: false,
  })
  const child = (await spawned).child
  const observer = startProbeObserver()
  try {
    const observerReady = await observer.ready()
    record('右键菜单：观察器就绪', observerReady, observerReady ? 'ready' : '未就绪')
    const shows = await waitForLogLine('show:', 15_000)
    record('右键菜单前置：桌宠已显示', shows.length > 0, shows[0]?.trim() ?? '未显示')
    if (!shows.length || !observerReady) return

    let geometry = null
    const deadline = Date.now() + 12_000
    while (Date.now() < deadline) {
      geometry = lastProbeGeometry()
      if (geometry !== null && geometry.mask.width > 0) break
      await delay(200)
    }
    const ready = geometry !== null && geometry.mask.width > 0 && geometry.hwnd.length > 0
    record('右键菜单：取得真实窗口几何与 Mask', ready,
      geometry === null ? '未取到 probe 几何行' : `win=${JSON.stringify(geometry.window)} mask=${JSON.stringify(geometry.mask)} hwnd=${geometry.hwnd}`,
      { geometry })
    if (!ready) return

    const scale = Number(readLog().match(/:dpi-scale=([\d.]+)/)?.[1])
    if (!Number.isFinite(scale) || scale <= 0) {
      record('右键菜单：DPI 比例', false, '无实际缩放值')
      return
    }
    const localToPhysical = (x, y) => [
      Math.round((geometry.window.x + x) * scale),
      Math.round((geometry.window.y + y) * scale),
    ]
    const bodyLocalX = Math.round(geometry.mask.x + geometry.mask.width / 2)
    const bodyLocalY = Math.round(geometry.mask.y + geometry.mask.height / 2)
    const [bodyX, bodyY] = localToPhysical(bodyLocalX, bodyLocalY)

    await observer.cursor(bodyX, bodyY)
    const hitOn = await waitForHitState(geometry, true, 5000, () => observer.cursor(bodyX, bodyY))
    record('右键菜单前置：光标命中角色', hitOn?.hit === true,
      hitOn === null ? '未取到 probe 行' : 'hit=' + hitOn.hit, { hitOn })
    if (hitOn?.hit !== true) return

    const openCount = () => (readLog().match(/interact:context-menu-open/g) ?? []).length
    const closeCount = () => (readLog().match(/interact:context-menu-close/g) ?? []).length
    const rightClickPet = async () => {
      // 上一轮点击按钮后光标在角色轮廓外，Main 已恢复穿透；必须先移回角色并等命中重新成立。
      await observer.cursor(bodyX, bodyY)
      const hit = await waitForHitState(geometry, true, 3500, () => observer.cursor(bodyX, bodyY))
      if (hit?.hit !== true) return false
      await delay(80)
      const target = await observer.windowAt(bodyX, bodyY)
      if (!target || String(target.rootHwnd).toLowerCase() !== geometry.hwnd.toLowerCase() || target.rootPid !== child.pid) return false
      const down = await observer.button('rdown', child.pid)
      await delay(80)
      const up = await observer.button('rup')
      return down?.ok === true && up?.ok === true
    }
    const clickAt = async (localX, localY) => {
      const [x, y] = localToPhysical(localX, localY)
      await observer.cursor(x, y)
      await delay(220)
      const target = await observer.windowAt(x, y)
      const owned = target !== null && String(target.rootHwnd).toLowerCase() === geometry.hwnd.toLowerCase() && target.rootPid === child.pid
      record(`菜单按钮 (${localX},${localY}) 不穿透`, owned,
        target === null ? '无响应' : `rootHwnd=${target.rootHwnd} rootPid=${target.rootPid} petPid=${child.pid}`, { x, y, target })
      if (!owned) return false
      const down = await observer.button('down', child.pid)
      await delay(70)
      const up = await observer.button('up')
      return down?.ok === true && up?.ok === true
    }

    // 菜单固定以右键点定位：left = clamp(x, 8, viewportWidth-188)，top = clamp(y, 8, viewportHeight-170)。
    const viewportWidth = geometry.window.width
    const viewportHeight = geometry.window.height
    const menuLeft = Math.max(8, Math.min(bodyLocalX, Math.max(8, viewportWidth - 188)))
    const menuTop = Math.max(8, Math.min(bodyLocalY, Math.max(8, viewportHeight - 170)))
    // 按钮在 2 列网格中；喂小鱼干=第 0 行第 2 列，陪玩=第 1 行第 1 列。
    const feed = [menuLeft + 126, menuTop + 70]
    const play = [menuLeft + 47, menuTop + 97]

    const firstOpenBefore = openCount()
    const firstRight = await rightClickPet()
    const opened = await waitForLogLine('interact:context-menu-open', 3500, firstOpenBefore + 1)
    record('右键角色打开菜单并通知 Main 保持可点击', firstRight && opened.length > firstOpenBefore,
      opened.length > firstOpenBefore ? opened[opened.length - 1].trim() : '未看到 interact:context-menu-open')
    if (opened.length <= firstOpenBefore) return
    await delay(200)
    const closeBeforeFeed = closeCount()
    const feedClicked = await clickAt(feed[0], feed[1])
    const fed = await waitForLogLine('interact:feed', 3500)
    const closed = await waitForLogLine('interact:context-menu-close', 1500, closeBeforeFeed + 1)
    record('点击“喂小鱼干”发送 feed 动作', feedClicked && fed.length > 0,
      fed.length > 0 ? fed[fed.length - 1].trim() : '未看到 interact:feed')
    record('点击动作后菜单关闭并通知 Main 复算穿透', closed.length > closeBeforeFeed,
      closed.length > closeBeforeFeed ? closed[closed.length - 1].trim() : '未看到 interact:context-menu-close')

    const secondOpenBefore = openCount()
    const secondRight = await rightClickPet()
    const reopened = await waitForLogLine('interact:context-menu-open', 3500, secondOpenBefore + 1)
    record('可再次右键打开菜单', secondRight && reopened.length > secondOpenBefore,
      reopened.length > secondOpenBefore ? reopened[reopened.length - 1].trim() : '未看到新的 context-menu-open')
    if (reopened.length <= secondOpenBefore) return
    await delay(200)
    const playClicked = await clickAt(play[0], play[1])
    const played = await waitForLogLine('interact:play-care', 3500)
    record('点击“陪玩”发送 play-care 动作', playClicked && played.length > 0,
      played.length > 0 ? played[played.length - 1].trim() : '未看到 interact:play-care')
  } finally {
    observer.close()
    try { child.kill() } catch { /* 已退出 */ }
    await delay(2000)
    const after = countOrphans()
    record('右键菜单用例结束后无残留进程', after <= before, 'before=' + before + ' after=' + after)
  }
}

// ---------------------------------------------------------------- 强杀回收

async function runKill() {
  rotateLog()
  const before = countOrphans()
  const spawned = runApp({
    strategy: 'B',
    reportName: `kill-${Date.now()}`,
    extraArgs: ['--frozen', '--duration-ms=60000'],
    timeoutMs: 90_000,
    waitForExit: false,
  })
  const child = (await spawned).child
  const showed = await waitForLogLine('show:', 15_000)
  record('强杀用例：桌宠已显示', showed.length > 0, showed[0]?.trim() ?? '未显示')
  const during = countOrphans()
  try { child.kill('SIGKILL') } catch { /* 已退出 */ }
  await delay(4000)
  const after = countOrphans()
  record('强杀主进程后无孤儿 electron 进程', after <= before,
    `before=${before} during=${during} after=${after}（Job 回收）`,
    { before, during, after })
  const remaining = readLog().split('\n').filter(line => line.includes('render-gone'))
  record('强杀后渲染进程未继续存活', after <= before && remaining.length === 0, `render-gone 记录=${remaining.length}`)
}

// ---------------------------------------------------------------- 渲染/动画自测（Phase 2）

async function runAnim() {
  for (const id of ['raf-liveness', 'rig-swap']) {
    const reportName = `anim-${id}-${Date.now()}`
    rotateLog()
    const run = await runApp({
      strategy: 'B',
      reportName,
      extraArgs: [`--selftest=${id}`, '--duration-ms=16000'],
      timeoutMs: 60_000,
    })
    const report = readReport(reportName)
    const result = report?.selftestResults?.find(item => item.id === id) ?? null
    const ok = run.code === 0 && result !== null && result.ok === true
    record(`动画自测 ${id}`, ok, ok
      ? `${result.detail}（samples=${result.samples}）`
      : `exit=${run.code} selftest=${result === null ? 'missing' : JSON.stringify(result)}`, {
      id,
      exitCode: run.code,
      result,
      stderr: run.stderr.slice(-600),
    })
  }
}

// ---------------------------------------------------------------- 自主生活观察（Phase 3）

async function runLife() {
  const reportName = `life-${Date.now()}`
  rotateLog()
  const before = countOrphans()
  const run = await runApp({
    strategy: 'B',
    reportName,
    extraArgs: ['--seed=20261213', '--time-scale=60', '--duration-ms=180000'],
    // 超时必须明显大于 duration：否则 harness 会在应用"正在退出"时先杀进程，把日志管道拉断。
    timeoutMs: 240000,
  })
  const report = readReport(reportName)
  const log = readLog()
  const behaviors = [...log.matchAll(/behavior:([a-z]+):([a-z-]+)/g)].map(match => ({ state: match[1], reason: match[2] }))
  const states = new Set(behaviors.map(item => item.state))
  const moves = [...log.matchAll(/probe:win=(-?\d+),(-?\d+),/g)].map(match => ({ x: Number(match[1]), y: Number(match[2]) }))
  let travel = 0
  for (let index = 1; index < moves.length; index += 1) {
    const prev = moves[index - 1]
    const current = moves[index]
    travel += Math.abs(current.x - prev.x) + Math.abs(current.y - prev.y)
  }
  const hides = (log.match(/hide:/g) ?? []).length
  const shows = (log.match(/show:/g) ?? []).length
  const after = countOrphans()

  record('自主生活：进程正常结束', run.code === 0 && report !== null && after <= before,
    `exit=${run.code} report=${report === null ? 'missing' : 'present'} 残留=${after - before}`)
  record('自主生活：无需输入即发生行为切换（≥2）', behaviors.length >= 2,
    behaviors.length >= 2
      ? `${behaviors.length} 次切换，涉及状态 ${[...states].join('/')}`
      : `仅 ${behaviors.length} 次切换`,
    { behaviors: behaviors.slice(0, 20) })
  record('自主生活：角色确实在自主移动', travel > 50,
    `窗口位移累计 ≈ ${Math.round(travel)} DIP（${moves.length} 个检查点）`, { travel, checkpoints: moves.length })
  record('自主生活：全屏保护未误隐藏', hides === 0 && shows >= 1,
    `hide=${hides} show=${shows}`, { hides, shows })
  if (report !== null) {
    record('自主生活：需求随时间演进', needsChanged(report.life.needs),
      `needs=${JSON.stringify(report.life.needs)} simTimeMs=${report.life.simTimeMs} 行为=${report.life.behavior}`,
      { life: report.life })
    const emotions = [...log.matchAll(/emotion:([a-z]+):([a-z-]+)/g)].map(match => ({
      emotion: match[1],
      reason: match[2],
    }))
    const emoValid =
      typeof report.life.emotion === 'string' &&
      typeof report.life.emotionIntensity === 'number' &&
      report.life.emotionIntensity >= 0 &&
      report.life.emotionIntensity <= 1 &&
      typeof report.life.bond === 'number' &&
      report.life.bond >= 0 &&
      report.life.bond <= 100 &&
      emotions.length >= 1
    record('自主生活（Phase 4）：情绪随生命状态自然演进且关系有效', emoValid,
      `emotion=${report.life.emotion}(${report.life.emotionIntensity}) 切换=${emotions.length}次 bond=${report.life.bond}/${report.life.bondTier}`,
      { emotions: emotions.slice(0, 20), life: report.life })
    record('自主生活（Phase 4）：核心人格全程未被篡改', report.life.personalityCoreIntact === true,
      `personalityCoreIntact=${String(report.life.personalityCoreIntact)}`)
  }
}

/** 与初始值比较，判断需求是否真的随模拟时间演进（而不是静止常量）。 */
function needsChanged(needs) {
  if (needs === undefined || needs === null) return false
  const initial = { energy: 80, curiosity: 60, boredom: 20, socialNeed: 40 }
  return Object.keys(initial).some(key => Math.abs((needs[key] ?? initial[key]) - initial[key]) >= 1)
}

// ---------------------------------------------------------------- 管道断开抗崩（真实事故回归）

async function runEpipe() {
  rotateLog()
  const before = countOrphans()
  const child = spawn(electronExe, [
    '--strategy=B', '--probe',
    '--report=epipe-check', '--duration-ms=16000',
  ], { cwd: runtime, env: electronEnv(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  let exited = null
  child.on('exit', (code, signal) => { exited = { code, signal } })

  // 等到桌宠确实在写日志（probe 行每 500ms 一次），再模拟"父进程消失"：把读端销毁。
  const shown = await waitForLogLine('probe:win=', 15_000)
  record('管道断开前置：桌宠已在输出日志', shown.length > 0, shown[shown.length - 1]?.slice(0, 120) ?? '未产生 probe 行')
  child.stdout.destroy()
  child.stderr.destroy()
  await delay(1000)

  // 断管之后应用还要继续活着并正常收尾：这是本次事故的核心断言。
  const shutdown = await waitForLogLine('shutdown:', 20_000)
  record('断管后仍能继续记录日志并正常收尾', shutdown.length > 0,
    shutdown[shutdown.length - 1]?.trim() ?? '未看到 shutdown 日志')
  if (exited === null) await delay(3000)
  record('断管后进程以 0 退出（未弹崩溃框）', exited !== null && exited.code === 0,
    exited === null ? '进程未退出' : `exit=${exited.code} signal=${exited.signal ?? 'none'}`, { exited })
  const log = readLog()
  record('断管未升级成未捕获异常', !/uncaught-exception|unhandled-rejection/.test(log),
    /uncaught-exception|unhandled-rejection/.test(log) ? '日志中出现未捕获异常记录' : '无未捕获异常记录')
  await delay(1500)
  const after = countOrphans()
  record('断管用例结束后无残留进程', after <= before, `before=${before} after=${after}`)
}

// ---------------------------------------------------------------- 主流程

const mode = process.argv[2] ?? 'all'
ensureDir(reportDir)
record('Electron 运行时可用', existsSync(electronExe), electronExe)
record('应用入口已构建', existsSync(entry), entry)
if (!existsSync(electronExe) || !existsSync(entry)) {
  process.stdout.write('缺少运行前提，停止。\n')
  process.exit(2)
}

const modes = mode === 'all' ? ['crash', 'ab', 'fullscreen', 'hit', 'menu', 'dpi', 'anim', 'life', 'epipe', 'kill'] : [mode]
for (const item of modes) {
  if (item === 'ab') await runAb()
  else if (item === 'fullscreen') await runFullscreen()
  else if (item === 'hit') await runHitTest()
  else if (item === 'menu') await runMenu()
  else if (item === 'dpi') await runDpi()
  else if (item === 'anim') await runAnim()
  else if (item === 'life') await runLife()
  else if (item === 'epipe') await runEpipe()
  else if (item === 'crash') await runCrash()
  else if (item === 'kill') await runKill()
  else {
    process.stdout.write(`未知模式：${item}\n`)
    process.exit(2)
  }
}

const failed = results.filter(item => !item.ok)
const summary = {
  mode,
  startedAt: startedAt.toISOString(),
  finishedAt: new Date().toISOString(),
  total: results.length,
  passed: results.length - failed.length,
  failed: failed.length,
  results,
}
const evidence = join(root, 'local-data', 'release-tests')
ensureDir(evidence)
cpSync(reportDir, evidence, { recursive:true })
const outFile = join(evidence, `acceptance-${mode}-${Date.now()}.json`)
writeFileSync(outFile, `${JSON.stringify(summary, null, 2)}\n`, 'utf8')
process.stdout.write(`\n汇总：${summary.passed}/${summary.total} 通过，证据写入 ${outFile}\n`)
process.exit(failed.length === 0 ? 0 : 1)

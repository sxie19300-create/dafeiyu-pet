// native/desktop-observer/desktop-observer.exe 的 Main 侧客户端。
//
// 职责边界：
//   - 只负责进程生命周期、帧编解码、序号与超时校验；不做任何安全判断（那是 safety-gate 的事）。
//   - 子进程从**空环境**重建，只传入系统必需变量，杜绝 ELECTRON_RUN_AS_NODE / NODE_OPTIONS 泄漏。
//   - stdout 只接受协议帧；stderr 一律排空丢弃内容，出现任何非协议输出立即判会话失败。

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import type { ObserverSample, ScreenFact } from '../../../src/shared/contracts.js'

export type ObserverClientOptions = Readonly<{
  executable: string
  /** 自有窗口句柄（十六进制字符串），用于让观察器排除自身。 */
  ownHandles: readonly string[]
  /** 单请求超时（ms）。 */
  requestTimeoutMs: number
  /** 握手超时（ms）。 */
  readyTimeoutMs: number
  onSample(sample: ObserverSample): void
  onFailure(reason: string): void
}>

type Pending = {
  resolve(sample: ObserverSample): void
  reject(error: Error): void
  timer: NodeJS.Timeout
}

const MAX_FRAME_BYTES = 8192

export class ObserverClient {
  private child: ChildProcessWithoutNullStreams | null = null
  private readonly options: ObserverClientOptions
  private ready = false
  private seq = 0
  private buffer = ''
  private failed = false
  private disposed = false
  private pending: Pending | null = null
  private readonly exitListeners: Array<() => void> = []

  constructor(options: ObserverClientOptions) {
    this.options = options
  }

  get isConnected(): boolean {
    return this.ready && !this.failed && this.child !== null
  }

  async start(): Promise<{ pid: number; dpiAware: number }> {
    if (this.child !== null) throw Error('observer:already-started')
    const child = spawn(this.options.executable, [], {
      cwd: undefined,
      env: isolatedEnvironment(),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
    })
    this.child = child
    child.on('error', error => this.fail(`spawn:${error.message}`))
    child.on('exit', (code, signal) => this.fail(`exit:${code ?? signal ?? 'null'}`))
    child.stderr.on('data', () => { /* 排空丢弃：任何 stderr 内容都不转发 */ })
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => this.onStdout(chunk))

    const readyFrame = await this.waitReady()
    this.ready = true
    return readyFrame
  }

  /** 发起一次轮询；失败即以异常结束，调用方必须按 fail-closed 处理。 */
  poll(): Promise<ObserverSample> {
    if (!this.ready || this.failed || this.child === null) {
      return Promise.reject(Error('observer:not-ready'))
    }
    if (this.pending !== null) return Promise.reject(Error('observer:poll-in-flight'))
    const seq = ++this.seq
    return new Promise<ObserverSample>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending = null
        this.fail('poll-timeout')
        reject(Error('observer:poll-timeout'))
      }, this.options.requestTimeoutMs)
      this.pending = { resolve, reject, timer }
      this.write({ v: 1, type: 'poll', seq })
    })
  }

  onExit(listener: () => void): void {
    this.exitListeners.push(listener)
  }

  /** 正常停机：先发 stop，再等待退出；超时后只终止自己持有的子进程。 */
  async stop(graceMs = 500): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    const child = this.child
    if (child === null) return
    if (!this.failed) this.write({ v: 1, type: 'stop' })
    const exited = new Promise<void>(resolve => {
      if (child.exitCode !== null || child.signalCode !== null) resolve()
      else child.once('exit', () => resolve())
    })
    const cancelled = await Promise.race([
      exited.then(() => false),
      new Promise<boolean>(resolve => setTimeout(() => resolve(true), graceMs)),
    ])
    if (cancelled) {
      try { child.kill() } catch { /* 已退出 */ }
      await Promise.race([exited, new Promise<void>(resolve => setTimeout(resolve, 500))])
    }
    this.child = null
  }

  private waitReady(): Promise<{ pid: number; dpiAware: number }> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.readyWaiter = null
        this.fail('ready-timeout')
        reject(Error('observer:ready-timeout'))
      }, this.options.readyTimeoutMs)
      this.readyWaiter = { resolve, reject, timer }
      this.write({
        v: 1,
        type: 'init',
        own: this.options.ownHandles.map(h => (h.startsWith('0x') ? h : `0x${h}`)),
      })
    })
  }

  private readyWaiter: { resolve(v: { pid: number; dpiAware: number }): void; reject(e: Error): void; timer: NodeJS.Timeout } | null = null

  private onStdout(chunk: string): void {
    this.buffer += chunk
    for (;;) {
      const index = this.buffer.indexOf('\n')
      if (index < 0) {
        if (Buffer.byteLength(this.buffer, 'utf8') > MAX_FRAME_BYTES) this.fail('frame-too-long')
        return
      }
      const line = this.buffer.slice(0, index)
      this.buffer = this.buffer.slice(index + 1)
      if (line.length === 0) continue
      if (Buffer.byteLength(line, 'utf8') > MAX_FRAME_BYTES) {
        this.fail('frame-too-long')
        return
      }
      this.onFrame(line)
      if (this.failed) return
    }
  }

  private onFrame(line: string): void {
    let raw: unknown
    try {
      raw = JSON.parse(line)
    } catch {
      this.fail('frame-parse')
      return
    }
    if (typeof raw !== 'object' || raw === null) {
      this.fail('frame-shape')
      return
    }
    const frame = raw as Record<string, unknown>
    const type = frame['type']
    if (type === 'ready') {
      const pid = frame['pid']
      const dpiAware = frame['dpiAware']
      if (typeof pid !== 'number' || typeof dpiAware !== 'number') {
        this.fail('ready-shape')
        return
      }
      const waiter = this.readyWaiter
      if (waiter === null) {
        this.fail('ready-duplicate')
        return
      }
      this.readyWaiter = null
      clearTimeout(waiter.timer)
      waiter.resolve({ pid, dpiAware })
      return
    }
    if (type === 'sample') {
      const sample = parseSample(frame)
      if (sample === null) {
        this.fail('sample-shape')
        return
      }
      const pending = this.pending
      if (pending === null) {
        // 无在途请求的样本一律丢弃，不参与安全计数。
        return
      }
      this.pending = null
      clearTimeout(pending.timer)
      this.options.onSample(sample)
      pending.resolve(sample)
      return
    }
    if (type === 'error') {
      this.fail(`observer-error:${String(frame['code'] ?? 'unknown')}`)
      return
    }
    if (type === 'bye') return
    this.fail('frame-unknown-type')
  }

  private write(value: Record<string, unknown>): void {
    const child = this.child
    if (child === null || child.stdin.destroyed) return
    try {
      child.stdin.write(`${JSON.stringify(value)}\n`)
    } catch {
      this.fail('stdin-write')
    }
  }

  private fail(reason: string): void {
    if (this.failed || this.disposed) return
    this.failed = true
    const waiter = this.readyWaiter
    this.readyWaiter = null
    if (waiter) {
      clearTimeout(waiter.timer)
      waiter.reject(Error(`observer:${reason}`))
    }
    const pending = this.pending
    this.pending = null
    if (pending) {
      clearTimeout(pending.timer)
      pending.reject(Error(`observer:${reason}`))
    }
    for (const listener of this.exitListeners) listener()
    this.options.onFailure(reason)
  }
}

/** 从空环境重建子进程环境：只保留系统必需变量。 */
export function isolatedEnvironment(): NodeJS.ProcessEnv {
  const source = process.env
  const env: NodeJS.ProcessEnv = {}
  for (const key of ['SystemRoot', 'WINDIR', 'SystemDrive', 'ComSpec', 'ProgramData', 'PROCESSOR_ARCHITECTURE']) {
    const value = source[key]
    if (typeof value === 'string' && value.length > 0) env[key] = value
  }
  env['SystemRoot'] = env['SystemRoot'] ?? 'C:\\Windows'
  env['WINDIR'] = env['WINDIR'] ?? env['SystemRoot']
  env['SystemDrive'] = env['SystemDrive'] ?? 'C:'
  env['ComSpec'] = env['ComSpec'] ?? 'C:\\Windows\\System32\\cmd.exe'
  env['PROCESSOR_ARCHITECTURE'] = 'AMD64'
  return env
}

function parseSample(frame: Record<string, unknown>): ObserverSample | null {
  if (frame['v'] !== 1) return null
  const seq = frame['seq']
  const t = frame['t']
  const quns = frame['quns']
  const layout = frame['layout']
  const screenCount = frame['screenCount']
  const screens = frame['screens']
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq <= 0) return null
  if (typeof t !== 'number' || !Number.isFinite(t)) return null
  if (typeof quns !== 'number') return null
  if (typeof layout !== 'string') return null
  if (typeof screenCount !== 'number') return null
  if (!Array.isArray(screens)) return null
  const parsed: ScreenFact[] = []
  for (const item of screens) {
    const screen = parseScreen(item)
    if (screen === null) return null
    parsed.push(screen)
  }
  const fg = parseForeground(frame['fg'])
  if (fg === undefined) return null
  return {
    v: 1,
    type: 'sample',
    seq,
    t,
    ok: frame['ok'] === true,
    ...(typeof frame['reason'] === 'string' ? { reason: frame['reason'] } : {}),
    quns,
    layout,
    screenCount,
    screens: parsed,
    fg,
    fgFullscreen: frame['fgFullscreen'] === true,
    fgClass: typeof frame['fgClass'] === 'string' ? frame['fgClass'] : '',
    fgExe: typeof frame['fgExe'] === 'string' ? frame['fgExe'] : '',
    fgPid: typeof frame['fgPid'] === 'number' ? frame['fgPid'] : 0,
    fgHandle: typeof frame['fgHandle'] === 'string' ? frame['fgHandle'] : '',
    dwmWorkingSet: typeof frame['dwmWorkingSet'] === 'number' ? frame['dwmWorkingSet'] : -1,
    ...(typeof frame['selfWorkingSet'] === 'number' ? { selfWorkingSet: frame['selfWorkingSet'] } : {}),
    ...(typeof frame['selfPrivateBytes'] === 'number' ? { selfPrivateBytes: frame['selfPrivateBytes'] } : {}),
  }
}

function parseScreen(value: unknown): ScreenFact | null {
  if (typeof value !== 'object' || value === null) return null
  const record = value as Record<string, unknown>
  const ints = ['x', 'y', 'w', 'h', 'wx', 'wy', 'ww', 'wh', 'dpi'] as const
  for (const key of ints) {
    const item = record[key]
    if (typeof item !== 'number' || !Number.isSafeInteger(item)) return null
  }
  const name = record['name']
  if (typeof name !== 'string' || name.length === 0 || name.length > 64) return null
  if (record['primary'] !== true && record['primary'] !== false) return null
  return {
    name,
    x: record['x'] as number,
    y: record['y'] as number,
    w: record['w'] as number,
    h: record['h'] as number,
    wx: record['wx'] as number,
    wy: record['wy'] as number,
    ww: record['ww'] as number,
    wh: record['wh'] as number,
    dpi: record['dpi'] as number,
    primary: record['primary'] === true,
  }
}

function parseRectList(value: unknown): readonly [number, number, number, number] | null {
  if (!Array.isArray(value) || value.length !== 4) return null
  const tuple: number[] = []
  for (const item of value) {
    if (typeof item !== 'number' || !Number.isSafeInteger(item)) return null
    tuple.push(item)
  }
  return [tuple[0] as number, tuple[1] as number, tuple[2] as number, tuple[3] as number]
}

/** undefined 表示解析失败；null 表示协议中的 null（无前台窗口）。 */
function parseForeground(value: unknown): ObserverSample['fg'] | undefined {
  if (value === null) return null
  if (typeof value !== 'object' || value === undefined) return undefined
  const record = value as Record<string, unknown>
  const hwnd = record['hwnd']
  const pid = record['pid']
  if (typeof hwnd !== 'string' || !/^0x[0-9a-f]+$/.test(hwnd)) return undefined
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid < 0) return undefined
  const bools = ['visible', 'iconic', 'maximized', 'caption', 'own', 'shell', 'fullscreen'] as const
  for (const key of bools) {
    if (record[key] !== true && record[key] !== false) return undefined
  }
  const cloaked = record['cloaked']
  if (typeof cloaked !== 'number' || !Number.isSafeInteger(cloaked)) return undefined
  const rect = parseRectList(record['rect'])
  const frame = parseRectList(record['frame'])
  const monitor = parseRectList(record['monitor'])
  for (const key of ['rect', 'frame', 'monitor'] as const) {
    const raw = record[key]
    if (raw !== null && (key === 'rect' ? rect : key === 'frame' ? frame : monitor) === null) return undefined
  }
  return {
    hwnd,
    pid,
    class: typeof record['class'] === 'string' ? record['class'] : '',
    exe: typeof record['exe'] === 'string' ? record['exe'] : '',
    visible: record['visible'] === true,
    iconic: record['iconic'] === true,
    maximized: record['maximized'] === true,
    caption: record['caption'] === true,
    cloaked,
    own: record['own'] === true,
    shell: record['shell'] === true,
    fullscreen: record['fullscreen'] === true,
    rect,
    frame,
    monitor,
  }
}

// 统一日志出口。
//
// 为什么单独抽出来：主进程里任何一次 `process.stdout.write` 都可能抛错。
// 最典型的是 EPIPE —— 父进程（验收 harness / 终端 / 打包器）先退出、读端关闭，
// 之后我们每写一行日志就抛一次未捕获异常；Electron 会把未捕获异常弹成
// "A JavaScript error occurred in the main process" 崩溃框，进程直接死掉。
// 日志是诊断设施，绝不允许成为崩溃源，因此这里做三件事：
//   1. 每个 sink 独立 try/catch，任何一个失败都不影响其它 sink，也绝不向上抛；
//   2. stdout/stderr 一旦确认失败，就永久停用该 sink，避免每行都产生一次异常与开销；
//   3. 记录"被抑制的失败次数"，方便事后判断"日志丢了"而不是"程序没运行"。

import { appendFileSync, existsSync, mkdirSync, renameSync, statSync, unlinkSync } from 'node:fs'
import { appendFile } from 'node:fs/promises'
import { dirname } from 'node:path'

export type LogSink = (line: string) => void

export type BufferedFileSink = Readonly<{
  write: LogSink
  flushSync(): void
  dispose(): void
}>

/**
 * 异步缓冲 + 大小轮转日志 sink：
 * - 热路径只入内存数组，每 flushMs（默认 500ms）或满 64 条异步合并刷盘，零热路径同步 I/O；
 * - 超过 maxBytes（默认 5MB）自动滚动保留 maxFiles 份，防止 app.log 无限增长；
 * - 退出前调用 flushSync() 确保收尾日志完整落盘。
 */
export function createBufferedFileSink(
  filePath: string,
  options: Readonly<{ maxBytes?: number; maxFiles?: number; flushMs?: number }> = {},
): BufferedFileSink {
  const maxBytes = options.maxBytes ?? 5 * 1024 * 1024
  const maxFiles = Math.max(1, options.maxFiles ?? 3)
  const flushMs = Math.max(50, options.flushMs ?? 500)
  const queue: string[] = []
  let flushing = false
  let timer: NodeJS.Timeout | null = null

  const rotateIfNeeded = (): void => {
    try {
      if (!existsSync(filePath)) return
      if (statSync(filePath).size < maxBytes) return
      for (let i = maxFiles - 1; i >= 1; i -= 1) {
        const src = i === 1 ? filePath : `${filePath}.${i - 1}`
        const dst = `${filePath}.${i}`
        if (existsSync(dst)) unlinkSync(dst)
        if (existsSync(src)) renameSync(src, dst)
      }
    } catch { /* 轮转失败不阻断日志 */ }
  }

  const flushAsync = (): void => {
    if (flushing || queue.length === 0) return
    flushing = true
    const batch = queue.splice(0, queue.length).join('')
    rotateIfNeeded()
    void appendFile(filePath, batch, 'utf8')
      .catch(() => undefined)
      .finally(() => {
        flushing = false
        if (queue.length > 0) schedule()
      })
  }

  const schedule = (): void => {
    if (timer !== null) return
    timer = setTimeout(() => {
      timer = null
      flushAsync()
    }, flushMs)
    timer.unref?.()
  }

  const flushSync = (): void => {
    if (timer !== null) { clearTimeout(timer); timer = null }
    if (queue.length === 0) return
    const batch = queue.splice(0, queue.length).join('')
    try {
      mkdirSync(dirname(filePath), { recursive: true })
      rotateIfNeeded()
      appendFileSync(filePath, batch, 'utf8')
    } catch { /* 忽略关机写盘错误 */ }
  }

  return {
    write: (line: string): void => {
      queue.push(line)
      if (queue.length >= 64) flushAsync()
      else schedule()
    },
    flushSync,
    dispose: flushSync,
  }
}

export type LoggerSinks = Readonly<{
  /** 文件 sink：通常是 appendFileSync，失败不重试（下一行仍会尝试）。 */
  file?: LogSink
  /** 控制台 sink：通常是 process.stdout.write，出现 EPIPE 后永久停用。 */
  console?: LogSink
}>

export interface Logger {
  (message: string): void
  /** 已经因为管道关闭而停用的 sink 名称（诊断用）。 */
  readonly disabledSinks: readonly string[]
  /** 被抑制的写入失败次数。 */
  readonly suppressedFailures: number
}

/**
 * 安全写入：调用方给的 writer 抛错时返回 false，绝不把异常抛给主进程。
 *
 * 之所以做成通用函数：文件写入、stdout、stderr 都走同一套保护，
 * 避免"日志里某个分支忘了 try/catch"这种回退。
 */
export function safeWrite(writer: LogSink, text: string): boolean {
  try {
    writer(text)
    return true
  } catch {
    return false
  }
}

/** 判断错误是否属于"管道已关闭"这类可以永久停用 sink 的错误。 */
export function isPipeFailure(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const code = (error as { code?: unknown }).code
  return code === 'EPIPE' || code === 'ERR_STREAM_DESTROYED' || code === 'ERR_STREAM_WRITE_AFTER_END'
}

export function createLogger(sinks: LoggerSinks): Logger {
  const disabled = new Set<string>()
  let suppressedFailures = 0

  const logger = (message: string): void => {
    const timestamp = new Date().toISOString()
    const line = `${timestamp} ${message}\n`
    if (sinks.file !== undefined && !disabled.has('file')) {
      if (!safeWrite(sinks.file, line)) suppressedFailures += 1
    }
    if (sinks.console !== undefined && !disabled.has('console')) {
      try {
        sinks.console(line)
      } catch (error) {
        suppressedFailures += 1
        // 管道类错误是"对端不在了"，继续写只会反复抛同一种错，因此永久停用控制台 sink。
        if (isPipeFailure(error)) disabled.add('console')
      }
    }
  }

  // 必须用 defineProperties 而不是 Object.assign：Object.assign 会**求值** getter 后复制，
  // 那样 disabledSinks 永远停在初始的空数组，诊断信息就失真了。
  return Object.defineProperties(logger, {
    disabledSinks: { get: () => [...disabled], enumerable: true },
    suppressedFailures: { get: () => suppressedFailures, enumerable: true },
  }) as Logger
}

/**
 * 把 stream 的 'error' 事件吃掉。
 *
 * Node 的流在 EPIPE 后会把错误作为 'error' 事件抛给进程；没有监听器时它升级成
 * uncaughtException，同样会弹 Electron 崩溃框。因此启动时必须显式挂一个空监听。
 */
export function swallowStreamErrors(stream: {
  on(event: 'error', listener: (error: unknown) => void): unknown
}): void {
  stream.on('error', () => { /* 管道关闭属于预期情况：调用方已退出，忽略 */ })
}

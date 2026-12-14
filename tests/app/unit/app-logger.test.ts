// 日志设施的抗崩测试。
//
// 这组测试对应一个真实事故：验收 harness 先退出并关闭管道后，主进程每写一行日志就抛
// EPIPE，未捕获异常让 Electron 弹出 "A JavaScript error occurred in the main process"。
// 日志是诊断设施，必须保证"写不出去也不会让进程崩"。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createLogger, isPipeFailure, safeWrite, swallowStreamErrors } from '../../../electron/main/app-logger.js'

const pipeError = (): Error => Object.assign(new Error('EPIPE: broken pipe, write'), { code: 'EPIPE' })

describe('safeWrite', () => {
  it('正常写入返回 true', () => {
    const written: string[] = []
    assert.equal(safeWrite(text => written.push(text), 'hello'), true)
    assert.deepEqual(written, ['hello'])
  })

  it('writer 抛错时返回 false 而不是把异常抛出去', () => {
    assert.equal(safeWrite(() => { throw pipeError() }, 'x'), false)
    assert.equal(safeWrite(() => { throw new Error('disk full') }, 'x'), false)
  })
})

describe('isPipeFailure', () => {
  it('识别 EPIPE / 已销毁 / 写后失焦三类错误', () => {
    assert.equal(isPipeFailure(pipeError()), true)
    assert.equal(isPipeFailure(Object.assign(new Error('x'), { code: 'ERR_STREAM_DESTROYED' })), true)
    assert.equal(isPipeFailure(Object.assign(new Error('x'), { code: 'ERR_STREAM_WRITE_AFTER_END' })), true)
  })

  it('其它错误与非法输入不算管道失败', () => {
    assert.equal(isPipeFailure(new Error('disk full')), false)
    assert.equal(isPipeFailure(null), false)
    assert.equal(isPipeFailure('EPIPE'), false)
    assert.equal(isPipeFailure({}), false)
  })
})

describe('createLogger', () => {
  it('管道关闭后不再抛错，并永久停用控制台 sink', () => {
    const fileLines: string[] = []
    let consoleCalls = 0
    const log = createLogger({
      file: line => fileLines.push(line),
      console: () => { consoleCalls += 1; throw pipeError() },
    })

    // 连续多次记录：一次都不允许抛。
    for (let index = 0; index < 5; index += 1) log(`line-${index}`)

    assert.equal(consoleCalls, 1, '管道类失败后应停用控制台 sink，避免每行都抛一次')
    assert.deepEqual(log.disabledSinks, ['console'])
    assert.ok(log.suppressedFailures >= 1)
    // 文件 sink 不受影响：日志仍然完整落盘。
    assert.equal(fileLines.length, 5)
    assert.match(fileLines[0] ?? '', /line-0/)
  })

  it('文件 sink 失败不影响控制台输出', () => {
    const consoleLines: string[] = []
    const log = createLogger({
      file: () => { throw new Error('disk full') },
      console: line => consoleLines.push(line),
    })
    assert.doesNotThrow(() => log('still-alive'))
    assert.equal(consoleLines.length, 1)
    assert.equal(log.disabledSinks.length, 0, '非管道错误不永久停用文件 sink（可能只是暂时失败）')
  })

  it('没有 sink 时也绝不抛错', () => {
    const log = createLogger({})
    assert.doesNotThrow(() => log('silent'))
  })

  it('每条日志带 ISO 时间戳并以换行结尾', () => {
    const lines: string[] = []
    const log = createLogger({ file: line => lines.push(line) })
    log('hello')
    assert.match(lines[0] ?? '', /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z hello\n$/)
  })
})

describe('swallowStreamErrors', () => {
  it('挂上监听后 stream 的 error 事件不会再升级成未捕获异常', () => {
    const listeners: Array<(error: unknown) => void> = []
    swallowStreamErrors({ on: (_event, listener) => { listeners.push(listener); return undefined } })
    assert.equal(listeners.length, 1)
    // 模拟 EPIPE：监听器本身必须安静吞掉，不抛错。
    assert.doesNotThrow(() => listeners[0]?.(pipeError()))
  })
})

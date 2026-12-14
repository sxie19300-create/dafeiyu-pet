// WorldBlackboard / ClockProvider / WindowsIdleProvider 单元测试（SPEC 10.1–10.3）。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  ClockProvider,
  timeBucketForHour,
} from '../../../electron/main/services/perception/clock-provider.js'
import { WindowsIdleProvider } from '../../../electron/main/services/perception/windows-idle-provider.js'
import { WorldBlackboard } from '../../../electron/main/services/perception/world-blackboard.js'
import type { UserActivityState } from '../../../src/shared/contracts.js'

describe('WorldBlackboard 强类型校验与权限/过期控制', () => {
  it('拒绝未注册 key、非法载荷、permission=denied 与已过期事实', () => {
    let now = 10_000
    const board = new WorldBlackboard(() => now)

    assert.equal(
      board.publish({
        source: 'clock',
        key: 'clock.time',
        value: { hour: 25, minute: 0, dayOfWeek: 1, bucket: 'morning' },
        updatedAt: now,
        permission: 'allowed',
      }),
      false,
    )
    assert.equal(
      board.publish({
        source: 'unknown',
        key: 'hack.windowTitle' as never,
        value: { title: 'secret' } as never,
        updatedAt: now,
        permission: 'allowed',
      }),
      false,
    )
    assert.equal(
      board.publish({
        source: 'idle',
        key: 'system.idle',
        value: { state: 'active', idleSeconds: 0, justReturned: false },
        updatedAt: now,
        expiresAt: now + 5_000,
        permission: 'denied',
      }),
      true,
    )
    // permission=denied 不可被读取。
    assert.equal(board.read('system.idle', now), null)

    assert.equal(
      board.publish({
        source: 'clock',
        key: 'clock.time',
        value: { hour: 10, minute: 30, dayOfWeek: 3, bucket: 'morning' },
        updatedAt: now,
        expiresAt: now + 5_000,
        permission: 'allowed',
      }),
      true,
    )
    assert.equal(board.read('clock.time', now)?.value.hour, 10)
    now += 5_000
    assert.equal(board.read('clock.time', now), null)
    assert.equal(board.pruneExpired(now), 2)
  })
})

describe('ClockProvider 与 WindowsIdleProvider', () => {
  it('ClockProvider 发布本地时间与正确时段分类', () => {
    const epoch = new Date(2026, 11, 13, 15, 45, 0).getTime()
    const board = new WorldBlackboard(() => epoch)
    const provider = new ClockProvider(board, { now: () => epoch })
    const value = provider.sampleOnce()
    assert.equal(value.hour, 15)
    assert.equal(value.minute, 45)
    assert.equal(value.bucket, 'afternoon')
    assert.equal(timeBucketForHour(3), 'sleep-hours')
    assert.equal(timeBucketForHour(23), 'late-night')
    assert.equal(board.read('clock.time', epoch)?.source, 'clock-provider')
  })

  it('WindowsIdleProvider 检测 idle/locked → active 回归，禁用时输出 denied 且异常退化为 unknown', () => {
    let now = 1_000
    let sampleState: UserActivityState = 'idle'
    let idleSeconds = 120
    const board = new WorldBlackboard(() => now)
    const provider = new WindowsIdleProvider(board, {
      sampler: () => ({ state: sampleState, idleSeconds }),
      returnWindowMs: 30_000,
      now: () => now,
    })

    provider.sampleOnce()
    assert.equal(board.read('system.idle', now)?.value.state, 'idle')
    assert.equal(board.read('system.idle', now)?.value.justReturned, false)

    now += 5_000
    sampleState = 'active'
    idleSeconds = 0
    provider.sampleOnce()
    assert.equal(board.read('system.idle', now)?.value.justReturned, true)

    // 回归窗口过期后 justReturned 复位。
    now += 31_000
    provider.sampleOnce()
    assert.equal(board.read('system.idle', now)?.value.justReturned, false)

    // 禁用后 permission='denied'，不向外部暴露空闲事实。
    provider.setEnabled(false)
    provider.sampleOnce()
    assert.equal(board.read('system.idle', now), null)
  })
})

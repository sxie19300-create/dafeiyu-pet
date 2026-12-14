// 穿透判定（命中 Mask + 迟滞 + 分级轮询）的确定性测试。
// 这一层决定"实体区首击不漏、透明区与孔洞不拦截"，必须能脱离 Electron 断言。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { HIT_THRESHOLDS } from '../../../src/shared/contracts.js'
import {
  DEFAULT_HIT_CONFIG,
  HitTracker,
  circleMask,
  distanceToRect,
  sampleMask,
} from '../../../electron/main/input/hit-tracker.js'

const rect = { x: 0, y: 0, width: 256, height: 256 }
const windowDip = { x: 100, y: 50, width: 320, height: 336 }

function tracker(): HitTracker {
  const instance = new HitTracker(DEFAULT_HIT_CONFIG)
  instance.updateMask(circleMask(64, rect, 0.4))
  return instance
}

describe('Mask 采样', () => {
  it('中心命中、四角不命中', () => {
    const mask = circleMask(64, rect, 0.4)
    assert.equal(sampleMask(mask, { x: 128, y: 128 }), 255)
    assert.equal(sampleMask(mask, { x: 2, y: 2 }), 0)
    assert.equal(sampleMask(mask, { x: 254, y: 254 }), 0)
  })

  it('Mask 矩形外一律返回 0', () => {
    const mask = circleMask(64, rect, 0.4)
    assert.equal(sampleMask(mask, { x: -1, y: 128 }), 0)
    assert.equal(sampleMask(mask, { x: 300, y: 128 }), 0)
  })

  it('非法 Mask 被拒绝', () => {
    const instance = new HitTracker()
    assert.throws(() => instance.updateMask({ generation: 1, size: 32, data: new Uint8Array(1024), rectDip: rect }))
    assert.throws(() => instance.updateMask({ generation: 1, size: 64, data: new Uint8Array(10), rectDip: rect }))
    assert.throws(() => instance.updateMask({ generation: 1, size: 64, data: new Uint8Array(4096), rectDip: { x: 0, y: 0, width: 0, height: 10 } }))
  })
})

describe('穿透判定与迟滞', () => {
  it('无 Mask 时永不拦截点击', () => {
    const instance = new HitTracker()
    const sample = instance.sample({ x: 160, y: 160 }, windowDip)
    assert.equal(sample.hit, false)
    assert.equal(sample.insideBounds, true)
  })

  it('窗口外接矩形外不算命中', () => {
    const instance = tracker()
    const sample = instance.sample({ x: 400, y: 400 }, windowDip)
    assert.equal(sample.hit, false)
    assert.equal(sample.insideBounds, false)
  })

  it('实体区命中、透明区不命中', () => {
    const instance = tracker()
    assert.equal(instance.sample({ x: 128, y: 128 }, windowDip).hit, true)
    assert.equal(instance.sample({ x: 8, y: 8 }, windowDip).hit, false)
  })

  it('命中变化标记只在状态翻转时为真', () => {
    const instance = tracker()
    assert.equal(instance.sample({ x: 128, y: 128 }, windowDip).changed, true)
    assert.equal(instance.sample({ x: 130, y: 128 }, windowDip).changed, false)
    assert.equal(instance.sample({ x: 8, y: 8 }, windowDip).changed, true)
  })

  it('退出阈值比进入阈值低（迟滞带 97–127）', () => {
    assert.ok(HIT_THRESHOLDS.exitAlpha < HIT_THRESHOLDS.enterAlpha)
    // 半覆盖格子（100）在未命中时不算命中，已命中时仍算命中。
    const mask = { generation: 1, size: 64, data: new Uint8Array(64 * 64).fill(100), rectDip: rect }
    const instance = new HitTracker(DEFAULT_HIT_CONFIG)
    instance.updateMask(mask)
    assert.equal(instance.sample({ x: 128, y: 128 }, windowDip).hit, false)
    const hitMask = { ...mask, data: new Uint8Array(64 * 64).fill(255) }
    instance.updateMask(hitMask)
    assert.equal(instance.sample({ x: 128, y: 128 }, windowDip).hit, true)
    instance.updateMask(mask)
    instance.updateMask(hitMask)
    assert.equal(instance.sample({ x: 128, y: 128 }, windowDip).hit, true)
  })

  it('已命中时光标滑到边缘（同一格内低于退出阈值）仍维持命中', () => {
    const size = 64
    const data = new Uint8Array(size * size)
    // 中心 2 格为实体，周围是 0。
    for (let y = 30; y < 34; y += 1) {
      for (let x = 30; x < 34; x += 1) data[y * size + x] = 255
    }
    const instance = new HitTracker(DEFAULT_HIT_CONFIG)
    instance.updateMask({ generation: 1, size, data, rectDip: rect })
    const inside = { x: 128, y: 128 }
    assert.equal(instance.sample(inside, windowDip).hit, true)
    // 移动 1 格（4 DIP）仍是实体；移动 4 格（16 DIP）但仍在扩张容差内也保持。
    assert.equal(instance.sample({ x: 140, y: 128 }, windowDip).hit, true)
  })

  it('新建 Mask 会复位命中状态（避免换 Mask 后卡在拦截态）', () => {
    const instance = tracker()
    assert.equal(instance.sample({ x: 128, y: 128 }, windowDip).hit, true)
    instance.updateMask(circleMask(64, rect, 0.4))
    assert.equal(instance.hitState, false)
  })

  it('轮询分级：矩形内 60Hz，矩形外和隐藏时 10Hz', () => {
    const instance = tracker()
    instance.sample({ x: -1, y: 12 }, windowDip)
    assert.equal(instance.pollIntervalMs(true), 100)
    instance.sample({ x: 0, y: 0 }, windowDip)
    assert.equal(instance.pollIntervalMs(true), HIT_THRESHOLDS.activePollMs)
    assert.equal(instance.pollIntervalMs(false), HIT_THRESHOLDS.idlePollMs)
    assert.ok(HIT_THRESHOLDS.activePollMs <= 20)
    instance.reset()
    assert.equal(instance.pollIntervalMs(true), 100)
  })

  it('快速接近时短暂提前采样，停在窗外后恢复 10Hz，不提前接管点击', () => {
    const instance = tracker()
    instance.sample({ x: 720, y: 150 }, windowDip)
    assert.equal(instance.pollIntervalMs(true), 100)
    assert.equal(instance.sample({ x: 600, y: 150 }, windowDip).hit, false)
    assert.equal(instance.pollIntervalMs(true), 8)
    assert.equal(instance.pollIntervalMs(false), 100)
    for (let i = 0; i < 16; i++) instance.sample({ x: 600, y: 150 }, windowDip)
    assert.equal(instance.pollIntervalMs(true), 100)
  })

  it('光标到窗口矩形的距离计算（诊断用）', () => {
    const rect = { x: 0, y: 0, width: 320, height: 336 }
    assert.equal(distanceToRect({ x: 100, y: 100 }, rect), 0)
    assert.equal(distanceToRect({ x: 0, y: 0 }, rect), 0)
    assert.equal(distanceToRect({ x: 320, y: 336 }, rect), 0)
    assert.equal(distanceToRect({ x: -10, y: 100 }, rect), 10)
    assert.equal(distanceToRect({ x: 330, y: 100 }, rect), 10)
    assert.equal(distanceToRect({ x: -30, y: -40 }, rect), 50)
  })
})

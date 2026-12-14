// 落地分档与摔跤视觉曲线的确定性测试（第一阶段"落地摔跤再爬起"）。
//
// 这里不读真实时钟、不引 electron/DOM：两个函数都是纯函数，固定 elapsedMs / durationMs 驱动即可。
// 每个用例钉住一条"为什么"：
//   - 三档阈值是 >= 边界，速度 / 落差 / 组合 / 累计位移各自独立可触发，坏输入清洗成 0；
//   - 起点与终点必须恒等 idle，否则表演首尾会跳一帧；
//   - direction 只镜像旋转，左右拖动的手感必须对称；
//   - 三档值域与有限性受控，分段连续、1ms 采样不出现肉眼可见的旋转跳变；
//   - soft 只抖动不改姿势；stagger/tumble 仅在 0<t<1 使用 tumble 选帧；
//   - tumble 有明确时间轴：反向预备 → 朝 direction 侧倒 → 躺倒回弹 → 回正过冲 → 保持。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { DropSeverity } from '../../../src/shared/contracts.js'
import { TUMBLE_DURATION_MS } from '../../../src/shared/performance.js'
import {
  classifyDrop,
  tumbleKeyframeVisual,
  tumbleVisual,
  type LandingInput,
  type TumbleVisual,
} from '../../../src/renderer/movement/landing.js'

const IDLE: TumbleVisual = { rotation: 0, squash: 1, liftDip: 0, pose: 'idle' }
const SEVERITIES: readonly DropSeverity[] = ['soft', 'stagger', 'tumble']
const DIRECTIONS: readonly (-1 | 1)[] = [-1, 1]

function classifyInput(overrides: Partial<LandingInput> = {}): LandingInput {
  return { movedDip: 0, releaseSpeedDipPerSec: 0, dropDip: 0, ...overrides }
}

/** 以归一化时间 t 采样；默认时长取 Main 共享的三档时长。 */
function visualAt(
  severity: DropSeverity,
  t: number,
  direction: -1 | 1 = 1,
  durationMs: number = TUMBLE_DURATION_MS[severity],
): TumbleVisual {
  return tumbleVisual({ severity, elapsedMs: t * durationMs, durationMs, direction })
}

function assertIdle(actual: TumbleVisual, message?: string): void {
  assert.deepEqual(actual, IDLE, message)
  assert.ok(Object.is(actual.rotation, 0), `${message ?? 'idle'} rotation 应为 +0`)
}

describe('classifyDrop 落地分档', () => {
  it('三个通道都为 0 时为 soft，不返回 none', () => {
    assert.equal(classifyDrop(classifyInput()), 'soft')
  })

  it('速度通道：>=420 tumble，>=110 stagger，<110 soft', () => {
    assert.equal(classifyDrop(classifyInput({ releaseSpeedDipPerSec: 420 })), 'tumble')
    assert.equal(classifyDrop(classifyInput({ releaseSpeedDipPerSec: 419.999 })), 'stagger')
    assert.equal(classifyDrop(classifyInput({ releaseSpeedDipPerSec: 110 })), 'stagger')
    assert.equal(classifyDrop(classifyInput({ releaseSpeedDipPerSec: 109.999 })), 'soft')
  })

  it('落差通道：>=90 tumble，>=28 stagger，<28 soft', () => {
    assert.equal(classifyDrop(classifyInput({ dropDip: 90 })), 'tumble')
    assert.equal(classifyDrop(classifyInput({ dropDip: 89.999 })), 'stagger')
    assert.equal(classifyDrop(classifyInput({ dropDip: 28 })), 'stagger')
    assert.equal(classifyDrop(classifyInput({ dropDip: 27.999 })), 'soft')
  })

  it('组合通道：仅当速度 >=200 且落差 >=36 时才直接 tumble', () => {
    assert.equal(classifyDrop(classifyInput({ releaseSpeedDipPerSec: 200, dropDip: 36 })), 'tumble')
    assert.equal(classifyDrop(classifyInput({ releaseSpeedDipPerSec: 250, dropDip: 40 })), 'tumble')
    assert.equal(classifyDrop(classifyInput({ releaseSpeedDipPerSec: 199.999, dropDip: 36 })), 'stagger')
    assert.equal(classifyDrop(classifyInput({ releaseSpeedDipPerSec: 200, dropDip: 35.999 })), 'stagger')
    assert.equal(classifyDrop(classifyInput({ releaseSpeedDipPerSec: 199.999, dropDip: 35.999 })), 'stagger')
  })

  it('累计位移通道：>=60 只升到 stagger（除非同时命中 tumble 通道）', () => {
    assert.equal(classifyDrop(classifyInput({ movedDip: 60 })), 'stagger')
    assert.equal(classifyDrop(classifyInput({ movedDip: 59.999 })), 'soft')
    assert.equal(classifyDrop(classifyInput({ movedDip: 10_000 })), 'stagger')
    assert.equal(classifyDrop(classifyInput({ movedDip: 60, dropDip: 90 })), 'tumble')
    assert.equal(classifyDrop(classifyInput({ movedDip: 60, releaseSpeedDipPerSec: 420 })), 'tumble')
  })

  it('更强档优先：同时命中 stagger 与 tumble 通道时返回 tumble', () => {
    assert.equal(classifyDrop(classifyInput({ releaseSpeedDipPerSec: 110, dropDip: 90 })), 'tumble')
    assert.equal(classifyDrop(classifyInput({ movedDip: 60, releaseSpeedDipPerSec: 200, dropDip: 36 })), 'tumble')
  })

  it('清洗：NaN / ±Infinity 按 0、负数归零，坏输入不会误触发高档', () => {
    assert.equal(
      classifyDrop({ movedDip: Number.NaN, releaseSpeedDipPerSec: Number.NaN, dropDip: Number.NaN }),
      'soft',
    )
    assert.equal(
      classifyDrop({
        movedDip: Number.POSITIVE_INFINITY,
        releaseSpeedDipPerSec: Number.POSITIVE_INFINITY,
        dropDip: Number.POSITIVE_INFINITY,
      }),
      'soft',
    )
    assert.equal(
      classifyDrop({
        movedDip: Number.NEGATIVE_INFINITY,
        releaseSpeedDipPerSec: Number.NEGATIVE_INFINITY,
        dropDip: Number.NEGATIVE_INFINITY,
      }),
      'soft',
    )
    assert.equal(classifyDrop({ movedDip: -100, releaseSpeedDipPerSec: -5_000, dropDip: -400 }), 'soft')
    // 非有限速度先归零，不能与落差组成组合通道。
    assert.equal(classifyDrop(classifyInput({ releaseSpeedDipPerSec: Number.NaN, dropDip: 36 })), 'stagger')
    assert.equal(
      classifyDrop(classifyInput({ releaseSpeedDipPerSec: Number.POSITIVE_INFINITY, dropDip: 36 })),
      'stagger',
    )
    assert.equal(classifyDrop(classifyInput({ releaseSpeedDipPerSec: -5_000, dropDip: 36 })), 'stagger')
    // 单个字段是坏值不应抹掉其他有效通道。
    assert.equal(classifyDrop({ movedDip: Number.NaN, releaseSpeedDipPerSec: 420, dropDip: Number.NaN }), 'tumble')
    assert.equal(classifyDrop({ movedDip: -10, releaseSpeedDipPerSec: 200, dropDip: 36 }), 'tumble')
    assert.equal(
      classifyDrop({ movedDip: Number.POSITIVE_INFINITY, releaseSpeedDipPerSec: 110, dropDip: -50 }),
      'stagger',
    )
    assert.equal(classifyDrop({ movedDip: 60, releaseSpeedDipPerSec: Number.NaN, dropDip: Number.NaN }), 'stagger')
  })
})

describe('tumbleKeyframeVisual 新关键帧叠加曲线', () => {
  const keyAt = (severity: DropSeverity, t: number, direction: -1 | 1 = 1, durationMs?: number): TumbleVisual => {
    const duration = durationMs ?? TUMBLE_DURATION_MS[severity]
    return tumbleKeyframeVisual({ severity, elapsedMs: t * duration, durationMs: duration, direction })
  }

  it('两端严格 idle；soft 与旧 tumbleVisual 完全一致（不改变轻放行为）', () => {
    for (const severity of ['soft', 'stagger', 'tumble'] as const) {
      assert.deepEqual(keyAt(severity, 0), IDLE)
      assert.deepEqual(keyAt(severity, 1), IDLE)
      assert.deepEqual(keyAt(severity, -0.2), IDLE)
      assert.deepEqual(keyAt(severity, 1.4), IDLE)
    }
    for (const t of [0.05, 0.2, 0.45, 0.7, 0.95]) {
      for (const direction of DIRECTIONS) {
        assert.deepEqual(keyAt('soft', t, direction), visualAt('soft', t, direction))
      }
    }
  })

  it('stagger：不额外旋转已歪身的图；只做 0–1 之间的轻微压缩与弹起', () => {
    for (let step = 1; step < 1000; step += 1) {
      const visual = keyAt('stagger', step / 1000)
      assert.equal(visual.rotation, 0)
      assert.equal(visual.pose, 'tumble')
      assert.ok(visual.squash >= 0.86 && visual.squash <= 1.06)
      assert.ok(visual.liftDip >= 0 && visual.liftDip <= 2.5)
    }
    assert.ok(keyAt('stagger', 0.5).squash < 0.99, '中段应轻微下沉')
    assert.ok(keyAt('stagger', 0.5).liftDip > 1.5, '中段应轻微弹起')
  })

  it('tumble：整体旋转限制在 ±0.04rad 内，发懵期有小幅镜像摇摆，全程值有限且姿势为 tumble', () => {
    let peak = 0
    for (let step = 1; step < 1000; step += 1) {
      for (const direction of DIRECTIONS) {
        const visual = keyAt('tumble', step / 1000, direction)
        assert.equal(visual.pose, 'tumble')
        assert.ok(Number.isFinite(visual.rotation) && Number.isFinite(visual.squash) && Number.isFinite(visual.liftDip))
        assert.ok(Math.abs(visual.rotation) <= 0.04 + 1e-12, `rotation=${visual.rotation}`)
        assert.ok(visual.squash >= 0.86 && visual.squash <= 1.06)
        assert.ok(visual.liftDip >= 0 && visual.liftDip <= 2.5)
        peak = Math.max(peak, Math.abs(visual.rotation))
      }
      // 踉跄期(0..0.1)与回正尾巴(0.86..1)不摇摆，侧倒/起身不转整图。
      assert.equal(keyAt('tumble', step / 1000).rotation, keyAt('tumble', step / 1000, 1).rotation)
    }
    assert.ok(peak > 0.008 && peak <= 0.04, `发懵期应有可感知的小摇摆，实际峰值 ${peak}`)
    assert.equal(keyAt('tumble', 0.05).rotation, 0)
    assert.equal(keyAt('tumble', 0.95).rotation, 0)
    assert.ok(keyAt('tumble', 0.5, 1).rotation < 0 || keyAt('tumble', 0.5, 1).rotation > 0, '发懵期中段应有摇摆')
    assert.equal(keyAt('tumble', 0.5, 1).rotation, -keyAt('tumble', 0.5, -1).rotation)
  })
})

describe('tumbleVisual 通用契约', () => {
  it('三档在 t=0 与 t=1 返回恒等 idle（rotation 为 +0）', () => {
    for (const severity of SEVERITIES) {
      for (const direction of DIRECTIONS) {
        assertIdle(visualAt(severity, 0, direction), `${severity} t=0 dir=${direction}`)
        assertIdle(visualAt(severity, 1, direction), `${severity} t=1 dir=${direction}`)
      }
    }
  })

  it('elapsed 超界夹取：负数回起点、超过时长回终点；非有限 elapsed 按 0', () => {
    for (const severity of SEVERITIES) {
      const durationMs = TUMBLE_DURATION_MS[severity]
      for (const direction of DIRECTIONS) {
        for (const elapsedMs of [-1, -durationMs * 10, durationMs, durationMs * 10]) {
          assertIdle(
            tumbleVisual({ severity, elapsedMs, durationMs, direction }),
            `${severity} elapsed=${elapsedMs} dir=${direction}`,
          )
        }
        for (const elapsedMs of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
          assertIdle(
            tumbleVisual({ severity, elapsedMs, durationMs, direction }),
            `${severity} elapsed=${String(elapsedMs)} dir=${direction}`,
          )
        }
      }
    }
  })

  it('durationMs 为 0 / 负数 / NaN / ±Infinity 时回退到 tumbleDurationMs(severity)', () => {
    for (const severity of SEVERITIES) {
      const fallback = TUMBLE_DURATION_MS[severity]
      const expected = visualAt(severity, 0.46, 1, fallback)
      for (const badDuration of [
        0,
        -1,
        -fallback,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
      ]) {
        const actual = tumbleVisual({
          severity,
          elapsedMs: fallback * 0.46,
          durationMs: badDuration,
          direction: 1,
        })
        assert.deepEqual(actual, expected, `${severity} durationMs=${String(badDuration)}`)
      }
      assertIdle(
        tumbleVisual({ severity, elapsedMs: fallback, durationMs: 0, direction: 1 }),
        `${severity} 坏 duration 下 elapsed=回退时长应到终点`,
      )
    }
  })

  it('自定义 durationMs 按比例推进时间轴', () => {
    for (const severity of SEVERITIES) {
      for (const t of [0.07, 0.14, 0.3, 0.46, 0.5, 0.66, 0.85]) {
        const expected = visualAt(severity, t, 1, TUMBLE_DURATION_MS[severity])
        const actual = tumbleVisual({ severity, elapsedMs: t * 1000, durationMs: 1000, direction: 1 })
        assert.ok(Math.abs(actual.rotation - expected.rotation) < 1e-12, `${severity} t=${t} rotation`)
        assert.ok(Math.abs(actual.squash - expected.squash) < 1e-12, `${severity} t=${t} squash`)
        assert.ok(Math.abs(actual.liftDip - expected.liftDip) < 1e-12, `${severity} t=${t} liftDip`)
        assert.equal(actual.pose, expected.pose)
      }
      assertIdle(tumbleVisual({ severity, elapsedMs: 1000, durationMs: 1000, direction: 1 }))
    }
  })

  it('姿势：soft 始终 idle；stagger/tumble 仅 0<t<1 为 tumble', () => {
    for (const severity of SEVERITIES) {
      for (const direction of DIRECTIONS) {
        assert.equal(visualAt(severity, 0, direction).pose, 'idle')
        assert.equal(visualAt(severity, 1, direction).pose, 'idle')
        for (let step = 1; step < 100; step += 1) {
          const t = step / 100
          assert.equal(
            visualAt(severity, t, direction).pose,
            severity === 'soft' ? 'idle' : 'tumble',
            `${severity} t=${t} dir=${direction}`,
          )
        }
      }
    }
  })

  it('direction=-1 时 rotation 精确取反，其余分量不变', () => {
    for (const severity of SEVERITIES) {
      for (let step = 0; step <= 200; step += 1) {
        const t = step / 200
        const right = visualAt(severity, t, 1)
        const left = visualAt(severity, t, -1)
        const expected = right.rotation === 0 ? 0 : -right.rotation
        assert.equal(left.rotation, expected, `${severity} t=${t} rotation 镜像`)
        assert.equal(left.squash, right.squash)
        assert.equal(left.liftDip, right.liftDip)
        assert.equal(left.pose, right.pose)
      }
    }
  })

  it('全时间轴有限、总体值域受控且符合各档设计范围', () => {
    for (const severity of SEVERITIES) {
      for (const direction of DIRECTIONS) {
        for (let step = 0; step <= 2000; step += 1) {
          const t = step / 2000
          const v = visualAt(severity, t, direction)
          assert.ok(
            Number.isFinite(v.rotation) && Number.isFinite(v.squash) && Number.isFinite(v.liftDip),
            `${severity} t=${t} dir=${direction} 出现非有限值`,
          )
          assert.ok(Math.abs(v.rotation) <= 1.2, `${severity} t=${t} rotation 越界：${v.rotation}`)
          assert.ok(v.squash >= 0.8 && v.squash <= 1.1, `${severity} t=${t} squash 越界：${v.squash}`)
          assert.ok(v.liftDip >= 0 && v.liftDip <= 8, `${severity} t=${t} liftDip 越界：${v.liftDip}`)
          if (severity === 'soft') {
            assert.ok(Math.abs(v.rotation) <= 0.08 + 1e-12)
            assert.ok(v.squash >= 0.96 - 1e-12 && v.squash <= 1 + 1e-12)
            assert.equal(v.liftDip, 0)
            assert.equal(v.pose, 'idle')
          } else if (severity === 'stagger') {
            assert.ok(Math.abs(v.rotation) <= 0.36 + 1e-9)
            assert.ok(v.squash >= 0.92 - 1e-12 && v.squash <= 1.02 + 1e-12)
            assert.ok(v.liftDip >= 0 && v.liftDip <= 3 + 1e-12)
          } else {
            assert.ok(v.squash >= 0.86 - 1e-12 && v.squash <= 1.05 + 1e-12)
            assert.ok(v.liftDip >= 0 && v.liftDip <= 6 + 1e-12)
          }
        }
      }
    }
  })

  it('1ms 采样各通道跳变受限，分段边界两侧连续', () => {
    const rotationLimits: Readonly<Record<DropSeverity, number>> = { soft: 0.01, stagger: 0.01, tumble: 0.02 }
    for (const severity of SEVERITIES) {
      const durationMs = TUMBLE_DURATION_MS[severity]
      for (const direction of DIRECTIONS) {
        let previous = tumbleVisual({ severity, elapsedMs: 0, durationMs, direction })
        let maxRotationJump = 0
        for (let elapsedMs = 1; elapsedMs <= durationMs; elapsedMs += 1) {
          const current = tumbleVisual({ severity, elapsedMs, durationMs, direction })
          const rotationJump = Math.abs(current.rotation - previous.rotation)
          const squashJump = Math.abs(current.squash - previous.squash)
          const liftJump = Math.abs(current.liftDip - previous.liftDip)
          maxRotationJump = Math.max(maxRotationJump, rotationJump)
          assert.ok(
            rotationJump <= rotationLimits[severity],
            `${severity} dir=${direction} 在 ${elapsedMs}ms 旋转跳变 ${rotationJump} 超过 ${rotationLimits[severity]}`,
          )
          assert.ok(squashJump <= 0.01, `${severity} 在 ${elapsedMs}ms squash 跳变 ${squashJump}`)
          assert.ok(liftJump <= 0.1, `${severity} 在 ${elapsedMs}ms liftDip 跳变 ${liftJump}`)
          previous = current
        }
        assert.ok(maxRotationJump > 0, `${severity} dir=${direction} 应有可见旋转`)
      }
    }

    const boundaries: Readonly<Record<DropSeverity, readonly number[]>> = {
      soft: [],
      stagger: [0.3, 0.36, 0.5, 0.62, 0.7],
      tumble: [0.1, 0.14, 0.4, 0.46, 0.52, 0.54, 0.59, 0.6, 0.66, 0.79, 0.84, 0.87, 0.91, 0.94],
    }
    for (const severity of SEVERITIES) {
      const durationMs = TUMBLE_DURATION_MS[severity]
      for (const boundary of boundaries[severity]) {
        for (const direction of DIRECTIONS) {
          const before = tumbleVisual({
            severity,
            elapsedMs: (boundary - 1e-6) * durationMs,
            durationMs,
            direction,
          })
          const after = tumbleVisual({
            severity,
            elapsedMs: (boundary + 1e-6) * durationMs,
            durationMs,
            direction,
          })
          assert.ok(
            Math.abs(after.rotation - before.rotation) < 1e-4,
            `${severity} 在 t=${boundary} rotation 不连续：${before.rotation} → ${after.rotation}`,
          )
          assert.ok(
            Math.abs(after.squash - before.squash) < 1e-4,
            `${severity} 在 t=${boundary} squash 不连续：${before.squash} → ${after.squash}`,
          )
          assert.ok(
            Math.abs(after.liftDip - before.liftDip) < 1e-3,
            `${severity} 在 t=${boundary} liftDip 不连续：${before.liftDip} → ${after.liftDip}`,
          )
        }
      }
    }
  })

  it('起点与终点附近连续趋近恒等（无跳变）', () => {
    for (const severity of SEVERITIES) {
      for (const direction of DIRECTIONS) {
        const nearStart = visualAt(severity, 1e-6, direction)
        assert.ok(Math.abs(nearStart.rotation) < 1e-4, `${severity} 起点附近 rotation：${nearStart.rotation}`)
        assert.ok(Math.abs(nearStart.squash - 1) < 1e-4, `${severity} 起点附近 squash：${nearStart.squash}`)
        assert.ok(nearStart.liftDip < 1e-4, `${severity} 起点附近 liftDip：${nearStart.liftDip}`)
        const nearEnd = visualAt(severity, 1 - 1e-6, direction)
        assert.ok(Math.abs(nearEnd.rotation) < 1e-4, `${severity} 终点附近 rotation：${nearEnd.rotation}`)
        assert.ok(Math.abs(nearEnd.squash - 1) < 1e-4, `${severity} 终点附近 squash：${nearEnd.squash}`)
        assert.ok(nearEnd.liftDip < 1e-4, `${severity} 终点附近 liftDip：${nearEnd.liftDip}`)
      }
    }
  })
})

describe('soft 轻放曲线', () => {
  it('pose 始终 idle、liftDip 恒 0，rotation 幅度 ≤0.08，squash 在 0.96–1', () => {
    for (const direction of DIRECTIONS) {
      let maxAbsRotation = 0
      let minSquash = 1
      let maxSquash = 0
      for (let step = 0; step <= 400; step += 1) {
        const v = visualAt('soft', step / 400, direction)
        assert.equal(v.pose, 'idle')
        assert.equal(v.liftDip, 0)
        assert.ok(Math.abs(v.rotation) <= 0.08, `soft rotation 越界：${v.rotation}`)
        assert.ok(v.squash >= 0.96 && v.squash <= 1, `soft squash 越界：${v.squash}`)
        maxAbsRotation = Math.max(maxAbsRotation, Math.abs(v.rotation))
        minSquash = Math.min(minSquash, v.squash)
        maxSquash = Math.max(maxSquash, v.squash)
      }
      assert.ok(maxAbsRotation > 0.06, `soft 应有可见抖动，实际最大 ${maxAbsRotation}`)
      assert.ok(minSquash >= 0.96 && minSquash <= 0.97, `soft 应短暂下沉到约 0.96，实际最小 ${minSquash}`)
      assert.ok(maxSquash <= 1 && maxSquash >= 0.999, 'soft 不应向上拉伸')
    }
  })

  it('中段有反向回摆并两端回正', () => {
    const early = visualAt('soft', 1 / 6, 1)
    const middle = visualAt('soft', 0.5, 1)
    assert.ok(early.rotation > 0, `起手应先朝 direction 抖一下，实际 ${early.rotation}`)
    assert.ok(middle.rotation < 0, `中段应反向回摆，实际 ${middle.rotation}`)
    assert.equal(visualAt('soft', 0, 1).rotation, 0)
    assert.equal(visualAt('soft', 1, 1).rotation, 0)
  })
})

describe('stagger 踉跄曲线', () => {
  it('rotation 朝 direction 侧峰值约 0.30–0.36，有轻微回摆但不完整倒地', () => {
    for (const direction of DIRECTIONS) {
      let towardPeak = 0
      let backSway = 0
      for (let step = 1; step < 1000; step += 1) {
        const signed = visualAt('stagger', step / 1000, direction).rotation * direction
        towardPeak = Math.max(towardPeak, signed)
        backSway = Math.min(backSway, signed)
      }
      assert.ok(towardPeak >= 0.30 && towardPeak <= 0.36, `侧倾峰值应在 0.30–0.36，实际 ${towardPeak}`)
      assert.ok(backSway < -0.04, `应有轻微回摆，实际 ${backSway}`)
      assert.ok(backSway >= -0.12, `回摆不应过大，实际 ${backSway}`)
      assert.ok(Math.abs(visualAt('stagger', 0.75, direction).rotation) < 0.08, '后段应已明显回正')
    }
  })

  it('squash 在 0.92–1.02、liftDip 在 0–3，内部有压缩与回弹', () => {
    for (const direction of DIRECTIONS) {
      let minSquash = Infinity
      let maxSquash = -Infinity
      let maxLift = 0
      for (let step = 0; step <= 1000; step += 1) {
        const v = visualAt('stagger', step / 1000, direction)
        assert.ok(v.squash >= 0.92 && v.squash <= 1.02, `stagger squash 越界：${v.squash}`)
        assert.ok(v.liftDip >= 0 && v.liftDip <= 3, `stagger liftDip 越界：${v.liftDip}`)
        minSquash = Math.min(minSquash, v.squash)
        maxSquash = Math.max(maxSquash, v.squash)
        maxLift = Math.max(maxLift, v.liftDip)
      }
      assert.ok(minSquash <= 0.94, `stagger 应有压缩，实际最小 ${minSquash}`)
      assert.ok(maxSquash >= 1.01 && maxSquash <= 1.02, `stagger 回弹应轻微过伸且不超过 1.02，实际最大 ${maxSquash}`)
      assert.ok(maxLift >= 2 && maxLift <= 3, `stagger liftDip 应有一个小弧线，实际最大 ${maxLift}`)
    }
  })
})

describe('tumble 完整摔倒时间轴', () => {
  it('0–0.14 反向预备，约 0.46 朝 direction 侧明显倒下', () => {
    for (const direction of DIRECTIONS) {
      let anticipation = 0
      for (let step = 1; step < 140; step += 1) {
        const signed = visualAt('tumble', step / 1000, direction).rotation * direction
        anticipation = Math.min(anticipation, signed)
      }
      assert.ok(
        anticipation <= -0.05 && anticipation >= -0.09,
        `0–0.14 反向预备应约 -0.07，实际最小 ${anticipation}`,
      )
      const at014 = visualAt('tumble', 0.14, direction)
      assert.ok(
        Math.abs(at014.rotation - -0.07 * direction) < 1e-6,
        `t=0.14 应约 -0.07*direction，实际 ${at014.rotation}`,
      )
      const fallen = visualAt('tumble', 0.46, direction)
      assert.ok(fallen.rotation * direction > 0.8, `t=0.46 应朝 direction 明显倒下，实际 ${fallen.rotation}`)
      assert.ok(Math.abs(fallen.rotation) > 0.8)
      const midFall = visualAt('tumble', 0.30, direction)
      assert.ok(
        midFall.rotation * direction > 0.3 && midFall.rotation * direction < 0.55,
        `倒下中段应介于预备与峰值之间，实际 ${midFall.rotation}`,
      )
    }
  })

  it('0.46–0.66 躺倒并轻微回弹晃动，角度围绕 0.90–0.94', () => {
    for (const direction of DIRECTIONS) {
      let minSigned = Infinity
      let maxSigned = -Infinity
      for (let step = 460; step <= 660; step += 1) {
        const signed = visualAt('tumble', step / 1000, direction).rotation * direction
        minSigned = Math.min(minSigned, signed)
        maxSigned = Math.max(maxSigned, signed)
      }
      assert.ok(minSigned >= 0.90 - 1e-9, `躺倒期最小值应不低于 0.90，实际 ${minSigned}`)
      assert.ok(maxSigned <= 0.94 + 1e-9, `躺倒期最大值应不高于 0.94，实际 ${maxSigned}`)
      assert.ok(minSigned <= 0.905, `躺倒期应有回落晃动，实际最小 ${minSigned}`)
      assert.ok(maxSigned >= 0.935, `躺倒期应有回弹晃动，实际最大 ${maxSigned}`)
    }
  })

  it('0.66–0.94 回正并轻微过冲，0.94 之后保持 0 直到终点', () => {
    for (const direction of DIRECTIONS) {
      let overshoot = 0
      for (let step = 661; step < 940; step += 1) {
        const signed = visualAt('tumble', step / 1000, direction).rotation * direction
        overshoot = Math.min(overshoot, signed)
      }
      assert.ok(overshoot <= -0.03 && overshoot >= -0.07, `回正过冲应约 -0.05，实际 ${overshoot}`)
      const lying = visualAt('tumble', 0.66, direction)
      assert.ok(lying.rotation * direction > 0.85, `t=0.66 应仍在躺倒，实际 ${lying.rotation}`)
      const upright = visualAt('tumble', 0.84, direction)
      assert.ok(Math.abs(upright.rotation) < 1e-6, `t=0.84 应回到 0 附近，实际 ${upright.rotation}`)
      for (let step = 940; step < 1000; step += 1) {
        const held = visualAt('tumble', step / 1000, direction)
        assert.equal(held.rotation, 0, `dir=${direction} t=${step / 1000} 应保持回正`)
        assert.equal(held.squash, 1)
        assert.equal(held.liftDip, 0)
        assert.equal(held.pose, 'tumble')
      }
      assertIdle(visualAt('tumble', 1, direction))
    }
  })

  it('squash：起势轻拉伸 ≤1.04、约 0.46 压到 0.86–0.88，之后回弹且最大值不超过 1.05', () => {
    const stretch = visualAt('tumble', 0.10).squash
    assert.ok(stretch > 1.02 && stretch <= 1.04, `起势拉伸应不超过 1.04，实际 ${stretch}`)
    const impact = visualAt('tumble', 0.46).squash
    assert.ok(impact >= 0.86 && impact <= 0.88, `约 0.46 应压到 0.86–0.88，实际 ${impact}`)
    let minSquash = Infinity
    let maxSquash = -Infinity
    let rebounded = false
    for (let step = 0; step <= 1000; step += 1) {
      const t = step / 1000
      const squash = visualAt('tumble', t).squash
      minSquash = Math.min(minSquash, squash)
      maxSquash = Math.max(maxSquash, squash)
      if (t > 0.66 && t < 0.94 && squash > 1.02) rebounded = true
    }
    assert.ok(minSquash >= 0.86 && minSquash <= 0.88, `全程最小 squash 应在 0.86–0.88，实际 ${minSquash}`)
    assert.ok(maxSquash > 1.03 && maxSquash <= 1.05, `回弹最大值应不超过 1.05，实际 ${maxSquash}`)
    assert.ok(rebounded, '回正阶段 squash 应回弹过 1')
    for (let step = 940; step <= 1000; step += 1) {
      assert.equal(visualAt('tumble', step / 1000).squash, 1, `t>=0.94 squash 应保持 1（step=${step}）`)
    }
  })

  it('liftDip：起势与倒地各一个小弧线，峰值 4–6，其余为 0', () => {
    let anticipationPeak = 0
    for (let step = 1; step < 140; step += 1) {
      anticipationPeak = Math.max(anticipationPeak, visualAt('tumble', step / 1000).liftDip)
    }
    let impactPeak = 0
    for (let step = 400; step < 540; step += 1) {
      impactPeak = Math.max(impactPeak, visualAt('tumble', step / 1000).liftDip)
    }
    assert.ok(anticipationPeak >= 4 && anticipationPeak <= 6, `起势弧线峰值应在 4–6，实际 ${anticipationPeak}`)
    assert.ok(impactPeak >= 4 && impactPeak <= 6, `倒地弧线峰值应在 4–6，实际 ${impactPeak}`)
    for (let step = 141; step < 400; step += 1) {
      assert.equal(visualAt('tumble', step / 1000).liftDip, 0, `t=${step / 1000} 应无抬升`)
    }
    for (let step = 541; step < 1000; step += 1) {
      assert.equal(visualAt('tumble', step / 1000).liftDip, 0, `t=${step / 1000} 应无抬升`)
    }
    for (const t of [0, 0.14, 0.39, 0.4, 0.54, 0.6, 0.8, 0.94, 1]) {
      assert.ok(visualAt('tumble', t).liftDip >= 0 && visualAt('tumble', t).liftDip < 1e-9, `t=${t} 抬升应贴近 0`)
    }
  })
})

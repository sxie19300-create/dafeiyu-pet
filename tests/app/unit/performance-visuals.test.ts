// 表演纯视觉函数单测：抱鼠标贴贴（倾斜/轻蹭/呼吸）、窥边稳态（歪头/呼吸/局部探头）、
// whale-motion 的 cuddle/peek 选帧，以及 Renderer 依赖的共享几何假设（放宽 stage 的可达性）。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { RectDip } from '../../../src/shared/contracts.js'
import {
  CUDDLE_GEOMETRY,
  PEEK_GEOMETRY,
  chooseCuddleTarget,
  cuddleWaypoint,
  normalMoveBounds,
  peekGeometry,
  workAreaDipFromLayout,
} from '../../../src/shared/performance.js'
import type { WindowLayout } from '../../../src/shared/contracts.js'
import {
  BREATH_SQUASH_MAX,
  BREATH_SQUASH_MIN,
  CUDDLE_BREATH_PERIOD_MS,
  CUDDLE_NUZZLE_PERIOD_MS,
  CUDDLE_NUZZLE_RAD,
  CUDDLE_TILT_RAD,
  PEEK_BREATH_PERIOD_MS,
  PEEK_PROBE_DURATION_MS,
  PEEK_TILT_RAD,
  breathSquash,
  cuddleHoldingVisual,
  isPerformanceOverrideAction,
  peekHiddenVisual,
  peekProbeEnvelope,
  peekProbeOffset,
  peekProbePeriodMs,
  selectVisualAction,
  type VisualActionContext,
} from '../../../src/renderer/movement/performance-visuals.js'
import { selectPose } from '../../../src/renderer/character/whale-motion.js'
import { frames as f } from '../../../src/renderer/character/whale-mesh.js'
import { clampToStage } from '../../../src/renderer/movement/collision.js'

const STAGE: RectDip = { x: 0, y: 0, width: 1920, height: 1040 }
const RADIUS = 96

describe('cuddle 贴贴视觉（holding）', () => {
  it('角色在光标左侧 +0.10、右侧 -0.10，并叠加 ±0.02 轻蹭', () => {
    assert.equal(CUDDLE_TILT_RAD, 0.10)
    assert.equal(CUDDLE_NUZZLE_RAD, 0.02)
    for (let step = 0; step <= 2000; step += 1) {
      const t = step * 7
      const left = cuddleHoldingVisual('left', t)
      const right = cuddleHoldingVisual('right', t)
      assert.ok(left.rotation >= 0.10 - 0.02 - 1e-12 && left.rotation <= 0.10 + 0.02 + 1e-12, `left rotation=${left.rotation}`)
      assert.ok(right.rotation >= -0.10 - 0.02 - 1e-12 && right.rotation <= -0.10 + 0.02 + 1e-12, `right rotation=${right.rotation}`)
      // 基准倾斜左右镜像（+0.10 / -0.10），轻蹭是叠加在基准上的同相 ±0.02 摆动。
      assert.ok(Math.abs((left.rotation - CUDDLE_TILT_RAD) - (right.rotation + CUDDLE_TILT_RAD)) < 1e-12, '左右基准取反、轻蹭同相')
    }
    // 轻蹭确实随时间变化，并达到 ±0.02 的极值（sin=±1 在 T/4、3T/4）。
    const peak = cuddleHoldingVisual('left', CUDDLE_NUZZLE_PERIOD_MS / 4)
    const trough = cuddleHoldingVisual('left', (CUDDLE_NUZZLE_PERIOD_MS * 3) / 4)
    assert.ok(Math.abs(peak.rotation - 0.12) < 1e-9, `peak=${peak.rotation}`)
    assert.ok(Math.abs(trough.rotation - 0.08) < 1e-9, `trough=${trough.rotation}`)
    const rightPeak = cuddleHoldingVisual('right', CUDDLE_NUZZLE_PERIOD_MS / 4)
    assert.ok(Math.abs(rightPeak.rotation - -0.08) < 1e-9, '右侧镜像：-0.10 + 0.02')
  })

  it('squash 呼吸始终在 0.985–1.0 内并周期性起伏', () => {
    let min = Number.POSITIVE_INFINITY
    let max = Number.NEGATIVE_INFINITY
    for (let step = 0; step <= 5200; step += 1) {
      const squash = cuddleHoldingVisual('left', step).squash
      min = Math.min(min, squash)
      max = Math.max(max, squash)
      assert.ok(squash >= 0.985 - 1e-12 && squash <= 1.0 + 1e-12, `squash=${squash}`)
    }
    assert.ok(min <= BREATH_SQUASH_MIN + 1e-6, `最低应接近 0.985，实际 ${min}`)
    assert.ok(max >= BREATH_SQUASH_MAX - 1e-6, `最高应接近 1.0，实际 ${max}`)
    // 半个周期后呼吸方向反转。
    const a = cuddleHoldingVisual('left', CUDDLE_BREATH_PERIOD_MS / 4).squash
    const b = cuddleHoldingVisual('left', (CUDDLE_BREATH_PERIOD_MS * 3) / 4).squash
    assert.ok(a > 0.99 && b < 0.99, `a=${a} b=${b}`)
  })

  it('坏 elapsed（NaN/Infinity/负数）不会产生 NaN 或越界', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -500]) {
      const visual = cuddleHoldingVisual('left', bad)
      assert.ok(Number.isFinite(visual.rotation) && Number.isFinite(visual.squash))
      assert.deepEqual(visual, cuddleHoldingVisual('left', 0))
    }
  })
})

describe('peek 窥边视觉（hidden）', () => {
  it('歪头：左边缘 +0.34（顺时针向屏幕内），右边缘 -0.34', () => {
    assert.equal(PEEK_TILT_RAD, 0.34)
    for (let step = 0; step <= 500; step += 1) {
      const t = step * 13
      assert.equal(peekHiddenVisual('left', t).rotation, 0.34)
      assert.equal(peekHiddenVisual('right', t).rotation, -0.34)
    }
  })

  it('呼吸 squash 在 0.985–1.0 内，坏输入回退为 t=0', () => {
    let min = Number.POSITIVE_INFINITY
    let max = Number.NEGATIVE_INFINITY
    for (let step = 0; step <= 3400; step += 1) {
      const squash = peekHiddenVisual('left', step).squash
      min = Math.min(min, squash)
      max = Math.max(max, squash)
      assert.ok(squash >= 0.985 - 1e-12 && squash <= 1.0 + 1e-12, `squash=${squash}`)
    }
    assert.ok(min <= BREATH_SQUASH_MIN + 1e-6)
    assert.ok(max >= BREATH_SQUASH_MAX - 1e-6)
    assert.equal(peekHiddenVisual('right', Number.NaN).squash, peekHiddenVisual('right', 0).squash)
    assert.equal(breathSquash(100, Number.NaN), breathSquash(100, PEEK_BREATH_PERIOD_MS))
    assert.equal(breathSquash(100, -5), breathSquash(100, PEEK_BREATH_PERIOD_MS))
  })

  it('探头周期由 plan.id 确定：7000 + (id % 5) * 1000 → 7–11 秒（落在 6–12 秒要求内）', () => {
    assert.equal(peekProbePeriodMs(0), 7000)
    assert.equal(peekProbePeriodMs(1), 8000)
    assert.equal(peekProbePeriodMs(2), 9000)
    assert.equal(peekProbePeriodMs(3), 10000)
    assert.equal(peekProbePeriodMs(4), 11000)
    assert.equal(peekProbePeriodMs(5), 7000)
    assert.equal(peekProbePeriodMs(42), 9000)
    // 确定性与坏输入：同一 id 永远同周期；NaN/Infinity/负数安全回退（取绝对值/0）。
    assert.equal(peekProbePeriodMs(7), peekProbePeriodMs(7))
    assert.equal(peekProbePeriodMs(Number.NaN), 7000)
    assert.equal(peekProbePeriodMs(Number.POSITIVE_INFINITY), 7000)
    assert.equal(peekProbePeriodMs(-1), 8000)
    for (let id = 0; id < 500; id += 1) {
      const period = peekProbePeriodMs(id)
      assert.ok(period >= 7000 && period <= 11000, `id=${id} period=${period}`)
      assert.equal(period % 1000, 0)
    }
  })

  it('探头包络：每周期开头约 1 秒 0→1→0 的升余弦，其余时间严格为 0', () => {
    for (const id of [0, 3, 9]) {
      const period = peekProbePeriodMs(id)
      assert.equal(peekProbeEnvelope(id, 0), 0)
      assert.ok(Math.abs(peekProbeEnvelope(id, PEEK_PROBE_DURATION_MS / 2) - 1) < 1e-12, '半程达到最大探头')
      assert.equal(peekProbeEnvelope(id, PEEK_PROBE_DURATION_MS), 0, '1 秒处回到 0')
      assert.equal(peekProbeEnvelope(id, PEEK_PROBE_DURATION_MS + 1), 0)
      assert.equal(peekProbeEnvelope(id, period * 0.5), 0, '周期中段不应探头')
      assert.equal(peekProbeEnvelope(id, period - 1), 0, '周期末段不应探头')
      // 对称、单调升→降、有界。
      let previous = -1
      for (let t = 0; t <= PEEK_PROBE_DURATION_MS / 2; t += 25) {
        const value = peekProbeEnvelope(id, t)
        assert.ok(value >= 0 && value <= 1)
        assert.ok(value >= previous - 1e-12, '前半段应单调上升')
        assert.ok(Math.abs(peekProbeEnvelope(id, t) - peekProbeEnvelope(id, PEEK_PROBE_DURATION_MS - t)) < 1e-9, '前后半段应镜像')
        previous = value
      }
      // 下一个周期同一相位重复出现（确定性周期）。
      assert.ok(Math.abs(peekProbeEnvelope(id, period + 250) - peekProbeEnvelope(id, 250)) < 1e-12)
      assert.equal(peekProbeEnvelope(id, period + PEEK_PROBE_DURATION_MS + 10), 0)
      // 坏输入安全。
      assert.equal(peekProbeEnvelope(id, Number.NaN), 0)
      assert.equal(peekProbeEnvelope(id, Number.POSITIVE_INFINITY), 0)
      assert.equal(peekProbeEnvelope(id, -100), 0)
    }
  })

  it('探头偏移方向：左边缘向屏幕内 +10 DIP，右边缘 -10 DIP；峰值取共享 probeOutDip', () => {
    assert.equal(PEEK_GEOMETRY.probeOutDip, 10)
    for (const id of [0, 1, 2, 3, 4, 7, 12]) {
      const period = peekProbePeriodMs(id)
      const half = PEEK_PROBE_DURATION_MS / 2
      assert.equal(peekProbeOffset(id, 0, 'left'), 0)
      assert.ok(Math.abs(peekProbeOffset(id, half, 'left') - 10) < 1e-12, 'left peak')
      assert.ok(Math.abs(peekProbeOffset(id, half, 'right') + 10) < 1e-12, 'right peak（负 = 向左/屏幕内）')
      assert.equal(peekProbeOffset(id, PEEK_PROBE_DURATION_MS, 'left'), 0)
      assert.equal(peekProbeOffset(id, period * 0.5, 'left'), 0)
      assert.ok(Math.abs(peekProbeOffset(id, period + half, 'right') + 10) < 1e-12)
      // 全程幅度不超过 probeOutDip；方向符号固定。
      for (let t = 0; t <= period + PEEK_PROBE_DURATION_MS; t += 50) {
        const left = peekProbeOffset(id, t, 'left')
        const right = peekProbeOffset(id, t, 'right')
        assert.ok(left >= 0 && left <= 10 + 1e-12, `left offset=${left}`)
        assert.ok(right <= 0 && right >= -10 - 1e-12, `right offset=${right}`)
        assert.ok(Math.abs(left + right) < 1e-12, '左右应镜像')
      }
    }
    // 确定性：同一 id/时间重复调用一致。
    assert.equal(peekProbeOffset(3, 9123, 'left'), peekProbeOffset(3, 9123, 'left'))
  })
})

describe('whale-motion 选帧：新动作素材（cuddle / peek / tumble）', () => {
  it('cuddle：张臂 180ms → 3.8s 周期内环抱为主、贴贴约 0.8s，全程只用三张抱抱新帧', () => {
    assert.equal(selectPose('cuddle', 0, 'neutral', 0), f.cuddleReach)
    assert.equal(selectPose('cuddle', 179, 'neutral', 0), f.cuddleReach)
    assert.equal(selectPose('cuddle', 180, 'neutral', 0), f.cuddleHug)
    assert.equal(selectPose('cuddle', 180 + 2300, 'neutral', 0), f.cuddleHug)
    assert.equal(selectPose('cuddle', 180 + 2500, 'neutral', 0), f.cuddleNuzzle)
    assert.equal(selectPose('cuddle', 180 + 3000, 'neutral', 0), f.cuddleNuzzle)
    assert.equal(selectPose('cuddle', 180 + 3300, 'neutral', 0), f.cuddleHug)
    const allowed: ReadonlySet<number> = new Set([f.cuddleReach, f.cuddleHug, f.cuddleNuzzle])
    let nuzzles = 0
    for (let t = 0; t < 12_000; t += 37) {
      const pose = selectPose('cuddle', t, 'neutral', 0)
      assert.ok(allowed.has(pose), `t=${t} 应使用抱抱新帧：${pose}`)
      if (pose === f.cuddleNuzzle) nuzzles += 1
    }
    assert.ok(nuzzles > 0, '循环内应出现贴贴帧')
  })

  it('peek / peek-out / peek-wake 使用对应的探头、探出更多与受惊缩回新帧', () => {
    for (const t of [0, 500, 5000, 120000]) {
      assert.equal(selectPose('peek', t, 'neutral', 0), f.peekIn)
      assert.equal(selectPose('peek-out', t, 'neutral', 0), f.peekOut)
      assert.equal(selectPose('peek-wake', t, 'neutral', 0), f.peekWake)
    }
    assert.equal(selectPose('cuddle-reach', 0, 'neutral', 0), f.cuddleReach)
    assert.equal(selectPose('cuddle-reach', 5000, 'neutral', 0), f.cuddleReach)
  })

  it('tumble 新时间轴：踉跄→侧倒→发懵→起身→微笑；tumble-stagger 保持踉跄帧', () => {
    assert.equal(selectPose('tumble', 0, 'neutral', 0), f.tumbleStagger)
    assert.equal(selectPose('tumble', 179, 'neutral', 0), f.tumbleStagger)
    assert.equal(selectPose('tumble', 180, 'neutral', 0), f.tumbleFallen)
    assert.equal(selectPose('tumble', 619, 'neutral', 0), f.tumbleFallen)
    assert.equal(selectPose('tumble', 620, 'neutral', 0), f.tumbleDazed)
    assert.equal(selectPose('tumble', 1179, 'neutral', 0), f.tumbleDazed)
    assert.equal(selectPose('tumble', 1180, 'neutral', 0), f.tumbleGetup)
    assert.equal(selectPose('tumble', 1519, 'neutral', 0), f.tumbleGetup)
    assert.equal(selectPose('tumble', 1520, 'neutral', 0), f.smile)
    for (const t of [0, 100, 759, 760, 5000]) {
      assert.equal(selectPose('tumble-stagger', t, 'neutral', 0), f.tumbleStagger)
    }
  })

  it('既有动作不受影响：dragged/sleep/walk/idle 仍按原规则选帧', () => {
    assert.equal(selectPose('dragged', 0, 'neutral', 0), f.dragged)
    assert.equal(selectPose('sleep', 0, 'neutral', 0), f.sleep)
    assert.equal(selectPose('walk', 0, 'neutral', 0), f.stride)
    // idle 的既有规则：t=0 处于 22s 周期的前 8%（cheer）；t=5000 时为 smile。
    assert.equal(selectPose('idle', 0, 'neutral', 0), f.cheer)
    assert.equal(selectPose('idle', 5000, 'neutral', 0), f.smile)
    assert.equal(selectPose('idle', 0, 'neutral', 1), f.cheer)
  })
})

describe('Renderer 依赖的共享几何假设', () => {
  it('peek：切边内缩目标在窥边 stage 下可达、正常 stage 下不可达；撤回点可达', () => {
    for (const side of ['left', 'right'] as const) {
      const geo = peekGeometry(STAGE, STAGE, side)
      assert.equal(geo.stage.y, STAGE.y, 'y 不变')
      assert.equal(geo.stage.height, STAGE.height)
      assert.equal(geo.stage.width, STAGE.width + (RADIUS - PEEK_GEOMETRY.targetInsetDip) * 2, '仅多包住靠近边缘的 10 DIP')
      // 目标正好落在放宽 stage 的可用边界（半径 96）上：夹取不应命中。
      const edgeClamp = clampToStage(geo.target, geo.stage, RADIUS)
      assert.equal(edgeClamp.hitX, false, `${side} 目标应在放宽 stage 可用范围内`)
      assert.equal(edgeClamp.hitY, false)
      assert.equal(edgeClamp.x, geo.target.x)
      assert.equal(edgeClamp.y, geo.target.y)
      // 目标在正常 stage 下仍超出 10 DIP（正常边距 92，切边内缩 82）；窥边例外覆盖这 10 DIP。
      const normalClamp = clampToStage(geo.target, STAGE, RADIUS)
      assert.equal(normalClamp.hitX, true, `${side} 目标应略超出正常活动区`)
      if (side === 'left') assert.equal(geo.target.x, STAGE.x + PEEK_GEOMETRY.targetInsetDip)
      else assert.equal(geo.target.x, STAGE.x + STAGE.width - PEEK_GEOMETRY.targetInsetDip)
      // 撤回点落在正常活动区边界上且可达。
      const retreatClamp = clampToStage(geo.retreat, geo.stage, RADIUS)
      assert.equal(retreatClamp.hitX, false)
      assert.equal(retreatClamp.x, geo.retreat.x)
      const bounds = normalMoveBounds(STAGE)
      assert.ok(geo.retreat.x === bounds.minX || geo.retreat.x === bounds.maxX)
    }
  })

  it('chooseCuddleTarget(preferredSide) 与 cuddleWaypoint 满足 Renderer 的引导假设', () => {
    const cursor = { x: 960, y: 500 }
    const left = chooseCuddleTarget(cursor, STAGE, 'left')
    const right = chooseCuddleTarget(cursor, STAGE, 'right')
    assert.ok(left !== null && right !== null)
    // 屏幕中央两侧都可行且空间对称 → 按 preferredSide 选边。
    assert.equal(left.side, 'left')
    assert.equal(right.side, 'right')
    assert.ok(Math.abs(left.target.x - (cursor.x - CUDDLE_GEOMETRY.offsetXPad)) <= 1)
    assert.ok(Math.abs(right.target.x - (cursor.x + CUDDLE_GEOMETRY.offsetXPad)) <= 1)
    assert.ok(Math.abs(left.target.y - (cursor.y + CUDDLE_GEOMETRY.offsetYPad)) <= 1)
    const bounds = normalMoveBounds(STAGE)
    for (const chosen of [left, right]) {
      assert.ok(chosen.target.x >= bounds.minX && chosen.target.x <= bounds.maxX)
      assert.ok(chosen.target.y >= bounds.minY && chosen.target.y <= bounds.maxY)
    }
    // 光标贴左边界：左侧不可行（夹取后距离 > 140 DIP），偏好右侧时仍返回 right 且一致。
    const nearLeft = chooseCuddleTarget({ x: bounds.minX + 10, y: 500 }, STAGE, 'right')
    assert.ok(nearLeft !== null)
    assert.equal(nearLeft.side, 'right')
    // 路点：夹在正常活动区内，且到起点的距离不比直接连线更短（有 55 DIP 侧向偏移）。
    const start = { x: 300, y: 400 }
    const target = left.target
    const waypoint = cuddleWaypoint(start, target, STAGE)
    assert.ok(Math.abs(waypoint.x - Math.round(waypoint.x)) < 1e-9 && Math.abs(waypoint.y - Math.round(waypoint.y)) < 1e-9, '路点为整数 DIP')
    const clamped = clampToStage(waypoint, STAGE, RADIUS)
    assert.equal(clamped.hitX, false, '路点应在正常活动区内')
    assert.equal(clamped.hitY, false)
    const direct = Math.hypot(target.x - start.x, target.y - start.y)
    assert.ok(Math.hypot(waypoint.x - start.x, waypoint.y - start.y) >= Math.min(direct, 50), '路点应带侧向偏移')
    // 起点 ≡ 目标时退回目标（避免零长度法线产生 NaN）。
    assert.deepEqual(cuddleWaypoint(target, target, STAGE), target)
  })

  it('workAreaDipFromLayout 用 scaleFactor 把物理像素换成 DIP（窥边几何输入）', () => {
    const layout: WindowLayout = {
      generation: 1,
      strategy: 'B',
      displayId: 'display-1',
      scaleFactor: 1.5,
      screenPx: { x: 0, y: 0, width: 2880, height: 1620 },
      workPx: { x: 0, y: 0, width: 2880, height: 1560 },
      windowDip: { x: 0, y: 0, width: 320, height: 336 },
      stageDip: { x: 0, y: 0, width: 320, height: 336 },
      chaseDip: { x: 0, y: 0, width: 320, height: 336 },
    }
    const work = workAreaDipFromLayout(layout)
    assert.equal(work.width, 1920)
    assert.equal(work.height, 1040)
    const geo = peekGeometry(work, layout.stageDip, 'right')
    // 2880 物理 px / 1.5 = 1920 DIP 工作区；切边内缩 82 DIP → x = 1920 - 82。
    assert.equal(geo.target.x, 1920 - PEEK_GEOMETRY.targetInsetDip)
  })
})

describe('selectVisualAction：表演覆盖动作 / 气泡 / 拖拽优先级（F3 与表演动作回退）', () => {
  function ctx(overrides: Partial<VisualActionContext> = {}): VisualActionContext {
    return {
      action: 'idle',
      mode: 'none',
      dragging: false,
      menuOpen: false,
      bubble: false,
      moving: false,
      landingWait: false,
      perfAction: null,
      perfVisible: false,
      ...overrides,
    }
  }

  it('tumble/cuddle/peek 是表演覆盖动作；perfAction 为空时回退 idle，不随普通移动漏出表演姿势', () => {
    for (const action of ['tumble', 'cuddle', 'peek'] as const) {
      assert.equal(isPerformanceOverrideAction(action), true)
      // 例如 cuddle 本地 side 校验失败（cancelled）或 peek 被压制：perfAction=null，即使仍在移动也是 idle。
      assert.equal(selectVisualAction(ctx({ action, moving: true })), 'idle', `${action} + 移动 + 无 perfAction`)
      assert.equal(selectVisualAction(ctx({ action, moving: false })), 'idle', `${action} + 静止 + 无 perfAction`)
      // 表演动作由 perfAction 显式给出：接近 walk / 贴贴 cuddle / 窥边 peek / 撤回 walk 或 look。
      for (const perfAction of ['walk', 'cuddle', 'peek', 'look', 'tumble'] as const) {
        assert.equal(
          selectVisualAction(ctx({ action, moving: true, perfAction, perfVisible: true })),
          perfAction,
          `${action} 的 perfAction=${perfAction} 应生效`,
        )
      }
    }
    for (const action of ['idle', 'walk', 'look', 'sleep', 'talk', 'stretch'] as const) {
      assert.equal(isPerformanceOverrideAction(action), false)
    }
  })

  it('基础动作照旧：walk 移动时 walk、停稳转 idle；landingWait 短窗保持 walk；idle 的既有规则不变', () => {
    assert.equal(selectVisualAction(ctx({ action: 'walk', moving: true })), 'walk')
    assert.equal(selectVisualAction(ctx({ action: 'walk', moving: false })), 'idle')
    // 松手停稳→Main 下发 tumble 之间：不把 walk 塌回普通待机。
    assert.equal(selectVisualAction(ctx({ action: 'walk', moving: false, landingWait: true })), 'walk')
    assert.equal(selectVisualAction(ctx({ action: 'idle' })), 'idle')
    assert.equal(selectVisualAction(ctx({ action: 'look', moving: true })), 'look')
    assert.equal(selectVisualAction(ctx({ action: 'sleep' })), 'sleep')
    // 表演覆盖动作即使 landingWait 也不显示表演姿势（wait 只保留 walk 的基础语义）。
    assert.equal(selectVisualAction(ctx({ action: 'cuddle', moving: false, landingWait: true })), 'idle')
  })

  it('表演视觉动作优先于气泡 talk（cuddle 贴贴 / peek 探头 / tumble 摔倒不被气泡抢走）', () => {
    assert.equal(
      selectVisualAction(ctx({ action: 'cuddle', bubble: true, moving: false, perfAction: 'cuddle', perfVisible: true })),
      'cuddle',
    )
    assert.equal(
      selectVisualAction(ctx({ action: 'cuddle', bubble: true, moving: true, perfAction: 'walk', perfVisible: true })),
      'walk',
    )
    assert.equal(
      selectVisualAction(ctx({ action: 'peek', bubble: true, moving: false, perfAction: 'peek', perfVisible: true })),
      'peek',
    )
    assert.equal(
      selectVisualAction(ctx({ action: 'tumble', bubble: true, moving: false, perfAction: 'tumble', perfVisible: true })),
      'tumble',
    )
    // 没有表演时气泡 talk 仍按原规则覆盖基础动作；睡觉时不换成 talk。
    assert.equal(selectVisualAction(ctx({ action: 'idle', bubble: true })), 'talk')
    assert.equal(selectVisualAction(ctx({ action: 'walk', bubble: true, moving: true })), 'talk')
    assert.equal(selectVisualAction(ctx({ action: 'sleep', bubble: true })), 'sleep')
    // 表演被压制（perfVisible=false）→ 气泡 talk 可显示，但表演覆盖动作本身回退 idle。
    assert.equal(
      selectVisualAction(ctx({ action: 'cuddle', bubble: true, perfAction: 'cuddle', perfVisible: false })),
      'talk',
    )
    assert.equal(
      selectVisualAction(ctx({ action: 'cuddle', bubble: false, perfAction: 'cuddle', perfVisible: false })),
      'idle',
    )
  })

  it('拖拽始终 dragged：本地拖拽 / Main 的 dragged 动作 / dragged 模式都压过表演与气泡', () => {
    for (const dragCtx of [
      { dragging: true },
      { action: 'dragged' as const },
      { mode: 'dragged' as const },
    ]) {
      assert.equal(
        selectVisualAction(ctx({ ...dragCtx, bubble: true, perfAction: 'cuddle', perfVisible: true })),
        'dragged',
        JSON.stringify(dragCtx),
      )
    }
    assert.equal(selectVisualAction(ctx({ action: 'walk', moving: true, dragging: true })), 'dragged')
    assert.equal(selectVisualAction(ctx({ action: 'walk', moving: true, mode: 'dragged' })), 'dragged')
  })

  it('菜单打开时保持 idle（既有处理），即使有表演/气泡', () => {
    assert.equal(selectVisualAction(ctx({ menuOpen: true })), 'idle')
    assert.equal(
      selectVisualAction(ctx({ menuOpen: true, action: 'cuddle', bubble: true, perfAction: 'cuddle', perfVisible: true })),
      'idle',
    )
    assert.equal(
      selectVisualAction(ctx({ menuOpen: true, action: 'walk', moving: true, landingWait: true })),
      'idle',
    )
  })
})

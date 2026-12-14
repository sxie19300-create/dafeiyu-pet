// 阶段 B/C 共享几何纯函数回归：Main 与 Renderer 必须使用同一套目标、路点与窥边坐标。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { CuddlePerformance, PeekPerformance, RectDip, TumblePerformance, WindowLayout } from '../../../src/shared/contracts.js'
import {
  CUDDLE_GEOMETRY,
  PEEK_GEOMETRY,
  checkpointBoundsFor,
  characterMoveMarginDip,
  chooseCuddleTarget,
  cuddleHorizontalOffset,
  cuddleWaypoint,
  normalMoveBounds,
  normalMoveBoundsFor,
  normalStageFor,
  peekGeometry,
  workAreaDipFromLayout,
} from '../../../src/shared/performance.js'
import { clampToStage } from '../../../src/renderer/movement/collision.js'

const WORK: RectDip = { x: 0, y: 0, width: 1920, height: 1080 }
const STAGE: RectDip = { x: 64, y: 64, width: 1792, height: 952 }

function layoutFor(workPx: RectDip, scaleFactor: number): WindowLayout {
  return {
    generation: 1,
    strategy: 'B',
    displayId: '1',
    scaleFactor,
    screenPx: { x: 0, y: 0, width: 2560, height: 1440 },
    workPx,
    windowDip: { x: 0, y: 0, width: 320, height: 336 },
    stageDip: STAGE,
    chaseDip: { x: 0, y: 0, width: 320, height: 336 },
  }
}

const TUMBLE: TumblePerformance = { id: 1, kind: 'tumble', severity: 'tumble', direction: 1, durationMs: 1700 }
const CUDDLE: CuddlePerformance = { id: 2, kind: 'cuddle', cursor: { x: 900, y: 500 }, side: 'right', durationMs: 9000 }
const PEEK: PeekPerformance = { id: 3, kind: 'peek', phase: 'hidden', side: 'left' }

describe('normalMoveBounds 与活动区半径', () => {
  it('正常中心范围是 stage 再内缩 96 DIP', () => {
    assert.deepEqual(normalMoveBounds(STAGE), { minX: 160, maxX: 1760, minY: 160, maxY: 920 })
  })
})

describe('按角色可见尺寸推导的正常活动边界（拖拽下边界修复）', () => {
  it('安全边距随显示缩放变化：1.0× 为 92 DIP，1.25× 为 112，1.5× 为 134', () => {
    assert.equal(characterMoveMarginDip(1), 92)
    assert.equal(characterMoveMarginDip(0.75), 92)
    assert.equal(characterMoveMarginDip(1.25), 112)
    assert.equal(characterMoveMarginDip(1.5), 134)
    assert.equal(characterMoveMarginDip(Number.NaN), 92)
  })

  it('1280×752 工作区、1.0×：中心可到 (92..1188, 92..660)，底部比旧版多下探 68 DIP', () => {
    const layout = layoutFor({ x: 0, y: 0, width: 2560, height: 1504 }, 2)
    const stage = normalStageFor(layout, 1)
    assert.deepEqual(stage, { x: -4, y: -4, width: 1288, height: 760 })
    assert.deepEqual(normalMoveBoundsFor(layout, 1), { minX: 92, maxX: 1188, minY: 92, maxY: 660 })
    // 176 DIP 画布的半高 88：中心最低 660 时画布底边到 748，距工作区底 752 仅 4 DIP。
    assert.equal(660 + 88, 748)
  })

  it('1.5× 显示缩放时安全边距增大，放大后的画布仍完整留在工作区内', () => {
    const layout = layoutFor({ x: 0, y: 0, width: 2560, height: 1504 }, 2)
    const stage = normalStageFor(layout, 1.5)
    assert.deepEqual(stage, { x: 38, y: 38, width: 1204, height: 676 })
    assert.deepEqual(normalMoveBoundsFor(layout, 1.5), { minX: 134, maxX: 1146, minY: 134, maxY: 618 })
    assert.ok(618 + 88 * 1.5 <= 752, '1.5× 画布底边不得超过工作区底部')
  })

  it('窥边几何：角色在侧边内缩 82 DIP 使切边贴屏幕边，撤回目标使用正常边界', () => {
    const stage = normalStageFor(layoutFor({ x: 0, y: 0, width: 2560, height: 1504 }, 2), 1)
    const work: RectDip = { x: 0, y: 0, width: 1280, height: 752 }
    const right = peekGeometry(work, stage, 'right')
    assert.deepEqual(right.target, { x: 1198, y: 160 })
    assert.deepEqual(right.retreat, { x: 1188, y: 160 })
    assert.deepEqual(right.stage, { x: -14, y: -4, width: 1308, height: 760 })
    const left = peekGeometry(work, stage, 'left')
    assert.deepEqual(left.target, { x: 82, y: 160 })
    assert.deepEqual(left.retreat, { x: 92, y: 160 })
    assert.deepEqual(left.stage, { x: -14, y: -4, width: 1308, height: 760 })
    // 目标正好落在窥边舞台用半径 96 夹出的可用边界上：不再依赖窗口裁切越界。
    assert.equal(left.stage.x + 96, left.target.x)
    assert.equal(right.stage.x + right.stage.width - 96, right.target.x)
  })

  it('检查点边界：peek 仅放宽 x，日常/tumble/cuddle 使用新的正常范围', () => {
    const layout = layoutFor({ x: 0, y: 0, width: 2560, height: 1504 }, 2)
    const stage = normalStageFor(layout, 1)
    assert.deepEqual(checkpointBoundsFor(null, stage, layout), { minX: 92, maxX: 1188, minY: 92, maxY: 660 })
    assert.deepEqual(checkpointBoundsFor(CUDDLE, stage, layout), { minX: 92, maxX: 1188, minY: 92, maxY: 660 })
    assert.deepEqual(checkpointBoundsFor(PEEK, stage, layout), { minX: -32, maxX: 1312, minY: 92, maxY: 660 })
  })

  it('不变量：MovementEngine 同款 clampToStage(normalStageFor, 96) 得到的安全边距 = characterMoveMarginDip', () => {
    const layout = layoutFor({ x: 0, y: 0, width: 2560, height: 1504 }, 2)
    for (const scale of [0.75, 1, 1.25, 1.5]) {
      const stage = normalStageFor(layout, scale)
      const margin = characterMoveMarginDip(scale)
      const low = clampToStage({ x: -99999, y: -99999 }, stage, 96)
      const high = clampToStage({ x: 99999, y: 99999 }, stage, 96)
      assert.equal(low.x, margin)
      assert.equal(low.y, margin)
      assert.equal(high.x, 1280 - margin)
      assert.equal(high.y, 752 - margin)
      const bounds = normalMoveBounds(stage)
      assert.equal(bounds.minX, low.x)
      assert.equal(bounds.maxX, high.x)
      assert.equal(bounds.minY, low.y)
      assert.equal(bounds.maxY, high.y)
    }
  })
})

describe('chooseCuddleTarget 光标侧旁目标', () => {
  it('光标居中偏右时选空间更大的右侧，并应用 (±86,+34) 偏移', () => {
    const chosen = chooseCuddleTarget({ x: 900, y: 500 }, STAGE)
    assert.deepEqual(chosen, { side: 'right', target: { x: 986, y: 534 } })
    assert.equal(CUDDLE_GEOMETRY.offsetXPad, 86)
    assert.equal(CUDDLE_GEOMETRY.offsetYPad, 34)
  })

  it('光标偏右时回到光标左侧，仍保持纵向偏移', () => {
    assert.deepEqual(chooseCuddleTarget({ x: 1500, y: 500 }, STAGE), {
      side: 'left',
      target: { x: 1414, y: 534 },
    })
  })

  it('夹取后仍在 100 DIP 容差内的一侧可行，不因贴边直接放弃', () => {
    const chosen = chooseCuddleTarget({ x: 100, y: 500 }, STAGE)
    assert.equal(chosen?.side, 'right')
    assert.deepEqual(chosen?.target, { x: 186, y: 534 })
  })

  it('光标在角落、两侧夹取后都超过容差时放弃本次抱抱', () => {
    assert.equal(chooseCuddleTarget({ x: 10, y: 5 }, STAGE), null)
  })

  it('新活动边界下：工作区角落光标与夹取目标相距 ≥107 DIP，超过默认 100 容差而跳过', () => {
    const layout = layoutFor({ x: 0, y: 0, width: 2560, height: 1504 }, 2)
    const stage = normalStageFor(layout, 1)
    assert.equal(chooseCuddleTarget({ x: 4, y: 4 }, stage, undefined, 1), null)
    assert.equal(chooseCuddleTarget({ x: 28, y: 6 }, stage, undefined, 1), null)
    // 稍微离开角落（距工作区边 40 DIP）后，右侧贴贴目标不再被纵向/横向同时夹死，距离回到理想值附近。
    const near = chooseCuddleTarget({ x: 140, y: 300 }, stage, undefined, 1)
    assert.ok(near !== null)
    assert.ok(Math.hypot(near.target.x - 140, near.target.y - 300) <= 100)
  })

  it('两侧可用空间相等时尊重首选侧，缺省为 left', () => {
    assert.equal(chooseCuddleTarget({ x: 960, y: 500 }, STAGE)?.side, 'left')
    assert.equal(chooseCuddleTarget({ x: 960, y: 500 }, STAGE, 'right')?.side, 'right')
  })

  it('夹取后目标始终位于正常活动区内', () => {
    const bounds = normalMoveBounds(STAGE)
    for (const cursor of [{ x: 0, y: 0 }, { x: 300, y: 100 }, { x: 1800, y: 1000 }, { x: 960, y: 540 }]) {
      const chosen = chooseCuddleTarget(cursor, STAGE)
      if (chosen === null) continue
      assert.ok(chosen.target.x >= bounds.minX && chosen.target.x <= bounds.maxX)
      assert.ok(chosen.target.y >= bounds.minY && chosen.target.y <= bounds.maxY)
    }
  })

  it('坏输入与过小的活动区返回 null，不产生 NaN', () => {
    assert.equal(chooseCuddleTarget({ x: Number.NaN, y: 10 }, STAGE), null)
    assert.equal(chooseCuddleTarget({ x: 10, y: 10 }, { x: 0, y: 0, width: 150, height: 150 }), null)
  })

  it('显示缩放 1.0× 保持 86 DIP；1.25×/1.5× 时按角色宽度增大偏移，避免身体压住光标热点', () => {
    assert.equal(cuddleHorizontalOffset(1), 86)
    assert.equal(cuddleHorizontalOffset(0.75), 86)
    // 88*1.25+4=114（角色半宽约110）；88*1.5+4=136（角色半宽132）。
    assert.equal(cuddleHorizontalOffset(1.25), 114)
    assert.equal(cuddleHorizontalOffset(1.5), 136)
    assert.equal(cuddleHorizontalOffset(Number.NaN), 86)
    assert.equal(cuddleHorizontalOffset(9), 136, '超出设置范围按 1.5× 上限处理')
    assert.deepEqual(chooseCuddleTarget({ x: 900, y: 500 }, STAGE, undefined, 1.5), {
      side: 'right',
      target: { x: 1036, y: 534 },
    })
    assert.deepEqual(chooseCuddleTarget({ x: 900, y: 500 }, STAGE, undefined, 1.25), {
      side: 'right',
      target: { x: 1014, y: 534 },
    })
  })
})

describe('cuddleWaypoint 两段弧线路点', () => {
  it('位于起点与目标中点向空侧垂直偏移约 55 DIP，并夹在正常活动区内', () => {
    const start = { x: 200, y: 200 }
    const target = { x: 1000, y: 500 }
    const waypoint = cuddleWaypoint(start, target, STAGE)
    const mid = { x: 600, y: 350 }
    const offset = Math.hypot(waypoint.x - mid.x, waypoint.y - mid.y)
    assert.ok(offset > 54 && offset < 57, `offset=${offset}`)
    const tick = (waypoint.x - mid.x) * (target.x - start.x) + (waypoint.y - mid.y) * (target.y - start.y)
    // 路点对外输出为整数 DIP，取整误差最多约 0.7 DIP；沿起止方向的投影距离应小于 1 DIP。
    assert.ok(Math.abs(tick) / Math.hypot(target.x - start.x, target.y - start.y) < 1, '路点应在起止连线的垂线方向附近')
    assert.ok(waypoint.x >= 160 && waypoint.x <= 1760 && waypoint.y >= 160 && waypoint.y <= 920)
    assert.deepEqual(cuddleWaypoint(start, target, STAGE), waypoint, '同输入必须确定')
  })

  it('起点与目标重合或坏输入时退回目标点', () => {
    assert.deepEqual(cuddleWaypoint({ x: 500, y: 500 }, { x: 500, y: 500 }, STAGE), { x: 500, y: 500 })
    const target = { x: 600, y: 600 }
    assert.equal(cuddleWaypoint({ x: Number.NaN, y: 0 }, target, STAGE), target)
  })
})

describe('peekGeometry 窥边几何', () => {
  it('默认 1920×1080 左边缘：中心内缩 82 DIP 使切边贴边，窥边舞台仅比正常多包 28 DIP', () => {
    const geo = peekGeometry(WORK, STAGE, 'left')
    assert.deepEqual(geo.target, { x: 82, y: 160 })
    assert.deepEqual(geo.retreat, { x: 160, y: 160 })
    assert.deepEqual(geo.stage, { x: -14, y: 64, width: 1948, height: 952 })
    // 窥边 stage 允许的中心范围正好是 [WORK.x+82, WORK.right-82]，y 仍为正常范围。
    assert.equal(geo.stage.x + 96, 82)
    assert.equal(geo.stage.x + geo.stage.width - 96, 1838)
    assert.equal(geo.stage.y + 96, 160)
    assert.equal(geo.stage.y + geo.stage.height - 96, 920)
  })

  it('右边缘镜像目标与撤回点；切边参数与检查点过冲余量相互独立', () => {
    const geo = peekGeometry(WORK, STAGE, 'right')
    assert.deepEqual(geo.target, { x: 1838, y: 160 })
    assert.deepEqual(geo.retreat, { x: 1760, y: 160 })
    assert.deepEqual(geo.stage, { x: -14, y: 64, width: 1948, height: 952 })
    assert.equal(PEEK_GEOMETRY.targetInsetDip, 82)
    assert.equal(PEEK_GEOMETRY.overhangDip, 32)
  })

  it('负坐标与不同工作区尺寸/任务栏偏移仍按工作区推导', () => {
    const work: RectDip = { x: -1920, y: 40, width: 1920, height: 1000 }
    const stage: RectDip = { x: -1856, y: 104, width: 1792, height: 872 }
    const geo = peekGeometry(work, stage, 'left')
    assert.deepEqual(geo.target, { x: -1838, y: 200 })
    assert.deepEqual(geo.retreat, { x: -1760, y: 200 })
    assert.deepEqual(geo.stage, { x: -1934, y: 104, width: 1948, height: 872 })
    assert.equal(peekGeometry(work, stage, 'right').target.x, -82)
  })
})

describe('workAreaDipFromLayout 与 checkpointBoundsFor', () => {
  it('workPx 通过 scaleFactor 换算 DIP：100% / 125% / 150%', () => {
    const dips = [
      workAreaDipFromLayout(layoutFor({ x: 0, y: 0, width: 1920, height: 1080 }, 1)),
      workAreaDipFromLayout(layoutFor({ x: 200, y: 100, width: 2400, height: 1350 }, 1.25)),
      workAreaDipFromLayout(layoutFor({ x: -2880, y: 0, width: 2880, height: 1620 }, 1.5)),
    ]
    assert.deepEqual(dips[0], { x: 0, y: 0, width: 1920, height: 1080 })
    assert.deepEqual(dips[1], { x: 160, y: 80, width: 1920, height: 1080 })
    assert.deepEqual(dips[2], { x: -1920, y: 0, width: 1920, height: 1080 })
  })

  it('只有 peek 放宽水平检查点；tumble/cuddle/null 都使用正常范围', () => {
    const layout = layoutFor({ x: 0, y: 0, width: 1920, height: 1080 }, 1)
    assert.deepEqual(checkpointBoundsFor(null, STAGE, layout), { minX: 160, maxX: 1760, minY: 160, maxY: 920 })
    assert.deepEqual(checkpointBoundsFor(TUMBLE, STAGE, layout), { minX: 160, maxX: 1760, minY: 160, maxY: 920 })
    assert.deepEqual(checkpointBoundsFor(CUDDLE, STAGE, layout), { minX: 160, maxX: 1760, minY: 160, maxY: 920 })
    assert.deepEqual(checkpointBoundsFor(PEEK, STAGE, layout), { minX: -32, maxX: 1952, minY: 160, maxY: 920 })
  })

  it('peek 放宽基于 DIP 工作区而不是物理像素，y 范围不变', () => {
    const layout = layoutFor({ x: 200, y: 100, width: 2400, height: 1350 }, 1.25)
    // workDip.x=160、宽=1920：越界 32 → [128, 2112]（右侧 = 160 + 1920 + 32）。
    assert.deepEqual(checkpointBoundsFor(PEEK, STAGE, layout), { minX: 128, maxX: 2112, minY: 160, maxY: 920 })
  })
})

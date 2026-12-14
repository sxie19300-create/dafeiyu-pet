// 布局 / DIP 换算 / 轨迹的确定性测试。
// 这些是 A/B 对照与 DPI 验收的数学基础，必须能在没有 Electron 的情况下复现。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { WINDOW_SHAPES } from '../../../src/shared/contracts.js'
import {
  computeLayout,
  layoutSignature,
  clampToRect,
  primaryDisplay,
  toDip,
  toPhysical,
  windowRectFor,
  type DisplayInfo,
} from '../../../electron/main/window/layout.js'

/** 本机真实拓扑：2560×1600 物理，200% 缩放，任务栏 96 物理像素。 */
const realDisplay: DisplayInfo = {
  id: 'display-1',
  boundsDip: { x: 0, y: 0, width: 1280, height: 800 },
  workAreaDip: { x: 0, y: 0, width: 1280, height: 752 },
  scaleFactor: 2,
}

describe('显示器与布局', () => {
  it('单屏才返回活动屏，多屏返回 null（fail-closed）', () => {
    assert.equal(primaryDisplay([realDisplay]), realDisplay)
    assert.equal(primaryDisplay([]), null)
    assert.equal(primaryDisplay([realDisplay, { ...realDisplay, id: 'display-2' }]), null)
  })

  it('A 策略窗口覆盖整个显示器范围', () => {
    const layout = computeLayout([realDisplay], 'A', 1)
    assert.ok(layout !== null)
    assert.deepEqual(layout.windowDip, realDisplay.boundsDip)
    assert.equal(layout.strategy, 'A')
    assert.equal(layout.generation, 1)
  })

  it('B 策略窗口是固定紧凑尺寸并夹在工作区内', () => {
    const layout = computeLayout([realDisplay], 'B', 1)
    assert.ok(layout !== null)
    assert.equal(layout.windowDip.width, WINDOW_SHAPES.B.widthDip)
    assert.equal(layout.windowDip.height, WINDOW_SHAPES.B.heightDip)
    assert.ok(layout.windowDip.x >= realDisplay.workAreaDip.x)
    assert.ok(layout.windowDip.y + layout.windowDip.height <= realDisplay.workAreaDip.y + realDisplay.workAreaDip.height)
  })

  it('物理像素与 DIP 互转使用唯一 scaleFactor', () => {
    assert.deepEqual(toPhysical({ x: 0, y: 0, width: 1280, height: 800 }, 2), { x: 0, y: 0, width: 2560, height: 1600 })
    assert.deepEqual(toDip({ x: 0, y: 0, width: 2560, height: 1600 }, 2), { x: 0, y: 0, width: 1280, height: 800 })
    assert.throws(() => toDip({ x: 0, y: 0, width: 1, height: 1 }, 0))
  })

  it('缩放为 1 / 1.25 / 1.5 / 2 时窗口仍在工作区内', () => {
    for (const scaleFactor of [1, 1.25, 1.5, 2]) {
      const display: DisplayInfo = {
        id: `display-${scaleFactor}`,
        boundsDip: { x: 0, y: 0, width: 2560 / scaleFactor, height: 1600 / scaleFactor },
        workAreaDip: { x: 0, y: 0, width: 2560 / scaleFactor, height: 1504 / scaleFactor },
        scaleFactor,
      }
      const layout = computeLayout([display], 'B', 1)
      assert.ok(layout !== null)
      assert.ok(layout.windowDip.y + layout.windowDip.height <= display.workAreaDip.height)
    }
  })

  it('负坐标显示器（合成回归）也能得到合法布局', () => {
    const display: DisplayInfo = {
      id: 'display-negative',
      boundsDip: { x: -1920, y: 0, width: 1920, height: 1080 },
      workAreaDip: { x: -1920, y: 0, width: 1920, height: 1040 },
      scaleFactor: 1,
    }
    const layout = computeLayout([display], 'A', 1)
    assert.ok(layout !== null)
    assert.equal(layout.windowDip.x, -1920)
  })

  it('非法缩放或空尺寸返回 null', () => {
    assert.equal(computeLayout([{ ...realDisplay, scaleFactor: 0 }], 'A', 1), null)
    assert.equal(computeLayout([{ ...realDisplay, workAreaDip: { x: 0, y: 0, width: 0, height: 0 } }], 'A', 1), null)
  })

  it('窗口矩形跟随角色中心但被夹在工作区内', () => {
    const work = { x: 0, y: 0, width: 1280, height: 752 }
    const left = windowRectFor({ x: 0, y: 0 }, work)
    assert.equal(left.x, 0)
    assert.equal(left.y, 0)
    const right = windowRectFor({ x: 9999, y: 9999 }, work)
    assert.equal(right.x + right.width, work.width)
    assert.equal(right.y + right.height, work.height)
    const middle = windowRectFor({ x: 640, y: 376 }, work)
    assert.equal(middle.x, 640 - middle.width / 2)
  })

  it('clampToRect 不会让矩形超出边界', () => {
    const bounds = { x: 0, y: 0, width: 100, height: 100 }
    assert.deepEqual(clampToRect({ x: -50, y: -50, width: 20, height: 20 }, bounds), { x: 0, y: 0, width: 20, height: 20 })
    assert.deepEqual(clampToRect({ x: 200, y: 200, width: 20, height: 20 }, bounds), { x: 80, y: 80, width: 20, height: 20 })
    assert.deepEqual(clampToRect({ x: 10, y: 10, width: 500, height: 500 }, bounds), { x: 0, y: 0, width: 100, height: 100 })
  })

  it('布局指纹只随拓扑/缩放变化', () => {
    const a = layoutSignature([realDisplay])
    const b = layoutSignature([realDisplay])
    assert.equal(a, b)
    const c = layoutSignature([{ ...realDisplay, workAreaDip: { x: 0, y: 0, width: 1280, height: 720 } }])
    assert.notEqual(a, c)
  })
})

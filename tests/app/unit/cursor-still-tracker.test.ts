// CursorStillTracker 单测：阈值边界、微抖、新 epoch、重置单调、坏输入与时间回退。
// 所有时间均由测试注入固定 nowMs，不依赖墙钟。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { CursorStillTracker, type CursorPoint } from '../../../electron/main/input/cursor-still-tracker.js'

describe('CursorStillTracker 基准与阈值', () => {
  it('首次有效 sample 从 epoch 0 进入 1：stillMs=0、moved=false、isTracking=true', () => {
    const tracker = new CursorStillTracker()
    assert.equal(tracker.epoch, 0)
    assert.equal(tracker.isTracking, false)
    const sample = tracker.sample({ x: 10, y: 20 }, 5_000)
    assert.deepEqual(sample, {
      point: { x: 10, y: 20 },
      moved: false,
      stillMs: 0,
      restEpoch: 1,
      isTracking: true,
    })
    assert.equal(tracker.epoch, 1)
    assert.equal(tracker.isTracking, true)
    assert.equal(Object.isFrozen(sample), true)
    assert.equal(Object.isFrozen(sample.point), true)
  })

  it('阈值内（含恰好等于默认 3 DIP）不 moved，返回原锚点，stillMs 随注入时间增长', () => {
    const tracker = new CursorStillTracker()
    tracker.sample({ x: 100, y: 100 }, 1_000)
    let sample = tracker.sample({ x: 103, y: 100 }, 1_500)
    assert.equal(sample.moved, false)
    assert.equal(sample.restEpoch, 1)
    assert.equal(sample.stillMs, 500)
    assert.deepEqual(sample.point, { x: 100, y: 100 })
    // 若锚点被更新为 (103,100)，距 (100,103) 会是 4.24 > 3 而 moved；保持原锚点时恰好 3，不 moved。
    sample = tracker.sample({ x: 100, y: 103 }, 6_000)
    assert.equal(sample.moved, false)
    assert.equal(sample.restEpoch, 1)
    assert.equal(sample.stillMs, 5_000)
    assert.deepEqual(sample.point, { x: 100, y: 100 })
    assert.equal(tracker.epoch, 1)
  })

  it('距锚点超过阈值（哪怕 0.001 DIP）才 moved 并开启新 epoch，stillMs 归零、锚点换新', () => {
    const tracker = new CursorStillTracker()
    tracker.sample({ x: 100, y: 100 }, 1_000)
    const moved = tracker.sample({ x: 103.001, y: 100 }, 1_100)
    assert.equal(moved.moved, true)
    assert.equal(moved.restEpoch, 2)
    assert.equal(moved.stillMs, 0)
    assert.deepEqual(moved.point, { x: 103.001, y: 100 })
    const stayed = tracker.sample({ x: 103.001, y: 100 }, 2_100)
    assert.equal(stayed.moved, false)
    assert.equal(stayed.restEpoch, 2)
    assert.equal(stayed.stillMs, 1_000)
    assert.equal(tracker.epoch, 2)

    // 斜向使用欧氏距离：(3,4) 距 (0,0) 为 5 > 3。
    const diagonal = new CursorStillTracker()
    diagonal.sample({ x: 0, y: 0 }, 1_000)
    const diagonalMoved = diagonal.sample({ x: 3, y: 4 }, 1_500)
    assert.equal(diagonalMoved.moved, true)
    assert.equal(diagonalMoved.restEpoch, 2)
    assert.equal(diagonalMoved.stillMs, 0)
  })

  it('微抖不重置：阈值内多点来回抖动保持同一 epoch、原锚点与连续 stillMs', () => {
    const tracker = new CursorStillTracker(4)
    tracker.sample({ x: 50, y: 50 }, 0)
    const jitter: CursorPoint[] = [
      { x: 52, y: 50 },
      { x: 48, y: 51 },
      { x: 52, y: 52 },
      { x: 48, y: 48 },
      { x: 50, y: 53 },
      { x: 50, y: 47 },
      { x: 53, y: 50 },
      { x: 47, y: 50 },
    ]
    let nowMs = 0
    for (const point of jitter) {
      nowMs += 250
      const sample = tracker.sample(point, nowMs)
      assert.equal(sample.moved, false, `抖动点 (${point.x},${point.y}) 不应算移动`)
      assert.equal(sample.restEpoch, 1)
      assert.equal(sample.stillMs, nowMs)
      assert.deepEqual(sample.point, { x: 50, y: 50 })
    }
    assert.equal(tracker.epoch, 1)
    assert.equal(tracker.isTracking, true)
  })

  it('自定义阈值生效；非法阈值回退默认 3；undefined 也用默认值', () => {
    const custom = new CursorStillTracker(5.5)
    custom.sample({ x: 0, y: 0 }, 0)
    assert.equal(custom.sample({ x: 5.5, y: 0 }, 10).moved, false)
    const moved = custom.sample({ x: 5.501, y: 0 }, 20)
    assert.equal(moved.moved, true)
    assert.equal(moved.restEpoch, 2)

    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const tracker = new CursorStillTracker(bad)
      tracker.sample({ x: 0, y: 0 }, 0)
      assert.equal(tracker.sample({ x: 3, y: 0 }, 10).moved, false, `阈值 ${String(bad)} 应回退为 3`)
      const sample = tracker.sample({ x: 3.001, y: 0 }, 20)
      assert.equal(sample.moved, true, `阈值 ${String(bad)} 回退后 3.001 应算移动`)
      assert.equal(sample.restEpoch, 2)
    }

    const fallback = new CursorStillTracker(undefined)
    fallback.sample({ x: 0, y: 0 }, 0)
    assert.equal(fallback.sample({ x: 3, y: 0 }, 1).moved, false)
    assert.equal(fallback.sample({ x: 3.001, y: 0 }, 2).moved, true)
  })
})

describe('CursorStillTracker 重置与 epoch 单调', () => {
  it('reset 后 isTracking=false；下一次有效 sample 即使同一点也不复用旧 epoch', () => {
    const tracker = new CursorStillTracker()
    tracker.sample({ x: 10, y: 10 }, 1_000)
    tracker.sample({ x: 20, y: 10 }, 1_100)
    assert.equal(tracker.epoch, 2)
    tracker.reset()
    assert.equal(tracker.isTracking, false)
    assert.equal(tracker.epoch, 2, 'reset 不回退 epoch')
    const sample = tracker.sample({ x: 20, y: 10 }, 1_200)
    assert.equal(sample.restEpoch, 3)
    assert.equal(sample.moved, false)
    assert.equal(sample.stillMs, 0)
    assert.equal(tracker.isTracking, true)

    const epochs: number[] = []
    for (let index = 0; index < 4; index += 1) {
      tracker.reset()
      epochs.push(tracker.sample({ x: 20, y: 10 }, 2_000 + index).restEpoch)
    }
    assert.deepEqual(epochs, [4, 5, 6, 7], '反复 reset + 采样时 epoch 严格递增')
  })

  it('reset 后先遇到坏样本：不追踪、不消耗 epoch、返回 {0,0}/0/当前 epoch', () => {
    const tracker = new CursorStillTracker()
    tracker.sample({ x: 1, y: 1 }, 100)
    tracker.reset()
    const bad = tracker.sample({ x: Number.NaN, y: 0 }, 200)
    assert.deepEqual(bad, {
      point: { x: 0, y: 0 },
      moved: false,
      stillMs: 0,
      restEpoch: 1,
      isTracking: false,
    })
    assert.equal(tracker.isTracking, false)
    const first = tracker.sample({ x: 1, y: 2 }, 300)
    assert.equal(first.restEpoch, 2, '坏样本之后的首个有效样本才开启新时段')
    assert.equal(first.stillMs, 0)
    assert.equal(first.moved, false)
  })

  it('reset 清空锚点与 stillMs；连续 reset 幂等', () => {
    const tracker = new CursorStillTracker()
    tracker.sample({ x: 5, y: 5 }, 1_000)
    tracker.sample({ x: 5, y: 5 }, 9_000)
    tracker.reset()
    tracker.reset()
    const bad = tracker.sample({ x: 5, y: 5 }, Number.NaN)
    assert.deepEqual(bad, {
      point: { x: 0, y: 0 },
      moved: false,
      stillMs: 0,
      restEpoch: 1,
      isTracking: false,
    })
    const good = tracker.sample({ x: 5, y: 5 }, 10_000)
    assert.equal(good.stillMs, 0)
    assert.equal(good.restEpoch, 2)
    assert.deepEqual(good.point, { x: 5, y: 5 })
  })
})

describe('CursorStillTracker 坏输入', () => {
  it('未追踪时坏样本返回 {0,0}/0/当前 epoch，不产生 NaN，不开始追踪', () => {
    const tracker = new CursorStillTracker()
    const badInputs: [CursorPoint, number][] = [
      [{ x: Number.NaN, y: 0 }, 1_000],
      [{ x: 0, y: Number.POSITIVE_INFINITY }, 1_000],
      [{ x: Number.NEGATIVE_INFINITY, y: 0 }, 1_000],
      [{ x: 0, y: 0 }, Number.NaN],
      [{ x: 0, y: 0 }, Number.POSITIVE_INFINITY],
      [{ x: 0, y: 0 }, Number.NEGATIVE_INFINITY],
      [null as unknown as CursorPoint, 1_000],
      [undefined as unknown as CursorPoint, 1_000],
    ]
    for (const [point, nowMs] of badInputs) {
      const sample = tracker.sample(point, nowMs)
      assert.deepEqual(sample, {
        point: { x: 0, y: 0 },
        moved: false,
        stillMs: 0,
        restEpoch: 0,
        isTracking: false,
      })
    }
    assert.equal(tracker.isTracking, false)
    assert.equal(tracker.epoch, 0)
  })

  it('追踪中坏样本保持上次有效点/stillMs/epoch，不移动、不重置，后续增长不受影响', () => {
    const tracker = new CursorStillTracker()
    tracker.sample({ x: 30, y: 40 }, 1_000)
    tracker.sample({ x: 33, y: 40 }, 3_000) // 阈值内，stillMs=2000
    const before = tracker.sample({ x: 30, y: 40 }, 4_000) // stillMs=3000
    assert.equal(before.stillMs, 3_000)

    const badSamples = [
      tracker.sample({ x: Number.NaN, y: 40 }, 5_000),
      tracker.sample({ x: 30, y: Number.NaN }, 5_000),
      tracker.sample({ x: 30, y: 40 }, Number.NaN),
      tracker.sample({ x: 30, y: 40 }, Number.POSITIVE_INFINITY),
      tracker.sample({ x: 30, y: 40 }, Number.NEGATIVE_INFINITY),
      tracker.sample(null as unknown as CursorPoint, 5_000),
    ]
    for (const sample of badSamples) {
      assert.deepEqual(sample, before)
      for (const value of [sample.stillMs, sample.restEpoch, sample.point.x, sample.point.y]) {
        assert.equal(Number.isFinite(value), true, '坏样本结果不得出现 NaN/Infinity')
      }
    }
    assert.equal(tracker.isTracking, true)
    assert.equal(tracker.epoch, 1)

    const valid = tracker.sample({ x: 30, y: 40 }, 5_000)
    assert.equal(valid.restEpoch, 1)
    assert.equal(valid.moved, false)
    assert.equal(valid.stillMs, 4_000)
    assert.deepEqual(valid.point, { x: 30, y: 40 })
  })

  it('坏样本不会被当成大移动而开启新 epoch', () => {
    const tracker = new CursorStillTracker()
    tracker.sample({ x: 0, y: 0 }, 1_000)
    tracker.sample({ x: 100, y: 0 }, 1_100) // 新 epoch 2，锚点 (100,0)
    const bad = tracker.sample({ x: -100, y: 0 }, Number.NaN) // 若时间有效会是 moved
    assert.equal(bad.moved, false)
    assert.equal(bad.restEpoch, 2)
    assert.deepEqual(bad.point, { x: 100, y: 0 })
    assert.equal(tracker.epoch, 2)
  })
})

describe('CursorStillTracker 时间回退', () => {
  it('时间回退按 elapsed=0 且保持原锚点时刻：stillMs 不倒退，epoch 不变，恢复后继续增长', () => {
    const tracker = new CursorStillTracker()
    tracker.sample({ x: 10, y: 10 }, 10_000)
    const normal = tracker.sample({ x: 10, y: 10 }, 11_000)
    assert.equal(normal.stillMs, 1_000)

    const rollback = tracker.sample({ x: 12, y: 10 }, 10_500) // 阈值内 + 时间早于当前进度
    assert.equal(rollback.moved, false)
    assert.equal(rollback.restEpoch, 1)
    assert.equal(rollback.stillMs, 1_000, '回退时 elapsed=0，stillMs 保持不变')
    assert.deepEqual(rollback.point, { x: 10, y: 10 })

    const rollbackFurther = tracker.sample({ x: 10, y: 10 }, 9_000)
    assert.equal(rollbackFurther.moved, false)
    assert.equal(rollbackFurther.stillMs, 1_000)
    assert.equal(rollbackFurther.restEpoch, 1)

    // 时间仍在锚点时刻与已走过进度之间：不倒退、不重复计时。
    const between = tracker.sample({ x: 10, y: 10 }, 10_800)
    assert.equal(between.stillMs, 1_000)

    const recovered = tracker.sample({ x: 10, y: 10 }, 11_500)
    assert.equal(recovered.stillMs, 1_500, '锚点时刻保持 10000：恢复后按 now - 锚点时刻')
    assert.equal(recovered.restEpoch, 1)
    assert.equal(recovered.moved, false)
    assert.equal(tracker.isTracking, true)
  })

  it('时间回退不算移动、不开新 epoch；回退后的大移动仍正常开新 epoch 并以回退时刻为新锚点', () => {
    const tracker = new CursorStillTracker()
    tracker.sample({ x: 0, y: 0 }, 5_000)
    const back = tracker.sample({ x: 0, y: 0 }, 4_000)
    assert.equal(back.moved, false)
    assert.equal(back.stillMs, 0)
    assert.equal(back.restEpoch, 1)

    const moved = tracker.sample({ x: 100, y: 0 }, 4_500)
    assert.equal(moved.moved, true)
    assert.equal(moved.restEpoch, 2)
    assert.equal(moved.stillMs, 0)

    const stayed = tracker.sample({ x: 100, y: 0 }, 6_500)
    assert.equal(stayed.stillMs, 2_000, '新锚点时刻为回退后的 4500')
    assert.equal(stayed.restEpoch, 2)
  })
})

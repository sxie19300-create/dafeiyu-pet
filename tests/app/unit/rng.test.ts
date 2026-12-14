// 确定性随机源 rng.ts 的单元测试（SPECIFICATION 7.2「测试必须支持固定随机种子」）。
//
// 这一层是"可复现性"的地基：只要 rng 在同种子下稳定、值域恒为 [0,1)、边界安全，
// 上层 BehaviorEngine / 生活事件 / 离线结算的重放测试才有意义。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  createRng,
  pick,
  randomInt,
  seedFrom,
  type Rng,
} from '../../../electron/main/services/life/rng.js'

// ---------------------------------------------------------------- 夹具

/** 取 n 个样本，便于逐项比较两条序列。 */
function take(rng: Rng, count: number): number[] {
  const values: number[] = []
  for (let index = 0; index < count; index += 1) values.push(rng())
  return values
}

/** 统计型随机源：每次返回固定值，并记录被调用次数（用于断言"没消耗随机数"）。 */
function constantRng(value: number): { rng: Rng; calls: () => number } {
  const counter = { value: 0 }
  return {
    rng: () => {
      counter.value += 1
      return value
    },
    calls: () => counter.value,
  }
}

// ---------------------------------------------------------------- 确定性

describe('createRng 确定性', () => {
  it('同种子 1000 次取值逐项完全相等', () => {
    const left = take(createRng(20_261_213), 1000)
    const right = take(createRng(20_261_213), 1000)
    assert.equal(left.length, 1000)
    assert.deepEqual(right, left)
    // 防止"整条序列都是同一个数"这种假复现。
    assert.ok(new Set(left).size > 990)
  })

  it('不同种子给出不同序列', () => {
    const seeds = [1, 2, 3, 0xdeadbeef, 0x12345678]
    const sequences = seeds.map(seed => take(createRng(seed), 64))
    for (let index = 0; index < sequences.length; index += 1) {
      for (let other = index + 1; other < sequences.length; other += 1) {
        assert.notDeepEqual(sequences[other], sequences[index], `种子 ${seeds[index]} 与 ${seeds[other]} 序列相同`)
      }
    }
  })

  it('两个同种子实例互不干扰（交错调用仍与顺序调用一致）', () => {
    const first = createRng(7)
    const second = createRng(7)
    const interleaved: number[] = []
    for (let index = 0; index < 100; index += 1) {
      interleaved.push(first())
      second()
    }
    assert.deepEqual(interleaved, take(createRng(7), 100))
  })

  it('非法种子（NaN / Infinity）退化为固定序列且不含 NaN', () => {
    const nanSeed = take(createRng(Number.NaN), 32)
    assert.deepEqual(take(createRng(Number.NaN), 32), nanSeed)
    assert.deepEqual(take(createRng(Number.POSITIVE_INFINITY), 32), nanSeed)
    for (const value of nanSeed) assert.ok(Number.isFinite(value))
  })

  it('小数种子按截断取 32 位（1.9 与 1 等价），负种子也稳定', () => {
    assert.deepEqual(take(createRng(1.9), 16), take(createRng(1), 16))
    assert.deepEqual(take(createRng(-1), 16), take(createRng(4_294_967_295), 16))
  })
})

// ---------------------------------------------------------------- 值域

describe('createRng 值域', () => {
  it('多个种子的 1000 次取值都是 [0,1) 内的有限数', () => {
    for (const seed of [0, 1, 42, 0xffffffff, 123_456_789]) {
      const rng = createRng(seed)
      for (let index = 0; index < 1000; index += 1) {
        const value = rng()
        assert.ok(Number.isFinite(value), `种子 ${seed} 第 ${index} 次不是有限数：${String(value)}`)
        assert.ok(value >= 0, `种子 ${seed} 第 ${index} 次小于 0：${String(value)}`)
        assert.ok(value < 1, `种子 ${seed} 第 ${index} 次不小于 1：${String(value)}`)
      }
    }
  })

  it('分布没有明显偏斜（8 个种子各 1000 次的均值在 0.4–0.6）', () => {
    for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
      const values = take(createRng(seed), 1000)
      const mean = values.reduce((sum, value) => sum + value, 0) / values.length
      assert.ok(mean > 0.4 && mean < 0.6, `种子 ${seed} 均值 ${mean}`)
    }
  })
})

// ---------------------------------------------------------------- randomInt

describe('randomInt', () => {
  it('结果恒为 [min,max) 内的整数，且能取到区间两端附近的值', () => {
    const rng = createRng(2026)
    const seen = new Set<number>()
    for (let index = 0; index < 2000; index += 1) {
      const value = randomInt(rng, 3, 7)
      assert.ok(Number.isInteger(value), `不是整数：${String(value)}`)
      assert.ok(value >= 3 && value < 7, `越界：${String(value)}`)
      seen.add(value)
    }
    assert.deepEqual([...seen].sort((left, right) => left - right), [3, 4, 5, 6])
  })

  it('空范围（max <= min）返回 min 且不消耗随机数', () => {
    const empty = constantRng(0.5)
    assert.equal(randomInt(empty.rng, 5, 5), 5)
    assert.equal(randomInt(empty.rng, 8, 3), 8)
    assert.equal(empty.calls(), 0, '空范围不应该浪费一次随机数')
  })

  it('非整数边界按"能取到的整数"收缩（1.5–5.5 → 2/3/4）', () => {
    const rng = createRng(11)
    const seen = new Set<number>()
    for (let index = 0; index < 500; index += 1) seen.add(randomInt(rng, 1.5, 5.5))
    assert.deepEqual([...seen].sort((left, right) => left - right), [2, 3, 4])
  })

  it('负数区间同样成立（[-5,-1)）', () => {
    const rng = createRng(99)
    for (let index = 0; index < 500; index += 1) {
      const value = randomInt(rng, -5, -1)
      assert.ok(value >= -5 && value < -1, `越界：${String(value)}`)
      assert.ok(Number.isInteger(value))
    }
  })

  it('rng 返回越界值时不会产生区间外的整数', () => {
    // 1 会把 floor((1)*(max-min)) 顶到 max，必须被收敛成 max-1。
    assert.equal(randomInt(() => 1, 0, 10), 9)
    assert.equal(randomInt(() => Number.NaN, 4, 10), 4)
    assert.equal(randomInt(() => -3, 4, 10), 4)
    assert.equal(randomInt(() => 0, 4, 10), 4)
  })

  it('非有限 min/max 安全返回中性整数 0，不抛错也不返回 NaN', () => {
    const rng = createRng(1)
    assert.equal(randomInt(rng, Number.NaN, 10), 0)
    assert.equal(randomInt(rng, 0, Number.POSITIVE_INFINITY), 0)
    assert.equal(randomInt(rng, Number.NEGATIVE_INFINITY, Number.NaN), 0)
  })
})

// ---------------------------------------------------------------- pick

describe('pick', () => {
  it('空数组返回 undefined 且不消耗随机数', () => {
    const empty = constantRng(0.5)
    assert.equal(pick(empty.rng, []), undefined)
    assert.equal(empty.calls(), 0)
  })

  it('单元素数组恒返回该元素', () => {
    const rng = createRng(3)
    for (let index = 0; index < 20; index += 1) assert.equal(pick(rng, ['only']), 'only')
  })

  it('返回值一定来自数组，且能覆盖多个元素', () => {
    const rng = createRng(20261213)
    const items = ['idle', 'wander', 'play', 'rest'] as const
    const seen = new Set<string>()
    for (let index = 0; index < 500; index += 1) {
      const value = pick(rng, items)
      assert.ok(value !== undefined)
      assert.ok(items.includes(value))
      seen.add(value)
    }
    assert.equal(seen.size, items.length)
  })

  it('同种子得到同一串选择（可复现）', () => {
    const first = createRng(555)
    const second = createRng(555)
    const items = ['a', 'b', 'c', 'd', 'e']
    const left = Array.from({ length: 50 }, () => pick(first, items))
    const right = Array.from({ length: 50 }, () => pick(second, items))
    assert.deepEqual(right, left)
  })
})

// ---------------------------------------------------------------- seedFrom

describe('seedFrom', () => {
  it('同一输入稳定，且结果落在 32 位无符号整数范围内', () => {
    for (const input of ['life', 'dafeiyu-pet', '2026-12-13', '会话-42', '🐟', '']) {
      const seed = seedFrom(input)
      assert.equal(seedFrom(input), seed)
      assert.ok(Number.isInteger(seed))
      assert.ok(seed >= 0 && seed <= 0xffffffff, `种子越界：${String(seed)}`)
    }
    for (const input of [0, 1, -1, 3.5, 20_261_213, 1e21]) {
      const seed = seedFrom(input)
      assert.equal(seedFrom(input), seed)
      assert.ok(Number.isInteger(seed) && seed >= 0 && seed <= 0xffffffff)
    }
  })

  it('字符串与数字不互相撞种子（"3" 与 3 不同）', () => {
    assert.notEqual(seedFrom('3'), seedFrom(3))
  })

  it('不同分区几乎不碰撞（12 个会话/日期样本两两不同）', () => {
    const inputs = [
      'session-1',
      'session-2',
      'session-3',
      '2026-12-13',
      '2026-12-14',
      '2026-12-15',
      'pet-a',
      'pet-b',
      '日期-2026-12-13',
      '凌晨场',
      1,
      2,
    ] as const
    const seeds = inputs.map(input => seedFrom(input))
    assert.equal(new Set(seeds).size, seeds.length, '出现了种子碰撞')
  })

  it('seedFrom 派生的种子可以直接喂给 createRng，序列可复现', () => {
    const seed = seedFrom('session-2026-12-13')
    assert.deepEqual(take(createRng(seed), 100), take(createRng(seedFrom('session-2026-12-13')), 100))
    assert.notDeepEqual(take(createRng(seed), 100), take(createRng(seedFrom('session-2026-12-14')), 100))
  })
})

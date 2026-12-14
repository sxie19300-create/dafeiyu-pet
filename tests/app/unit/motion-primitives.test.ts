// 动画基础原语的确定性测试（SPECIFICATION 4.3 / 5.1 / 17 / 20 章）。
//
// 这些原语是"角色表现"的数学底座：弹簧、缓动、振荡、眨眼。
// 它们必须能在纯 Node 下跑，因此这里刻意不引入 electron/DOM/真实时间：
//   - 弹簧只吃 dtMs；眨眼只吃注入的 nowMs 与 rng；振荡器只吃 nowMs。
// 每个用例钉住一条"为什么"：
//   - 临界/过阻尼不能发散（否则角色会飞出去）；
//   - 大 dt 不能改变收敛（跳帧/挂起恢复是常态）；
//   - 同输入同输出（否则性能回归与验收无法复现）。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  Spring,
  SpringPair,
  SPRING_PRESETS,
  type SpringConfig,
} from '../../../src/renderer/character/motion/spring.js'
import { ease, envelope, type EasingName } from '../../../src/renderer/character/motion/easing.js'
import {
  breathe,
  finSway,
  oscillate,
  type OscillatorConfig,
} from '../../../src/renderer/character/motion/oscillator.js'
import { BlinkMachine, type BlinkState } from '../../../src/renderer/character/motion/blink.js'

/** 断言 a 落在 b 附近，用于浮点收敛判定。 */
function assertNear(actual: number, expected: number, tolerance: number, message?: string): void {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${message ?? 'value'} 期望 ${expected}±${tolerance}，实际 ${actual}`,
  )
}

/** 把弹簧朝一个目标推 n 步，返回每步后的值（便于检查有界/收敛）。 */
function runSpring(
  spring: Spring,
  target: number,
  steps: number,
  dtMs: number,
): number[] {
  const trace: number[] = []
  for (let index = 0; index < steps; index += 1) trace.push(spring.step(target, dtMs))
  return trace
}

describe('Spring 弹簧积分器', () => {
  it('临界阻尼收敛到目标且不发散（1000 步后误差 < 0.01）', () => {
    // stiffness=100 / damping=20 / mass=1 → ζ = 20 / (2·√100) = 1，正好临界阻尼。
    const spring = new Spring(0, { stiffness: 100, damping: 20 })
    const trace = runSpring(spring, 100, 1000, 16)
    for (const value of trace) assert.ok(Number.isFinite(value), '任何一步都不能是 NaN/Infinity')
    assert.ok(Math.max(...trace.map(Math.abs)) <= 100 * 1.01, '临界阻尼不应出现 >1% 的过冲')
    assertNear(spring.value, 100, 0.01)
    assertNear(spring.state.velocity, 0, 0.01, 'velocity')
  })

  it('过阻尼（ζ>1）不振荡、不越过目标', () => {
    // damping=80 远大于临界值 20：只能从下方单调逼近，不允许越过目标。
    const spring = new Spring(0, { stiffness: 100, damping: 80 })
    const trace = runSpring(spring, 50, 1000, 16)
    for (const value of trace) assert.ok(value <= 50 + 1e-9, `过阻尼越过了目标：${value}`)
    assertNear(spring.value, 50, 0.05)
  })

  it('大 dt 被切成定长子步：跳帧/挂起恢复后仍有界并继续收敛', () => {
    const spring = new Spring(0)
    // 一帧 60 秒（窗口最小化后恢复）：内部 dt 上限 100ms，不能把弹簧甩飞。
    const oneGiantStep = spring.step(100, 60_000)
    assert.ok(Number.isFinite(oneGiantStep))
    assert.ok(Math.abs(oneGiantStep) <= 200, `大 dt 后越界：${oneGiantStep}`)

    const trace = runSpring(spring, 100, 300, 16)
    for (const value of trace) assert.ok(Math.abs(value) <= 200)
    assertNear(spring.value, 100, 0.5)
  })

  it('dt=0 / 负 dt / NaN 输入保持上一状态', () => {
    const spring = new Spring(7, { stiffness: 100, damping: 20 })
    const before = spring.value
    assert.equal(spring.step(100, 0), before)
    assert.equal(spring.step(100, -5), before)
    assert.equal(spring.step(100, Number.NaN), before)
    assert.equal(spring.step(Number.NaN, 16), before)
    assert.equal(spring.step(Number.POSITIVE_INFINITY, 16), before)
    assert.equal(spring.value, before)
    // 恢复正常 dt 后应重新开始运动。
    assert.notEqual(spring.step(100, 16), before)
  })

  it('同参数同输入序列完全可复现', () => {
    const config: SpringConfig = { stiffness: 170, damping: 26, mass: 1 }
    const left = new Spring(3, config)
    const right = new Spring(3, config)
    const targets = [10, 10, -4, -4, 0, 25, 25, 25, 25, 25]
    const leftTrace = targets.map(target => left.step(target, 16))
    const rightTrace = targets.map(target => right.step(target, 16))
    assert.deepEqual(leftTrace, rightTrace)
    assert.deepEqual(left.state, right.state)
  })

  it('每个 preset 都收敛且有界', () => {
    assert.deepEqual(
      Object.keys(SPRING_PRESETS).sort(),
      ['drag', 'settle', 'snappy', 'soft'],
      'preset 键名必须与动画模块契约一致',
    )
    for (const [name, config] of Object.entries(SPRING_PRESETS)) {
      const spring = new Spring(0, config)
      const trace = runSpring(spring, 50, 1000, 16)
      for (const value of trace) {
        assert.ok(Number.isFinite(value), `${name} 出现非有限值`)
        assert.ok(Math.abs(value) <= 100, `${name} 越界：${value}`)
      }
      assertNear(spring.value, 50, 1, `${name} 未收敛`)
    }
  })

  it('reset 归位并清空速度', () => {
    const spring = new Spring(0, SPRING_PRESETS.snappy)
    runSpring(spring, 100, 50, 16)
    spring.reset(12)
    assert.equal(spring.value, 12)
    assert.equal(spring.state.velocity, 0)
    // reset 之后从静止重新开始：第一步必须向目标移动，而不是继承旧速度。
    assert.ok(spring.step(0, 16) < 12)
  })
})

describe('SpringPair 双通道', () => {
  it('两通道独立演化（x 向右、y 向左）', () => {
    const pair = new SpringPair(0, 0)
    for (let index = 0; index < 200; index += 1) pair.step(10, -10, 16)
    const value = pair.value
    assert.ok(value.x > 9, `x 未到目标：${value.x}`)
    assert.ok(value.y < -9, `y 未到目标：${value.y}`)
    // 完全对称的配置与目标 → 两通道幅值相等反向（防止两个通道被同一状态污染）。
    assertNear(value.x, -value.y, 0.01, '对称性')
  })

  it('某个通道输入 NaN 只冻结该通道', () => {
    const pair = new SpringPair(0, 0)
    pair.step(Number.NaN, 8, 16)
    const afterFirst = pair.value
    assert.equal(afterFirst.x, 0, 'x 的 NaN 目标必须被忽略')
    assert.ok(afterFirst.y > 0, 'y 必须照常运动')
  })
})

describe('easing 缓动函数', () => {
  const NAMES: readonly EasingName[] = [
    'linear',
    'easeOutCubic',
    'easeInOutSine',
    'easeOutBack',
    'easeOutElastic',
  ]

  it('所有缓动端点精确：ease(0)=0、ease(1)=1', () => {
    for (const name of NAMES) {
      assert.equal(ease(name, 0), 0, `${name}(0)`)
      assertNear(ease(name, 1), 1, 1e-9, `${name}(1)`)
    }
  })

  it('t 越界被夹到 0..1（越界不会让动作倒放）', () => {
    for (const name of NAMES) {
      assert.equal(ease(name, -3), ease(name, 0), `${name} 负 t`)
      assertNear(ease(name, 9), ease(name, 1), 1e-12, `${name} 大于 1 的 t`)
    }
  })

  it('linear / easeOutCubic / easeInOutSine 单调不减（不回抽）', () => {
    for (const name of ['linear', 'easeOutCubic', 'easeInOutSine'] as const) {
      let previous = -Infinity
      for (let step = 0; step <= 100; step += 1) {
        const value = ease(name, step / 100)
        assert.ok(value >= previous - 1e-12, `${name} 在 t=${step / 100} 处回抽`)
        previous = value
      }
    }
  })

  it('easeOutBack / easeOutElastic 中途越过 1 再回落（存在感来自过冲）', () => {
    for (const name of ['easeOutBack', 'easeOutElastic'] as const) {
      const samples: number[] = []
      for (let step = 0; step <= 100; step += 1) samples.push(ease(name, step / 100))
      assert.ok(Math.max(...samples) > 1.001, `${name} 没有过冲，失去回弹手感`)
      assertNear(ease(name, 1), 1, 1e-9, `${name}(1)`)
    }
  })

  it('envelope 是 0→1→0：两端为 0、中点为 1、中间为正', () => {
    assert.equal(envelope(0), 0)
    assert.equal(envelope(1), 0)
    assert.equal(envelope(0.5), 1)
    assert.ok(envelope(0.25) > 0)
    assert.ok(envelope(0.75) > 0)
    // 越界输入同样被夹：动作结束后包络必须是 0，而不是继续振荡。
    assert.equal(envelope(-1), 0)
    assert.equal(envelope(2), 0)
    // 非有限输入不能让 NaN 传进 scale，按 0 处理。
    assert.equal(envelope(Number.NaN), 0)
  })
})

describe('oscillator 周期振荡', () => {
  const config: OscillatorConfig = { frequencyHz: 1.5, amplitude: 3.5 }

  it('纯函数：同参数同结果，不读墙钟', () => {
    for (const nowMs of [0, 1, 250, -800, 123_456.789]) {
      assert.equal(oscillate(nowMs, config), oscillate(nowMs, config))
    }
    // 换一个对象但同参数也必须同结果（没有隐藏的全局相位）。
    assert.equal(oscillate(250, config), oscillate(250, { ...config }))
  })

  it('幅值不越界，phase 生效且 0 时刻为 amplitude·sin(phase)', () => {
    for (let nowMs = -10_000; nowMs <= 10_000; nowMs += 37) {
      assert.ok(Math.abs(oscillate(nowMs, config)) <= 3.5 + 1e-12)
    }
    assertNear(oscillate(0, { ...config, phase: Math.PI / 2 }), 3.5, 1e-12)
    assert.equal(oscillate(0, config), 0)
  })

  it('负 nowMs 确定：结果与正时间一样只由相位决定', () => {
    // sin 是奇函数：phase=0 时 oscillate(-t) = -oscillate(t)。
    for (const nowMs of [10, 250, 1000, 2500]) {
      assertNear(oscillate(-nowMs, config), -oscillate(nowMs, config), 1e-12, `t=${nowMs}`)
    }
  })

  it('breathe 值域严格 0..1，端点/半周期符合升余弦', () => {
    for (let nowMs = -8000; nowMs <= 8000; nowMs += 17) {
      const value = breathe(nowMs)
      assert.ok(value >= 0 && value <= 1, `breathe(${nowMs})=${value} 越界`)
    }
    assert.equal(breathe(0), 0)
    assert.equal(breathe(2000), 1, '默认 4000ms 周期，半周期处最饱满')
    assertNear(breathe(1000), 0.5, 1e-12)
    // 自定义周期：睡眠时放慢呼吸，值域不变。
    assert.equal(breathe(0, 8000), 0)
    assert.equal(breathe(4000, 8000), 1)
  })

  it('finSway 随 energy 增大而幅值增大、频率升高，energy=0 完全静止', () => {
    const maxAbs = (energy: number): number => {
      let peak = 0
      for (let nowMs = 0; nowMs <= 4000; nowMs += 5) {
        peak = Math.max(peak, Math.abs(finSway(nowMs, energy)))
      }
      return peak
    }
    const signChanges = (energy: number): number => {
      let changes = 0
      let previous = finSway(0, energy)
      for (let nowMs = 5; nowMs <= 4000; nowMs += 5) {
        const current = finSway(nowMs, energy)
        if (previous !== 0 && current !== 0 && Math.sign(current) !== Math.sign(previous)) changes += 1
        previous = current
      }
      return changes
    }
    // energy=0（睡眠）不摆动；振幅与频率都随能量单调增长。
    for (let nowMs = 0; nowMs <= 4000; nowMs += 25) assert.equal(finSway(nowMs, 0), 0)
    assert.ok(maxAbs(2) > maxAbs(0.5), 'energy 更大时摆幅应更大')
    assert.ok(signChanges(2.2) > signChanges(0.5), 'energy 更大时频率应更高')
    // 确定性：同一时刻重复调用结果一致。
    assert.equal(finSway(1234, 1.7), finSway(1234, 1.7))
  })
})

describe('BlinkMachine 眨眼状态机', () => {
  /** 完全确定的眨眼机：间隔恒为 1000ms、单次 100ms、不随机。 */
  function deterministicMachine(): BlinkMachine {
    return new BlinkMachine({
      minIntervalMs: 1000,
      maxIntervalMs: 1000,
      durationMs: 100,
      rng: () => 0,
    })
  }

  it('首次 update 只建立基准，不立刻眨眼', () => {
    const machine = deterministicMachine()
    const state = machine.update(0)
    assert.equal(state.eyelid, 0)
    assert.equal(state.blinking, false)
    assert.equal(state.nextBlinkAtMs, 1000)
  })

  it('同一 nowMs 重复调用幂等（不推进定时器、不重复触发眨眼）', () => {
    const machine = deterministicMachine()
    machine.update(0)
    const first = machine.update(1000)
    assert.equal(first.blinking, true)
    const repeated = machine.update(1000)
    assert.deepEqual(repeated, first, '同一帧重复调用必须返回同样结果')
    // 时钟回跳（nowMs 变小）同样不得推进/重置状态。
    const regressed = machine.update(400)
    assert.deepEqual(regressed, first, '时钟回跳不能改变状态')
  })

  it('durationMs 内完成 0→1→0，结束后排下一次', () => {
    const machine = deterministicMachine()
    machine.update(0)
    const start = machine.update(1000)
    assert.equal(start.eyelid, 0, '眨眼开始瞬间眼睛全开')
    assert.equal(start.blinking, true)

    const middle = machine.update(1050)
    assertNear(middle.eyelid, 1, 1e-9, '半程应完全闭合')
    assert.equal(middle.blinking, true)

    const finished = machine.update(1100)
    assert.equal(finished.eyelid, 0, '结束时眼睛全开')
    assert.equal(finished.blinking, false)
    // 下一次 = 本次结束 + [min,max] 间隔（这里恒为 1000）。
    assert.equal(finished.nextBlinkAtMs, 2100)
  })

  it('自动间隔落在 [minIntervalMs, maxIntervalMs] 内（含 rng 越界防御）', () => {
    const cases: ReadonlyArray<readonly [() => number, number]> = [
      [() => 0, 2000],
      [() => 1, 5000],
      [() => 0.5, 3500],
      // 坏随机源（返回 >1 或 NaN）也必须夹在合法区间内，不能让间隔变成负数/NaN。
      [() => 9, 5000],
      [() => Number.NaN, 2000],
    ]
    for (const [rng, expected] of cases) {
      const machine = new BlinkMachine({ minIntervalMs: 2000, maxIntervalMs: 5000, rng })
      const state = machine.update(0)
      assert.equal(state.nextBlinkAtMs, expected)
    }
  })

  it('setForcedClosure 与自动眨眼取最大值（睡眠闭眼不被眨眼打断）', () => {
    const machine = deterministicMachine()
    machine.update(0)
    machine.setForcedClosure(0.8)
    // 幂等路径也必须立刻反映强制闭眼（外部输入，不是时间推进）。
    assert.equal(machine.update(0).eyelid, 0.8)
    assert.equal(machine.update(500).eyelid, 0.8, '未眨眼时保持强制闭眼')

    // 眨眼半程自动值 1 → 取 max 后仍是 1。
    machine.update(1000)
    assertNear(machine.update(1050).eyelid, 1, 1e-9)

    // 眨眼结束、强制值降到 0.3 → 眼睑回到 0.3 而不是 0。
    machine.update(1100)
    machine.setForcedClosure(0.3)
    assertNear(machine.update(1200).eyelid, 0.3, 1e-9)
    // 越界的强制值被夹到 0..1。
    machine.setForcedClosure(5)
    assert.equal(machine.update(1300).eyelid, 1)
  })

  it('reset 后重新建立基准并可以再次眨眼', () => {
    const machine = deterministicMachine()
    machine.update(0)
    machine.update(1000)
    assert.equal(machine.update(1050).blinking, true)

    machine.reset(0)
    const restarted = machine.update(0)
    assert.equal(restarted.blinking, false, 'reset 后不应继承"正在眨眼"')
    assert.equal(restarted.eyelid, 0)
    assert.equal(restarted.nextBlinkAtMs, 1000, 'reset 后重新抽间隔')
    // 重新走到下一个间隔点应能再次开始眨眼。
    assert.equal(machine.update(1000).blinking, true)
  })

  it('返回的 BlinkState 形状与值域固定', () => {
    const machine = deterministicMachine()
    const state: BlinkState = machine.update(0)
    assert.deepEqual(Object.keys(state).sort(), ['blinking', 'eyelid', 'nextBlinkAtMs'])
    assert.ok(state.eyelid >= 0 && state.eyelid <= 1)
  })
})

// 安全门（全屏保护策略 B 第三层）的确定性测试。
// 这里覆盖的是"fail-closed 是否真的 fail-closed"：任何未知、缺失、拓扑变化、超时、
// 手动操作都必须让桌宠隐藏，且只有同一稳定布局下连续 3 次安全样本才允许显示。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { ObserverSample, ScreenFact } from '../../../src/shared/contracts.js'
import { SAFETY_REASON } from '../../../src/shared/contracts.js'
import { SafetyGate } from '../../../electron/main/safety/safety-gate.js'

const screen: ScreenFact = {
  name: '\\\\.\\DISPLAY1',
  x: 0, y: 0, w: 2560, h: 1600,
  wx: 0, wy: 0, ww: 2560, wh: 1504,
  dpi: 192,
  primary: true,
}

function sample(overrides: Partial<ObserverSample> = {}): ObserverSample {
  const base: ObserverSample = {
    v: 1,
    type: 'sample',
    seq: 1,
    t: 1_000,
    ok: true,
    quns: 5,
    layout: 'layout-a',
    screenCount: 1,
    screens: [screen],
    fg: {
      hwnd: '0x1',
      pid: 42,
      class: 'Chrome_WidgetWin_1',
      exe: 'C:\\Windows\\explorer.exe',
      visible: true,
      iconic: false,
      maximized: true,
      caption: true,
      cloaked: 0,
      own: false,
      shell: false,
      fullscreen: false,
      rect: [-13, -13, 2573, 1517],
      frame: [0, 0, 2560, 1504],
      monitor: [0, 0, 2560, 1600],
    },
    fgFullscreen: false,
    fgClass: 'Chrome_WidgetWin_1',
    fgExe: 'C:\\Windows\\explorer.exe',
    fgPid: 42,
    fgHandle: '0x1',
    dwmWorkingSet: 300_000_000,
  }
  return { ...base, ...overrides }
}

function feed(gate: SafetyGate, count: number, overrides: Partial<ObserverSample> = {}, startAt = 0): number {
  let now = startAt
  for (let index = 0; index < count; index += 1) {
    now += 250
    gate.evaluate({ sample: sample({ seq: index + 1, ...overrides }), now, expectedLayoutGeneration: 1, observerConnected: true })
  }
  return now
}

describe('SafetyGate 启动与放行', () => {
  it('启动即隐藏，且不允许显示', () => {
    const gate = new SafetyGate()
    const status = gate.status()
    assert.equal(status.phase, 'hidden-unsafe')
    assert.equal(gate.allowsVisible, false)
    assert.equal(status.safeStreak, 0)
  })

  it('两次安全样本仍隐藏，第三次才放行', () => {
    const gate = new SafetyGate()
    feed(gate, 2)
    assert.equal(gate.allowsVisible, false)
    assert.equal(gate.status().phase, 'pending-safe')
    feed(gate, 1)
    assert.equal(gate.allowsVisible, true)
    assert.equal(gate.status().phase, 'shown')
    assert.equal(gate.status().safeStreak, 3)
  })

  it('第三次之后保持 shown，但每次不安全样本都会立刻隐藏并清零', () => {
    const gate = new SafetyGate()
    let now = feed(gate, 3)
    assert.equal(gate.allowsVisible, true)
    now += 250
    const status = gate.evaluate({
      sample: sample({ seq: 9, quns: 3 }),
      now,
      expectedLayoutGeneration: 1,
      observerConnected: true,
    })
    assert.equal(status.phase, 'hidden-unsafe')
    assert.equal(status.safeStreak, 0)
    assert.equal(status.reason, SAFETY_REASON.scope)
    assert.equal(gate.allowsVisible, false)
  })
})

describe('SafetyGate 第一层：系统全屏状态', () => {
  for (const [quns, label] of [[1, 'NOT_PRESENT'], [2, 'BUSY'], [3, 'D3D'], [4, 'PRESENTATION'], [7, 'APP'], [8, 'UNKNOWN']] as const) {
    it(`QUNS=${quns} (${label}) 时必须隐藏`, () => {
      const gate = new SafetyGate()
      const now = feed(gate, 5, { quns })
      assert.equal(gate.allowsVisible, false)
      assert.equal(gate.status().phase, 'hidden-unsafe')
      assert.equal(gate.status().reason, SAFETY_REASON.scope)
      assert.ok(now > 0)
    })
  }

  it('QUNS_QUIET_TIME(6) 视为安全（只是免打扰，不是全屏）', () => {
    const gate = new SafetyGate()
    feed(gate, 3, { quns: 6 })
    assert.equal(gate.allowsVisible, true)
  })
})

describe('SafetyGate 单屏范围与拓扑', () => {
  it('多屏时必须隐藏', () => {
    const gate = new SafetyGate()
    feed(gate, 5, { screenCount: 2, screens: [screen, { ...screen, name: '\\\\.\\DISPLAY2' }] })
    assert.equal(gate.allowsVisible, false)
    assert.equal(gate.status().reason, SAFETY_REASON.topology)
  })

  it('screens 数量与 screenCount 不一致时必须隐藏', () => {
    const gate = new SafetyGate()
    feed(gate, 5, { screenCount: 2, screens: [screen] })
    assert.equal(gate.allowsVisible, false)
    assert.equal(gate.status().reason, SAFETY_REASON.topology)
  })

  it('布局指纹变化会清零安全计数', () => {
    const gate = new SafetyGate()
    feed(gate, 2)
    assert.equal(gate.allowsVisible, false)
    feed(gate, 1, { layout: 'layout-b' }, 2000)
    assert.equal(gate.allowsVisible, false)
    assert.equal(gate.status().safeStreak, 1)
    feed(gate, 2, { layout: 'layout-b' }, 3000)
    assert.equal(gate.allowsVisible, true)
  })

  it('布局代次非法时隐藏', () => {
    const gate = new SafetyGate()
    const now = 250
    const status = gate.evaluate({ sample: sample(), now, expectedLayoutGeneration: 0, observerConnected: true })
    assert.equal(status.phase, 'hidden-unsafe')
    assert.equal(status.reason, SAFETY_REASON.topology)
  })
})

describe('SafetyGate 第二层：前台窗口', () => {
  it('前台无窗口时隐藏', () => {
    const gate = new SafetyGate()
    feed(gate, 5, { fg: null })
    assert.equal(gate.allowsVisible, false)
    assert.equal(gate.status().reason, SAFETY_REASON.identity)
  })

  it('前台全屏窗口时隐藏', () => {
    const gate = new SafetyGate()
    feed(gate, 5, { fgFullscreen: true })
    assert.equal(gate.allowsVisible, false)
    assert.equal(gate.status().reason, SAFETY_REASON.scope)
  })

  it('前台窗口被 DWM cloak 时隐藏', () => {
    const gate = new SafetyGate()
    const cloaked = { ...sample() }
    const fg = cloaked.fg
    assert.ok(fg !== null)
    feed(gate, 5, { fg: { ...fg, cloaked: 1 } })
    assert.equal(gate.allowsVisible, false)
    assert.equal(gate.status().reason, SAFETY_REASON.dwm)
  })

  it('缺 DWM 帧矩形时隐藏（几何不可判定）', () => {
    const gate = new SafetyGate()
    const base = sample()
    const fg = base.fg
    assert.ok(fg !== null)
    feed(gate, 5, { fg: { ...fg, frame: null } })
    assert.equal(gate.allowsVisible, false)
    assert.equal(gate.status().reason, SAFETY_REASON.geometry)
  })

  it('前台是自有窗口且不全屏时安全', () => {
    const gate = new SafetyGate()
    const base = sample()
    const fg = base.fg
    assert.ok(fg !== null)
    feed(gate, 3, { fg: { ...fg, own: true } })
    assert.equal(gate.allowsVisible, true)
  })
})

describe('SafetyGate 失联与超时', () => {
  it('从未收到样本时隐藏', () => {
    const gate = new SafetyGate()
    const status = gate.evaluate({ sample: null, now: 100, expectedLayoutGeneration: 1, observerConnected: false })
    assert.equal(status.phase, 'hidden-unsafe')
    assert.equal(gate.allowsVisible, false)
  })

  it('样本过期（超过 staleAfterMs）立即隐藏', () => {
    const gate = new SafetyGate()
    let now = feed(gate, 3)
    assert.equal(gate.allowsVisible, true)
    now += 1300
    gate.evaluate({ sample: null, now, expectedLayoutGeneration: 1, observerConnected: true })
    assert.equal(gate.allowsVisible, false)
  })

  it('采样失败帧（ok=false）隐藏并给出原因码', () => {
    const gate = new SafetyGate()
    feed(gate, 5, { ok: false, reason: 'quns' })
    assert.equal(gate.allowsVisible, false)
    assert.equal(gate.status().reason, SAFETY_REASON.scope)
  })

  it('未知失败原因映射到 capacity 原因码而不是放行', () => {
    const gate = new SafetyGate()
    feed(gate, 5, { ok: false, reason: 'weird' })
    assert.equal(gate.allowsVisible, false)
    assert.notEqual(gate.status().reason, SAFETY_REASON.none)
  })
})

describe('SafetyGate 用户最高控制权', () => {
  it('手动隐藏不会被后续安全样本覆盖', () => {
    const gate = new SafetyGate()
    let now = feed(gate, 3)
    gate.hideManually(now)
    now = feed(gate, 10, {}, now)
    assert.equal(gate.allowsVisible, false)
    assert.equal(gate.status().phase, 'hidden-manual')
  })

  it('解除手动隐藏后必须重新累计 3 次安全样本', () => {
    const gate = new SafetyGate()
    let now = feed(gate, 3)
    gate.hideManually(now)
    gate.resume(now)
    now = feed(gate, 2, {}, now)
    assert.equal(gate.allowsVisible, false)
    feed(gate, 1, {}, now)
    assert.equal(gate.allowsVisible, true)
  })

  it('暂停后永不自动显示', () => {
    const gate = new SafetyGate()
    let now = feed(gate, 3)
    gate.pause(now)
    now = feed(gate, 20, {}, now)
    assert.equal(gate.allowsVisible, false)
    assert.equal(gate.status().phase, 'paused')
  })

  it('布局失效会隐藏并清零', () => {
    const gate = new SafetyGate()
    const now = feed(gate, 3)
    assert.equal(gate.allowsVisible, true)
    gate.invalidateLayout(now)
    assert.equal(gate.allowsVisible, false)
    assert.equal(gate.status().safeStreak, 0)
  })
})

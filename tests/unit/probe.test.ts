import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { ProbeState, strategyFrom } from '../../electron/main/state.js'
import { accepts } from '../../electron/main/ipc.js'
import { boundsFor, convert, position, viewport, ViewClock } from '../../src/shared/motion.js'

const origin = { x: -1920, y: -200 }
const center = { x: 0, y: 360 }
const left = { ...origin, width: 1920, height: 1080 }
const right = { x: 0, y: 0, width: 1600, height: 900 }
const screens = [left, right]
const layout = [{ dip: left, physical: left, scale: 1 },
  { dip: right, physical: { ...right, width: 2400, height: 1350 }, scale: 1.5 }]

test('F0: no fallback strategy, coverage and compact windows preserve negative coordinates', () => {
  for (const strategy of ['A', 'B']) assert.equal(strategyFrom(['app', '--strategy=' + strategy]), strategy)
  for (const args of [[], ['--strategy','B'], ['--strategy=a'], ['--strategy=A','--strategy=B'],
    ['--strategy=A','--strategy=A'], ['--strategy=A','--STRATEGY=B']]) assert.throws(() => strategyFrom(args))
  assert.deepEqual(boundsFor('A', screens, center), { ...origin, width: 3520, height: 1100 })
  assert.deepEqual(boundsFor('B', screens, center), { x: -160, y: 152, width: 320, height: 336 })
  assert.throws(() => boundsFor('A', [], center))
})

test('F0a/b: 60 seconds at both frame rates, 10/20 Hz compact window margins', () => {
  for (const speed of [120, 240] as const) {
    assert.equal(position(center, speed, 0).x, -240)
    assert.equal(position(center, speed, 480000 / speed).x, 240)
    assert.equal(position(center, speed, 960000 / speed).x, -240)
    for (const fps of [30, 60]) for (const hz of [10, 20]) {
      for (let frame = 0; frame < 60 * fps; frame++) {
        const at = frame * 1000 / fps
        const p = position(center, speed, at)
        const sampled = position(center, speed, Math.floor(frame * hz / fps) * 1000 / hz)
        const window = boundsFor('B', screens, sampled)
        assert.ok(p.x - window.x >= 96 && p.x - window.x <= 224)
        assert.equal(p.y - window.y, 208)
        if (fps === 60 && frame % 2 === 0) assert.deepEqual(p, position(center, speed, (frame / 2) * 1000 / 30))
      }
    }
  }
  assert.throws(() => position(center, 120, NaN))
})

test('W1: per-monitor scaling, half-open seams, gap and CSS viewport roundtrip', () => {
  for (const p of [origin, { x: -1, y: 879 }, { x: -1, y: 0 }]) assert.deepEqual(convert(p, layout, 'dip'), p)
  for (const p of [{x:0,y:-1}, {x:-1,y:880}, {x:1600,y:0}, {x:0,y:900}]) {
    assert.equal(convert(p, layout, 'dip'), null)
  }
  assert.equal(convert(center, [...layout,layout[1]], 'dip'), null)
  assert.deepEqual(convert(center, layout, 'dip'), {x:0,y:540})
  assert.deepEqual(convert({x:2397,y:1347}, layout, 'physical'), {x:1598,y:898})
  const inner = {x:960,y:810}
  const point = {x:-1024,y:448}
  const css = viewport(point, left, inner, 'dip')
  assert.deepEqual(css, { x:448, y:486 })
  assert.deepEqual(viewport(css, left, inner, 'css'), point)
  assert.throws(() => viewport(point, left, { x:0,y:1 }, 'dip'))
})

test('I1: require the exact sender, current main frame and loaded local URL', () => {
  const url = 'file:///probe/index.html'
  const mainFrame = {url}
  const owner = {mainFrame, isDestroyed: () => false}
  const event = {sender:owner, senderFrame:mainFrame}
  assert.equal(accepts(owner,event,url), true)
  assert.equal(accepts(owner,event,url + '#other'), false)
  assert.equal(accepts(owner,{...event,sender:{}},url), false)
  assert.equal(accepts(owner,{...event,senderFrame:{url}},url), false)
  assert.equal(accepts(owner,{...event,senderFrame:null},url), false)
  owner.isDestroyed = () => true
  assert.equal(accepts(owner,event,url), false)
})

test('I1/I2: invalid requests have no effects, detach cancels interaction and retains state', () => {
  const state = new ProbeState('B', origin, center)
  const before = state.read()
  const press = {generation:1,kind:'press'}
  for (const bad of [null, {}, [], 1, 'press', {...press, extra:true}, {...press,generation:0},
    {...press,kind:'x'.repeat(10000)}, {...press,kind:'release'}, Object.create(press),
    {generation:1, get kind() {throw Error('unexpected getter')}}]) assert.equal(state.act(bad,true),false)
  assert.equal(state.act(press,false), false)
  assert.deepEqual(state.read(),before)
  assert.equal(state.act(press,true),true)
  assert.equal(state.act(press,true),false)
  state.checkpoint(100, {x:40,y:20})
  const last = state.read()
  state.detach()
  assert.deepEqual(state.read(),{...last,mode:'none',generation:2,version:last.version+1,eventWatermark:last.eventWatermark+1})
  assert.equal(state.act(press,true),false)
  assert.equal(state.act({generation:2,kind:'request-input'},true),true)
  state.detach()
  assert.equal(state.read().mode,'none')
  assert.throws(() => state.checkpoint(99, origin))
})
test('I2: new generation supersedes early pushes, interaction never rewinds motion', () => {
  const state = new ProbeState('A', origin, center)
  const view = new ViewClock()
  assert.throws(() => view.local(0))
  state.checkpoint(500, origin)
  const first = state.read()
  assert.equal(view.accept(first, 0), true)
  const before = view.local(495)
  state.act({kind:'press',generation:1}, true)
  assert.equal(view.accept(state.read(), 495), true)
  assert.deepEqual(view.local(495), before)
  state.detach()
  assert.equal(view.accept(state.read(), 500), true)
  assert.equal(view.accept({...first,version:999}, 510), false)
  assert.throws(() => state.checkpoint(Number.MAX_VALUE,origin))
})

test('F0b: compact-window prediction follows every scheduled move between 2 Hz snapshots', () => {
  const s = new ProbeState('B', {x:-400,y:152}, center).read()
  for (const moveHz of [10,20] as const) for (const speed of [120,240] as const) {
    const view = new ViewClock()
    view.accept({...s, speed, moveHz}, 0)
    for (let t = 0; t < 500; t++) {
      const p = view.local(t)
      const expected = 160 + (t % (1000 / moveHz)) * speed / 1000
      assert.ok(Math.abs(p.x - expected) < 1e-8)
      assert.equal(p.y,208)
    }
  }
})

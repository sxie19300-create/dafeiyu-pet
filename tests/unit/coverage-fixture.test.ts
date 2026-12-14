import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { classify, decode, SafetyModel, type Intent, type Slot } from './coverage-fixture.js'

const sid = '0123456789abcdef0123456789abcdef'
const left = { x: -1920, y: 0, w: 1920, h: 1080 }
const main = { x: 0, y: 0, w: 2560, h: 1600 }
const screens = [left, main]
const visible: Intent = {
  wantsDisplay: true, manualHidden: false, paused: false, fault: false, jobVerified: true, fresh: true
}
const safe = '1,-1920,0,1920,1080,0,0/2,0,0,2560,1600,0,0'
const topologyChange = { changed: true, complete: false, global: 'unknown', reason: 2, screens: '1,-1920,0,1920,1080,0,2/2,0,0,2560,1600,0,2' }
type Edit = Readonly<Record<string, string | number | boolean>>
function frame(seq: number, edit: Edit = {}) {
  return JSON.stringify({
    v: 3, type: 'sample', sid, seq, layout: 1, changed: false, complete: true,
    cross: false, unclassified: false, screens: safe, global: 'safe', reason: 0, ...edit
  }) + '\n'
}
function session() {
  const model = new SafetyModel(sid)
  let seq = 0
  function next(edit: Edit = {}, slot: Partial<Slot> = {}, intent: Partial<Intent> = {}) {
    return model.accept({
      frame: frame(++seq, edit), expected: screens, localGeneration: 1,
      interrupted: false, scopeProven: true, ...slot
    }, { ...visible, ...intent })
  }
  assert.equal(next(topologyChange).count, 0)
  return next
}
const game = { global: 'candidate', screens: '1,-1920,0,1920,1080,1,0/2,0,0,2560,1600,0,0' }

test('W3j-1/2/3/7: neither the foreground nor an occluder clears a candidate', () => {
  const small = { x: 100, y: 100, w: 500, h: 300 }
  const cover = { x: -1920, y: 0, w: 1920, h: 1080 }
  const other = { x: -1800, y: 50, w: 400, h: 300 }
  for (const rect of [left, main]) {
    const index = rect === left ? 0 : 1
    for (const foreground of [small, other, cover]) {
      const r = classify(screens, [[rect, rect], [foreground, foreground]])
      assert.equal(r.screens[index].c, 1)
    }
  }
  for (const candidate of [game, { ...game, screens: '1,-1920,0,1920,1080,0,0/2,0,0,2560,1600,1,0' }]) {
    const next = session()
    next()
    next()
    assert.equal(next().permitted, true)
    for (let i = 0; i < 5; i++) assert.deepEqual(next(candidate), { count: 0, permitted: false })
  }
})

test('W3j-4/8: after removal, three complete samples; remaining game restarts the count', () => {
  const next = session()
  next(game)
  assert.equal(next().count, 1)
  assert.equal(next().count, 2)
  assert.equal(next(game).count, 0)
  assert.equal(next().permitted, false)
  assert.equal(next().permitted, false)
  assert.equal(next().permitted, true)
  assert.equal(next().permitted, true)
})

test('W3j-5: incomplete coverage or missing scope denies recovery even after three votes', () => {
  const next = session()
  next()
  next()
  assert.equal(next().permitted, true)
  const mixed = {
    complete: false, unclassified: true, global: 'unknown', reason: 5,
    screens: '1,-1920,0,1920,1080,1,0/2,0,0,2560,1600,0,5'
  }
  const parsed = decode(frame(5, mixed))
  if (parsed.type !== 'sample') throw Error('expected sample')
  assert.equal(parsed.screens[0].c, 1)
  assert.equal(next(mixed).count, 0)
  for (let i = 0; i < 4; i++) assert.equal(next({}, { scopeProven: false }).count, 0)
  assert.equal(next({}, { interrupted: true }).count, 0)
  assert.equal(next({ complete: false, global: 'unknown', screens: '', reason: 7 }).count, 0)
})

test('W3j-6: topology change, same geometry with new local epoch, and missing monitor', () => {
  const next = session()
  next()
  next()
  assert.equal(next({ ...topologyChange, layout: 2 }, { localGeneration: 2 }).count, 0)
  assert.equal(next({ layout: 2 }, { localGeneration: 2 }).count, 1)
  assert.equal(next({ layout: 2 }, { localGeneration: 3 }).count, 0)
  assert.equal(next({ layout: 2 }, { localGeneration: 3 }).count, 1)
  assert.equal(next({ layout: 2 }, { localGeneration: 3 }).count, 2)
  assert.equal(next({ layout: 2, screens: safe.split('/')[0] }, { localGeneration: 3 }).permitted, false)
  assert.equal(next({ layout: 2 }, { localGeneration: 3 }).count, 0)
})

test('W3j-6: silent revision or unchanged epoch with new geometry poisons the session', () => {
  const oneScreen = { expected: [left], localGeneration: 2 }
  for (const nextLayout of [1, 2]) {
    const next = session()
    next()
    next()
    const changed = nextLayout === 1
    const edit: Edit = changed
      ? { ...topologyChange, screens: '1,-1920,0,1920,1080,0,2' }
      : { layout: 2 }
    assert.equal(next(edit, changed ? oneScreen : {}).count, 0)
    for (let i = 0; i < 4; i++) {
      const after: Edit = changed ? { screens: '1,-1920,0,1920,1080,0,0' } : { layout: 2 }
      assert.equal(next(after, changed ? oneScreen : {}).count, 0)
    }
  }
})

test('W3g/i: session loss and stale frames fail closed, user and Main vetoes prevail', () => {
  for (const bad of [null, frame(5, { sid: 'a'.repeat(32) }), frame(4), frame(6), frame(5, { v: 2 })]) {
    const next = session()
    next()
    next()
    assert.equal(next().permitted, true)
    assert.equal(next({}, { frame: bad }).count, 0)
    assert.equal(next().count, 0)
  }
  for (const veto of [{ manualHidden: true }, { paused: true }, { fault: true },
    { jobVerified: false }, { wantsDisplay: false }, { fresh: false }]) {
    const next = session()
    next()
    next()
    assert.equal(next({}, {}, veto).permitted, false)
  }
})

test('geometry: signed coordinates, edge contact, oversized cover, ambiguity and failures', () => {
  const span = { x: -2000, y: -10, w: 5000, h: 1800 }
  assert.equal(classify(screens, [[main, main]]).cross, false)
  const all = classify(screens, [[span, span]])
  assert.equal(all.cross, true)
  assert.deepEqual(all.screens.map(s => s.c), [1, 1])
  assert.equal(classify(screens, [[main, { ...main, w: main.w - 3 }]]).screens[1].u, 6)
  assert.equal(classify(screens, [[main, { ...main, w: main.w - 2 }]]).screens[1].u, 0)
  assert.deepEqual(classify(screens, [null, [left, left]]).screens.map(s => [s.c, s.u]), [[1, 6], [0, 6]])
})

test('T0–T2: bounded single frames and strict schema, including duplicate keys before decoding', () => {
  const head = { v: 3, type: 'hello', sid, seq: 0 }
  const hello = { ...head, mainPid: 100, hwnd: '0000000000000010' }
  for (const message of [hello, { ...head, type: 'ready' }, { ...head, type: 'poll', seq: 1 },
    { ...head, type: 'stop', seq: 2 }]) assert.equal(decode(JSON.stringify(message) + '\n').type, message.type)
  const line = frame(1)
  for (const n of [511, 512]) assert.equal(decode(line.padStart(n)).type, 'sample')
  for (const invalid of [
    line.padStart(513), line.trimEnd(), '\ufeff' + line, line.replace('\n', '\r\n'),
    line + line, line.replace('{', '{"v":3,'), line.replace('"sid"', '"\\u0073id"'),
    frame(1, { v: 2 }), frame(1, { screen: 1 }), frame(1, { screens: '' }),
    frame(1, { changed: true }), frame(1, { unclassified: true }),
    frame(1, { screens: game.screens }), frame(1, { screens: safe.replace('/2,', '/1,') }),
    frame(1, { screens: safe.replace('-1920', '-0') }), frame(1, { cross: 1 }),
    frame(1, { reason: 7 }), frame(1, { global: 'windowed' })
  ]) assert.throws(() => decode(invalid))
})
test('geometry: retain either valid side, count crossings per rectangle', () => {
  const broken = { ...left, w: 0 }
  for (const pair of [[left, broken], [broken, left]] as const) {
    assert.deepEqual(classify(screens, [pair]).screens.map(s => [s.c, s.u]), [[1, 6], [0, 6]])
  }
  const span = { ...left, w: 4480 }
  assert.equal(classify(screens, [[span, broken]]).cross, true)
  const conflict = classify(screens, [[left, main]])
  assert.equal(conflict.cross, false)
  assert.deepEqual(conflict.screens.map(s => [s.c, s.u]), [[1, 6], [1, 6]])
})

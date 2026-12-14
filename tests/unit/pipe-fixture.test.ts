import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { Exchange, Lines } from './pipe-fixture.js'
import { SafetyModel } from './coverage-fixture.js'

const child = {}
const sid = 'b'.repeat(32)
const ready = JSON.stringify({ v: 3, type: 'ready', sid, seq: 0 }) + '\n'
const sample = JSON.stringify({ v: 3, type: 'sample', sid, seq: 1, layout: 1, changed: true,
  complete: false, cross: false, unclassified: false, screens: '', global: 'unknown', reason: 2 }) + '\n'
const bytes = (s: string) => Buffer.from(s)
function started() {
  const x = new Exchange(sid, child)
  x.receive(0, child, bytes(ready))
  assert.equal(x.poll(0).seq, 1)
  return x
}

test('T0: every UTF-8 split and coalesced lines', () => {
  const raw = bytes('全屏测试\n' + ready.padStart(511) + ready.padStart(512))
  for (let i = 0; i <= raw.length; i++) {
    const lines = new Lines()
    const seen: string[] = []
    for (const part of [raw.subarray(0, i), raw.subarray(i)]) lines.push(part, s => seen.push(s))
    lines.end()
    assert.deepEqual(seen, ['全屏测试\n', ready.padStart(511), ready.padStart(512)])
  }
})

test('T1: reject malformed bytes in any frame and never resynchronize', () => {
  for (const data of [bytes('\ufeff' + ready), bytes('\r'), bytes('\r\n'), bytes('\n'),
    bytes(ready.padStart(513)), Buffer.alloc(512, 32), Buffer.from([0xc0, 0xaf, 10])]) {
    for (const prefix of ['', ready]) {
      const stream = new Lines()
      assert.throws(() => stream.push(Buffer.concat([bytes(prefix), data]), () => {}))
      assert.throws(() => stream.push(bytes(ready), () => {}))
    }
  }
  const stream = new Lines()
  stream.push(bytes('{'), () => {})
  assert.throws(() => stream.end())
})

test('T2: unsolicited output, wrong sequence, stderr, EOF and old channel', () => {
  for (const line of [ready, sample + sample, sample + '{', 'warning\n', sample.replace(sid, 'a'.repeat(32)),
    sample.replace('"seq":1', '"seq":2'), sample.replace('"unknown"', '"全屏测试"')]) {
    const x = started()
    assert.throws(() => x.receive(10, child, bytes(line)), /invalid-session/)
    assert.throws(() => x.tick(11))
  }
  assert.throws(() => started().receive(12, child, bytes('secret'), 'stderr'), /invalid-session/)
  assert.throws(() => started().disconnected())
  const x = started()
  assert.equal(x.receive(2, {}, bytes(sample)), undefined)
  assert.equal(x.receive(3, child, bytes(sample))?.interrupted, false)
  assert.throws(() => x.receive(4, child, bytes(sample)))
})

test('T2: missed poll slot, slow bytes, delayed ready and clock rollback', () => {
  const x = started()
  assert.equal(x.tick(249), false)
  assert.equal(x.tick(250), true)
  assert.equal(x.receive(260, child, bytes(sample))?.interrupted, true)
  assert.equal(x.poll(270).seq, 2)
  const slow = started()
  slow.receive(999, child, bytes('{'))
  assert.throws(() => slow.tick(1000))
  assert.throws(() => new Exchange(sid, child).receive(5000, child, bytes(ready)))
  const missed = started()
  missed.receive(1, child, bytes(sample))
  assert.equal(missed.poll(500).interrupted, true)
  assert.throws(() => missed.tick(499))
  const pending = started()
  assert.throws(() => pending.poll(250))
})

test('T2 + W3: a skipped slot cannot turn two old votes into permission', () => {
  const x = new Exchange(sid, child)
  const model = new SafetyModel(sid)
  x.receive(0, child, bytes(ready))
  const counts = []
  for (const at of [0, 250, 500, 1000, 1250, 1500, 1750]) {
    const { seq } = x.poll(at)
    const line = JSON.stringify({ v: 3, type: 'sample', sid, seq, layout: 1, changed: seq === 1,
      complete: seq !== 1, cross: false, unclassified: false, screens: '1,0,0,800,600,0,' + (seq === 1 ? 2 : 0),
      global: seq === 1 ? 'unknown' : 'safe', reason: seq === 1 ? 2 : 0 }) + '\n'
    const reply = x.receive(at + 1, child, bytes(line))
    assert.ok(reply)
    const result = model.accept({ ...reply, localGeneration: 1, scopeProven: true,
      expected: [{ x: 0, y: 0, w: 800, h: 600 }] }, { wantsDisplay: true, manualHidden: false,
      paused: false, fault: false, jobVerified: true, fresh: true })
    assert.equal(result.permitted, at === 1750)
    counts.push(result.count)
  }
  assert.deepEqual(counts, [0, 1, 2, 0, 1, 2, 3])
})

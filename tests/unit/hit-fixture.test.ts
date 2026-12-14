import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { alternate, cell, HitModel, hysteresis, maskFor, target } from './hit-fixture.js'

const pose = { origin: { x: 0, y: 0 }, anchor: { x: 64, y: 64 }, scale: { x: 1, y: 1 }, degrees: 0, generation: 1 }

test('F0/W2: byte-exact inputs and all 8192 centers independently classified', () => {
  for (const [name, digest] of [['target', target], ['alt', alternate]] as const) {
    const data = readFileSync('tests/windows/' + name + '.svg')
    assert.equal(createHash('sha256').update(data).digest('hex').toUpperCase(), digest)
    const mask = maskFor(digest)
    for (let i = 0; i < 4096; i++) {
      const x = (i % 64) + 0.5
      const y = Math.floor(i / 64) + 0.5
      const hole = x >= (name === 'alt' ? 20 : 26) && x < 38 && y >= 26 && y < 38
      const inside = x >= 4 && x < 60 && y >= 2 && y < 60 && !hole
      assert.equal(mask[i], inside ? (y < 4 ? 128 : 255) : 0)
      assert.equal(cell({ x: x * 2, y: y * 2 }, pose), i)
    }
  }
  assert.throws(() => maskFor('unknown'))
})

test('W2: inverse mapping over left monitor, rotations and anisotropic scales', () => {
  for (const degrees of [-30, 0, 30]) for (const sx of [0.75, 1, 1.25]) for (const sy of [0.75, 1, 1.25]) {
    const theta = degrees * Math.PI / 180
    const view = { ...pose, degrees, origin: { x: -1920, y: -80 }, anchor: { x: 160, y: 208 }, scale: { x: sx, y: sy } }
    for (const x of [1, 9, 51, 65, 127]) for (const y of [1, 5, 9, 65, 127]) {
      const u = (x - 64) * sx
      const v = (y - 64) * sy
      const screen = { x: -1760 + u * Math.cos(theta) - v * Math.sin(theta),
        y: 128 + u * Math.sin(theta) + v * Math.cos(theta) }
      assert.equal(cell(screen, view), Math.floor(y / 2) * 64 + Math.floor(x / 2))
    }
  }
})

test('W2: edges, stale layout, new target and hysteresis reset', () => {
  for (const [x, index] of [[-0.001, -1], [0, 0], [2, 1], [127.999, 63], [128, -1], [NaN, -1]]) {
    assert.equal(cell({ x, y: 0 }, pose), index)
    assert.equal(cell({ x: 0, y: x }, pose), index < 0 ? -1 : index * 64)
  }
  let previous = false
  assert.deepEqual([0,159,160,159,97,96,97].map(n => previous = hysteresis(n, previous)),
    [false,false,true,true,true,false,false])
  const solid = { x: 8, y: 8 }
  const strip = { x: 8, y: 4 }
  const hit = new HitModel(target, 1)
  assert.equal(hit.sample(solid, 1, pose), true)
  assert.equal(hit.sample(strip, 1, pose), true)
  for (const point of [{x:64,y:64}, {x:-10,y:20}, {x:1,y:1}]) {
    assert.equal(hit.sample(solid, 1, pose), true)
    assert.equal(hit.sample(point, 1, pose), false)
    assert.equal(hit.sample(strip, 1, pose), false)
  }
  assert.equal(hit.sample(solid, 1, pose), true)
  assert.equal(hit.sample(solid, 2, pose), false)
  assert.equal(hit.sample(strip, 1, pose), false)
  assert.equal(hit.sample(solid, 1, { ...pose, scale: { x: 0, y: 1 } }), false)
  assert.equal(hit.sample({x:44,y:64}, 1, pose), true)
  const next = new HitModel(alternate, 2)
  const changed = { ...pose, generation: 2 }
  assert.equal(next.sample(strip, 2, changed), false)
  assert.equal(next.sample({x:44,y:64}, 2, changed), false)
})

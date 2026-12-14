import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { cleanup, reconcile, type Checkpoint, type Reading } from './job-fixture.js'

const baseline: Reading = { at: 0, total: 0, evidence: [] }
const created = {
  kind: 'created', record: 'root', pid: 37, createdAt: '133712345678900000',
  handleMatched: true, inThisJob: true, independentlyListed: true
} as const
const live: Reading = { at: 100, total: 1, evidence: [created] }
const stopped: Reading = { at: 200, total: 1, evidence: [] }

test('J2e-1: lifetime count survives exit, PID reuse requires a different creation time', () => {
  assert.equal(reconcile([baseline, live, stopped]).explained, true)
  const reused = { ...created, record: 'second', createdAt: '133712345678900001' }
  assert.equal(reconcile([baseline, live, stopped, { at: 400, total: 2, evidence: [reused] }]).explained, true)
  for (const duplicate of [created, { ...created, record: 'renamed' }]) {
    assert.equal(reconcile([baseline, live, { at: 200, total: 2, evidence: [duplicate] }]).explained, false)
  }
})

test('J2e-2: distinguish evidenced limit failures from uncounted attempts', () => {
  for (const contribution of ['limit-counted', 'not-counted'] as const) {
    const attempt = { kind: 'attempt', record: 'a', contribution, failureCode: 5, corroborated: true } as const
    const row = { at: 50, total: contribution === 'limit-counted' ? 1 : 0, evidence: [attempt] }
    const result = reconcile([baseline, row])
    assert.equal(result.explained, true)
    assert.equal(result.failedAttempt, true)
    assert.equal(reconcile([baseline, { ...row, total: 1 - row.total }]).explained, false)
    assert.equal(reconcile([baseline, { ...row, evidence: [{ ...attempt, corroborated: false }] }]).explained, false)
    assert.equal(reconcile([baseline, { ...row, evidence: [{ ...attempt, record: ' a ' }] }]).explained, false)
  }
})

test('J2e-3: no port messages required, independent membership proof required', () => {
  assert.equal(reconcile([baseline, live]).explained, true)
  for (const field of ['handleMatched', 'inThisJob', 'independentlyListed'] as const) {
    const missing = { ...created, [field]: false }
    assert.equal(reconcile([baseline, { ...live, evidence: [missing] }]).explained, false)
  }
})

test('J2e-4: later empty snapshots cannot repair missing evidence', () => {
  const gap = { ...live, evidence: [] }
  const end = { ...stopped, at: 300 }
  assert.equal(reconcile([baseline, gap, stopped, end]).reason, 'unexplained-delta')
  assert.equal(reconcile([baseline, live, { ...stopped, total: 0 }]).explained, false)
  assert.equal(reconcile([live, stopped]).explained, false)
  assert.equal(reconcile([baseline, { ...live, at: 501 }]).explained, false)
  assert.equal(reconcile([baseline, { ...live, total: 2 }]).explained, false)
})
test('J2e: reject lossy FILETIME, malformed rows and evidence without coercion', () => {
  for (const item of [null, { ...created, record: 3 }, { ...created, createdAt: Number(created.createdAt) },
    { ...created, createdAt: ['17'] }, { ...created, createdAt: '18446744073709551616' }]) {
    assert.equal(reconcile([baseline, { ...live, evidence: [item] } as unknown as Reading]).explained, false)
  }
  for (const item of [null, {}, { ...live, evidence: null }]) {
    assert.equal(reconcile([baseline, item as unknown as Reading]).explained, false)
  }
})
const empty: Checkpoint = { ...stopped, controlAlive: true, jobHeld: true, active: 0, assigned: 0,
  listed: 0, query: 'ok', settled: ['root'] }
const end = { ...empty, at: 300 }

test('J2a/b: two complete queries after release, with a single stop deadline', () => {
  const before = [baseline, live]
  assert.equal(cleanup(before, [empty, end]), true)
  for (const edit of [{ settled: [] }, { active: 1 }, { assigned: 1 }, { query: 'more-data' as const }]) {
    assert.equal(cleanup(before, [{ ...empty, ...edit }, end]), false)
    assert.equal(cleanup(before, [{ ...empty, ...edit }, end, { ...end, at: 400 }]), true)
  }
  assert.equal(cleanup(before, [empty, { ...end, at: 299 }]), false)
  assert.equal(cleanup(before, [{ ...empty, active: 2 }, end, { ...end, at: 400 }]), false)
  const waiting = Array.from({length: 10}, (_, i) => ({ ...empty, at: 200 + i * 500, active: 1 }))
  const final = { ...empty, at: 5100 }
  assert.equal(cleanup(before, [...waiting, final, { ...end, at: 5200 }]), true)
  assert.equal(cleanup(before, [...waiting, final, { ...end, at: 5201 }]), false)
})

test('J2c/e: no release on missing control, failed query, unexplained change or late arrival', () => {
  const before = [baseline, live]
  for (const edit of [{ controlAlive: false }, { jobHeld: false }, { query: 'failed' as const },
    { settled: ['unknown'] }, { total: 2 }, { listed: 1 }]) {
    assert.equal(cleanup(before, [empty, { ...end, ...edit }]), false)
  }
  const late = { ...end, total: 2, evidence: [{ ...created, record: 'late', pid: 38 }], settled: ['root','late'] }
  assert.equal(cleanup(before, [empty, late]), false)
  assert.equal(cleanup(before, [empty, late, { ...late, at: 400, evidence: [] }]), true)
  const attempt = { kind: 'attempt', record: 'a', contribution: 'not-counted', failureCode: 5, corroborated: true } as const
  assert.equal(cleanup(before, [{...empty, evidence: [attempt]}, end]), false)
})

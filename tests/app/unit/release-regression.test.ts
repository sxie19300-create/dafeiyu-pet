import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import { buildVolume, grid } from '../../../src/renderer/character/whale-mesh.js'
import { selectPose } from '../../../src/renderer/character/whale-motion.js'
import { parseArgs } from '../../../electron/main/app-args.js'
import { SafetyGate } from '../../../electron/main/safety/safety-gate.js'
import { LocalMemoryAdapter } from '../../../electron/main/services/adapters/memory-adapter.js'
import { SimulationClock } from '../../../electron/main/services/clock/simulation-clock.js'
import { DEFAULT_PERSISTED_CONFIG, validateConfig } from '../../../electron/main/services/storage/storage-schema.js'
import { StorageService } from '../../../electron/main/services/storage/storage-service.js'

it('发布包直接启动使用 B 策略，拒绝关闭沙箱及非法参数', () => {
  assert.equal(parseArgs(['electron.exe'], true).strategy, 'B')
  assert.throws(() => parseArgs(['electron.exe', '--no-sandbox', '--allow-unsandboxed'], true))
  assert.throws(() => parseArgs(['electron.exe', 'bad'], true))
  assert.throws(() => parseArgs(['electron.exe']))
})

it('手动暂停跨系统挂起和紧急隐藏保持，恢复不补时间', () => {
  const gate = new SafetyGate()
  const clock = new SimulationClock()
  clock.advanceTo(0)
  clock.advanceTo(1000)
  const before = clock.stepIndex
  gate.pause(1000)
  clock.pause('manual')
  gate.hideManually(1100)
  clock.pause('system')
  clock.resume('system')
  assert.equal(gate.manualOverride, 'paused')
  assert.equal(clock.paused, true)
  assert.deepEqual(clock.advanceTo(1000000), [])
  gate.resume(1000001)
  clock.resume('manual')
  assert.deepEqual(clock.advanceTo(1000002), [])
  assert.equal(clock.stepIndex, before)
  assert.ok(clock.advanceTo(1001002).length > 0)
  clock.pause('system')
  clock.pause()
  clock.resume()
  assert.equal(clock.paused, true)
})

it('写入受阻时全部记忆操作回滚，删除清理旧明文备份并阻断回放', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'dfy-memory-'))
  try {
    const open = () => new LocalMemoryAdapter({ baseDir, enabled: true, allowRemember: true })
    const m = open()
    const add = (content: string) => m.remember({ content, category: 'habit', approvedByUser: true })
    const first = await add('sample-one')
    assert.ok(first.entry)
    const id = first.entry.id
    const before = await m.listAll()
    const path = m.filePath
    writeFileSync(path + '.bak', readFileSync(path))
    assert.equal(open().hasLegacyBackup, false)
    assert.equal(existsSync(path + '.bak'), false)
    mkdirSync(path + '.tmp')
    assert.equal((await add('sample-two')).reason, 'persist-failed')
    assert.equal((await m.update(id, 'sample-three')).reason, 'persist-failed')
    assert.equal(await m.forget(id), false)
    assert.equal(await m.resetAll(), false)
    assert.deepEqual(await m.listAll(), before)
    assert.deepEqual(await open().listAll(), before)
    assert.equal((await m.exportAll()).tombstoneVersion, 0)
    rmSync(path + '.tmp', { recursive: true })
    assert.equal((await m.update(id, 'updated')).ok, true)
    writeFileSync(path + '.bak', readFileSync(path))
    assert.equal(await m.forget(id), true)
    assert.equal(existsSync(path + '.bak'), false)
    assert.equal(readFileSync(path, 'utf8').includes('updated'), false)
    assert.equal((await add('updated')).reason, 'blocked-by-tombstone')
    assert.equal((await add('sample-two')).ok, true)
    assert.equal(await m.resetAll(), true)
    assert.deepEqual(await open().listAll(), [])
    assert.equal(existsSync(path + '.bak'), false)
  } finally { rmSync(baseDir, { recursive: true, force: true }) }
})

it('旧配置不可取消强制全屏隐藏，保存失败保留上次有效配置', () => {
  const root = mkdtempSync(join(tmpdir(), 'dfy-config-'))
  try {
    const storage = new StorageService(root)
    const initial = validateConfig({ ...DEFAULT_PERSISTED_CONFIG, hideOnFullscreen: false })
    assert.equal(initial.hideOnFullscreen, true)
    assert.ok(storage.saveConfig(initial).ok)
    mkdirSync(storage.configPath + '.tmp')
    assert.equal(storage.saveConfig({ ...initial, autoLaunch: !initial.autoLaunch }).ok, false)
    assert.deepEqual(storage.loadConfig().data, initial)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('whale shells have depth, bounded UVs [0,1] and valid triangle indices', () => {
  const mask = new Uint8Array(grid * grid).fill(255)
  const { vertices, indices } = buildVolume(mask, mask, mask)
  assert.ok(vertices.length > 0 && vertices.every(Number.isFinite))
  assert.ok(indices.length > 0 && indices.length % 3 === 0)
  assert.ok(indices.every(i => i < vertices.length / 6))
  assert.ok(vertices.some((v,i) => i % 12 === 2 && v > vertices[i + 6]!))
  // 严格校验所有顶点 UV 坐标落在 [0, 1]，防止边缘 UV 越界拉丝回归（cff283f / 052c057）。
  for (let i = 0; i < vertices.length; i += 6) {
    const u = vertices[i + 3]!
    const v = vertices[i + 4]!
    assert.ok(u >= 0 && u <= 1 && v >= 0 && v <= 1, `UV out of bounds: (${u}, ${v})`)
  }
})

it('all ten actions use front or profile frames, including four walk frames', () => {
  const walk = new Set<number>()
  for (const action of ['idle','walk','look','talk','sleep','play','poke','jump','stretch','dragged'] as const) {
    for (let t = 0; t < 9000; t += 50) {
      const pose = selectPose(action,t,'neutral',0)
      assert.ok(Number.isInteger(pose) && pose >= 0 && pose < 15)
      if (action === 'walk') walk.add(pose)
    }
  }
  assert.equal(walk.size,4)
})

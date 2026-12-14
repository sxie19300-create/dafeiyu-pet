// 阶段 B/C/D Main 契约：peek 回报载荷严格校验、表演配置默认/迁移、--performance-dev=fast 开发白名单。
// 这些是 Main 边界的纯函数契约；app-main 的导演接线由类型检查与真实桌面验收覆盖，不在此引入 Electron。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { parseArgs, rendererQuery } from '../../../electron/main/app-args.js'
import { isRendererInteraction } from '../../../electron/main/ipc/app-validators.js'
import {
  CURRENT_CONFIG_SCHEMA_VERSION,
  DEFAULT_PERSISTED_CONFIG,
  validateConfig,
} from '../../../electron/main/services/storage/storage-schema.js'

describe('peek 回报载荷（peek-arrived / peek-retreated）', () => {
  const kinds = ['peek-arrived', 'peek-retreated'] as const

  for (const kind of kinds) {
    it(`${kind}：接受 generation 与 1..2147483647 的安全整数 id`, () => {
      assert.equal(isRendererInteraction({ kind, generation: 0, id: 1 }), true)
      assert.equal(isRendererInteraction({ kind, generation: 7, id: 2_147_483_647 }), true)
    })

    it(`${kind}：拒绝 0、负数、小数、字符串、非有限与越界 id`, () => {
      const badIds: unknown[] = [
        0, -1, 1.5, '1', Number.NaN, Number.POSITIVE_INFINITY,
        2_147_483_648, Number.MAX_SAFE_INTEGER, null, undefined, true, 1n,
      ]
      for (const id of badIds) {
        assert.equal(isRendererInteraction({ kind, generation: 1, id }), false, `${kind} 应拒绝 id=${String(id)}`)
      }
    })

    it(`${kind}：generation 必须满足既有范围与整数约束`, () => {
      assert.equal(isRendererInteraction({ kind, generation: -1, id: 1 }), false)
      assert.equal(isRendererInteraction({ kind, generation: 1.5, id: 1 }), false)
      assert.equal(isRendererInteraction({ kind, generation: '1', id: 1 }), false)
      assert.equal(isRendererInteraction({ kind, generation: 2_147_483_648, id: 1 }), false)
    })

    it(`${kind}：拒绝缺失键、额外键、非普通对象与原型污染`, () => {
      assert.equal(isRendererInteraction({ kind, generation: 1 }), false)
      assert.equal(isRendererInteraction({ kind, id: 1 }), false)
      assert.equal(isRendererInteraction({ kind, generation: 1, id: 1, phase: 'hidden' }), false)
      assert.equal(isRendererInteraction({ kind, generation: 1, id: 1, extra: undefined }), false)
      assert.equal(isRendererInteraction(null), false)
      assert.equal(isRendererInteraction([]), false)
      assert.equal(isRendererInteraction(Object.create({ kind, generation: 1, id: 1 })), false)
    })
  }

  it('两类 peek 回报互不混用、也不改变既有无载荷事件的长度约束', () => {
    assert.equal(isRendererInteraction({ kind: 'press', generation: 1, id: 1 }), false)
    assert.equal(isRendererInteraction({ kind: 'peek-arrived', generation: 1, id: 1, severity: 'soft' }), false)
  })
})

describe('表演配置（proactivePerformanceEnabled / idleHideEnabled）', () => {
  const legacy = (): Record<string, unknown> => {
    const raw: Record<string, unknown> = { ...DEFAULT_PERSISTED_CONFIG }
    delete raw['proactivePerformanceEnabled']
    delete raw['idleHideEnabled']
    return raw
  }

  it('默认均为 true，且不改变配置 schemaVersion', () => {
    assert.equal(DEFAULT_PERSISTED_CONFIG.proactivePerformanceEnabled, true)
    assert.equal(DEFAULT_PERSISTED_CONFIG.idleHideEnabled, true)
    assert.equal(DEFAULT_PERSISTED_CONFIG.schemaVersion, 1)
    assert.equal(CURRENT_CONFIG_SCHEMA_VERSION, 1)
    assert.equal(Object.isFrozen(DEFAULT_PERSISTED_CONFIG), true)
  })

  it('旧配置缺失两项时按 true 迁移', () => {
    const migrated = validateConfig(legacy())
    assert.equal(migrated.proactivePerformanceEnabled, true)
    assert.equal(migrated.idleHideEnabled, true)
    assert.equal(migrated.schemaVersion, 1)
    const minimal = validateConfig({ schemaVersion: 1 })
    assert.equal(minimal.proactivePerformanceEnabled, true)
    assert.equal(minimal.idleHideEnabled, true)
  })

  it('显式 false 被保留，互不干扰', () => {
    const bothOff = validateConfig({ ...DEFAULT_PERSISTED_CONFIG, proactivePerformanceEnabled: false, idleHideEnabled: false })
    assert.equal(bothOff.proactivePerformanceEnabled, false)
    assert.equal(bothOff.idleHideEnabled, false)
    const onlyCuddleOff = validateConfig({ ...DEFAULT_PERSISTED_CONFIG, proactivePerformanceEnabled: false })
    assert.equal(onlyCuddleOff.proactivePerformanceEnabled, false)
    assert.equal(onlyCuddleOff.idleHideEnabled, true)
    const onlyPeekOff = validateConfig({ ...DEFAULT_PERSISTED_CONFIG, idleHideEnabled: false })
    assert.equal(onlyPeekOff.proactivePerformanceEnabled, true)
    assert.equal(onlyPeekOff.idleHideEnabled, false)
  })

  it('非法类型回退 true，不信任磁盘上的任意值', () => {
    for (const bad of ['false', 0, 1, null, {}, [], 'true']) {
      const cfg = validateConfig({ ...DEFAULT_PERSISTED_CONFIG, proactivePerformanceEnabled: bad, idleHideEnabled: bad })
      assert.equal(cfg.proactivePerformanceEnabled, true, `proactive 应回退 true（${String(bad)}）`)
      assert.equal(cfg.idleHideEnabled, true, `idleHide 应回退 true（${String(bad)}）`)
    }
  })
})

describe('开发表演参数 --performance-dev=fast', () => {
  const base = ['electron.exe', 'app-main.js']

  it('非打包接受 fast，默认与其它取值不启用', () => {
    assert.equal(parseArgs([...base, '--strategy=A']).performanceDev, null)
    assert.equal(parseArgs([...base, '--strategy=A', '--performance-dev=fast']).performanceDev, 'fast')
    assert.equal(parseArgs([...base, '--strategy=A', '--probe', '--performance-dev=fast']).performanceDev, 'fast')
  })

  it('只接受精确的 fast，其余取值与缺值一律拒绝', () => {
    for (const token of [
      '--performance-dev', '--performance-dev=', '--performance-dev=slow', '--performance-dev=FAST',
      '--performance-dev=fast=1', '--performance-dev=1', '--performance-dev= true', '--performance-dev=fast ',
    ]) {
      assert.throws(() => parseArgs([...base, '--strategy=A', token]), /arg-performance-dev/, token)
    }
    assert.throws(
      () => parseArgs([...base, '--strategy=A', '--performance-dev=fast', '--performance-dev=fast']),
      /arg-duplicate/,
    )
  })

  it('打包版本出现该参数一律 arg-dev-only（即使取值非法或缺值）', () => {
    // 打包形态：argv[0] 是 exe，入口固定为内部 app-main.js，不再出现入口脚本 token。
    const packagedBase = ['dafeiyu-pet.exe']
    for (const token of ['--performance-dev=fast', '--performance-dev=slow', '--performance-dev']) {
      assert.throws(() => parseArgs([...packagedBase, '--strategy=B', token], true), /arg-dev-only/, token)
    }
    assert.throws(() => parseArgs([...packagedBase, '--probe', '--performance-dev=fast'], true), /arg-dev-only/)
    // 打包版本不带该参数仍可正常解析。
    assert.equal(parseArgs([...packagedBase], true).performanceDev, null)
  })

  it('不通过 rendererQuery 下发给 Renderer', () => {
    const dev = parseArgs([...base, '--strategy=A', '--performance-dev=fast'])
    assert.equal(rendererQuery(dev), '')
    const probeDev = parseArgs([...base, '--strategy=A', '--probe', '--performance-dev=fast'])
    assert.equal(rendererQuery(probeDev), '?probe=1')
    assert.equal(rendererQuery(probeDev).includes('performance'), false)
  })
})

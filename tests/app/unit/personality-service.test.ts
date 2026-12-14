// PersonalityService 与核心人格防篡改单元测试（SPEC 11.2 / v1_1.md Phase 4）。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  PersonalityImmutableError,
  PersonalityService,
  type IPersonalityEvolution,
} from '../../../electron/main/services/personality/personality-service.js'
import {
  DEFAULT_PERSONALITY,
  StateManager,
  StateValidationError,
} from '../../../electron/main/state/state-manager.js'

describe('PersonalityService 核心人格防篡改与 V1 演化边界', () => {
  it('默认 profile 深冻结；LLM 或自动逻辑试图修改 coreIdentity 或 traits 均被拒绝', () => {
    const service = new PersonalityService(DEFAULT_PERSONALITY)
    assert.equal(Object.isFrozen(service.profile), true)
    assert.equal(Object.isFrozen(service.coreIdentity), true)
    assert.equal(Object.isFrozen(service.traits), true)

    assert.throws(
      () => service.assertCoreIdentityImmutable({ ...DEFAULT_PERSONALITY.coreIdentity, name: '黑客鱼' }),
      PersonalityImmutableError,
    )
    assert.throws(
      () => service.guardExternalUpdate(DEFAULT_PERSONALITY, 'llm'),
      PersonalityImmutableError,
    )
    assert.throws(
      () => service.guardExternalUpdate(DEFAULT_PERSONALITY, 'auto'),
      PersonalityImmutableError,
    )
  })

  it('StateManager 运行时 apply 也拒绝篡改 coreIdentity（双层防线）', () => {
    const manager = new StateManager()
    assert.throws(
      () =>
        manager.apply(
          {
            personality: {
              ...DEFAULT_PERSONALITY,
              coreIdentity: { ...DEFAULT_PERSONALITY.coreIdentity, identity: '被改写了' },
            },
          },
          'llm-hijack',
        ),
      (error: unknown) =>
        error instanceof StateValidationError && /coreIdentity/.test(error.message),
    )
    assert.deepEqual(manager.state.personality.coreIdentity, DEFAULT_PERSONALITY.coreIdentity)
  })
})

describe('PersonalityService 演化预留接口', () => {
  it('V1 默认 autoEvolve=false：记录信号后评估演化严格 no-op，不改核心人格也不改特质', () => {
    const service = new PersonalityService(DEFAULT_PERSONALITY)
    for (let i = 0; i < 200; i += 1) {
      assert.equal(
        service.recordSignal({ kind: 'positive-interaction', weight: 0.8, simTimeMs: i * 1_000 }),
        true,
      )
    }
    // 队列有界，防止长跑内存无限增长。
    assert.ok(service.bufferedSignalCount <= 128)
    const result = service.evaluateEvolution()
    assert.equal(result.changed, false)
    assert.equal(result.reason, 'v1-evolution-disabled')
    assert.deepEqual(service.profile, DEFAULT_PERSONALITY)
  })

  it('未来 V2 注入自定义演化策略时：单次增量被夹在 maxTraitDelta 内，且永不改动 coreIdentity', () => {
    const aggressiveStrategy: IPersonalityEvolution = {
      id: 'test-aggressive',
      propose: () => ({ affection: 0.9, independence: -0.9 }),
    }
    const service = new PersonalityService(DEFAULT_PERSONALITY, {
      autoEvolve: true,
      strategy: aggressiveStrategy,
      maxTraitDeltaPerEval: 0.02,
    })
    service.recordSignal({ kind: 'chat', weight: 1, simTimeMs: 1_000 })
    const result = service.evaluateEvolution()
    assert.equal(result.changed, true)
    assert.equal(result.reason, 'evolved')
    assert.equal(result.delta.affection, 0.02)
    assert.equal(result.delta.independence, -0.02)
    assert.deepEqual(service.coreIdentity, DEFAULT_PERSONALITY.coreIdentity)
  })
})

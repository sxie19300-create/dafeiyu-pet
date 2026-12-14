// Phase 9 长时稳定性（24 虚拟小时）、休眠唤醒与脱敏诊断导出测试。

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { BehaviorEngine } from '../../../electron/main/services/behavior/behavior-engine.js'
import { deriveBehaviorInputs } from '../../../electron/main/services/behavior/behavior-inputs.js'
import { SimulationClock } from '../../../electron/main/services/clock/simulation-clock.js'
import {
  buildDiagnosticsBundle,
  exportDiagnosticsToFile,
  redactDiagnosticsText,
} from '../../../electron/main/services/diagnostics/diagnostics-exporter.js'
import { EmotionEngine } from '../../../electron/main/services/emotion/emotion-engine.js'
import { LifeEngine } from '../../../electron/main/services/life/life-engine.js'
import { createRng } from '../../../electron/main/services/life/rng.js'
import { RelationshipEngine } from '../../../electron/main/services/relationship/relationship-engine.js'
import { DEFAULT_PERSISTED_CONFIG } from '../../../electron/main/services/storage/storage-schema.js'
import { DEFAULT_CORE_STATE, StateManager } from '../../../electron/main/state/state-manager.js'

describe('Phase 9 脱敏崩溃诊断导出', () => {
  it('彻底剥离开发机路径、用户名、API Key、密码、邮箱与手机号，原子写入 JSON', () => {
    // 假密钥在运行时拼接，避免整段字面量触发密钥扫描器误报。
    const fakeKey = 'sk' + '-' + '1234567890abcdef123456'
    const raw =
      'err at X:\\Demo\\dafeiyu-pet\\app.js user=C:\\Users\\SampleUser\\secret ' +
      'key=' + fakeKey + ' password=MyPass123 mail=user@example.org tel=13812345678'
    const redacted = redactDiagnosticsText(raw)
    assert.equal(redacted.includes('SampleUser'), false)
    assert.equal(redacted.includes('dafeiyu-pet'), false)
    assert.equal(redacted.includes('sk-1234'), false)
    assert.equal(redacted.includes('MyPass123'), false)
    assert.equal(redacted.includes('user@example.org'), false)
    assert.equal(redacted.includes('13812345678'), false)

    const dir = mkdtempSync(join(tmpdir(), 'dafeiyu-diag-test-'))
    try {
      const logPath = join(dir, 'app.log')
      writeFileSync(logPath, `${raw}\n`, 'utf8')
      const bundle = buildDiagnosticsBundle({
        appVersion: '0.1.0',
        platform: 'win32',
        arch: 'x64',
        runtimeVersions: { node: process.versions.node },
        config: DEFAULT_PERSISTED_CONFIG,
        safety: {
          phase: 'shown',
          verdict: 'safe',
          reason: 0,
          safeStreak: 3,
          requiredStreak: 3,
          layout: 'single',
          screenCount: 1,
          observerConnected: true,
          quns: 5,
          lastSampleAt: 1000,
          lastHideAt: 0,
          hideCause: '',
        },
        lifeSummary: {
          behavior: 'wander',
          emotion: 'happy',
          emotionIntensity: 0.5,
          bond: 55,
          bondTier: 'friend',
          simTimeMs: 3600,
          stateVersion: 10,
        },
        metrics: null,
        logFilePath: logPath,
        nowMs: 1_700_000_000_000,
      })
      const res = exportDiagnosticsToFile(dir, bundle)
      assert.equal(res.ok, true)
      const text = readFileSync(res.filePath, 'utf8')
      assert.equal(text.includes('SampleUser'), false)
      assert.equal(text.includes('sk-1234'), false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('Phase 9 24 虚拟小时长时稳定性与休眠唤醒恢复', () => {
  it('连续 24 虚拟小时（86400 步）需求/情绪/关系/行为全程有界、内部队列无泄漏', () => {
    const life = new LifeEngine(undefined, createRng(99))
    const rel = new RelationshipEngine({ initialBond: 50 })
    const emo = new EmotionEngine()
    const behavior = new BehaviorEngine(undefined, createRng(100))
    const sm = new StateManager(DEFAULT_CORE_STATE, { now: () => 0 })

    const totalSteps = 24 * 3600
    let simTimeMs = 0
    for (let step = 0; step < totalSteps; step += 1) {
      simTimeMs += 1000
      const hour = (simTimeMs / 3_600_000) % 24
      const core = sm.state
      const l = life.step({ needs: core.needs, behavior: core.behavior, simTimeMs, deltaMs: 1000, hourOfDay: hour })
      const r = rel.step({ simTimeMs, deltaMs: 1000, traits: core.personality.traits })
      const e = emo.step({ needs: l.needs, bond: r.bond, traits: core.personality.traits, simTimeMs, deltaMs: 1000 })
      const d = behavior.update(
        deriveBehaviorInputs({
          simTimeMs,
          state: { ...core, needs: l.needs, emotion: e.emotion, bond: r.bond },
          emotionIntensity: e.intensity,
          interactionMode: 'none',
          hourOfDay: hour,
          userReturned: false,
        }),
      )
      sm.apply(
        { needs: l.needs, emotion: e.emotion, bond: r.bond, simulationTimeMs: simTimeMs, ...(d.changed ? { behavior: d.state } : {}) },
        d.changed ? d.reason : 'tick',
      )
    }

    const behSnap = behavior.toSnapshot()
    const emoSnap = emo.toSnapshot()
    assert.ok(behSnap.switchTimesMs.length <= 10, 'BehaviorEngine 限流数组应有界')
    assert.ok(emoSnap.recentPokeTimesMs.length <= 10, 'EmotionEngine 戳击数组应有界')
    assert.ok(sm.state.needs.energy >= 0 && sm.state.needs.energy <= 100)
    assert.ok(sm.state.bond >= 0 && sm.state.bond <= 100)
  })

  it('系统休眠 2 小时后唤醒：SimulationClock 暂停/恢复不突发补帧', () => {
    const clock = new SimulationClock({ tickIntervalMs: 1000, timeScale: 1, maxCatchUpSteps: 5 })
    clock.advanceTo(10_000)
    assert.equal(clock.advanceTo(11_000).length, 1)

    clock.pause()
    // 休眠 2 小时期间不推进。
    assert.equal(clock.advanceTo(11_000 + 7_200_000).length, 0)
    clock.resume()
    // 唤醒后先建立新基准，再从新时刻正常推进，不会一口气补 7200 步。
    assert.equal(clock.advanceTo(11_000 + 7_200_000).length, 0)
    assert.equal(clock.advanceTo(11_000 + 7_200_000 + 1_000).length, 1)
  })
})

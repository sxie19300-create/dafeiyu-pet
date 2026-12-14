// Stage 4 中文 Bi-gram 记忆召回、离线记忆消费、连续点击与照料互动、SSE 解析、电源感知与专注番茄钟测试。

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { LocalMemoryAdapter } from '../../../electron/main/services/adapters/memory-adapter.js'
import { buildOfflineFallbackIntent } from '../../../electron/main/services/adapters/pet-ai-adapter.js'
import { parseSseDelta } from '../../../electron/main/services/adapters/dsh-bridge.js'
import { InteractionEngine } from '../../../electron/main/services/interaction/interaction-engine.js'
import { WorldBlackboard } from '../../../electron/main/services/perception/world-blackboard.js'
import { PowerPerceptionProvider } from '../../../electron/main/services/perception/power-provider.js'
import { CompanionTimerService } from '../../../electron/main/services/companion/companion-timer.js'

describe('Stage 4 · 中文自然句 Bi-gram 记忆召回与离线回复消费记忆', () => {
  it('无空格中文自然句能高分命中已有长期记忆，且离线回复会轻度引用', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dafeiyu-s4-mem-'))
    try {
      const mem = new LocalMemoryAdapter({ baseDir: dir, enabled: true, allowRemember: true })
      await mem.remember({ category: 'preference', content: '用户喜欢喝热乌龙茶', approvedByUser: true })
      await mem.remember({ category: 'habit', content: '每天晚上十点听爵士乐', approvedByUser: true })
      const hits = await mem.recall('今天好想喝点乌龙茶呀', 3)
      assert.equal(hits.length >= 1, true)
      assert.ok(hits[0]?.content.includes('乌龙茶'))

      const reply = buildOfflineFallbackIntent({
        coreIdentity: { name: '大肥鱼', identity: '桌面伙伴', speakingStyle: '轻快' },
        needs: { energy: 80, curiosity: 50, boredom: 20, socialNeed: 30 },
        emotion: 'neutral',
        emotionIntensity: 0.2,
        behavior: 'idle',
        bondTier: 'friend',
        recentLifeEvents: [],
        authorizedMemories: [hits[0]!.content],
      }, '今天想喝茶')
      assert.ok(reply.text.includes('乌龙茶'))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('Stage 4 · 连续点击触发源、照料动作、SSE 解析、电源感知与番茄钟', () => {
  it('10 秒内连续戳击 4 次触发连击专属反应，照料动作产出有效气泡', () => {
    const engine = new InteractionEngine({ mode: 'normal' }, () => 0)
    for (let i = 0; i < 3; i += 1) engine.onPoke('body', 'neutral', 1000 + i * 500)
    const rapid = engine.onPoke('body', 'neutral', 2800)
    assert.ok(rapid && /连戳|好痒|连击/.test(rapid.text))
    const fed = engine.onCareAction('feed', 4000)
    assert.ok(fed && fed.text.length > 0)
  })

  it('parseSseDelta 正确提取 OpenAI 流式分片并忽略 [DONE]', () => {
    assert.equal(parseSseDelta('data: {"choices":[{"delta":{"content":"你好"}}]}'), '你好')
    assert.equal(parseSseDelta('data: [DONE]'), '')
  })

  it('PowerPerceptionProvider 发布 power.battery，CompanionTimerService 按时触发番茄钟与久坐提醒', () => {
    const board = new WorldBlackboard()
    let battery = false
    let changedTo: boolean | null = null
    const provider = new PowerPerceptionProvider(board, {
      sampler: () => battery,
      onChange: val => { changedTo = val },
      now: () => 10_000,
    })
    provider.sampleOnce()
    assert.equal(changedTo, false)
    battery = true
    provider.sampleOnce()
    assert.equal(changedTo, true)
    assert.equal(provider.isOnBattery, true)

    const timer = new CompanionTimerService({ sedentaryEnabled: true, sedentaryIntervalMin: 30 }, 0)
    assert.equal(timer.tick(20 * 60_000, true), null)
    const alert = timer.tick(31 * 60_000, true)
    assert.equal(alert?.kind, 'sedentary')
    timer.startPomodoro(40 * 60_000, 25)
    assert.equal(timer.pomodoroActive, true)
    assert.equal(timer.tick(65 * 60_000, true)?.kind, 'pomodoro-done')
  })
})

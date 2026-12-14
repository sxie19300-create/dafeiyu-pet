// StorageService 原子持久化、损坏恢复、迁移/回滚与幂等离线结算测试（SPEC 7.3 / 15 章）。

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  DEFAULT_PERSISTED_CONFIG,
  createDefaultPersistedState,
  rollbackStateToV1,
  validateAndMigrateState,
} from '../../../electron/main/services/storage/storage-schema.js'
import { StorageService } from '../../../electron/main/services/storage/storage-service.js'

function withTempDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'dafeiyu-storage-test-'))
  try {
    run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('StorageService 原子写入、备份恢复与 Schema 迁移/回滚', () => {
  it('原子保存后创建 .bak，主文件损坏时自动从 .bak 恢复不丢数据', () => {
    withTempDir(dir => {
      let now = 10_000
      const storage = new StorageService(dir, () => now)
      const first = { ...createDefaultPersistedState(now), bond: 62 }
      assert.equal(storage.saveState(first).ok, true)

      now = 20_000
      const second = { ...first, bond: 75, lastSavedAt: now }
      assert.equal(storage.saveState(second).ok, true)

      // 模拟主文件半写入/断电损坏，.bak 仍是上一份有效快照（bond=62）。
      writeFileSync(storage.statePath, '{broken json', 'utf8')
      const recovered = storage.loadState()
      assert.equal(recovered.ok, true)
      assert.equal(recovered.source, 'backup')
      assert.equal(recovered.data.bond, 62)
      assert.match(recovered.warning ?? '', /restored-backup/)
    })
  })

  it('v1 → v2 迁移与 v2 → v1 回滚幂等无损，config 校验完整', () => {
    const v2 = { ...createDefaultPersistedState(5_000), bond: 68, behavior: 'explore' as const }
    const v1 = rollbackStateToV1(v2)
    assert.equal(v1.schemaVersion, 1)
    assert.equal(v1.bond, 68)

    const migrated = validateAndMigrateState(v1)
    assert.equal(migrated.schemaVersion, 2)
    assert.equal(migrated.bond, 68)
    assert.equal(migrated.behavior, 'explore')

    withTempDir(dir => {
      const storage = new StorageService(dir, () => 5_000)
      const cfg = { ...DEFAULT_PERSISTED_CONFIG, activityMode: 'lively' as const }
      assert.equal(storage.saveConfig(cfg).ok, true)
      assert.equal(storage.loadConfig().data.activityMode, 'lively')
      assert.ok(readFileSync(storage.configPath, 'utf8').includes('"lively"'))
    })
  })
})

describe('StorageService 崩溃恢复与幂等有界离线结算', () => {
  it('离线 10 小时只按上限 2 小时恢复精力，且重复启动绝不二次结算（幂等）', () => {
    withTempDir(dir => {
      let now = 1_000_000
      const storage = new StorageService(dir, () => now)
      const initial = {
        ...createDefaultPersistedState(now),
        needs: { energy: 30, curiosity: 50, boredom: 25, socialNeed: 40 },
        lastSavedAt: now,
        lastShutdownAt: now,
        lastOfflineSettlementAt: null,
      }
      assert.equal(storage.saveState(initial).ok, true)

      // 经过 10 小时墙钟时间重启，默认上限 2 小时（sleepRates.energy = 20/h → +40 energy）。
      now += 10 * 3_600_000
      const firstBoot = storage.recoverAndSettleOffline()
      assert.equal(firstBoot.settled, true)
      assert.equal(firstBoot.offlineMs, 7_200_000)
      assert.equal(firstBoot.energyDelta, 40)
      assert.equal(firstBoot.state.needs.energy, 70)
      // 其余三项不增长、不伪造互动。
      assert.equal(firstBoot.state.needs.curiosity, 50)
      assert.equal(firstBoot.state.needs.boredom, 25)
      assert.equal(firstBoot.state.needs.socialNeed, 40)
      assert.equal(firstBoot.state.lastOfflineSettlementAt, now)

      // 立即重复重启（例如崩溃恢复），绝不重复结算！
      now += 5_000
      const secondBoot = storage.recoverAndSettleOffline()
      assert.equal(secondBoot.settled, false)
      assert.equal(secondBoot.energyDelta, 0)
      assert.equal(secondBoot.state.needs.energy, 70)
    })
  })

  it('异常退出（lastShutdownAt=null）以最后有效快照的 lastSavedAt 为离线基准', () => {
    withTempDir(dir => {
      let now = 2_000_000
      const storage = new StorageService(dir, () => now)
      const crashed = {
        ...createDefaultPersistedState(now),
        needs: { energy: 40, curiosity: 60, boredom: 20, socialNeed: 40 },
        lastSavedAt: now,
        lastShutdownAt: null,
      }
      assert.equal(storage.saveState(crashed).ok, true)

      now += 3_600_000
      const recovered = storage.recoverAndSettleOffline()
      assert.equal(recovered.settled, true)
      assert.equal(recovered.offlineMs, 3_600_000)
      assert.equal(recovered.state.needs.energy, 60)
    })
  })
})

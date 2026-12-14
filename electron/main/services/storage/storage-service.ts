// StorageService：Main Process 唯一本地持久化写入者（SPEC 7.3 / 15 章 / ADR-002）。
//
// 原子性与崩溃恢复保证：
//   1. 写入流程：先写 <file>.tmp → fsync 落盘 → 回读 JSON 校验 → 备份旧有效文件到 <file>.bak → rename 原子替换；
//   2. 写入失败绝不覆盖上一份有效快照，返回可诊断错误；
//   3. 读取时若主文件损坏自动回退 <file>.bak 并记录告警；若主备均损坏，将坏文件另存为 .corrupt 保留证据；
//   4. 离线有界结算把结算后的 needs 与 lastOfflineSettlementAt 在同一次原子提交中落盘，重复启动绝不二次结算。

import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { copyFile, mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { settleOffline } from '../life/life-engine.js'
import {
  DEFAULT_PERSISTED_CONFIG,
  createDefaultPersistedState,
  validateAndMigrateState,
  validateConfig,
  type PersistedConfigV1,
  type PersistedStateV2,
} from './storage-schema.js'

export type LoadSource = 'primary' | 'backup' | 'default' | 'corrupt-fallback'

export type LoadResult<T> = Readonly<{
  ok: boolean
  source: LoadSource
  data: T
  warning: string | null
}>

export type SaveResult = Readonly<{
  ok: boolean
  error: string | null
}>

export type OfflineRecoveryResult = Readonly<{
  state: PersistedStateV2
  source: LoadSource
  settled: boolean
  offlineMs: number
  energyDelta: number
  warning: string | null
}>

/** 原子写 JSON：临时文件 + fsync + 回读校验 + .bak 备份 + 原子 rename。 */
export function writeAtomicJson(
  filePath: string,
  payload: unknown,
  validate: (parsed: unknown) => unknown,
  backup: 'keep' | 'discard' = 'keep',
  compact = false,
): SaveResult {
  const dir = dirname(filePath)
  const tmpPath = `${filePath}.tmp`
  const bakPath = `${filePath}.bak`
  try {
    mkdirSync(dir, { recursive: true })
    const serialized = compact ? `${JSON.stringify(payload)}\n` : `${JSON.stringify(payload, null, 2)}\n`
    const fd = openSync(tmpPath, 'w')
    try {
      writeSync(fd, serialized, 0, 'utf8')
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    // 回读并验证结构，避免半写入或序列化异常覆盖有效文件。
    const verifyText = readFileSync(tmpPath, 'utf8')
    validate(JSON.parse(verifyText))
    if (backup === 'discard') {
      // 记忆删除后不能残留明文历史副本。清理失败则不提交。
      if (existsSync(bakPath)) unlinkSync(bakPath)
    } else if (existsSync(filePath)) {
      try {
        validate(JSON.parse(readFileSync(filePath, 'utf8')))
        copyFileSync(filePath, bakPath)
      } catch {
        // 原主文件已损坏时不覆盖有效 .bak。
      }
    }
    renameSync(tmpPath, filePath)
    return Object.freeze({ ok: true, error: null })
  } catch (error) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath)
    } catch {
      // 忽略清理失败。
    }
    return Object.freeze({
      ok: false,
      error: error instanceof Error ? error.message : 'atomic-write-failed',
    })
  }
}

/** 异步原子写 JSON（热路径专用，避免同步 fsync 阻塞主线程事件循环）。 */
export async function writeAtomicJsonAsync(
  filePath: string,
  payload: unknown,
  validate: (parsed: unknown) => unknown,
  backup: 'keep' | 'discard' = 'keep',
  compact = true,
): Promise<SaveResult> {
  const dir = dirname(filePath)
  const tmpPath = `${filePath}.tmp`
  const bakPath = `${filePath}.bak`
  try {
    await mkdir(dir, { recursive: true })
    const serialized = compact ? `${JSON.stringify(payload)}\n` : `${JSON.stringify(payload, null, 2)}\n`
    const fh = await open(tmpPath, 'w')
    try {
      await fh.writeFile(serialized, 'utf8')
      await fh.sync()
    } finally {
      await fh.close()
    }
    const verifyText = await readFile(tmpPath, 'utf8')
    validate(JSON.parse(verifyText))
    if (backup === 'discard') {
      if (existsSync(bakPath)) await unlink(bakPath)
    } else if (existsSync(filePath)) {
      try {
        validate(JSON.parse(await readFile(filePath, 'utf8')))
        await copyFile(filePath, bakPath)
      } catch { /* 原文件损坏时不覆盖有效 .bak */ }
    }
    await rename(tmpPath, filePath)
    return Object.freeze({ ok: true, error: null })
  } catch (error) {
    try { if (existsSync(tmpPath)) await unlink(tmpPath) } catch { /* ignore */ }
    return Object.freeze({
      ok: false,
      error: error instanceof Error ? error.message : 'atomic-write-failed',
    })
  }
}

function loadWithBackup<T>(
  filePath: string,
  validate: (parsed: unknown) => T,
  fallback: () => T,
  nowMs: number,
): LoadResult<T> {
  const bakPath = `${filePath}.bak`
  if (!existsSync(filePath) && !existsSync(bakPath)) {
    return Object.freeze({ ok: true, source: 'default', data: fallback(), warning: null })
  }
  if (existsSync(filePath)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'))
      return Object.freeze({ ok: true, source: 'primary', data: validate(parsed), warning: null })
    } catch (primaryError) {
      // 主文件损坏：尝试从上一份有效 .bak 恢复。
      if (existsSync(bakPath)) {
        try {
          const parsedBak: unknown = JSON.parse(readFileSync(bakPath, 'utf8'))
          const recovered = validate(parsedBak)
          return Object.freeze({
            ok: true,
            source: 'backup',
            data: recovered,
            warning: `primary-corrupt-restored-backup:${primaryError instanceof Error ? primaryError.message : 'parse'}`,
          })
        } catch {
          // 备文件也损坏，走下方隔离兜底。
        }
      }
      try {
        renameSync(filePath, `${filePath}.corrupt-${String(Math.floor(nowMs))}`)
      } catch {
        // 无法重命名也不阻断启动。
      }
      return Object.freeze({
        ok: false,
        source: 'corrupt-fallback',
        data: fallback(),
        warning: `corrupt-isolated:${primaryError instanceof Error ? primaryError.message : 'parse'}`,
      })
    }
  }
  try {
    const parsedBak: unknown = JSON.parse(readFileSync(bakPath, 'utf8'))
    return Object.freeze({
      ok: true,
      source: 'backup',
      data: validate(parsedBak),
      warning: 'primary-missing-restored-backup',
    })
  } catch (bakError) {
    return Object.freeze({
      ok: false,
      source: 'corrupt-fallback',
      data: fallback(),
      warning: `backup-corrupt:${bakError instanceof Error ? bakError.message : 'parse'}`,
    })
  }
}

export class StorageService {
  readonly statePath: string
  readonly configPath: string
  private readonly now: () => number
  private writeQueue: Promise<SaveResult> = Promise.resolve(Object.freeze({ ok: true, error: null }))

  constructor(baseDir: string, now: () => number = Date.now) {
    this.statePath = join(baseDir, 'state.json')
    this.configPath = join(baseDir, 'config.json')
    this.now = now
  }

  loadConfig(): LoadResult<PersistedConfigV1> {
    return loadWithBackup(
      this.configPath,
      validateConfig,
      () => DEFAULT_PERSISTED_CONFIG,
      this.now(),
    )
  }

  saveConfig(config: PersistedConfigV1): SaveResult {
    try {
      const validated = validateConfig(config)
      return writeAtomicJson(this.configPath, validated, validateConfig)
    } catch (error) {
      return Object.freeze({
        ok: false,
        error: error instanceof Error ? error.message : 'config-invalid',
      })
    }
  }

  loadState(): LoadResult<PersistedStateV2> {
    return loadWithBackup(
      this.statePath,
      validateAndMigrateState,
      () => createDefaultPersistedState(this.now()),
      this.now(),
    )
  }

  saveState(state: PersistedStateV2): SaveResult {
    try {
      const validated = validateAndMigrateState(state)
      return writeAtomicJson(this.statePath, validated, validateAndMigrateState, 'keep', true)
    } catch (error) {
      return Object.freeze({
        ok: false,
        error: error instanceof Error ? error.message : 'state-invalid',
      })
    }
  }

  /** 异步串行原子写盘：供运行期定时与行为切换防抖落盘使用，零主线程同步阻塞。 */
  saveStateAsync(state: PersistedStateV2): Promise<SaveResult> {
    let validated: PersistedStateV2
    try {
      validated = validateAndMigrateState(state)
    } catch (error) {
      return Promise.resolve(
        Object.freeze({ ok: false, error: error instanceof Error ? error.message : 'state-invalid' }),
      )
    }
    const next = this.writeQueue.then(() =>
      writeAtomicJsonAsync(this.statePath, validated, validateAndMigrateState, 'keep', true),
    )
    this.writeQueue = next.catch(() => Object.freeze({ ok: false, error: 'queue-error' }))
    return next
  }

  /**
   * 启动恢复 + 幂等有界离线结算（SPEC 7.3 / 15 章）。
   * - 基准时刻：正常退出取 lastShutdownAt，异常崩溃取 lastSavedAt；
   * - 幂等保护：若 lastOfflineSettlementAt >= anchorAt，绝不重复结算；
   * - 结算后的 needs 与 lastOfflineSettlementAt 在同一次原子写盘中提交。
   */
  recoverAndSettleOffline(maxOfflineMs?: number): OfflineRecoveryResult {
    const nowMs = this.now()
    const loaded = this.loadState()
    const state = loaded.data
    if (loaded.source === 'default' || loaded.source === 'corrupt-fallback') {
      // corrupt-fallback 时绝不静默用默认状态覆写磁盘（SPEC 15 章红线）。
      return Object.freeze({
        state,
        source: loaded.source,
        settled: false,
        offlineMs: 0,
        energyDelta: 0,
        warning: loaded.warning,
      })
    }
    const anchorAt = state.lastShutdownAt ?? state.lastSavedAt
    if (state.lastOfflineSettlementAt !== null && state.lastOfflineSettlementAt >= anchorAt) {
      return Object.freeze({
        state,
        source: loaded.source,
        settled: false,
        offlineMs: 0,
        energyDelta: 0,
        warning: loaded.warning,
      })
    }
    const rawElapsed = Math.max(0, nowMs - anchorAt)
    const cap = maxOfflineMs !== undefined && Number.isFinite(maxOfflineMs) && maxOfflineMs > 0
      ? maxOfflineMs
      : DEFAULT_PERSISTED_CONFIG.maxOfflineRecoveryMs
    const offlineMs = Math.min(rawElapsed, cap)
    const settledSnap = settleOffline({
      needs: state.needs,
      lastShutdownAt: anchorAt,
      now: nowMs,
      maxOfflineMs: cap,
      shutdownBehavior: state.behavior,
      simTimeMs: state.simulationTimeMs,
      cumulativeSleepMs: state.cumulativeSleepMs ?? 0,
      cumulativeAwakeMs: state.cumulativeAwakeMs ?? 0,
    })
    const energyDelta = Math.round((settledSnap.needs.energy - state.needs.energy) * 1000) / 1000
    // 若关机前在睡觉/休息且离线已恢复充沛精力，则醒来后回归 idle 而非继续趴着。
    const nextBehavior =
      (state.behavior === 'sleep' || state.behavior === 'rest') && settledSnap.needs.energy >= 85
        ? 'idle'
        : state.behavior
    const nextState: PersistedStateV2 = Object.freeze({
      ...state,
      behavior: nextBehavior,
      needs: settledSnap.needs,
      cumulativeSleepMs: settledSnap.cumulativeSleepMs,
      cumulativeAwakeMs: settledSnap.cumulativeAwakeMs,
      lastSavedAt: nowMs,
      lastOfflineSettlementAt: nowMs,
    })
    const saved = this.saveState(nextState)
    return Object.freeze({
      state: saved.ok ? nextState : state,
      source: loaded.source,
      settled: saved.ok && offlineMs > 0,
      offlineMs,
      energyDelta: saved.ok ? energyDelta : 0,
      warning: saved.ok ? loaded.warning : `offline-settle-save-failed:${saved.error ?? 'unknown'}`,
    })
  }
}

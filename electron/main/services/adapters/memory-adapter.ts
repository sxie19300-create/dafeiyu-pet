// MemoryAdapter：长期记忆可选适配层（SPEC 14.3 / v1_1.md Phase 8）。
//
// 安全与隐私红线：
//   - 默认关闭（enabled=false），关闭时桌宠全部本地功能完整运行；
//   - 绝不直接访问 DSH SQLite，绝不自动记录桌面活动，绝不把虚构经历写入真实历史；
//   - 默认拦截敏感信息（密码、API Key、令牌、私钥、身份证、银行卡、手机号）；
//   - 删除采用 tombstone + 单调版本号语义，防止历史回放或离线提炼复活已删除记忆；
//   - 所有对外方法全异步，绝不阻塞主循环或 BehaviorEngine。

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, renameSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { writeAtomicJson } from '../storage/storage-service.js'

export type MemoryCategory = 'preference' | 'habit' | 'shared-moment' | 'user-note'

export type MemoryEntry = Readonly<{
  id: string
  category: MemoryCategory
  content: string
  fingerprint: string
  createdAt: number
  updatedAt: number
  version: number
  approvedByUser: boolean
}>

export type MemoryTombstone = Readonly<{
  id: string
  fingerprint: string
  deletedAt: number
  tombstoneVersion: number
}>

export type RememberMemoryInput = Readonly<{
  id?: string
  category: MemoryCategory
  content: string
  approvedByUser: boolean
  /** 若由历史回放/离线提炼触发，标记为 true，用于严格防复活审计。 */
  fromReplay?: boolean
}>

export type MemoryWriteResult = Readonly<{
  ok: boolean
  entry: MemoryEntry | null
  reason:
    | 'ok'
    | 'memory-disabled'
    | 'write-disabled'
    | 'approval-required'
    | 'invalid-category'
    | 'empty-content'
    | 'sensitive-blocked'
    | 'blocked-by-tombstone'
    | 'not-found'
    | 'persist-failed'
}>

export type MemoryExportBundle = Readonly<{
  schemaVersion: 1
  exportedAt: number
  tombstoneVersion: number
  entries: readonly MemoryEntry[]
  tombstones: readonly MemoryTombstone[]
}>

export interface IMemoryAdapter {
  recall(query: string, limit?: number): Promise<readonly MemoryEntry[]>
  remember(input: RememberMemoryInput): Promise<MemoryWriteResult>
  update(id: string, content: string): Promise<MemoryWriteResult>
  forget(id: string): Promise<boolean>
  searchHistory(query: string, limit?: number): Promise<readonly MemoryEntry[]>
  listAll(): Promise<readonly MemoryEntry[]>
  exportAll(): Promise<MemoryExportBundle>
  resetAll(): Promise<boolean>
}

const ALLOWED_CATEGORIES = new Set<MemoryCategory>(['preference', 'habit', 'shared-moment', 'user-note'])

const CJK_STOP_BIGRAMS: ReadonlySet<string> = new Set([
  '今天', '明天', '昨天', '现在', '什么', '怎么', '可以', '一个', '一下', '真的', '觉得', '我想', '喜欢',
])

const CJK_STOP_CHARS: ReadonlySet<string> = new Set([
  '我', '你', '他', '她', '它', '的', '了', '呢', '吧', '啊', '呀', '吗', '是', '在', '有', '很', '好', '点', '想', '要',
])

const SENSITIVE_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bghp_[A-Za-z0-9]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /(?:password|passwd|pwd|api[_-]?key|secret|access[_-]?token)\s*[:=]\s*\S+/i,
  /(?:密码|口令|私钥|令牌)\s*[:：=]?\s*\S{4,}/,
  /\b[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx]\b/,
  /\b(?:\d[ -]?){16,19}\b/,
  /\b1[3-9]\d{9}\b/,
]

/** 敏感信息分类拦截器：命中任意高危模式默认拒存。 */
export function containsSensitiveInfo(text: string): boolean {
  for (const pattern of SENSITIVE_PATTERNS) {
    if (pattern.test(text)) return true
  }
  return false
}

/** 规范化内容指纹，用于 tombstone 按内容防复活（即使换了新 id 也不可复活）。 */
export function memoryFingerprint(content: string): string {
  const normalized = content.trim().toLowerCase().replace(/\s+/g, ' ')
  return createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 24)
}

type PersistedMemoryStore = Readonly<{
  schemaVersion: 1
  tombstoneVersion: number
  entries: readonly MemoryEntry[]
  tombstones: readonly MemoryTombstone[]
}>

function validateStore(raw: unknown): PersistedMemoryStore {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('memory-store-not-object')
  }
  const rec = raw as Record<string, unknown>
  if (rec['schemaVersion'] !== 1) throw new Error('memory-store-version')
  if (typeof rec['tombstoneVersion'] !== 'number' || !Number.isFinite(rec['tombstoneVersion'])) {
    throw new Error('memory-store-tombstoneVersion')
  }
  if (!Array.isArray(rec['entries']) || !Array.isArray(rec['tombstones'])) {
    throw new Error('memory-store-arrays')
  }
  return rec as unknown as PersistedMemoryStore
}

type PersistedTombstoneStore = Readonly<{
  schemaVersion: 1
  tombstoneVersion: number
  tombstones: readonly MemoryTombstone[]
}>

function validateTombstoneStore(raw: unknown): PersistedTombstoneStore {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('tombstone-store-not-object')
  }
  const rec = raw as Record<string, unknown>
  if (rec['schemaVersion'] !== 1) throw new Error('tombstone-store-version')
  if (typeof rec['tombstoneVersion'] !== 'number' || !Number.isFinite(rec['tombstoneVersion'])) {
    throw new Error('tombstone-store-tombstoneVersion')
  }
  if (!Array.isArray(rec['tombstones'])) throw new Error('tombstone-store-arrays')
  return rec as unknown as PersistedTombstoneStore
}

export type LocalMemoryAdapterOptions = Readonly<{
  baseDir: string
  enabled?: boolean
  allowRemember?: boolean
  now?: () => number
}>

export class LocalMemoryAdapter implements IMemoryAdapter {
  readonly filePath: string
  readonly tombstonePath: string
  private readonly now: () => number
  private enabled: boolean
  private allowRemember: boolean
  private tombstoneVersion = 0
  private entries: MemoryEntry[] = []
  private tombstones: MemoryTombstone[] = []
  private seq = 0
  private legacyBackupPending = false
  private corruptWarningText: string | null = null

  constructor(options: LocalMemoryAdapterOptions) {
    this.filePath = join(options.baseDir, 'memory.json')
    this.tombstonePath = join(options.baseDir, 'memory.tombstones.json')
    this.now = options.now ?? Date.now
    this.enabled = options.enabled ?? false
    this.allowRemember = options.allowRemember ?? false
    this.loadFromDisk()
  }

  get corruptWarning(): string | null {
    return this.corruptWarningText
  }

  get hasLegacyBackup(): boolean {
    return this.legacyBackupPending
  }

  get isEnabled(): boolean {
    return this.enabled
  }

  get canWrite(): boolean {
    return this.enabled && this.allowRemember
  }

  setConfig(enabled: boolean, allowRemember: boolean): void {
    this.enabled = enabled
    this.allowRemember = allowRemember
  }

  async recall(query: string, limit = 4): Promise<readonly MemoryEntry[]> {
    if (!this.enabled) return Object.freeze([])
    return this.searchHistory(query, limit)
  }

  async searchHistory(query: string, limit = 10): Promise<readonly MemoryEntry[]> {
    if (!this.enabled) return Object.freeze([])
    const cleaned = query.trim().toLowerCase()
    const tokens = cleaned.split(/\s+/).filter(Boolean)
    // 提取中文连续词段的 2-gram 与单字补充，解决中文自然句无空格分词导致的 0 命中问题。
    const cjkSegments = cleaned.match(/[\u4e00-\u9fff]{2,}/g) ?? []
    const bigrams: string[] = []
    for (const seg of cjkSegments) {
      for (let i = 0; i < seg.length - 1; i += 1) {
        const bg = seg.slice(i, i + 2)
        if (!CJK_STOP_BIGRAMS.has(bg)) bigrams.push(bg)
      }
    }
    const maxItems = Math.max(1, Math.min(50, Math.floor(limit)))
    const scored = this.entries
      .map(entry => {
        if (tokens.length === 0 && bigrams.length === 0) return { entry, score: 1 }
        const lower = entry.content.toLowerCase()
        let score = 0
        for (const token of tokens) {
          if (lower.includes(token)) score += 3
        }
        for (const bg of bigrams) {
          if (lower.includes(bg)) score += 2
        }
        if (score === 0 && cjkSegments.length > 0) {
          const entryChars = new Set(entry.content.match(/[\u4e00-\u9fff]/g) ?? [])
          let overlap = 0
          for (const seg of cjkSegments) {
            for (const ch of seg) {
              if (!CJK_STOP_CHARS.has(ch) && entryChars.has(ch)) overlap += 1
            }
          }
          if (overlap >= 2) score += overlap * 0.5
        }
        return { entry, score }
      })
      .filter(item => item.score > 0)
      .sort((a, b) => (b.score !== a.score ? b.score - a.score : b.entry.updatedAt - a.entry.updatedAt))
    return Object.freeze(scored.slice(0, maxItems).map(item => item.entry))
  }

  async remember(input: RememberMemoryInput): Promise<MemoryWriteResult> {
    if (!this.enabled) return Object.freeze({ ok: false, entry: null, reason: 'memory-disabled' })
    if (!this.allowRemember) return Object.freeze({ ok: false, entry: null, reason: 'write-disabled' })
    if (!input.approvedByUser) return Object.freeze({ ok: false, entry: null, reason: 'approval-required' })
    if (!ALLOWED_CATEGORIES.has(input.category)) {
      return Object.freeze({ ok: false, entry: null, reason: 'invalid-category' })
    }
    const content = input.content.trim().slice(0, 240)
    if (content.length === 0) return Object.freeze({ ok: false, entry: null, reason: 'empty-content' })
    if (containsSensitiveInfo(content)) {
      return Object.freeze({ ok: false, entry: null, reason: 'sensitive-blocked' })
    }

    const fingerprint = memoryFingerprint(content)
    const id = input.id?.trim() || this.nextId()
    if (this.isTombstoned(id, fingerprint)) {
      return Object.freeze({ ok: false, entry: null, reason: 'blocked-by-tombstone' })
    }

    const timestamp = this.now()
    const existingIndex = this.entries.findIndex(item => item.id === id || item.fingerprint === fingerprint)
    const entry: MemoryEntry = Object.freeze({
      id: existingIndex >= 0 ? (this.entries[existingIndex]?.id ?? id) : id,
      category: input.category,
      content,
      fingerprint,
      createdAt: existingIndex >= 0 ? (this.entries[existingIndex]?.createdAt ?? timestamp) : timestamp,
      updatedAt: timestamp,
      version: existingIndex >= 0 ? ((this.entries[existingIndex]?.version ?? 0) + 1) : 1,
      approvedByUser: true,
    })
    const entries = [...this.entries]
    entries[existingIndex < 0 ? entries.length : existingIndex] = entry
    return this.commit(entries)
      ? Object.freeze({ ok: true, entry, reason: 'ok' })
      : Object.freeze({ ok: false, entry: null, reason: 'persist-failed' })
  }

  async update(id: string, rawContent: string): Promise<MemoryWriteResult> {
    if (!this.enabled) return Object.freeze({ ok: false, entry: null, reason: 'memory-disabled' })
    if (!this.allowRemember) return Object.freeze({ ok: false, entry: null, reason: 'write-disabled' })
    const content = rawContent.trim().slice(0, 240)
    if (content.length === 0) return Object.freeze({ ok: false, entry: null, reason: 'empty-content' })
    if (containsSensitiveInfo(content)) {
      return Object.freeze({ ok: false, entry: null, reason: 'sensitive-blocked' })
    }
    const fingerprint = memoryFingerprint(content)
    if (this.isTombstoned(id, fingerprint)) {
      return Object.freeze({ ok: false, entry: null, reason: 'blocked-by-tombstone' })
    }
    const index = this.entries.findIndex(item => item.id === id)
    if (index < 0) return Object.freeze({ ok: false, entry: null, reason: 'not-found' })
    const current = this.entries[index] as MemoryEntry
    const updated: MemoryEntry = Object.freeze({
      ...current,
      content,
      fingerprint,
      updatedAt: this.now(),
      version: current.version + 1,
    })
    const entries = [...this.entries]
    entries[index] = updated
    return this.commit(entries)
      ? Object.freeze({ ok: true, entry: updated, reason: 'ok' })
      : Object.freeze({ ok: false, entry: null, reason: 'persist-failed' })
  }

  /** 删除一条记忆并写入永久 tombstone（id + 内容指纹双锁防复活）。 */
  async forget(id: string): Promise<boolean> {
    const index = this.entries.findIndex(item => item.id === id)
    if (index < 0) return false
    const removed = this.entries[index] as MemoryEntry
    return this.commit(this.entries.filter(item => item.id !== id), [removed])
  }

  async listAll(): Promise<readonly MemoryEntry[]> {
    return Object.freeze([...this.entries])
  }

  async exportAll(): Promise<MemoryExportBundle> {
    return Object.freeze({
      schemaVersion: 1,
      exportedAt: this.now(),
      tombstoneVersion: this.tombstoneVersion,
      entries: Object.freeze([...this.entries]),
      tombstones: Object.freeze([...this.tombstones]),
    })
  }

  /** 重置全部记忆：清空现存条目，同时为原条目写入 tombstone 防止历史回放复活。 */
  async resetAll(): Promise<boolean> {
    return this.commit([], this.entries)
  }

  private isTombstoned(id: string, fingerprint: string): boolean {
    return this.tombstones.some(item => item.id === id || item.fingerprint === fingerprint)
  }

  private nextId(): string {
    this.seq += 1
    return `mem-${String(Math.floor(this.now()))}-${String(this.seq)}`
  }

  private commit(entries: MemoryEntry[], removed: readonly MemoryEntry[] = []): boolean {
    let version = this.tombstoneVersion
    const tombstones = [...this.tombstones]
    for (const { id, fingerprint } of removed) {
      tombstones.push(Object.freeze({ id, fingerprint, deletedAt: this.now(), tombstoneVersion: ++version }))
    }
    const store: PersistedMemoryStore = { schemaVersion: 1, tombstoneVersion: version, entries, tombstones }
    // 先提交主文件，确保写入受阻时严格回滚不提前污染独立 tombstone；主文件落盘后再同步写独立 tombstone。
    if (!writeAtomicJson(this.filePath, store, validateStore, 'discard').ok) return false
    const tombStore: PersistedTombstoneStore = { schemaVersion: 1, tombstoneVersion: version, tombstones }
    writeAtomicJson(this.tombstonePath, tombStore, validateTombstoneStore, 'discard')
    this.legacyBackupPending = false
    this.entries = entries
    this.tombstoneVersion = version
    this.tombstones = tombstones
    return true
  }

  private loadFromDisk(): void {
    // 1. 先加载独立的 tombstone 防复活索引（绝不随主文件损坏而清零）。
    if (existsSync(this.tombstonePath)) {
      try {
        const parsedTomb: unknown = JSON.parse(readFileSync(this.tombstonePath, 'utf8'))
        const tombStore = validateTombstoneStore(parsedTomb)
        this.tombstoneVersion = tombStore.tombstoneVersion
        this.tombstones = [...tombStore.tombstones]
      } catch {
        // 独立 tombstone 损坏时仍尝试从主文件兜底合并。
      }
    }
    if (!existsSync(this.filePath)) return
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.filePath, 'utf8'))
      const store = validateStore(parsed)
      // 旧版本备份可能含已删除的明文。仅在主文件有效时清理专用备份。
      const backup = this.filePath + '.bak'
      if (existsSync(backup)) {
        try { unlinkSync(backup) } catch { this.legacyBackupPending = true }
      }
      this.tombstoneVersion = Math.max(this.tombstoneVersion, store.tombstoneVersion)
      const merged = new Map<string, MemoryTombstone>()
      for (const item of [...this.tombstones, ...store.tombstones]) {
        merged.set(`${item.id}:${item.fingerprint}`, item)
      }
      this.tombstones = [...merged.values()]
      // 启动自检：若磁盘曾被旧同步污染，tombstone 仍优先过滤已删记忆，绝不复活。
      this.entries = store.entries.filter(
        entry => !this.isTombstoned(entry.id, entry.fingerprint),
      )
    } catch (error) {
      // 主文件损坏：改名隔离保留取证，保留已加载的 tombstone 防止旧数据复活。
      try {
        renameSync(this.filePath, `${this.filePath}.corrupt-${String(Math.floor(this.now()))}`)
      } catch {
        // 隔离失败不阻断启动。
      }
      this.corruptWarningText = `memory-corrupt-isolated:${error instanceof Error ? error.message : 'parse'}`
      this.entries = []
    }
  }
}

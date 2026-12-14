// 脱敏崩溃与诊断导出器（v1_1.md Phase 9 / SPEC 16 章）。
//
// 硬性脱敏原则：
//   - 剥离本机绝对路径（Windows 盘符路径、file:// URL、/Users/...、/home/...）；
//   - 剥离潜在密钥/令牌/密码/手机号/邮箱；
//   - 绝不包含用户聊天正文或未脱敏的私人记忆内容；
//   - 原子写入 JSON 诊断包。

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { MetricsSnapshot, SafetyStatus } from '../../../../src/shared/contracts.js'
import type { PersistedConfigV1 } from '../storage/storage-schema.js'
import { writeAtomicJson } from '../storage/storage-service.js'

const REDACTION_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/file:\/\/\/[A-Za-z]:\/[^\s"']+/gi, 'file:///<redacted-path>'],
  [/https?:\/\/[^/\s:@]+:[^/\s@]+@/gi, 'http://<redacted-creds>@'],
  [/Bearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi, 'Bearer <redacted-token>'],
  [/[A-Za-z]:\\(?:[^\s"'\\/:*?<>|]+\\)*[^\s"'\\/:*?<>|]*/g, '<redacted-path>'],
  [/\/(?:Users|home)\/[^\s"']+/g, '<redacted-home>'],
  [/\b(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16})\b/g, '<redacted-token>'],
  [/(?:password|passwd|pwd|api[_-]?key|secret|token|authorization)\s*[:=]\s*\S+/gi, '<redacted-secret>'],
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '<redacted-email>'],
  [/\b1[3-9]\d{9}\b/g, '<redacted-phone>'],
]

export function redactDiagnosticsText(raw: string): string {
  let text = raw
  for (const [pattern, replacement] of REDACTION_RULES) {
    text = text.replace(pattern, replacement)
  }
  return text
}

export type DiagnosticsInput = Readonly<{
  appVersion: string
  platform: string
  arch: string
  runtimeVersions: Readonly<{ electron?: string; chrome?: string; node?: string }>
  config: PersistedConfigV1
  safety: SafetyStatus
  lifeSummary: Readonly<{
    behavior: string
    emotion: string
    emotionIntensity: number
    bond: number
    bondTier: string
    simTimeMs: number
    stateVersion: number
  }>
  metrics: MetricsSnapshot | null
  logFilePath?: string
  nowMs?: number
}>

export type DiagnosticsBundle = Readonly<{
  schemaVersion: 1
  exportedAt: number
  appVersion: string
  platform: string
  arch: string
  runtime: Readonly<{ electron: string; chrome: string; node: string }>
  config: PersistedConfigV1
  safety: SafetyStatus
  life: DiagnosticsInput['lifeSummary']
  metrics: MetricsSnapshot | null
  logTail: readonly string[]
}>

export function buildDiagnosticsBundle(input: DiagnosticsInput): DiagnosticsBundle {
  let logTail: string[] = []
  if (input.logFilePath && existsSync(input.logFilePath)) {
    try {
      const content = readFileSync(input.logFilePath, 'utf8')
      logTail = content
        .split(/\r?\n/)
        .filter(line => line.trim().length > 0)
        .slice(-120)
        .map(line => redactDiagnosticsText(line))
    } catch {
      logTail = ['<log-read-failed>']
    }
  }
  const safeConfig: PersistedConfigV1 = Object.freeze({
    ...input.config,
    ai: Object.freeze({
      ...input.config.ai,
      endpoint: redactDiagnosticsText(input.config.ai.endpoint),
    }),
  })
  return Object.freeze({
    schemaVersion: 1,
    exportedAt: input.nowMs ?? Date.now(),
    appVersion: input.appVersion,
    platform: input.platform,
    arch: input.arch,
    runtime: Object.freeze({
      electron: input.runtimeVersions.electron ?? 'unknown',
      chrome: input.runtimeVersions.chrome ?? 'unknown',
      node: input.runtimeVersions.node ?? 'unknown',
    }),
    config: safeConfig,
    safety: input.safety,
    life: input.lifeSummary,
    metrics: input.metrics,
    logTail: Object.freeze(logTail),
  })
}

export function exportDiagnosticsToFile(
  reportsDir: string,
  bundle: DiagnosticsBundle,
): Readonly<{ ok: boolean; filePath: string; error: string | null }> {
  const stamp = new Date(bundle.exportedAt).toISOString().replace(/[:.]/g, '-')
  const filePath = join(reportsDir, `diagnostics-${stamp}.json`)
  const saved = writeAtomicJson(filePath, bundle, parsed => {
    if (typeof parsed !== 'object' || parsed === null) throw new Error('diagnostics-invalid')
    return parsed
  })
  return Object.freeze({ ok: saved.ok, filePath, error: saved.error })
}

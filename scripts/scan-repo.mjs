#!/usr/bin/env node
// 发布前脱敏扫描：检查 Git 跟踪的文本文件是否含密钥、本机绝对路径或个人信息。
// 用法：node scripts/scan-repo.mjs
// 退出码：0 = 干净；1 = 发现需要处理的内容。
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const MAX_BYTES = 2 * 1024 * 1024
const BINARY_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp',
  '.glb', '.gltf', '.zip', '.7z', '.gz', '.pdf', '.dll', '.exe',
  '.woff', '.woff2', '.ttf', '.otf', '.mp3', '.mp4', '.wav', '.snap',
])
// RFC 2606 保留域名属于文档示例，不算个人信息。
const EXAMPLE_EMAIL = /@(?:example\.(?:com|net|org)|[A-Za-z0-9.-]+\.(?:invalid|test|example))$/i

const RULES = [
  { id: 'private-key', severity: 'critical', re: /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----/g },
  { id: 'provider-key', severity: 'critical', re: /\bsk-[A-Za-z0-9_-]{20,}\b/g },
  { id: 'github-token', severity: 'critical', re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g },
  { id: 'aws-key', severity: 'critical', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { id: 'slack-token', severity: 'critical', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { id: 'windows-user-path', severity: 'high', re: /\b[A-Za-z]:[\\/]Users[\\/](?!<)[A-Za-z0-9._-]+/g },
  { id: 'posix-user-path', severity: 'high', re: /(?:^|[\s"'(=])\/(?:home|Users)\/(?!<)[A-Za-z0-9._-]+/gm },
  { id: 'workspace-path', severity: 'medium', re: /\b[A-Za-z]:[\\/](?:AI|WeChat|Users)[\\/](?!<)[^\s"'`]+/g },
  { id: 'email', severity: 'medium', re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g },
]

const tracked = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' })
  .split('\0')
  .filter(Boolean)

const findings = []
for (const file of tracked) {
  const ext = file.slice(file.lastIndexOf('.')).toLowerCase()
  if (BINARY_EXTS.has(ext)) continue
  let text
  try {
    const stat = readFileSync(file, { flag: 'r' })
    if (stat.length > MAX_BYTES) {
      findings.push({ file, line: 1, id: 'not-scanned', value: `oversized: ${stat.length} bytes` })
      continue
    }
    text = stat.toString('utf8')
  } catch {
    findings.push({ file, line: 1, id: 'not-scanned', value: 'unreadable' })
    continue
  }
  const lines = text.split(/\r?\n/)
  for (let index = 0; index < lines.length; index++) {
    for (const rule of RULES) {
      rule.re.lastIndex = 0
      for (const match of lines[index].matchAll(rule.re)) {
        const value = match[0]
        if (rule.id === 'email' && EXAMPLE_EMAIL.test(value)) continue
        findings.push({ file, line: index + 1, id: rule.id, severity: rule.severity, value })
      }
    }
  }
}

if (findings.length === 0) {
  console.log(`clean: scanned ${tracked.length} tracked files, found no secrets, local paths or personal identifiers`)
  process.exit(0)
}

for (const finding of findings) {
  const where = `${finding.file}:${finding.line}`
  console.log(`${(finding.severity ?? 'info').toUpperCase().padEnd(8)} ${finding.id.padEnd(18)} ${where}  ${finding.value}`)
}
console.error(`${findings.length} finding(s) — replace with placeholders or remove before publishing`)
process.exit(1)

// 隔离目录与应用根定位。
//
// 硬性要求（v1_1.md 第 4 节 Phase 0.1 第 1 条 / AGENTS.md 第 2 节）：
//   - 所有 userData / 缓存 / 日志必须落在仓库忽略的 local-data 下，禁止污染日常 Profile。
//   - 不允许回退到 Electron 默认的 %APPDATA%\<appName>。

import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export type AppPaths = Readonly<{
  repoRoot: string
  dataRoot: string
  userData: string
  sessionData: string
  crashDumps: string
  logs: string
  reports: string
  nativeObserver: string
  rendererHtml: string
  preload: string
  settingsHtml: string
  settingsPreload: string
  packaged: boolean
}>

/** 从编译产物位置向上找应用根：开发态认 SPECIFICATION.md，发布包认 release-manifest.json。 */
export function findRepoRoot(startUrl: string): string {
  let current = dirname(fileURLToPath(startUrl))
  for (let depth = 0; depth < 12; depth += 1) {
    if (
      existsSync(join(current, 'package.json')) &&
      (existsSync(join(current, 'SPECIFICATION.md')) || existsSync(join(current, 'release-manifest.json')))
    ) {
      return current
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  throw Error('repo-root-not-found')
}

export function resolveAppPaths(repoRoot: string, probe = false): AppPaths {
  const packaged = !existsSync(join(repoRoot, 'SPECIFICATION.md')) && existsSync(join(repoRoot, 'release-manifest.json'))
  const appDataRoot = process.env['APPDATA']
  const dataRoot = packaged && appDataRoot
    ? join(appDataRoot, 'dafeiyu-pet')
    : join(repoRoot, 'local-data', probe ? 'probe-profile' : 'app-profile')
  const paths: AppPaths = {
    repoRoot,
    dataRoot,
    userData: join(dataRoot, 'userData'),
    sessionData: join(dataRoot, 'sessionData'),
    crashDumps: join(dataRoot, 'crashDumps'),
    logs: join(dataRoot, 'logs'),
    reports: join(dataRoot, 'reports'),
    nativeObserver: join(repoRoot, 'dist', 'native', 'desktop-observer.exe'),
    rendererHtml: join(repoRoot, 'dist', 'app', 'renderer', 'index.html'),
    preload: join(repoRoot, 'dist', 'app', 'electron', 'preload', 'app-preload.cjs'),
    settingsHtml: join(repoRoot, 'dist', 'app', 'renderer', 'settings.html'),
    settingsPreload: join(repoRoot, 'dist', 'app', 'electron', 'preload', 'settings-preload.cjs'),
    packaged,
  }
  for (const directory of [paths.userData, paths.sessionData, paths.crashDumps, paths.logs, paths.reports]) {
    mkdirSync(directory, { recursive: true })
  }
  return paths
}

/** 断言隔离生效：开发态必须位于仓库 local-data 下；发布态仅校验核心产物齐全。 */
export function assertIsolated(paths: AppPaths, repoRoot: string): void {
  if (!paths.packaged) {
    const expected = resolve(repoRoot, 'local-data') + '\\'
    for (const candidate of [paths.userData, paths.sessionData, paths.crashDumps, paths.logs, paths.reports]) {
      if (!(`${resolve(candidate)}\\`).toLowerCase().startsWith(expected.toLowerCase())) {
        throw Error(`profile-not-isolated:${candidate}`)
      }
    }
  }
  for (const required of [paths.nativeObserver, paths.rendererHtml, paths.preload]) {
    if (!existsSync(required)) throw Error(`missing-artifact:${required}`)
  }
}

export function reportPath(paths: AppPaths, name: string): string {
  const safe = name.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64)
  return join(paths.reports, `${safe}.json`)
}

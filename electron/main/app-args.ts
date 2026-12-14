// 启动参数解析。严格白名单：任何未知、重复、缺值或非法取值都直接抛错，
// 由 app-main 在**创建窗口之前**以非零码退出（不允许"猜一个默认值继续跑"）。

import type { Strategy } from '../../src/shared/contracts.js'

export type AppArgs = Readonly<{
  strategy: Strategy
  probe: boolean
  moveHz: 10 | 20
  fps: 30 | 60
  speed: 120 | 240
  report: string | null
  durationMs: number | null
  selftest: string | null
  allowUnsandboxed: boolean
  /** 非空时在窗口显示后把页面截图写入 reports/<name>.png（仅验收用）。 */
  capture: string | null
  /** 冻结自主移动：角色固定在活动区中心，供可重复的几何/穿透核验使用。 */
  frozen: boolean
  /** 固定随机种子：同样的种子 + 同样的输入序列必然产生同样的行为序列。 */
  seed: number | null
  /** 模拟时间倍速（1/10/60）：用于加速虚拟时间的长时回归观察。 */
  timeScale: 1 | 10 | 60
  /** 行为节奏档位：默认 calm 与生产一致；fast 仅用于显式高频行为测试。 */
  behaviorProfile: 'calm' | 'fast'
  /**
   * 开发验收档位：仅非打包允许 `--performance-dev=fast`，用于缩短表演阈值并在 probe 下启用表演。
   * 属于 Main 内部开关，不下发到 rendererQuery（Renderer 只执行快照里的离散计划）。
   */
  performanceDev: 'fast' | null
}>

const FLAGS = new Set([
  '--strategy', '--probe', '--move-hz', '--fps', '--speed', '--report', '--duration-ms',
  '--selftest', '--allow-unsandboxed', '--capture', '--frozen', '--seed', '--time-scale',
  '--behavior-profile', '--performance-dev',
])

/**
 * 由 Chromium / Electron 自己消费的开关。它们可以出现在命令行任意位置（含入口脚本之后），
 * 因此这里只做白名单放行，不参与应用参数解析；白名单之外仍然拒绝。
 */
const CHROMIUM_SWITCHES = new Set([
  '--no-sandbox',
  '--disable-gpu',
  '--disable-software-rasterizer',
  '--in-process-gpu',
])

const SCALE_FACTOR_SWITCH = '--force-device-scale-factor'

export function parseArgs(argv: readonly string[], packaged = false): AppArgs {
  // argv[0] 为可执行文件；Chromium 开关（如 --no-sandbox）可能出现在入口脚本之前，
  // 因此先定位入口脚本并把它从参数序列中剔除，其余非开关 token 一律拒绝。
  // `electron .` 会以应用目录作为入口（进程内已解析 package.json.main），这里一并接受。
  const tokens = packaged ? ['app-main.js', ...argv.slice(1)] : argv.slice(1)
  let entryIndex = tokens.findIndex(token => /app-main\.(js|ts)$/.test(token))
  if (entryIndex < 0) {
    entryIndex = tokens.findIndex(token => !token.startsWith('--'))
  }
  if (entryIndex < 0) throw Error('arg-entry-missing')
  const rest = tokens.filter((_token, index) => index !== entryIndex)
  const seen = new Set<string>()
  let strategy: Strategy | null = null
  let probe = false
  let moveHz: 10 | 20 = 10
  let fps: 30 | 60 = 60
  let speed: 120 | 240 = 120
  let report: string | null = null
  let durationMs: number | null = null
  let selftest: string | null = null
  let allowUnsandboxed = false
  let capture: string | null = null
  let frozen = false
  let seed: number | null = null
  let timeScale: 1 | 10 | 60 = 1
  let behaviorProfile: 'calm' | 'fast' = 'calm'
  let performanceDev: 'fast' | null = null

  for (const token of rest) {
    if (!token.startsWith('--')) throw Error(`arg-unexpected:${token.slice(0, 32)}`)
    const separator = token.indexOf('=')
    const name = separator < 0 ? token : token.slice(0, separator)
    const value = separator < 0 ? null : token.slice(separator + 1)
    if (CHROMIUM_SWITCHES.has(name)) {
      if (value !== null) throw Error(`arg-value-forbidden:${name}`)
      continue
    }
    if (name === SCALE_FACTOR_SWITCH) {
      if (value === null || !/^[0-9]+(\.[0-9]+)?$/.test(value)) throw Error('arg-scale-factor')
      const parsedScale = Number.parseFloat(value)
      if (!Number.isFinite(parsedScale) || parsedScale < 0.5 || parsedScale > 4) throw Error('arg-scale-factor')
      continue
    }
    if (!FLAGS.has(name)) throw Error(`arg-unknown:${name.slice(0, 32)}`)
    if (seen.has(name)) throw Error(`arg-duplicate:${name}`)
    seen.add(name)
    switch (name) {
      case '--probe': {
        if (value !== null) throw Error('arg-value-forbidden:--probe')
        probe = true
        break
      }
      case '--allow-unsandboxed': {
        if (value !== null) throw Error('arg-value-forbidden:--allow-unsandboxed')
        allowUnsandboxed = true
        break
      }
      case '--strategy': {
        if (value !== 'A' && value !== 'B') throw Error('arg-strategy')
        strategy = value
        break
      }
      case '--move-hz': {
        if (value === '10') moveHz = 10
        else if (value === '20') moveHz = 20
        else throw Error('arg-move-hz')
        break
      }
      case '--fps': {
        if (value === '30') fps = 30
        else if (value === '60') fps = 60
        else throw Error('arg-fps')
        break
      }
      case '--speed': {
        if (value === '120') speed = 120
        else if (value === '240') speed = 240
        else throw Error('arg-speed')
        break
      }
      case '--report': {
        if (value === null || !/^[A-Za-z0-9_.-]{1,64}$/.test(value)) throw Error('arg-report')
        report = value
        break
      }
      case '--duration-ms': {
        if (value === null || !/^[0-9]{2,7}$/.test(value)) throw Error('arg-duration-ms')
        const parsed = Number.parseInt(value, 10)
        if (parsed < 500 || parsed > 3_600_000) throw Error('arg-duration-ms')
        durationMs = parsed
        break
      }
      case '--selftest': {
        if (value === null || !/^[a-z0-9-]{1,32}$/.test(value)) throw Error('arg-selftest')
        selftest = value
        break
      }
      case '--capture': {
        if (value === null || !/^[A-Za-z0-9_.-]{1,64}$/.test(value)) throw Error('arg-capture')
        capture = value
        break
      }
      case '--frozen': {
        if (value !== null) throw Error('arg-value-forbidden:--frozen')
        frozen = true
        break
      }
      case '--seed': {
        if (value === null || !/^[0-9]{1,10}$/.test(value)) throw Error('arg-seed')
        const parsedSeed = Number.parseInt(value, 10)
        if (!Number.isSafeInteger(parsedSeed) || parsedSeed > 4_294_967_295) throw Error('arg-seed')
        seed = parsedSeed
        break
      }
      case '--time-scale': {
        if (value === '1') timeScale = 1
        else if (value === '10') timeScale = 10
        else if (value === '60') timeScale = 60
        else throw Error('arg-time-scale')
        break
      }
      case '--behavior-profile': {
        if (value === 'calm' || value === 'fast') behaviorProfile = value
        else throw Error('arg-behavior-profile')
        break
      }
      case '--performance-dev': {
        // 打包版本一律不接受开发表演参数；先于取值校验，保证打包侧错误码恒为 arg-dev-only。
        if (packaged) throw Error('arg-dev-only')
        if (value !== 'fast') throw Error('arg-performance-dev')
        performanceDev = 'fast'
        break
      }
      default:
        throw Error(`arg-unhandled:${name.slice(0, 32)}`)
    }
  }

  if (packaged && (allowUnsandboxed || tokens.includes('--no-sandbox'))) throw Error('sandbox-required')
  if (strategy === null && packaged) strategy = 'B'
  if (strategy === null) throw Error('arg-strategy-required')
  return {
    strategy, probe, moveHz, fps, speed, report, durationMs, selftest,
    allowUnsandboxed, capture, frozen, seed, timeScale, behaviorProfile, performanceDev,
  }
}

/** 探测模式下覆盖 HTML 的查询串（renderer 只读取展示/自测开关）。 */
export function rendererQuery(args: AppArgs): string {
  const query = new URLSearchParams()
  if (args.probe) query.set('probe', '1')
  if (args.selftest !== null) query.set('selftest', args.selftest)
  // 把种子下发给 Renderer：表现层的高频运动也在自己的 RNG 上跑，
  // 只有两进程同种子才能做到"同一次运行逐帧可复现"（跨进程回放对比用）。
  if (args.seed !== null) query.set('seed', String(args.seed))
  // 冻结模式下表现层也要停住自主运动，否则"画在哪"和"窗口在哪"会分叉。
  if (args.frozen) query.set('frozen', '1')
  const text = query.toString()
  return text.length > 0 ? `?${text}` : ''
}

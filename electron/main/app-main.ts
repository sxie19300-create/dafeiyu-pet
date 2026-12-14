// 大肥鱼桌面生命体 · Phase 0.1 最小 Electron 垂直切片入口。
//
// 启动顺序（任何一步失败都在"创建窗口之前"以非零码退出）：
//   1. 解析严格白名单参数
//   2. 拒绝未授权的无沙箱启动
//   3. 计算并断言隔离目录（仓库 local-data 下）
//   4. app.setPath 覆盖 userData / sessionData / crashDumps
//   5. 单实例锁
//   6. 创建**隐藏**窗口 → 启动 native Observer → fail-closed 安全门 → 连续 3 次安全样本后才显示
//
// 权威状态只在本文件持有的这些对象里：WindowManager（窗口/布局）、SafetyGate（安全门）、
// 角色位置与交互模式。Renderer 只读快照 + 上报离散事件。

import { app, globalShortcut, powerMonitor, screen, type BrowserWindow } from 'electron'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type {
  AlphaMaskAtlasUpload,
  AlphaMaskPoseUpdate,
  AlphaMaskUpload,
  AppSnapshot,
  BubbleSnapshot,
  CharacterHitArea,
  CharacterSnapshot,
  DragCheckpoint,
  DropSeverity,
  EmotionType,
  HitReport,
  InputSubmit,
  InteractionMode,
  MetricsSnapshot,
  ObserverSample,
  PositionCheckpoint,
  PuppetPose,
  RendererInteraction,
  SafetyStatus,
  SelftestResult,
} from '../../src/shared/contracts.js'
import { LIMITS } from '../../src/shared/contracts.js'
import { checkpointBoundsFor, normalMoveBounds, normalStageFor } from '../../src/shared/performance.js'
import { MetricsCollector } from './app-metrics.js'
import { createBufferedFileSink, createLogger, safeWrite, swallowStreamErrors } from './app-logger.js'
import { parseArgs, rendererQuery, type AppArgs } from './app-args.js'
import { assertIsolated, findRepoRoot, reportPath, resolveAppPaths, type AppPaths } from './app-paths.js'
import { createTray, EMERGENCY_HOTKEY, type TrayHandle } from './app-tray.js'
import { CursorWatcher } from './input/cursor-watcher.js'
import { CursorStillTracker, type CursorStillSample } from './input/cursor-still-tracker.js'
import { HitTracker } from './input/hit-tracker.js'
import { registerAppIpc, pushSnapshot } from './ipc/app-ipc.js'
import { ObserverClient } from './safety/observer-client.js'
import { SafetyGate } from './safety/safety-gate.js'
import {
  BehaviorEngine,
  CALM_RUNTIME_BEHAVIOR_CONFIG,
  type BehaviorDecision,
} from './services/behavior/behavior-engine.js'
import { deriveBehaviorInputs, localHourOf } from './services/behavior/behavior-inputs.js'
import { LocalMemoryAdapter } from './services/adapters/memory-adapter.js'
import {
  PetAIAdapter,
  type PetContextSnapshot,
} from './services/adapters/pet-ai-adapter.js'
import { SimulationClock } from './services/clock/simulation-clock.js'
import { EmotionEngine, type EmotionEventKind } from './services/emotion/emotion-engine.js'
import {
  buildDiagnosticsBundle,
  exportDiagnosticsToFile,
} from './services/diagnostics/diagnostics-exporter.js'
import { InteractionEngine } from './services/interaction/interaction-engine.js'
import { LifeEngine } from './services/life/life-engine.js'
import { createRng, seedFrom } from './services/life/rng.js'
import { ClockProvider } from './services/perception/clock-provider.js'
import { PowerPerceptionProvider } from './services/perception/power-provider.js'
import { WindowsIdleProvider } from './services/perception/windows-idle-provider.js'
import { WorldBlackboard } from './services/perception/world-blackboard.js'
import { CompanionTimerService } from './services/companion/companion-timer.js'
import {
  DEFAULT_PERFORMANCE_TIMING,
  FAST_DEV_PERFORMANCE_TIMING,
  PerformanceDirector,
  type PerformanceDirectorEvent,
} from './services/performance/performance-director.js'
import { testLocalEndpoint } from './services/adapters/dsh-bridge.js'
import { PersonalityService } from './services/personality/personality-service.js'
import {
  RelationshipEngine,
  type RelationshipEventKind,
} from './services/relationship/relationship-engine.js'
import {
  MAX_RECENT_LIFE_EVENTS,
  type PersistedConfigV1,
  type PersistedLifeEvent,
  type PersistedStateV2,
} from './services/storage/storage-schema.js'
import { StorageService } from './services/storage/storage-service.js'
import { writeAtomicJson } from './services/storage/storage-service.js'
import { DEFAULT_CORE_STATE, StateManager } from './state/state-manager.js'
import { SettingsWindowManager } from './window/settings-window.js'
import { WindowManager } from './window/window-manager.js'

const POLL_INTERVAL_MS = 250
const SNAPSHOT_INTERVAL_MS = LIMITS.snapshotMinIntervalMs
const BUBBLE_PERIOD_MS = 14_000
/** 首次现身后延迟多久打招呼（ms），让用户看清角色落定后再自然开口。 */
const STARTUP_GREETING_DELAY_MS = 2_200
/** 鼠标靠近角色触发主动互动与视线跟随的半径（DIP）。 */
const CURSOR_GAZE_RADIUS_DIP = 360
const CURSOR_NEAR_ENTER_DIP = 135
const CURSOR_NEAR_EXIT_DIP = 195
const CURSOR_NEAR_HOVER_MS = 550
/** 拖动超过该距离才弹出“被拎起来”气泡，避免普通单击闪泡。 */
const DRAG_BUBBLE_THRESHOLD_DIP = 14
/** 定期持久化快照间隔（30s，禁止每帧写盘，SPEC 15 章）。 */
const PERSIST_INTERVAL_MS = 30_000
/** 用户操作后多久内算"用户回来了"（环境输入，用于主动社交权重）。 */
const USER_RETURN_WINDOW_MS = 60_000

/** 可注入的确定性伪随机源（mulberry32）；未给种子时 BehaviorEngine 用 Math.random。 */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296
  }
}

type CrashTrace = {
  crashedAt: number
  reloadedAt: number
  generationBefore: number
  generationAfter: number
  reason: string
}

type RuntimeState = {
  args: AppArgs
  paths: AppPaths
  windowManager: WindowManager
  gate: SafetyGate
  observer: ObserverClient | null
  metrics: MetricsCollector
  tray: TrayHandle | null
  settingsWindow: SettingsWindowManager | null
  generation: number
  startedAt: number
  /** 启动时刻的本地小时（0–24，带小数）：模拟时间从这一刻起推进昼夜。 */
  simStartHour: number
  mode: InteractionMode
  character: { x: number; y: number }
  facing: -1 | 1
  lastHit: { hit: boolean; area: CharacterHitArea }
  bubble: BubbleSnapshot | null
  bubbleCounter: number
  selftest: string | null
  selftestResults: SelftestResult[]
  rendererFps: number
  pollTimer: NodeJS.Timeout | null
  tickTimer: NodeJS.Timeout | null
  metricsTimer: NodeJS.Timeout | null
  persistTimer: NodeJS.Timeout | null
  dirtyPersistTimer: NodeJS.Timeout | null
  storage: StorageService
  config: PersistedConfigV1
  recentLifeEvents: PersistedLifeEvent[]
  lastOfflineSettlementAt: number | null
  shutdownReason: string
  observerFailure: string | null
  lastSnapshotAt: number
  rendererBlocked: boolean
  crash: CrashTrace | null
  tracker: HitTracker
  watcher: CursorWatcher | null
  lastProbeLogAt?: number
  /** 物理矩形交叉校验只在漂移首次出现时记一条，避免刷日志。 */
  physicalMismatchLogged?: boolean
  /** 自有窗口句柄（十六进制），用于让观察器排除自身并供穿透验收比对。 */
  ownHwnd: string
  /** 固定步长模拟时钟（Main 独占；与渲染帧率无关）。 */
  clock: SimulationClock
  /** 权威生命状态（唯一写入口是 StateManager.apply）。 */
  stateManager: StateManager
  /** 唯一行为状态机（唯一允许切换 Activity 的模块）。 */
  behavior: BehaviorEngine
  /** 需求与昼夜节律（只算数值，不决定行为）。 */
  life: LifeEngine
  /** 当前情绪与强度唯一所有者（Phase 4，不读 behavior，防循环自激）。 */
  emotion: EmotionEngine
  /** 角色右键浮层是否打开；打开时禁止按角色轮廓切换穿透，关闭后立即复算。 */
  contextMenuOpen: boolean
  /** 亲密度 bond 唯一所有者（Phase 4）。 */
  relationship: RelationshipEngine
  /** 人格守卫与 V1 演化预留（Phase 4，固定 coreIdentity）。 */
  personality: PersonalityService
  /** 强类型环境事实黑板与最小权限感知提供者（Phase 5）。 */
  blackboard: WorldBlackboard
  clockProvider: ClockProvider
  idleProvider: WindowsIdleProvider
  powerProvider: PowerPerceptionProvider
  companionTimer: CompanionTimerService
  /** AI 回复携带 expressionHint 时的临时表现叠加（不污染权威情绪机）。 */
  aiExpressionOverride: { emotion: EmotionType; untilMs: number } | null
  /** 主动互动、三档模式、防打扰与气泡生命周期引擎（Phase 5）。 */
  interaction: InteractionEngine
  /** 可选 DSH 智能对话适配器（Phase 7，默认关闭，离线自动降级）。 */
  ai: PetAIAdapter
  /** 可选长期记忆适配器（Phase 8，默认关闭，tombstone 防复活，全异步非阻塞）。 */
  memory: LocalMemoryAdapter
  lastDecision: BehaviorDecision
  /**
   * 唯一表演状态表（SPEC 9.6 / ADR-004）：计划生命周期、id 序列、冷却与超时全部由导演拥有。
   * Main 只汇总当下输入并应用导演事件，不另存一份表演状态。
   */
  director: PerformanceDirector
  /** 光标静止时段追踪器（仅在窗口可见且安全门允许时采样）。 */
  cursorTracker: CursorStillTracker
  /** 最近一次有效光标静止样本；不可见/不安全/换代后为 null。 */
  cursorStill: CursorStillSample | null
  /** 最近一次实时系统空闲秒数（仅空闲感知开启且可见时采样，否则 0）。 */
  idleSecondsLive: number
  /** peek 期间用户请求聊天输入：先撤回，待撤回完成后再自动进入 chat-input。 */
  pendingChatInput: boolean
  /** 用户最近一次主动操作的墙钟时刻，用于"用户回来了"这类环境输入。 */
  lastUserActionAt: number
  /** 拖动起点与起始墙钟时刻，用于区分轻柔拖动与粗暴甩动。 */
  dragStartedAt: number
  dragStartPoint: { x: number; y: number }
  dragBubbleShown: boolean
  /** 推送给 Renderer 的单调快照版本（独立推进，避免气泡/交互/视线变化因 1Hz 生命步被丢弃）。 */
  snapshotVersion: number
  /** 上次推送时的气泡 id，用于检测气泡开合即时同步。 */
  lastBubbleId: number
  /** 首次安全放行可见的时刻与问候状态。 */
  firstVisibleAt: number | null
  startupGreeted: boolean
  lastGreetingBucket: string | null
  /** 光标靠近与视线跟随状态（增强活人感）。 */
  cursorNearActive: boolean
  cursorNearSince: number
  cursorGaze: { x: number; y: number } | null
  /** 坏存档回退时熔断自动写盘，避免以空白默认状态覆写原有效数据（SPEC 15 章）。 */
  statePersistenceHalted: boolean
}

/** 进程级单例：Electron 的 ready 事件只应初始化一次。 */
const stateHolder: { current: RuntimeState | null } = { current: null }

function bootstrapArgs(): AppArgs {
  try {
    return parseArgs(process.argv, app.isPackaged)
  } catch (error) {
    const message = error instanceof Error ? error.message : 'arg-unknown'
    safeWrite(text => process.stderr.write(text), `[dafeiyu][fatal] ${message}\n`)
    app.exit(2)
    throw error
  }
}

function assertSandboxPolicy(args: AppArgs): void {
  const unsandboxed = app.commandLine.hasSwitch('no-sandbox') || process.argv.includes('--no-sandbox')
  if (!unsandboxed) return
  if (!args.allowUnsandboxed) {
    // 生产路径绝不允许无沙箱运行（SPEC 16 章）。只有显式声明的开发/CI 轮次才放行。
    safeWrite(text => process.stderr.write(text), '[dafeiyu][fatal] unsandboxed-not-allowed\n')
    app.exit(3)
  }
}

// ---------------------------------------------------------------- 生命周期

const args = bootstrapArgs()
assertSandboxPolicy(args)

// 必须在任何写操作之前挂上：父进程（harness/终端）先退出会导致 EPIPE，
// 没有 error 监听器时它会升级成 uncaughtException，把主进程弹成崩溃框。
swallowStreamErrors(process.stdout)
swallowStreamErrors(process.stderr)

const repoRoot = findRepoRoot(import.meta.url)
const paths = resolveAppPaths(repoRoot, args.probe)
try {
  assertIsolated(paths, repoRoot)
} catch (error) {
  safeWrite(text => process.stderr.write(text), `[dafeiyu][fatal] ${error instanceof Error ? error.message : 'paths'}\n`)
  app.exit(4)
}

app.setPath('userData', paths.userData)
app.setPath('sessionData', paths.sessionData)
app.setPath('crashDumps', paths.crashDumps)
app.setPath('logs', paths.logs)
mkdirSync(paths.logs, { recursive: true })

if (!app.requestSingleInstanceLock()) {
  // 已有实例：立即退出，不抢窗口、不抢焦点。
  app.exit(0)
}

// 兜底：未捕获异常/未处理拒绝不再让 Electron 弹崩溃框。
// 记录到日志后按"非正常退出"处理（退出码 1），保证进程一定收敛，不留下僵尸窗口与子进程。
process.on('uncaughtException', error => {
  try {
    log(`uncaught-exception:${error instanceof Error ? `${error.message}` : String(error)}`.slice(0, 500))
  } catch {
    // 连日志都写不了时只能静默退出，避免二次异常。
  }
  app.exit(1)
})

process.on('unhandledRejection', reason => {
  try {
    log(`unhandled-rejection:${reason instanceof Error ? reason.message : String(reason)}`.slice(0, 500))
  } catch {
    // 同上。
  }
  app.exit(1)
})

app.on('second-instance', (_event, argv, workingDirectory) => {
  // 只记录"是谁又启动了一次"，避免静默忽略导致排查困难；不做任何窗口动作。
  log(`second-instance:${JSON.stringify({ argv: argv.slice(1, 6), workingDirectory }).slice(0, 300)}`)
})

app.on('window-all-closed', () => {
  // 桌宠没有"关闭窗口"语义；窗口被外部销毁时直接退出，避免僵尸进程。
  if (stateHolder.current !== null) shutdown('all-windows-closed')
})

app.on('will-quit', () => {
  globalShortcut.unregisterAll()
})

void app.whenReady().then(() => {
  try {
    start()
  } catch (error) {
    const message = error instanceof Error ? error.message : 'start-failed'
    safeWrite(text => process.stderr.write(text), `[dafeiyu][fatal] ${message}\n`)
    log(`fatal:${message}`)
    app.exit(5)
  }
})

// ---------------------------------------------------------------- 启动

function start(): void {
  // 多屏安全驻留主屏（Phase 5A）：插副屏时锚定主屏并维持全屏 fail-closed；--probe 沿用单屏基线。
  const multiDisplayMode = args.probe ? 'single-only' : 'primary-anchor'
  const windowManager = new WindowManager({
    strategy: args.strategy,
    rendererHtml: paths.rendererHtml,
    preload: paths.preload,
    rendererQuery: rendererQuery(args),
    moveHz: args.moveHz,
    multiDisplayMode,
  })
  const window = windowManager.create()
  const gate = new SafetyGate({
    requiredStreak: 3,
    staleAfterMs: 1200,
    requiredScreenCount: 1,
    multiDisplayMode,
  })
  const metrics = new MetricsCollector()
  const tracker = new HitTracker()
  const storage = new StorageService(paths.userData)
  const loadedConfig = storage.loadConfig()
  const config = loadedConfig.data
  const usePersistentState = !args.probe
  const recovery = usePersistentState ? storage.recoverAndSettleOffline(config.maxOfflineRecoveryMs) : null
  if (recovery?.warning) log(`storage-warning:${recovery.warning}`)
  if (recovery?.settled) log(`offline-settled:ms=${recovery.offlineMs}:energyDelta=${recovery.energyDelta}`)

  const restored = recovery?.state ?? null
  const statePersistenceHalted = recovery?.source === 'corrupt-fallback'
  if (statePersistenceHalted) log('storage-write-halted:corrupt-fallback')
  // 注入持久化的 simulationTimeMs，杜绝重启后首帧时间倒流清空冷却与最短持续窗口。
  const clock = new SimulationClock({
    timeScale: args.timeScale,
    initialSimTimeMs: restored?.simulationTimeMs ?? 0,
  })
  const stateManager = new StateManager(
    restored === null
      ? DEFAULT_CORE_STATE
      : {
          behavior: restored.behavior,
          emotion: restored.emotion,
          needs: restored.needs,
          bond: restored.bond,
          personality: restored.personality,
          simulationTimeMs: restored.simulationTimeMs,
        },
    { initialGeneration: 1 },
  )
  const behaviorRng = args.seed === null ? undefined : mulberry32(args.seed)
  // 统一默认使用 CALM_RUNTIME_BEHAVIOR_CONFIG，不再因 --probe 隐式切换节奏配置；
  // 需要高速行为测试时显式传 --behavior-profile=fast。
  const behaviorConfig = args.behaviorProfile === 'fast' ? undefined : CALM_RUNTIME_BEHAVIOR_CONFIG
  const behavior = restored?.engineSnapshots.behavior
    ? BehaviorEngine.fromSnapshot(restored.engineSnapshots.behavior, behaviorConfig, behaviorRng)
    : new BehaviorEngine(behaviorConfig, behaviorRng)
  const life = new LifeEngine(
    undefined,
    createRng(args.seed ?? seedFrom('dafeiyu-pet')),
    restored === null
      ? undefined
      : {
          cumulativeSleepMs: restored.cumulativeSleepMs ?? 0,
          cumulativeAwakeMs: restored.cumulativeAwakeMs ?? 0,
        },
  )
  const emotion = restored?.engineSnapshots.emotion
    ? EmotionEngine.fromSnapshot(restored.engineSnapshots.emotion)
    : new EmotionEngine()
  const relationship = restored?.engineSnapshots.relationship
    ? RelationshipEngine.fromSnapshot(restored.engineSnapshots.relationship)
    : new RelationshipEngine({ initialBond: restored?.bond ?? DEFAULT_CORE_STATE.bond })
  const personality = new PersonalityService(DEFAULT_CORE_STATE.personality)
  const blackboard = new WorldBlackboard()
  const clockProvider = new ClockProvider(blackboard)
  const idleProvider = new WindowsIdleProvider(blackboard, {
    enabled: config.idlePerceptionEnabled,
    sampler: () => ({
      state: powerMonitor.getSystemIdleState(60),
      idleSeconds: powerMonitor.getSystemIdleTime(),
    }),
  })
  const powerProvider = new PowerPerceptionProvider(blackboard, {
    sampler: () => {
      try { return powerMonitor.isOnBatteryPower() } catch { return false }
    },
    onChange: onBattery => {
      log(`power-state:${onBattery ? 'battery' : 'ac'}`)
      const cur = stateHolder.current
      if (cur && cur.config.batteryAutoSaver) pushSnapshotNow(cur)
    },
  })
  const companionTimer = new CompanionTimerService({
    sedentaryEnabled: config.sedentaryReminder ?? false,
    sedentaryIntervalMin: config.sedentaryIntervalMin ?? 45,
  })
  const interaction = new InteractionEngine(
    { mode: config.activityMode, quietHours: config.quietHours },
    createRng(args.seed ?? seedFrom('dafeiyu-interaction')),
  )
  const ai = new PetAIAdapter({
    enabled: config.ai.enabled,
    endpoint: config.ai.endpoint,
    model: config.ai.model,
    timeoutMs: config.ai.timeoutMs,
  })
  const memory = new LocalMemoryAdapter({
    baseDir: paths.userData,
    enabled: usePersistentState && config.memory.enabled,
    allowRemember: usePersistentState && config.memory.allowRemember,
  })
  if (memory.hasLegacyBackup) log('memory-backup-cleanup-pending')
  if (memory.corruptWarning) log(`memory-warning:${memory.corruptWarning}`)
  const state: RuntimeState = {
    args,
    paths,
    windowManager,
    gate,
    observer: null,
    metrics,
    tray: null,
    settingsWindow: null,
    generation: 1,
    startedAt: Date.now(),
    simStartHour: localHourOf(Date.now()),
    mode: 'none',
    contextMenuOpen: false,
    character: restored !== null && (restored.position.x !== 0 || restored.position.y !== 0)
      ? { x: restored.position.x, y: restored.position.y }
      : { x: 0, y: 0 },
    facing: 1,
    lastHit: { hit: false, area: 'none' },
    bubble: null,
    bubbleCounter: 0,
    selftest: args.selftest,
    selftestResults: [],
    rendererFps: 0,
    pollTimer: null,
    tickTimer: null,
    metricsTimer: null,
    persistTimer: null,
    dirtyPersistTimer: null,
    storage,
    config,
    recentLifeEvents: restored ? [...restored.recentLifeEvents] : [],
    lastOfflineSettlementAt: restored?.lastOfflineSettlementAt ?? null,
    shutdownReason: 'running',
    observerFailure: null,
    lastSnapshotAt: 0,
    rendererBlocked: false,
    crash: null,
    tracker,
    watcher: null,
    ownHwnd: `0x${window.getNativeWindowHandle().readBigUInt64LE(0).toString(16)}`,
    clock,
    stateManager,
    behavior,
    life,
    emotion,
    relationship,
    personality,
    blackboard,
    clockProvider,
    idleProvider,
    powerProvider,
    companionTimer,
    aiExpressionOverride: null,
    interaction,
    ai,
    memory,
    lastDecision: {
      state: 'idle',
      changed: false,
      scores: [],
      action: 'idle',
      reason: 'hold',
    },
    director: new PerformanceDirector(
      // 仅非打包的 --performance-dev=fast 选择缩短阈值；生产默认阈值不受影响。
      args.performanceDev === 'fast' ? FAST_DEV_PERFORMANCE_TIMING : DEFAULT_PERFORMANCE_TIMING,
    ),
    cursorTracker: new CursorStillTracker(),
    cursorStill: null,
    idleSecondsLive: 0,
    pendingChatInput: false,
    lastUserActionAt: 0,
    dragStartedAt: 0,
    dragStartPoint: { x: 0, y: 0 },
    dragBubbleShown: false,
    snapshotVersion: stateManager.version,
    lastBubbleId: -1,
    firstVisibleAt: null,
    startupGreeted: false,
    lastGreetingBucket: null,
    cursorNearActive: false,
    cursorNearSince: 0,
    cursorGaze: null,
    statePersistenceHalted,
  }
  stateHolder.current = state
  // 交互期间不得交还焦点（否则拖动会被自己的 blur 打断成 cancel）。
  windowManager.setInteractionGuard(() => state.mode !== 'none')
  log(`start strategy=${args.strategy} probe=${args.probe} moveHz=${args.moveHz} fps=${args.fps}`)

  const rendererUrl = pathToFileURL(paths.rendererHtml).toString()
  wireWindow(state, window)

  registerAppIpc(
    {
      readSnapshot: () => snapshot(state),
      interact: action => interact(state, action),
      dragCheckpoint: value => dragCheckpoint(state, value),
      hitReport: value => hitReport(state, value),
      inputSubmit: value => inputSubmit(state, value),
      maskUpload: value => maskUpload(state, value),
      maskAtlasUpload: value => maskAtlasUpload(state, value),
      maskPoseUpdate: value => maskPoseUpdate(state, value),
      positionCheckpoint: value => positionCheckpoint(state, value),
      applyHit: value => {
        // 命中判定的权威来源是 Main 的 Mask + 光标轮询；Renderer 上报只做诊断记录，
        // 不允许直接驱动 setIgnoreMouseEvents（否则会与轮询互相打架）。
        state.lastHit = { hit: value.hit, area: value.area }
      },
    },
    { webContents: window.webContents, rendererUrlPrefix: rendererUrl.split('#')[0] ?? rendererUrl },
  )

  state.settingsWindow = new SettingsWindowManager({
    settingsHtml: paths.settingsHtml,
    settingsPreload: paths.settingsPreload,
    handlers: {
      readConfig: () => state.config,
      saveConfig: next => applyConfigUpdate(state, next),
      listMemories: () => state.memory.listAll(),
      addMemory: (category, content) =>
        state.memory.remember({ category, content, approvedByUser: true }),
      updateMemory: (id, content) => state.memory.update(id, content),
      forgetMemory: id => state.memory.forget(id),
      exportMemories: async () => {
        const bundle = await state.memory.exportAll()
        const filePath = join(state.paths.reports, `memory-export-${Date.now()}.json`)
        const saved = writeAtomicJson(filePath, bundle, parsed => parsed)
        return saved.ok ? { ok: true, filePath } : { ok: false, error: saved.error ?? 'export-failed' }
      },
      resetMemories: () => state.memory.resetAll(),
      exportDiagnostics: () => exportDiagnosticsNow(state),
      testAiEndpoint: (endpoint, model) => testLocalEndpoint(endpoint, model, state.config.ai.timeoutMs),
      readCompanionArchive: () => {
        const core = state.stateManager.state
        return {
          needs: core.needs,
          behavior: core.behavior,
          emotion: core.emotion,
          bond: core.bond,
          bondTier: state.relationship.tier,
          cumulativeSleepMs: state.life.cumulativeSleepMs,
          cumulativeAwakeMs: state.life.cumulativeAwakeMs,
          recentLifeEvents: [...state.recentLifeEvents],
          onBattery: state.powerProvider.isOnBattery,
        }
      },
    },
  })

  state.tray = createTray(join(paths.repoRoot, 'dist', 'app', 'assets', 'tray.png'), {
    toggleVisible: () => toggleVisible(state),
    togglePause: () => togglePause(state),
    requestInput: () => requestInput(state),
    recallPerformance: () => recallPerformance(state),
    setActivityMode: mode => {
      applyConfigUpdate(state, Object.freeze({ ...state.config, activityMode: mode }))
    },
    openSettings: () => state.settingsWindow?.open(),
    exportDiagnostics: () => {
      const res = exportDiagnosticsNow(state)
      log(res.ok ? 'diagnostics-exported' : `diagnostics-failed:${res.error ?? 'unknown'}`)
    },
    emergencyHide: () => emergencyHide(state),
    quit: () => shutdown('tray-quit'),
  }, state.gate.status())

  if (!globalShortcut.register(EMERGENCY_HOTKEY, () => emergencyHide(state))) {
    log(`hotkey-failed:${EMERGENCY_HOTKEY}`)
  }

  screen.on('display-metrics-changed', () => onDisplaysChanged(state))
  screen.on('display-added', () => onDisplaysChanged(state))
  screen.on('display-removed', () => onDisplaysChanged(state))
  powerMonitor.on('suspend', () => {
    state.clock.pause('system')
    if (!state.args.probe) persistStateNow(state, false)
    log('system-suspend')
  })
  powerMonitor.on('resume', () => {
    state.clock.resume('system')
    log('system-resume')
  })

  powerMonitor.on('on-battery', () => state.powerProvider.sampleOnce(true))
  powerMonitor.on('on-ac', () => state.powerProvider.sampleOnce(false))

  void window.loadURL(`${rendererUrl}${rendererQuery(args)}`).catch(error => {
    log(`load-failed:${error instanceof Error ? error.message : 'unknown'}`)
    shutdown('load-failed')
  })

  startObserver(state)
  void state.clockProvider.start()
  void state.idleProvider.start()
  void state.powerProvider.start()
  state.watcher = new CursorWatcher({
    tracker: state.tracker,
    windowDip: () => state.windowManager.windowDip,
    interactive: () => !state.rendererBlocked && state.gate.allowsVisible,
    onHitChange: (hit, sample) => {
      // 指针被 Renderer 捕获时（拖动 / 聊天输入），穿透开关必须由捕获方决定：
      // 否则光标一旦滑出角色 Mask，窗口就会变透明，拖动会立刻"脱手"。
      if (state.mode !== 'none' || state.contextMenuOpen) return
      // 强制穿透表演期间，命中轮询绝不能把窗口恢复成可点击（ADR-004 / SPEC 9.6）。
      const performing = state.director.current
      if (performing?.kind === 'cuddle' || performing?.kind === 'peek') return
      // 命中状态变化才切换穿透（Q1/Q2）。
      state.windowManager.setIgnoreMouse(!hit)
      const windowDip = state.windowManager.windowDip
      const cursor = state.watcher?.cachedCursor() ?? screen.getCursorScreenPoint()
      const local = windowDip === null ? null : { x: cursor.x - windowDip.x, y: cursor.y - windowDip.y }
      log(`hit:${hit ? 1 : 0}:cov=${sample.coverage}:in=${sample.insideBounds ? 1 : 0}` +
        (local === null ? '' : `:local=${Math.round(local.x)},${Math.round(local.y)}`))
    },
  })
  state.watcher.start()
  state.pollTimer = setInterval(() => poll(state), POLL_INTERVAL_MS)
  // 主循环降至 10Hz（100ms），交互/气泡/拖拽仍走事件即时响应，空闲唤醒次数降 6×。
  state.tickTimer = setInterval(() => tick(state), 100)
  // 仅探测/生成报告时常驻 1Hz 指标采集，生产默认按需采样，避免 600 点环形缓冲长期驻留。
  if (args.probe || args.report !== null) {
    state.metricsTimer = setInterval(() => metrics.sample(Date.now()), metrics.intervalMs)
  }
  if (usePersistentState) {
    state.persistTimer = setInterval(() => persistStateAsync(state), PERSIST_INTERVAL_MS)
  }

  if (args.durationMs !== null) {
    setTimeout(() => shutdown('duration-elapsed'), args.durationMs)
  }

  // Renderer 崩溃恢复自测：到点后强制崩溃渲染进程，验证代次递增、重载与快照恢复。
  if (args.selftest === 'renderer-crash') {
    setTimeout(() => {
      log('selftest:renderer-crash-begin')
      if (!window.isDestroyed()) window.webContents.forcefullyCrashRenderer()
    }, 6000)
  }

  // 验收截图：只用于 Phase 0.1 的可视证据，不参与产品逻辑。
  if (args.capture !== null) {
    const captureName = args.capture
    setTimeout(() => {
      if (window.isDestroyed()) return
      void window.webContents.capturePage().then(image => {
        const target = join(paths.reports, `${captureName}.png`)
        writeFileSync(target, image.toPNG())
        log(`capture-written:${captureName}`)
      }, error => {
        log(`capture-failed:${error instanceof Error ? error.message : 'unknown'}`)
      })
    }, 7000)
  }
}

function wireWindow(state: RuntimeState, window: BrowserWindow): void {
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', event => { event.preventDefault() })
  window.webContents.on('did-finish-load', () => {
    if (state.rendererBlocked) {
      state.rendererBlocked = false
      applySafety(state, state.gate.invalidateLayout(Date.now()), 'renderer-loaded')
    }
    pushSnapshot(window.webContents, snapshot(state))
    if (state.crash !== null && state.crash.reloadedAt === 0) {
      state.crash.reloadedAt = Date.now()
      log('crash-recovered')
    }
  })
  window.webContents.on('render-process-gone', (_event, details) => {
    // Renderer 崩溃：递增代次、重新加载并要求从 Main 最新快照恢复（SPEC 15 章）。
    const generationBefore = state.generation
    bumpGeneration(state)
    // A renderer restart must not create or clear a user pause or emergency hide.
    state.rendererBlocked = true
    applySafety(state, state.gate.invalidateLayout(Date.now()), 'renderer-gone')
    if (state.args.selftest === 'renderer-crash') {
      state.crash = {
        crashedAt: Date.now(),
        reloadedAt: 0,
        generationBefore,
        generationAfter: state.generation,
        reason: `${details.reason}:${details.exitCode}`,
      }
    }
    log(`render-gone:${details.reason}:${details.exitCode}`)
    try {
      window.webContents.reload()
    } catch {
      shutdown('renderer-gone')
    }
  })
  window.webContents.on('unresponsive', () => {
    state.rendererBlocked = true
    applySafety(state, state.gate.invalidateLayout(Date.now()), 'renderer-unresponsive')
    log('renderer-unresponsive')
  })
  window.webContents.on('responsive', () => {
    if (!state.rendererBlocked || window.webContents.isLoading()) return
    state.rendererBlocked = false
    applySafety(state, state.gate.invalidateLayout(Date.now()), 'renderer-responsive')
  })
  window.webContents.on('console-message', onConsoleMessage(state) as never)
  state.windowManager.browserWindow.on('closed', () => { log('window-closed') })
}

/** 解析 Renderer 的探测遥测行（只认固定前缀，其余一律忽略）。 */
function onConsoleMessage(state: RuntimeState): (...args: unknown[]) => void {
  return (...args: unknown[]): void => {
    if (!state.args.probe) return
    const payload = args[1]
    let message = ''
    if (typeof payload === 'object' && payload !== null && 'message' in payload) {
      const value = (payload as { message: unknown }).message
      if (typeof value === 'string') message = value
    } else if (typeof payload === 'number' && typeof args[2] === 'string') {
      message = args[2]
    }
    if (/^whale-model=(volume|atlas)$/.test(message)) log(message)
    if (message.startsWith('PROBE-FPS ')) {
      const value = Number.parseFloat(message.slice(10))
      state.rendererFps = Number.isFinite(value) ? value : 0
      state.metrics.setRendererFps(state.rendererFps)
      return
    }
    if (message.startsWith('SELFTEST ')) {
      try {
        const parsed: unknown = JSON.parse(message.slice(9))
        if (typeof parsed === 'object' && parsed !== null) {
          const record = parsed as Record<string, unknown>
          const id = record['id']
          const ok = record['ok']
          if (typeof id === 'string' && typeof ok === 'boolean') {
            state.selftestResults.push({
              id: id as SelftestResult['id'],
              ok,
              detail: typeof record['detail'] === 'string' ? record['detail'].slice(0, 400) : '',
              samples: typeof record['samples'] === 'number' ? record['samples'] : 0,
            })
          }
        }
      } catch {
        log('selftest-parse-failed')
      }
    }
  }
}

// ---------------------------------------------------------------- Observer 与安全门

function startObserver(state: RuntimeState): void {
  const own = state.ownHwnd
  const client = new ObserverClient({
    executable: state.paths.nativeObserver,
    ownHandles: [own],
    requestTimeoutMs: 1000,
    readyTimeoutMs: 5000,
    onSample: () => { /* 由 poll() 的返回值驱动；此处不重复计数 */ },
    onFailure: reason => {
      state.observerFailure = reason
      log(`observer-failure:${reason}`)
      applySafety(state, state.gate.evaluate({
        sample: null,
        now: Date.now(),
        expectedLayoutGeneration: state.windowManager.layoutGeneration,
        observerConnected: false,
      }), 'observer-failure')
    },
  })
  state.observer = client
  client.start().then(
    ready => {
      state.observerFailure = null
      log(`observer-ready pid=${ready.pid} dpiAware=${ready.dpiAware}`)
    },
    error => {
      state.observerFailure = error instanceof Error ? error.message : 'start-failed'
      log(`observer-start-failed:${state.observerFailure}`)
      applySafety(state, state.gate.evaluate({
        sample: null,
        now: Date.now(),
        expectedLayoutGeneration: state.windowManager.layoutGeneration,
        observerConnected: false,
      }), 'observer-start-failed')
    },
  )
}

function poll(state: RuntimeState): void {
  const observer = state.observer
  const now = Date.now()
  if (observer === null || !observer.isConnected) {
    applySafety(state, state.gate.evaluate({
      sample: null,
      now,
      expectedLayoutGeneration: state.windowManager.layoutGeneration,
      observerConnected: false,
    }), 'observer-unavailable')
    return
  }
  observer.poll().then(
    sample => {
      state.metrics.setDwmWorkingSet(sample.dwmWorkingSet)
      if (typeof sample.selfWorkingSet === 'number' && typeof sample.selfPrivateBytes === 'number') {
        state.metrics.setObserverMemory(sample.selfWorkingSet, sample.selfPrivateBytes)
      }
      crossCheckPhysical(state, sample)
      const status = state.gate.evaluate({
        sample,
        now: Date.now(),
        expectedLayoutGeneration: state.windowManager.layoutGeneration,
        observerConnected: true,
      })
      applySafety(state, status, status.hideCause)
      applyShow(state)
    },
    error => {
      const reason = error instanceof Error ? error.message : 'poll-failed'
      state.observerFailure = reason
      applySafety(state, state.gate.evaluate({
        sample: null,
        now: Date.now(),
        expectedLayoutGeneration: state.windowManager.layoutGeneration,
        observerConnected: false,
      }), reason)
    },
  )
}

/** 代次推进的唯一入口：app-main 与权威状态里的 generation 必须同步，避免两套代次。 */
function bumpGeneration(state: RuntimeState): void {
  state.generation += 1
  state.contextMenuOpen = false
  // 新代次重新开始表现生命周期：旧表演计划不能跨 Renderer 重载存活。
  // 这里直接丢弃清除事件（新代次 Renderer 加载后会读到不含旧计划的新快照）；冷却与 id 仍留在导演里。
  state.director.clear(Date.now(), 'generation')
  state.cursorTracker.reset()
  state.cursorStill = null
  state.idleSecondsLive = 0
  state.pendingChatInput = false
  try {
    state.stateManager.bumpGeneration()
  } catch (error) {
    log(`generation-bump-failed:${error instanceof Error ? error.message : 'unknown'}`)
  }
}

/**
 * Electron 的 display.bounds 在 `--force-device-scale-factor` 下与 workArea 单位不一致，
 * 用 native Observer 的物理矩形做交叉校验：不一致就记一条脱敏告警（不改判定，只暴露漂移）。
 */
function crossCheckPhysical(state: RuntimeState, sample: ObserverSample): void {
  const screen0 = sample.screens[0]
  if (screen0 === undefined) return
  const layout = state.windowManager.layout
  const dx = Math.abs(screen0.w - layout.screenPx.width)
  const dy = Math.abs(screen0.h - layout.screenPx.height)
  if (dx <= 2 && dy <= 2) {
    state.physicalMismatchLogged = false
    return
  }
  if (state.physicalMismatchLogged) return
  state.physicalMismatchLogged = true
  log(`physical-mismatch:layout=${layout.screenPx.width}x${layout.screenPx.height}` +
    `:observer=${screen0.w}x${screen0.h}:scale=${layout.scaleFactor}`)
}

function applySafety(state: RuntimeState, status: SafetyStatus, cause: string): void {
  if (!state.gate.allowsVisible) {
    // fail-closed：立即隐藏，并清空拖拽/输入/焦点状态与穿透策略。
    if (state.mode !== 'none') {
      state.mode = 'none'
      state.windowManager.setFocusable(false)
    }
    if (state.windowManager.isVisible) {
      state.windowManager.hide()
      log(`hide:${cause}`)
    }
    state.contextMenuOpen = false
    state.pendingChatInput = false
    // 任何清除（含隐藏/暂停/安全门）都必须经导演并推快照（F5）；隐藏后 Renderer 恢复时不得续播旧计划。
    clearPerformance(state, Date.now(), 'hidden')
    state.windowManager.setIgnoreMouse(true)
    state.tracker.reset()
    state.cursorTracker.reset()
    state.cursorStill = null
    state.idleSecondsLive = 0
  }
  state.tray?.refresh(status, state.windowManager.isVisible, state.gate.manualOverride === 'paused', state.config.activityMode)
}

/** 唯一显示入口：放行 + 未显示时才 show，并记录一次可核验的 show 事件。 */
function applyShow(state: RuntimeState): void {
  if (state.rendererBlocked || !state.gate.allowsVisible || state.windowManager.isVisible) return
  state.windowManager.show()
  log(`show:${state.gate.status().phase}:${state.gate.status().safeStreak}`)
}

function onDisplaysChanged(state: RuntimeState): void {
  const changed = state.windowManager.refreshLayout()
  if (!changed) return
  // 布局/缩放变化：立即作废旧交互、隐藏并重新累计安全样本。
  bumpGeneration(state)
  state.mode = 'none'
  state.windowManager.setFocusable(false)
  state.windowManager.hide()
  const status = state.gate.invalidateLayout(Date.now())
  log('display-changed')
  state.tray?.refresh(status, false, state.gate.manualOverride === 'paused', state.config.activityMode)
}

// ---------------------------------------------------------------- 每帧推进（Main 权威）

function updateCursorPresence(state: RuntimeState, now: number, hourOfDay: number): void {
  if (!state.gate.allowsVisible || !state.windowManager.isVisible || state.mode !== 'none') {
    state.cursorGaze = null
    state.cursorNearActive = false
    state.cursorNearSince = 0
    return
  }
  const cursor = state.watcher?.cachedCursor() ?? screen.getCursorScreenPoint()
  const dx = cursor.x - state.character.x
  const dy = cursor.y - state.character.y
  const dist = Math.hypot(dx, dy)
  if (dist <= CURSOR_GAZE_RADIUS_DIP) {
    state.cursorGaze = {
      x: clamp(dx / 200, -1, 1),
      y: clamp(dy / 200, -0.8, 0.8),
    }
  } else {
    state.cursorGaze = null
  }
  if (state.args.probe || state.args.frozen || state.director.current !== null) return
  if (dist <= CURSOR_NEAR_ENTER_DIP) {
    if (state.cursorNearSince === 0) state.cursorNearSince = now
    if (!state.cursorNearActive && now - state.cursorNearSince >= CURSOR_NEAR_HOVER_MS) {
      state.cursorNearActive = true
      state.interaction.tryProactive({
        trigger: 'cursor-near',
        nowMs: now,
        hourOfDay,
        allowsVisible: state.gate.allowsVisible,
      })
    }
  } else if (dist >= CURSOR_NEAR_EXIT_DIP) {
    state.cursorNearActive = false
    state.cursorNearSince = 0
  }
}

/**
 * 表演总开关：frozen 永远关闭；默认 probe 关闭以保持既有几何/穿透验收；
 * 仅非打包（打包时参数解析已拒绝）`--performance-dev=fast` 可在 probe 下启用；正常模式启用。
 */
function performancesEnabled(state: RuntimeState): boolean {
  return !state.args.frozen && (!state.args.probe || state.args.performanceDev !== null)
}

/** 实时系统空闲秒数（仅用于触发/结束空闲类表演）；关闭空闲感知或坏值一律 0。不读取键盘内容。 */
function sampleIdleSeconds(state: RuntimeState): number {
  if (!state.config.idlePerceptionEnabled) return 0
  try {
    const seconds = powerMonitor.getSystemIdleTime()
    return typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0 ? seconds : 0
  } catch {
    return 0
  }
}

/** 进入聊天输入模式的唯一入口：捕获鼠标/焦点、切 mode 并立即推快照。 */
function enterChatInput(state: RuntimeState, now: number): void {
  state.pendingChatInput = false
  state.mode = 'chat-input'
  // 输入期间同样捕获指针与焦点：用户要能点输入框、按 Enter。
  state.windowManager.setIgnoreMouse(false)
  // 只有显式进入聊天输入模式才允许窗口获取焦点（SPEC 12.1.1）。
  state.windowManager.setFocusable(true)
  log(`input-mode-on:${now}`)
  pushSnapshotNow(state, now)
}

/**
 * 应用导演事件的全部 Main 副作用（tick 返回与即时交互共用同一条路径）：
 * - start：中断气泡、强制穿透（cuddle/peek）、写日志、推快照；
 * - phase：写日志、推快照（Renderer 只从快照读取新阶段）；
 * - clear：结束强制穿透后重采样命中、**任何原因都推快照**（F5）、必要时在撤回完成后进入 chat-input。
 *
 * 不在这里写入生命/行为状态，也不直接切到 dragged / chat-input（peek 的撤回引导例外）。
 */
function applyPerformanceEvents(state: RuntimeState, events: readonly PerformanceDirectorEvent[], now: number): void {
  for (const event of events) {
    if (event.type === 'start') {
      const plan = event.plan
      state.interaction.interrupt()
      state.bubble = null
      state.lastBubbleId = -1
      // 抱鼠标/窥边期间窗口整体鼠标穿透；tumble 不改变普通穿透策略。
      if (plan.kind === 'cuddle' || plan.kind === 'peek') state.windowManager.setIgnoreMouse(true)
      if (plan.kind === 'tumble') {
        log(`performance:tumble:${plan.severity}:dir=${plan.direction}:${plan.durationMs}ms`)
      } else if (plan.kind === 'cuddle') {
        // 原始光标坐标只允许出现在探测/开发验收日志里；生产日志只保留侧别与时长。
        const debugCursor = (state.args.probe || state.args.performanceDev !== null)
          ? `:cursor=${plan.cursor.x},${plan.cursor.y}`
          : ''
        log(`performance:cuddle:start:side=${plan.side}${debugCursor}:${plan.durationMs}ms`)
      } else {
        log(`performance:peek:start:side=${plan.side}:phase=${plan.phase}:id=${plan.id}`)
      }
      pushSnapshotNow(state, now)
      continue
    }
    if (event.type === 'phase') {
      log(`performance:peek:phase:${event.from}->${event.to}:${event.reason}:id=${event.plan.id}`)
      pushSnapshotNow(state, now)
      continue
    }
    const previous = event.previous
    log(`performance:${previous.kind}:cleared:${event.reason}`)
    // 强制穿透表演清除后（mode 仍为 none 且菜单未开）立刻按当前 Mask 重采样命中并恢复普通穿透策略。
    // 同一 tick 若导演紧接着启动 peek，onHitChange 会因当前计划是 peek 直接返回，随后 start 再次强制穿透。
    if ((previous.kind === 'cuddle' || previous.kind === 'peek') && state.mode === 'none' && !state.contextMenuOpen) {
      state.watcher?.sampleOnce(true)
    }
    // 任何清除都必须推快照（F5）：隐藏/暂停/菜单/超时/设置关闭/换代外的清除都不能让 Renderer 停在旧计划上。
    pushSnapshotNow(state, now)
    // 窥边撤回完成且用户在等待输入：此时才进入 chat-input，避免 MovementEngine 的 mode 冻结先于 guide 生效。
    if (event.reason === 'retreated' && state.pendingChatInput) {
      state.pendingChatInput = false
      enterChatInput(state, now)
    } else if (previous.kind === 'peek') {
      // 窥边因隐藏/安全门/召回/AI 回复等非“撤回完成”原因结束时，之前排队的输入请求作废，
      // 避免标志泄漏到下一次完全无关的窥边结束后突然切进输入模式。
      state.pendingChatInput = false
    }
  }
}

/**
 * 结束当前短时表演（唯一入口是导演；这里只应用其清除事件）。
 * 任何原因的清除都会经 applyPerformanceEvents 推快照；Renderer 收到 null 后回到正常待机。
 */
function clearPerformance(state: RuntimeState, now: number, reason: string): boolean {
  const event = state.director.clear(now, reason)
  if (event === null) return false
  applyPerformanceEvents(state, [event], now)
  return true
}

/**
 * 由 Main 响应 Renderer 的离散落地描述，请导演启动落地摔跤表演。
 * 是否允许由 Main 先按门禁判断；计划本身仍由导演创建（导演是唯一状态表）。
 */
function startTumblePerformance(
  state: RuntimeState,
  now: number,
  severity: DropSeverity,
  direction: -1 | 1,
): boolean {
  // probe 默认拒绝保持原行为，probe+dev 允许；frozen 永远拒绝。
  if (!performancesEnabled(state)) return false
  // 菜单打开时用户正在操作菜单（F4）或模式非 none 时拒绝；已有任何表演时不允许叠加。
  if (state.mode !== 'none' || !state.gate.allowsVisible || state.contextMenuOpen) return false
  if (state.director.current !== null) return false
  const plan = state.director.beginTumble(now, severity, direction, true)
  if (plan === null) return false
  applyPerformanceEvents(state, [{ type: 'start', plan }], now)
  return true
}

function tick(state: RuntimeState): void {
  const now = Date.now()
  const elapsed = now - state.startedAt
  advanceSimulation(state, now)
  // 位置权威来自 Renderer 的节流检查点（SPEC 2.2：高频局部运动属 Renderer）；
  // Main 只负责夹取到活动区、记录朝向、并据此移动原生窗口（B 策略）。
  if (state.args.frozen) state.character = stageCenter(state)
  state.windowManager.applyCharacter(state.character, now, state.mode === 'dragged')

  // 可见性口径：安全门放行 + 窗口已显示 + Renderer 未阻塞。
  const visible = state.gate.allowsVisible && state.windowManager.isVisible && !state.rendererBlocked
  if (visible && state.firstVisibleAt === null) state.firstVisibleAt = now

  state.interaction.tick(now, state.gate.allowsVisible)

  // 光标静止与实时系统空闲采样：仅在可见且安全门允许时进行；否则重置追踪，不续接旧静止时段。
  // 只保留聚合读数（stillMs / idleSeconds），不记录原始光标轨迹或键盘内容。
  if (visible && state.gate.allowsVisible) {
    const point = state.watcher?.cachedCursor(150) ?? screen.getCursorScreenPoint()
    state.cursorStill = state.cursorTracker.sample(point, now)
    state.idleSecondsLive = sampleIdleSeconds(state)
  } else {
    state.cursorTracker.reset()
    state.cursorStill = null
    state.idleSecondsLive = 0
  }

  // 导演是唯一表演状态表：Main 只汇总当下输入并应用它返回的离散事件。
  // 到时、进入其它交互模式、菜单/气泡/隐藏/设置关闭等清除判定全部由导演完成，
  // 这是本地表现覆盖，不调用 BehaviorEngine，也不写 stateManager。
  const directorEvents = state.director.tick({
    nowMs: now,
    generation: state.generation,
    visible,
    mode: state.mode,
    contextMenuOpen: state.contextMenuOpen,
    hasBubble: state.interaction.currentBubble !== null,
    activityMode: state.interaction.mode,
    proactiveEnabled: state.config.proactivePerformanceEnabled !== false,
    idleHideEnabled: state.config.idleHideEnabled !== false,
    idlePerceptionEnabled: state.config.idlePerceptionEnabled,
    idleSeconds: state.idleSecondsLive,
    behavior: state.stateManager.state.behavior,
    cursor: state.cursorStill?.point ?? null,
    cursorStill: state.cursorStill,
    character: state.character,
    layout: state.windowManager.layout,
    characterScale: state.config.characterScale ?? 1,
    probeOrFrozen: !performancesEnabled(state),
  })
  applyPerformanceEvents(state, directorEvents, now)

  const world = state.blackboard.snapshot(now)
  const hourOfDay = world.clock?.value.hour ?? localHourOf(now)
  const bucket = world.clock?.value.bucket ?? null
  updateCursorPresence(state, now, hourOfDay)

  // 表演期间不发起主动气泡、问候或陪伴提醒（开始表演时已中断当前气泡）。
  // 每次判断都取当下的导演状态：同一 tick 内可能先后发生 clear 与 start。
  const performanceActive = state.director.current !== null
  const companionAlert = state.companionTimer.tick(
    now,
    !state.args.probe && visible && state.interaction.mode !== 'quiet' && !performanceActive,
  )
  if (companionAlert !== null && !performanceActive) {
    state.interaction.speakDirect(companionAlert.text, now, 6_000)
    recordLifeEvent(state, 'companion', companionAlert.kind)
  }

  const silenceThresholdMs = state.interaction.mode === 'lively' ? 24_000 : 42_000
  const lastActiveRef = state.lastUserActionAt > 0 ? state.lastUserActionAt : (state.firstVisibleAt ?? state.startedAt)
  if (!state.args.probe && visible && !performanceActive && !state.startupGreeted && state.firstVisibleAt !== null &&
      now - state.firstVisibleAt >= STARTUP_GREETING_DELAY_MS) {
    state.startupGreeted = true
    state.lastGreetingBucket = bucket
    state.interaction.tryProactive({
      trigger: 'time-greeting',
      nowMs: now,
      hourOfDay,
      allowsVisible: state.gate.allowsVisible,
    })
  } else if (!state.args.probe && visible && !performanceActive && bucket !== null && state.lastGreetingBucket !== null &&
      bucket !== state.lastGreetingBucket) {
    state.lastGreetingBucket = bucket
    state.interaction.tryProactive({
      trigger: 'time-greeting',
      nowMs: now,
      hourOfDay,
      allowsVisible: state.gate.allowsVisible,
    })
  } else if (world.idle?.value.justReturned && !performanceActive) {
    state.interaction.tryProactive({
      trigger: 'user-return',
      nowMs: now,
      hourOfDay,
      allowsVisible: state.gate.allowsVisible,
    })
  } else if (!state.args.probe && !performanceActive && elapsed > BUBBLE_PERIOD_MS && now - lastActiveRef >= silenceThresholdMs) {
    state.interaction.tryProactive({
      trigger: 'long-no-interaction',
      nowMs: now,
      hourOfDay,
      allowsVisible: state.gate.allowsVisible,
    })
  }
  state.bubble = state.interaction.toBubbleSnapshot({ x: 0, y: 0 })

  const bubbleId = state.bubble?.id ?? -1
  const bubbleChanged = bubbleId !== state.lastBubbleId
  if (bubbleChanged) {
    state.lastBubbleId = bubbleId
    pushSnapshotNow(state, now)
  } else if (now - state.lastSnapshotAt >= SNAPSHOT_INTERVAL_MS) {
    if (state.bubble !== null || state.cursorGaze !== null) {
      state.snapshotVersion = Math.max(state.snapshotVersion + 1, state.stateManager.version)
    }
    state.lastSnapshotAt = now
    pushSnapshot(state.windowManager.browserWindow.webContents, snapshot(state))
  }

  // 探测模式：每 500ms 输出一行可被验收 harness 解析的真实几何（窗口 + Mask + 命中）。
  if (state.args.probe && now - (state.lastProbeLogAt ?? 0) >= 500) {
    state.lastProbeLogAt = now
    const bounds = state.windowManager.actualBounds()
    const mask = state.tracker.maskRect()
    const safety = state.gate.status()
    if (bounds !== null) {
      log(`probe:win=${bounds.x},${bounds.y},${bounds.width},${bounds.height}` +
        (mask === null
          ? ':mask=none'
          : `:mask=${Math.round(mask.x)},${Math.round(mask.y)},${Math.round(mask.width)},${Math.round(mask.height)}`) +
        `:hit=${state.tracker.hitState ? 1 : 0}:hwnd=${state.ownHwnd}` +
        `:phase=${safety.phase}:streak=${safety.safeStreak}:quns=${safety.quns}:dpi-scale=${state.windowManager.layout.scaleFactor}:cause=${safety.hideCause}`)
    }
  }
}

/**
 * 推进模拟时间并驱动唯一行为状态机。
 *
 * 边界（SPEC 2.2 / 9.1）：
 *   - 只有本函数把 BehaviorEngine 的决策写进权威状态，且必须经 `StateManager.apply`；
 *   - 行为切换失败（校验拒绝）只记日志，不让主循环崩掉；
 *   - 渲染帧率与这里无关：模拟按固定步长推进，掉帧只会丢表现、不会丢生活时间。
 */
function advanceSimulation(state: RuntimeState, now: number): void {
  const steps = state.clock.advanceTo(now)
  if (steps.length === 0) return
  // 昼夜必须跟着**模拟时间**走，而不是墙上时钟：
  // 否则 --time-scale=60 跑 4 小时虚拟时间，作息仍停在同一个小时上，
  // 节律与真实时间尺度上的长时观察就失去意义（实测 3 虚拟小时里节律完全不变）。
  const baseHour = state.simStartHour
  const circadianShift = state.config.circadianShiftHours
  for (const step of steps) {
    const rawHour = baseHour + step.simTimeMs / 3_600_000 + circadianShift
    const hourOfDay = ((rawHour % 24) + 24) % 24
    const core = state.stateManager.state
    const traits = core.personality.traits
    // 单向数据流（DAG）：需求 → 关系 → 情绪（不读 behavior）→ 行为决策 → 权威状态一次提交。
    const lifeSnapshot = state.life.step({
      needs: core.needs,
      behavior: core.behavior,
      simTimeMs: step.simTimeMs,
      deltaMs: step.deltaMs,
      hourOfDay,
    })
    const relSnapshot = state.relationship.step({
      simTimeMs: step.simTimeMs,
      deltaMs: step.deltaMs,
      traits,
    })
    const emotionSnapshot = state.emotion.step({
      needs: lifeSnapshot.needs,
      bond: relSnapshot.bond,
      traits,
      simTimeMs: step.simTimeMs,
      deltaMs: step.deltaMs,
    })
    const worldSnap = state.blackboard.snapshot(now)
    const userReturned =
      (worldSnap.idle?.value.justReturned === true) ||
      (state.lastUserActionAt > 0 && now - state.lastUserActionAt < USER_RETURN_WINDOW_MS)
    const decision = state.behavior.update(
      deriveBehaviorInputs({
        simTimeMs: step.simTimeMs,
        state: {
          ...core,
          needs: lifeSnapshot.needs,
          emotion: emotionSnapshot.emotion,
          bond: relSnapshot.bond,
        },
        emotionIntensity: emotionSnapshot.intensity,
        interactionMode: state.mode,
        hourOfDay,
        userReturned,
        activityMode: state.interaction.mode,
      }),
    )
    state.lastDecision = decision
    // 一个模拟步只写一次权威状态：需求 + 情绪 + 亲密度 + 模拟时间 +（可能变化的）行为。
    const patch: {
      needs: typeof lifeSnapshot.needs
      emotion: typeof emotionSnapshot.emotion
      bond: number
      simulationTimeMs: number
      behavior?: BehaviorDecision['state']
    } = {
      needs: lifeSnapshot.needs,
      emotion: emotionSnapshot.emotion,
      bond: relSnapshot.bond,
      simulationTimeMs: step.simTimeMs,
    }
    if (decision.changed) patch.behavior = decision.state
    try {
      state.stateManager.apply(patch, decision.changed ? decision.reason : 'life-tick')
      if (emotionSnapshot.changed) log(`emotion:${emotionSnapshot.emotion}:${emotionSnapshot.reason}`)
      if (decision.changed) {
        log(`behavior:${decision.state}:${decision.reason}`)
        recordLifeEvent(state, 'behavior', `${decision.state}:${decision.reason}`)
        // 行为切换仅做防抖异步落盘，彻底消除热路径同步 fsync 阻塞。
        if (!state.args.probe) schedulePersistState(state)
        // 表演期间不发起主动气泡：行为切换触发的主动对话同样让位于当前表演（F3 同类防线）。
        if (state.director.current === null) {
          state.interaction.tryProactive({
            trigger: 'behavior-event',
            nowMs: now,
            hourOfDay,
            allowsVisible: state.gate.allowsVisible,
            behavior: decision.state,
          })
        }
      }
    } catch (error) {
      log(`life-apply-rejected:${error instanceof Error ? error.message : 'unknown'}`)
    }
  }
}

/** 冻结移动时的固定锚点：活动区中心（供可重复的几何/穿透验收）。 */
function stageCenter(state: RuntimeState): { x: number; y: number } {
  const stage = state.windowManager.layout.stageDip
  return {
    x: Math.round(stage.x + stage.width / 2),
    y: Math.round(stage.y + stage.height / 2),
  }
}

// ---------------------------------------------------------------- 快照

/** 立即递增快照版本并推送给 Renderer（用于气泡开合、交互模式切换等低延迟响应）。 */
function pushSnapshotNow(state: RuntimeState, now = Date.now()): void {
  state.snapshotVersion = Math.max(state.snapshotVersion + 1, state.stateManager.version)
  state.lastSnapshotAt = now
  pushSnapshot(state.windowManager.browserWindow.webContents, snapshot(state))
}

function snapshot(state: RuntimeState): AppSnapshot {
  const layout = state.windowManager.layout
  const local = state.windowManager.localCharacter(state.character)
  const pose = poseFor(state)
  const character: CharacterSnapshot = {
    x: local.x,
    y: local.y,
    facing: state.facing,
    scale: state.config.characterScale ?? 1,
    pose,
  }
  const bubble: BubbleSnapshot | null = state.bubble === null
    ? null
    : {
        ...state.bubble,
        anchor: { x: Math.round(local.x), y: Math.round(local.y - 98) },
      }
  const currentMetrics: MetricsSnapshot | null = state.args.probe ? state.metrics.latest : null
  const version = Math.max(state.snapshotVersion, state.stateManager.version)
  state.snapshotVersion = version
  const effectiveRenderMode: 'webgl' | '2d-lite' =
    state.config.renderMode === '2d-lite' || (state.config.batteryAutoSaver && state.powerProvider.isOnBattery)
      ? '2d-lite'
      : 'webgl'
  const core = state.stateManager.state
  return {
    // 版本号单调递增：权威状态或气泡/交互态变更均会推进，防止 Renderer 丢弃新气泡。
    version,
    generation: state.generation,
    strategy: state.args.strategy,
    layout,
    renderMode: effectiveRenderMode,
    characterScale: state.config.characterScale ?? 1,
    soundEnabled: state.config.soundEnabled === true && state.interaction.mode !== 'quiet' && state.gate.allowsVisible,
    lifeSummary: {
      needs: core.needs,
      emotion: core.emotion,
      emotionIntensity: state.emotion.intensity,
      bond: core.bond,
      bondTier: state.relationship.tier,
      behavior: core.behavior,
      cumulativeSleepMs: state.life.cumulativeSleepMs,
      cumulativeAwakeMs: state.life.cumulativeAwakeMs,
      pomodoroRemainingMs: state.companionTimer.pomodoroRemainingMs(),
      onBattery: state.powerProvider.isOnBattery,
    },
    safety: state.gate.status(),
    character,
    bubble,
    mode: state.mode,
    performance: state.director.current,
    // 仅开发/探测模式输出聚合诊断（光标静止毫秒、系统空闲秒），不含原始轨迹或键盘内容。
    performanceDebug: (state.args.probe || state.args.performanceDev !== null)
      ? Object.freeze({ cursorStillMs: state.cursorStill?.stillMs ?? 0, idleSeconds: state.idleSecondsLive })
      : null,
    metrics: currentMetrics,
    selftest: state.selftest,
  }
}

function poseFor(state: RuntimeState): PuppetPose {
  const elapsed = Date.now() - state.startedAt
  const phase = (elapsed % 4000) / 4000
  const breathe = 0.5 + 0.5 * Math.sin(phase * Math.PI * 2)
  const blink = (elapsed % 5200) < 140 ? 1 : 0
  // 交互模式覆盖视觉表现（SPEC 9.1），但不得创建第二套行为状态机。
  const action = state.mode === 'dragged'
    ? 'dragged'
    : state.mode === 'chat-input'
      ? 'talk'
      : state.director.current?.kind === 'tumble'
        ? 'tumble'
        : state.director.current?.kind === 'cuddle'
          ? 'cuddle'
          : state.director.current?.kind === 'peek'
            ? 'peek'
            : state.lastDecision.action
  const override = state.aiExpressionOverride
  const emotion = override && Date.now() < override.untilMs
    ? override.emotion
    : state.stateManager.state.emotion
  const emotionIntensity = state.mode === 'chat-input' ? 0.6 : state.emotion.intensity
  const gaze = state.cursorGaze !== null && action !== 'sleep'
    ? state.cursorGaze
    : { x: state.facing * 0.4, y: Math.sin(elapsed / 1200) * 0.3 }
  return {
    expression: state.mode === 'chat-input' ? 'curious' : emotion,
    emotionIntensity,
    action,
    gaze,
    mouthOpen:
      state.mode === 'chat-input'
        ? 0.2 + 0.2 * breathe
        : (state.interaction.currentBubble?.mouthOpen ?? 0),
    bodyLean: state.facing * 0.05,
    bounce: blink === 1 ? 0.12 : breathe * 0.06,
  }
}

// ---------------------------------------------------------------- 用户交互

function interact(state: RuntimeState, action: RendererInteraction): boolean {
  if (action.generation !== state.generation) return false
  const now = Date.now()
  state.lastUserActionAt = now
  if (state.args.probe) log(`interact:${action.kind}${action.kind === 'poke' ? `:${action.area}` : ''}`)
  switch (action.kind) {
    case 'press': {
      if (state.mode !== 'none' || !state.gate.allowsVisible) return false
      const current = state.director.current
      if (current?.kind === 'peek') {
        // 窥边期间窗口强制穿透；若仍收到按下（例如直接 IPC），只唤醒撤回，不进入拖拽。
        const event = state.director.wake(now, 'user-press')
        if (event !== null) applyPerformanceEvents(state, [event], now)
        return false
      }
      // 用户按下优先于一切表演：先经导演清除当前计划（tumble/cuddle），再进入 dragged。
      clearPerformance(state, now, 'user-press')
      state.mode = 'dragged'
      state.dragStartedAt = now
      state.dragStartPoint = { x: state.character.x, y: state.character.y }
      state.dragBubbleShown = false
      // 指针捕获：拖动期间不让穿透跟着 Mask 走，否则光标一出轮廓就脱手。
      state.windowManager.setIgnoreMouse(false)
      pushSnapshotNow(state, now)
      return true
    }
    case 'release': {
      if (state.mode !== 'dragged') return false
      state.mode = 'none'
      state.windowManager.releaseFocus()
      state.watcher?.sampleOnce(true)
      const dx = state.character.x - state.dragStartPoint.x
      const dy = state.character.y - state.dragStartPoint.y
      const dist = Math.hypot(dx, dy)
      const durationMs = Math.max(1, now - state.dragStartedAt)
      const rough = dist >= 180 && dist / durationMs > 0.65
      applyInteractionEvent(state, rough ? 'rough-drag' : 'gentle-drag', rough ? 'rough-drag' : 'gentle-drag')
      if (!state.args.probe && dist >= DRAG_BUBBLE_THRESHOLD_DIP) {
        state.interaction.onDragEnd(rough, state.stateManager.state.emotion, now)
        state.bubble = state.interaction.toBubbleSnapshot({ x: 0, y: 0 })
        state.lastBubbleId = state.bubble?.id ?? -1
      }
      pushSnapshotNow(state, now)
      return true
    }
    case 'landed': {
      // Renderer 只报告“拖拽后的停稳”（离散事件）；是否开始表演、持续多久由 Main 决定。
      // probe/frozen 下不启用新表演（probe+performance-dev 例外），避免改变既有几何/穿透验收；
      // 菜单打开/模式非 none/已有表演时由 startTumblePerformance 拒绝（F4）。
      return startTumblePerformance(state, now, action.severity, action.direction)
    }
    case 'peek-arrived': {
      // Renderer 只上报到达；id/phase 校验与状态迁移由导演负责，过期回报返回 false 不改状态。
      const event = state.director.handlePeekArrived(now, action.id)
      if (event === null) return false
      applyPerformanceEvents(state, [event], now)
      return true
    }
    case 'peek-retreated': {
      // 撤回完成才会清除计划并开始窥边冷却；若用户在等聊天输入，由清除事件触发 enterChatInput。
      const event = state.director.handlePeekRetreated(now, action.id)
      if (event === null) return false
      applyPerformanceEvents(state, [event], now)
      return true
    }
    case 'cancel': {
      const previous = state.mode
      state.mode = 'none'
      state.pendingChatInput = false
      if (previous === 'chat-input') state.windowManager.setFocusable(false)
      state.windowManager.releaseFocus()
      state.watcher?.sampleOnce(true)
      if (previous !== 'none') pushSnapshotNow(state, now)
      return previous !== 'none'
    }
    case 'request-input': {
      if (state.mode !== 'none' || !state.gate.allowsVisible) return false
      const current = state.director.current
      if (current?.kind === 'peek') {
        // 窥边期间不立即切 mode：MovementEngine 的 mode 冻结会先于 guide 生效，角色会停在边缘。
        // 先由导演切到 retreat 并排队，待 peek-retreated 清除计划的同一路径自动进入 chat-input。
        // 此处返回 false：Renderer 不会立即开输入框，稍后从新快照的 mode 变化同步打开。
        if (current.phase !== 'retreat') {
          const event = state.director.wake(now, 'request-input')
          if (event !== null) applyPerformanceEvents(state, [event], now)
        }
        state.pendingChatInput = true
        pushSnapshotNow(state, now)
        return false
      }
      // 抱鼠标/落地表演先清除再按原路径进入输入；clearPerformance 总会推快照。
      if (current !== null) clearPerformance(state, now, 'request-input')
      enterChatInput(state, now)
      return true
    }
    case 'finish-input': {
      if (state.mode !== 'chat-input') return false
      state.mode = 'none'
      state.pendingChatInput = false
      state.windowManager.setFocusable(false)
      state.windowManager.releaseFocus()
      state.watcher?.sampleOnce(true)
      pushSnapshotNow(state, now)
      return true
    }
    case 'poke': {
      // 表演期间的用户操作先清计划，避免气泡/新状态与表演叠加（F3 主进程防御）。
      if (state.director.current !== null) clearPerformance(state, now, 'user-action')
      const pokeKind = pokeEventKindFor(action.area)
      applyInteractionEvent(state, pokeKind, pokeKind)
      state.interaction.onPoke(action.area, state.stateManager.state.emotion, now)
      state.bubble = state.interaction.toBubbleSnapshot({ x: 0, y: 0 })
      state.lastBubbleId = state.bubble?.id ?? -1
      pushSnapshotNow(state, now)
      return true
    }
    case 'interrupt-bubble': {
      const interrupted = state.interaction.interrupt()
      state.bubble = null
      state.lastBubbleId = -1
      if (interrupted) pushSnapshotNow(state, now)
      return interrupted
    }
    case 'cursor-near': {
      // 表演期间不发起新的主动气泡（Renderer 侧节流可能滞后，Main 侧再守一道）。
      if (state.director.current !== null) return false
      const worldSnap = state.blackboard.snapshot(now)
      state.interaction.tryProactive({
        trigger: 'cursor-near',
        nowMs: now,
        hourOfDay: worldSnap.clock?.value.hour ?? localHourOf(now),
        allowsVisible: state.gate.allowsVisible,
      })
      state.bubble = state.interaction.toBubbleSnapshot({ x: 0, y: 0 })
      state.lastBubbleId = state.bubble?.id ?? -1
      pushSnapshotNow(state, now)
      return true
    }
    case 'feed':
    case 'play-care':
    case 'nap':
    case 'pet-hold': {
      // 任一照料操作在表演中到达：先经导演清除计划并恢复命中，再处理照料气泡与新行为（F3）。
      if (state.director.current !== null) clearPerformance(state, now, 'user-action')
      const core = state.stateManager.state
      const simTimeMs = core.simulationTimeMs
      if (action.kind === 'feed') {
        const nextNeeds = { ...core.needs, energy: clamp(core.needs.energy + 18, 0, 100), boredom: clamp(core.needs.boredom - 6, 0, 100) }
        try { state.stateManager.apply({ needs: nextNeeds }, 'care:feed') } catch { /* ignore */ }
        applyInteractionEvent(state, 'poke-head', 'poke-head')
      } else if (action.kind === 'play-care') {
        const nextNeeds = { ...core.needs, boredom: clamp(core.needs.boredom - 22, 0, 100), socialNeed: clamp(core.needs.socialNeed - 15, 0, 100) }
        try { state.stateManager.apply({ needs: nextNeeds }, 'care:play') } catch { /* ignore */ }
        applyInteractionEvent(state, 'play-session', 'play-burst')
        state.behavior.interrupt('play', simTimeMs, 'interaction')
      } else if (action.kind === 'nap') {
        state.behavior.interrupt('sleep', simTimeMs, 'interaction')
      } else {
        applyInteractionEvent(state, 'gentle-drag', 'poke-head')
      }
      state.interaction.onCareAction(action.kind, now)
      state.bubble = state.interaction.toBubbleSnapshot({ x: 0, y: 0 })
      state.lastBubbleId = state.bubble?.id ?? -1
      recordLifeEvent(state, 'care', action.kind)
      if (!state.args.probe) schedulePersistState(state)
      pushSnapshotNow(state, now)
      return true
    }
    case 'open-settings': {
      state.settingsWindow?.open()
      return true
    }
    case 'toggle-pause': {
      togglePause(state)
      return true
    }
    case 'start-pomodoro': {
      state.companionTimer.startPomodoro(now, 25)
      state.interaction.speakDirect('好呀！25 分钟专注番茄钟开始，我乖乖安静陪你～', now, 4_200)
      state.bubble = state.interaction.toBubbleSnapshot({ x: 0, y: 0 })
      state.lastBubbleId = state.bubble?.id ?? -1
      pushSnapshotNow(state, now)
      return true
    }
    case 'context-menu-open': {
      if (!state.gate.allowsVisible || state.mode !== 'none') return false
      const current = state.director.current
      if (current?.kind === 'peek') {
        // 窥边界面上窗口强制穿透；右键若仍到达只触发撤回，不把菜单浮在屏幕边缘。
        const event = state.director.wake(now, 'context-menu')
        if (event !== null) applyPerformanceEvents(state, [event], now)
        return false
      }
      // 用户显式操作优先于自动表演；菜单打开期间不再播放落地/抱鼠标表演。
      // 清除事件总会立即推快照（F5），随后菜单才进入打开态。
      clearPerformance(state, now, 'context-menu')
      state.contextMenuOpen = true
      // 菜单浮层会超出角色轮廓：打开期间由 Main 显式保持窗口可接收鼠标，
      // 直到 close / blur / 隐藏 / 换代才恢复轮廓穿透。
      state.windowManager.setIgnoreMouse(false)
      return true
    }
    case 'context-menu-close': {
      if (!state.contextMenuOpen) return false
      state.contextMenuOpen = false
      state.watcher?.sampleOnce(true)
      return true
    }
    default:
      return false
  }
}

function pokeEventKindFor(area: CharacterHitArea): 'poke-head' | 'poke-face' | 'poke-fin' | 'poke-body' {
  if (area === 'head') return 'poke-head'
  if (area === 'face') return 'poke-face'
  if (area === 'fin') return 'poke-fin'
  return 'poke-body'
}

/** 离散用户互动 → 关系与情绪引擎 → 权威状态一次写入（不直接切换 BehaviorState）。 */
function applyInteractionEvent(
  state: RuntimeState,
  relKind: RelationshipEventKind,
  emotionKind: EmotionEventKind,
): void {
  const simTimeMs = state.stateManager.state.simulationTimeMs
  const traits = state.stateManager.state.personality.traits
  const rel = state.relationship.applyEvent({ kind: relKind, simTimeMs, traits })
  const emo = state.emotion.applyEvent({ kind: emotionKind, simTimeMs, bond: rel.bond, traits })
  state.personality.recordSignal({
    kind: relKind === 'rough-drag' ? 'rough-interaction' : relKind === 'chat-message' ? 'chat' : 'positive-interaction',
    weight: relKind === 'rough-drag' ? 0.5 : 0.35,
    simTimeMs,
  })
  try {
    state.stateManager.apply({ emotion: emo.emotion, bond: rel.bond }, `interact:${emotionKind}`)
    if (emo.changed) log(`emotion:${emo.emotion}:${emo.reason}`)
  } catch (error) {
    log(`interact-apply-rejected:${error instanceof Error ? error.message : 'unknown'}`)
  }
}

/** Renderer 上报的自主运动检查点：夹进活动区后成为权威位置，并驱动窗口跟随。 */
function positionCheckpoint(state: RuntimeState, value: PositionCheckpoint): boolean {
  if (value.generation !== state.generation) return false
  if (state.args.frozen) return false
  // 仅当导演当前计划是 peek 时经共享纯函数放宽水平边界（到工作区外 32 DIP），y 不变；
  // 其余路径（日常、tumble、cuddle）严格使用正常活动区。拖拽检查点不做此放宽。
  // 正常活动区按角色可见半宽/显示缩放推导（不是旧的 layout.stageDip+160 保守边界）。
  const characterScale = state.config.characterScale ?? 1
  const bounds = checkpointBoundsFor(
    state.director.current,
    normalStageFor(state.windowManager.layout, characterScale),
    state.windowManager.layout,
  )
  const next = {
    x: Math.round(clamp(value.x, bounds.minX, bounds.maxX)),
    y: Math.round(clamp(value.y, bounds.minY, bounds.maxY)),
  }
  const previousX = state.character.x
  state.character = next
  if (Math.abs(next.x - previousX) > 0.5) state.facing = next.x > previousX ? 1 : -1
  // 立即用 setPosition 同步窗口原点，配合 Renderer 预测原点彻底消除 10Hz 跳动残影。
  state.windowManager.applyCharacter(state.character, Date.now(), true)
  return true
}

function dragCheckpoint(state: RuntimeState, value: DragCheckpoint): boolean {
  if (value.generation !== state.generation || state.mode !== 'dragged') return false
  const now = Date.now()
  const bounds = normalMoveBounds(normalStageFor(state.windowManager.layout, state.config.characterScale ?? 1))
  state.character = {
    x: Math.round(clamp(value.x, bounds.minX, bounds.maxX)),
    y: Math.round(clamp(value.y, bounds.minY, bounds.maxY)),
  }
  state.windowManager.applyCharacter(state.character, now, true)
  if (!state.args.probe && !state.dragBubbleShown) {
    const moved = Math.hypot(state.character.x - state.dragStartPoint.x, state.character.y - state.dragStartPoint.y)
    if (moved >= DRAG_BUBBLE_THRESHOLD_DIP) {
      state.dragBubbleShown = true
      state.interaction.onDragStart(state.stateManager.state.emotion, now)
      state.bubble = state.interaction.toBubbleSnapshot({ x: 0, y: 0 })
      state.lastBubbleId = state.bubble?.id ?? -1
      pushSnapshotNow(state, now)
    }
  }
  return true
}

function hitReport(state: RuntimeState, value: HitReport): boolean {
  return value.generation === state.generation
}

/** Renderer 上传的 Alpha Mask：只接受当前代次，替换后立刻重算一次穿透状态。 */
function maskUpload(state: RuntimeState, value: AlphaMaskUpload): boolean {
  if (value.generation !== state.generation) return false
  try {
    state.tracker.updateMask(value)
  } catch {
    log('mask-rejected')
    return false
  }
  log(`mask-uploaded:${value.size}:rect=${Math.round(value.rectDip.x)},${Math.round(value.rectDip.y)},${Math.round(value.rectDip.width)},${Math.round(value.rectDip.height)}`)
  state.watcher?.sampleOnce()
  return true
}

/** Renderer 一次性预载全姿势 Alpha Mask 字典（每代次 1 次）。 */
function maskAtlasUpload(state: RuntimeState, value: AlphaMaskAtlasUpload): boolean {
  if (value.generation !== state.generation) return false
  try {
    state.tracker.loadMaskAtlas(value)
  } catch {
    log('mask-atlas-rejected')
    return false
  }
  log(`mask-uploaded:${value.size}:atlas=${value.frames}:rect=${Math.round(value.rectDip.x)},${Math.round(value.rectDip.y)},${Math.round(value.rectDip.width)},${Math.round(value.rectDip.height)}`)
  state.watcher?.sampleOnce()
  return true
}

/** 极轻量姿势/朝向/包络增量更新（零二进制传输、零热路径磁盘日志）。 */
function maskPoseUpdate(state: RuntimeState, value: AlphaMaskPoseUpdate): boolean {
  if (value.generation !== state.generation) return false
  return state.tracker.updateMaskPose(value)
}

function inputSubmit(state: RuntimeState, value: InputSubmit): boolean {
  if (value.generation !== state.generation || state.mode !== 'chat-input') return false
  const text = value.text.trim()
  if (text.length === 0) return false
  const now = Date.now()
  // 开启外部 AI 时先显示简短思考提示，避免把用户的原话当成宠物台词复读。
  if (state.ai.config.enabled) {
    state.interaction.speakDirect('唔，让我想想哦……', now, 4_000)
    state.bubble = state.interaction.toBubbleSnapshot({ x: 0, y: 0 })
    state.lastBubbleId = state.bubble?.id ?? -1
    pushSnapshotNow(state, now)
  }
  applyInteractionEvent(state, 'chat-message', 'chat-message')
  log(`input-submit:${text.length}`)
  void recallMemoriesNonBlocking(state.memory, text, 300).then(authorizedMemories => {
    if (stateHolder.current !== state || state.shutdownReason !== 'running') return
    const context = buildPetContext(state, authorizedMemories)
    return state.ai.respond(context, text).then(reply => {
      if (stateHolder.current !== state || state.shutdownReason !== 'running') return
      if (!state.gate.allowsVisible) return
      const replyNow = Date.now()
      // 异步 AI 回复到达时若导演有当前表演，先清除再说话，避免气泡/台词覆盖表演（F3 同类防线）。
      if (state.director.current !== null) clearPerformance(state, replyNow, 'ai-reply')
      // 消费 PetAIAdapter 校验通过的 expressionHint（临时表情叠加 4 秒，不污染权威情绪机）。
      if (reply.intent.expressionHint) {
        state.aiExpressionOverride = { emotion: reply.intent.expressionHint, untilMs: replyNow + 4_000 }
      }
      state.interaction.speakDirect(reply.intent.text, replyNow, 5_200)
      state.bubble = state.interaction.toBubbleSnapshot({ x: 0, y: 0 })
      state.lastBubbleId = state.bubble?.id ?? -1
      pushSnapshotNow(state, replyNow)
      log(`ai-reply:${reply.source}:${reply.reason}`)
    })
  })
  return true
}

/** 异步非阻塞召回记忆（带超时上限，绝不拖慢或阻塞 BehaviorEngine）。 */
async function recallMemoriesNonBlocking(
  memory: LocalMemoryAdapter,
  query: string,
  timeoutMs: number,
): Promise<readonly string[]> {
  if (!memory.isEnabled) return []
  try {
    const recalled = await Promise.race([
      memory.recall(query, 4),
      new Promise<readonly []>(resolve => setTimeout(() => resolve([]), timeoutMs)),
    ])
    return recalled.map(item => item.content)
  } catch {
    return []
  }
}

function buildPetContext(state: RuntimeState, authorizedMemories: readonly string[]): PetContextSnapshot {
  const core = state.stateManager.state
  return {
    coreIdentity: core.personality.coreIdentity,
    needs: core.needs,
    emotion: core.emotion,
    emotionIntensity: state.emotion.intensity,
    behavior: core.behavior,
    bondTier: state.relationship.tier,
    recentLifeEvents: state.recentLifeEvents.map(item => `${item.kind}:${item.detail}`),
    authorizedMemories,
  }
}

function toggleVisible(state: RuntimeState): void {
  if (state.windowManager.isVisible) {
    emergencyHide(state)
  } else if (state.gate.manualOverride !== 'paused') {
    // 手动暂停态必须由 togglePause 显式恢复，避免点击显隐误解除暂停或导致门禁与时钟脱节。
    state.clock.resume('manual')
    applySafety(state, state.gate.resume(Date.now()), 'manual-resume')
  }
  state.tray?.refresh(state.gate.status(), state.windowManager.isVisible, state.gate.manualOverride === 'paused', state.config.activityMode)
}

function togglePause(state: RuntimeState): void {
  if (state.gate.manualOverride === 'paused') {
    state.clock.resume('manual')
    applySafety(state, state.gate.resume(Date.now()), 'manual-resume')
  } else {
    state.clock.pause('manual')
    applySafety(state, state.gate.pause(Date.now()), 'manual-pause')
  }
  state.tray?.refresh(state.gate.status(), state.windowManager.isVisible, state.gate.manualOverride === 'paused', state.config.activityMode)
}

function requestInput(state: RuntimeState): void {
  if (!state.gate.allowsVisible) return
  const now = Date.now()
  const current = state.director.current
  if (current?.kind === 'peek') {
    // 窥边期间先唤醒并排队，不直接发 app:request-input：
    // Renderer 立即开输入框会被 mode 冻结在屏幕边缘。待 peek-retreated 清除计划后自动进入 chat-input。
    if (current.phase !== 'retreat') {
      const event = state.director.wake(now, 'request-input')
      if (event !== null) applyPerformanceEvents(state, [event], now)
    }
    state.pendingChatInput = true
    pushSnapshotNow(state, now)
    return
  }
  // 抱鼠标/落地表演先清除（推快照、恢复命中）再走原路径发事件。
  if (current !== null) clearPerformance(state, now, 'request-input')
  state.windowManager.browserWindow.webContents.send('app:request-input', { generation: state.generation })
}

/**
 * 托盘“叫它出来（结束躲藏）”：只处理表演，不改变显隐、暂停或时钟。
 * - peek：任何阶段都唤醒为 retreat；已处于 retreat 时 wake 幂等返回 null，重复点击不打断撤回引导；
 * - cuddle/tumble：经导演立即清除并推快照；
 * - 无表演：空操作。
 */
function recallPerformance(state: RuntimeState): void {
  const current = state.director.current
  if (current === null) return
  const now = Date.now()
  if (current.kind === 'peek') {
    const event = state.director.wake(now, 'tray-recall')
    if (event !== null) applyPerformanceEvents(state, [event], now)
    return
  }
  clearPerformance(state, now, 'recall')
}

function emergencyHide(state: RuntimeState): void {
  applySafety(state, state.gate.hideManually(Date.now()), 'emergency-hide')
  log('emergency-hide')
}

// ---------------------------------------------------------------- 退出与报告

function shutdown(reason: string): void {
  const state = stateHolder.current
  if (state === null) {
    app.quit()
    return
  }
  if (state.shutdownReason !== 'running') return
  state.shutdownReason = reason
  log(`shutdown:${reason}`)
  if (state.pollTimer !== null) clearInterval(state.pollTimer)
  if (state.tickTimer !== null) clearInterval(state.tickTimer)
  if (state.metricsTimer !== null) clearInterval(state.metricsTimer)
  if (state.persistTimer !== null) clearInterval(state.persistTimer)
  if (state.dirtyPersistTimer !== null) clearTimeout(state.dirtyPersistTimer)
  if (!state.args.probe) persistStateNow(state, true)
  state.watcher?.stop()
  state.ai.cancelActive()
  void state.clockProvider.stop()
  void state.idleProvider.stop()
  void state.powerProvider.stop()
  globalShortcut.unregisterAll()
  const observer = state.observer
  const finish = (): void => {
    writeReport(state, reason)
    logFileSink.flushSync()
    state.settingsWindow?.destroy()
    state.windowManager.destroy()
    state.tray?.destroy()
    app.quit()
  }
  if (observer === null) {
    finish()
    return
  }
  void observer.stop(500).then(finish, finish)
}

function writeReport(state: RuntimeState, reason: string): void {
  if (state.args.report === null) return
  const layout = state.windowManager.layout
  const report = {
    strategy: state.args.strategy,
    reason,
    args: {
      moveHz: state.args.moveHz,
      fps: state.args.fps,
      speed: state.args.speed,
      probe: state.args.probe,
      unsandboxed: state.args.allowUnsandboxed,
    },
    runtime: {
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
      platform: process.platform,
      arch: process.arch,
      startedAt: state.startedAt,
      finishedAt: Date.now(),
      durationMs: Date.now() - state.startedAt,
    },
    layout,
    safety: state.gate.status(),
    observerFailure: state.observerFailure,
    metrics: state.metrics.summary(),
    metricsSamples: state.metrics.all.slice(-30),
    selftest: state.selftest,
    selftestResults: state.selftestResults,
    crash: state.crash,
    rendererFps: state.rendererFps,
    life: {
      behavior: state.stateManager.state.behavior,
      emotion: state.stateManager.state.emotion,
      emotionIntensity: state.emotion.intensity,
      emotionReason: state.emotion.snapshot.reason,
      needs: state.stateManager.state.needs,
      bond: state.stateManager.state.bond,
      bondTier: state.relationship.tier,
      personalityCoreIntact:
        state.stateManager.state.personality.coreIdentity.name === state.personality.coreIdentity.name &&
        state.stateManager.state.personality.coreIdentity.identity === state.personality.coreIdentity.identity &&
        state.stateManager.state.personality.coreIdentity.speakingStyle ===
          state.personality.coreIdentity.speakingStyle,
      stateVersion: state.stateManager.version,
      generation: state.stateManager.generation,
      decisionReason: state.lastDecision.reason,
      simTimeMs: state.stateManager.state.simulationTimeMs,
      clockStepIndex: state.clock.stepIndex,
      clockPaused: state.clock.paused,
      clockDroppedSteps: state.clock.droppedSteps,
      clockRegressions: state.clock.clockRegressions,
      seed: state.args.seed,
    },
  }
  try {
    writeFileSync(reportPath(state.paths, state.args.report), `${JSON.stringify(report, null, 2)}\n`, 'utf8')
    log(`report-written:${state.args.report}`)
  } catch (error) {
    log(`report-failed:${error instanceof Error ? error.message : 'unknown'}`)
  }
}

/**
 * 全局日志出口：文件 + （探测模式下的）stdout。
 *
 * 历史教训：直接写 `process.stdout` 时，父进程先退出会让每行日志都抛 EPIPE，
 * 未捕获异常会把主进程弹成 Electron 崩溃框。日志是诊断设施，不能成为崩溃源，
 * 因此统一走 createLogger（每个 sink 独立 try/catch、管道失败后永久停用）。
 */
const logFileSink = createBufferedFileSink(join(paths.logs, 'app.log'), {
  maxBytes: 5 * 1024 * 1024,
  maxFiles: 3,
  flushMs: 500,
})
const logger = createLogger({
  file: logFileSink.write,
  ...(args.probe ? { console: (line: string) => process.stdout.write(`[dafeiyu] ${line}`) } : {}),
})

function log(message: string): void {
  logger(message)
}

function recordLifeEvent(state: RuntimeState, kind: string, detail: string): void {
  state.recentLifeEvents.push(Object.freeze({ atMs: Date.now(), kind: kind.slice(0, 48), detail: detail.slice(0, 80) }))
  if (state.recentLifeEvents.length > MAX_RECENT_LIFE_EVENTS) {
    state.recentLifeEvents.splice(0, state.recentLifeEvents.length - MAX_RECENT_LIFE_EVENTS)
  }
}

function buildPersistedStatePayload(state: RuntimeState, isShutdown: boolean): PersistedStateV2 {
  const now = Date.now()
  const core = state.stateManager.state
  return Object.freeze({
    schemaVersion: 2,
    position: Object.freeze({
      x: state.character.x,
      y: state.character.y,
      displayId: state.windowManager.layout.displayId,
    }),
    needs: core.needs,
    behavior: core.behavior,
    emotion: core.emotion,
    emotionIntensity: state.emotion.intensity,
    bond: core.bond,
    personality: core.personality,
    recentLifeEvents: Object.freeze([...state.recentLifeEvents]),
    engineSnapshots: Object.freeze({
      behavior: state.behavior.toSnapshot(),
      emotion: state.emotion.toSnapshot(),
      relationship: state.relationship.toSnapshot(),
    }),
    lastSavedAt: now,
    lastShutdownAt: isShutdown ? now : null,
    lastOfflineSettlementAt: state.lastOfflineSettlementAt,
    simulationTimeMs: core.simulationTimeMs,
    cumulativeSleepMs: state.life.cumulativeSleepMs,
    cumulativeAwakeMs: state.life.cumulativeAwakeMs,
  })
}

function persistStateNow(state: RuntimeState, isShutdown: boolean): void {
  if (state.statePersistenceHalted) return
  const saved = state.storage.saveState(buildPersistedStatePayload(state, isShutdown))
  if (!saved.ok) log(`persist-failed:${saved.error ?? 'unknown'}`)
}

function persistStateAsync(state: RuntimeState): void {
  if (state.statePersistenceHalted) return
  void state.storage.saveStateAsync(buildPersistedStatePayload(state, false)).then(saved => {
    if (!saved.ok) log(`persist-failed:${saved.error ?? 'unknown'}`)
  })
}

function schedulePersistState(state: RuntimeState, delayMs = 2000): void {
  if (state.statePersistenceHalted) return
  if (state.dirtyPersistTimer !== null) return
  state.dirtyPersistTimer = setTimeout(() => {
    state.dirtyPersistTimer = null
    persistStateAsync(state)
  }, delayMs)
  state.dirtyPersistTimer.unref?.()
}

function applyConfigUpdate(state: RuntimeState, next: PersistedConfigV1): { ok: boolean; error?: string } {
  const saved = state.args.probe ? { ok: true, error: null } : state.storage.saveConfig(next)
  if (!saved.ok) return { ok: false, error: saved.error ?? 'save-failed' }
  state.config = next
  state.interaction.setMode(next.activityMode)
  state.interaction.setQuietHours(next.quietHours)
  state.idleProvider.setEnabled(next.idlePerceptionEnabled)
  state.ai.updateConfig({
    enabled: next.ai.enabled,
    endpoint: next.ai.endpoint,
    model: next.ai.model,
    timeoutMs: next.ai.timeoutMs,
  })
  state.memory.setConfig(!state.args.probe && next.memory.enabled, !state.args.probe && next.memory.allowRemember)
  state.companionTimer.updateConfig({
    sedentaryEnabled: next.sedentaryReminder ?? false,
    sedentaryIntervalMin: next.sedentaryIntervalMin ?? 45,
  })
  pushSnapshotNow(state)
  let loginFailed = false
  if (state.paths.packaged && !state.args.probe) {
    try {
      app.setLoginItemSettings({ openAtLogin: next.autoLaunch })
    } catch {
      loginFailed = true
      log('auto-launch-setting-failed')
    }
  }
  log(`config-updated:mode=${next.activityMode}`)
  state.tray?.refresh(state.gate.status(), state.windowManager.isVisible, state.gate.manualOverride === 'paused', next.activityMode)
  return loginFailed ? { ok: false, error: '偏好已保存，但系统自启动设置失败，请重试' } : { ok: true }
}

function exportDiagnosticsNow(state: RuntimeState): { ok: boolean; filePath?: string; error?: string } {
  const core = state.stateManager.state
  const bundle = buildDiagnosticsBundle({
    appVersion: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    runtimeVersions: {
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
    },
    config: state.config,
    safety: state.gate.status(),
    lifeSummary: {
      behavior: core.behavior,
      emotion: core.emotion,
      emotionIntensity: state.emotion.intensity,
      bond: core.bond,
      bondTier: state.relationship.tier,
      simTimeMs: core.simulationTimeMs,
      stateVersion: state.stateManager.version,
    },
    metrics: state.metrics.latest ?? state.metrics.sample(Date.now()),
    logFilePath: join(state.paths.logs, 'app.log'),
  })
  const exported = exportDiagnosticsToFile(state.paths.reports, bundle)
  return exported.ok
    ? { ok: true, filePath: exported.filePath }
    : { ok: false, error: exported.error ?? 'export-failed' }
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min
  return value < min ? min : value > max ? max : value
}

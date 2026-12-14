// Renderer 入口：对接 Preload 注入的 window.appBridge（无其它特权 API）。
//
// 职责：
// - 维护“表现态”（插值位置/朝向），权威状态始终以 Main 快照为准，绝不回写；
// - 三档降帧交给了 RenderClock（纯逻辑模块）：本文件只负责把每帧的 nowMs/目标位置/
//   最近交互时刻/强制活跃标志喂进去，跳过帧时**不做任何 DOM/style 计算**；
// - 命中查询（AlphaMask + 迟滞）与 hitReport（仅状态变化时上报）；
// - 拖动（press → 节流 checkpoint → release）、焦点输入模式、气泡、调试 overlay、自测。
//
// 为什么把降帧抽走：手写三档藏在 rAF 回调里，没法单测、也没有"跳过了多少帧"的可核验
// 记账；RenderClock 暴露 rendered/skipped，自测（raf-liveness）才能证明静止降帧真的生效。
//
// generation 变化代表 Renderer 重载/崩溃恢复：所有表现状态必须整体重建。

import { LIMITS } from '../shared/contracts.js'
import type {
  AppBridge,
  AppSnapshot,
  BehaviorState,
  CharacterAction,
  CharacterPerformance,
  CharacterHitArea,
  DropSeverity,
  Point,
  PeekPerformance,
  PerformanceSide,
  PuppetPose,
  RectDip,
  RigManifest,
} from '../shared/contracts.js'
import {
  CUDDLE_GEOMETRY,
  PEEK_GEOMETRY,
  chooseCuddleTarget,
  cuddleWaypoint,
  normalMoveBounds,
  normalStageFor,
  peekGeometry,
  workAreaDipFromLayout,
  type PeekGeometry,
} from '../shared/performance.js'
import { RenderClock, type RenderTick } from './render-clock.js'
import { WhalePuppet } from './character/whale-puppet.js'
import { Layered2DRenderer, PUPPET_ART_SIZE } from './character/puppet.js'
import { MASK_SIZE } from './character/alphamask.js'
import { MOVING_SPEED_EPS_DIP_PER_SEC, MovementEngine, type MovementGuide, type MovementOutput } from './movement/movement.js'
import { resolveDrop, tumbleKeyframeVisual, tumbleVisual, type DropRelease } from './movement/landing.js'
import {
  PEEK_BREATH_PERIOD_MS,
  breathSquash,
  cuddleHoldingVisual,
  peekProbeEnvelope,
  peekProbeOffset,
  selectVisualAction,
} from './movement/performance-visuals.js'
import { BubbleView } from './bubble.js'
import { ContextMenuView, type ContextMenuAction } from './context-menu.js'
import { SoundEngine } from './audio/sound-engine.js'
import { DebugOverlay, probeRequested, type OverlayDiag } from './overlay.js'
import { ChatInputView } from './input-mode.js'
import {
  isAsyncSelftestCaseId,
  runAsyncSelftest,
  runSelftest,
  type AsyncSelftestContext,
  type FrameStats,
  type RendererSelftestResult,
  type RigSwapProbe,
  type SelftestContext,
} from './dev-selftest.js'

declare global {
  interface Window {
    /** Preload 注入；缺失时页面只报错不崩溃。 */
    readonly appBridge?: AppBridge
  }
}

// ---------------------------------------------------------------- 表现层常量
//
// 阈值集中写在这里，方便主代理复核（详见回报）：
// - 降帧三档已移到 render-clock.ts（18/30/60 FPS，见 DEFAULT_RENDER_CLOCK_CONFIG）
// - 命中迟滞与 Alpha 阈值在 character/alphamask.ts

/**
 * 位置检查点上报节流（SPEC 2.2：高频运动在 Renderer，Main 只收合并后的检查点）。
 * - 自主运动按 ~30 Hz（≥33 ms）合并上报（回归无逐帧 IPC 纪律）；拖拽期间保持 20 ms 流畅跟随；
 * - 静止时位移 ≤0.5 DIP 完全不上报（零空闲 IPC）。
 */
const POSITION_REPORT_MIN_INTERVAL_MS = 33
const POSITION_REPORT_MIN_DELTA_DIP = 0.5
const DRAG_CHECKPOINT_MIN_INTERVAL_MS = 20
/** MovementEngine 的确定性种子：优先 URL ?seed=，否则固定值（与 Main --seed 默认对齐）。 */
const DEFAULT_MOVEMENT_SEED = 20261213
/**
 * 角色碰撞半径（DIP）：与 Main positionCheckpoint 的夹取半径 96 对齐，避免两边各夹一次
 * 造成"上报位置与回显位置"长期不一致。
 */
const MOVEMENT_RADIUS_DIP = 96
/** 撞墙挤压脉冲的每帧衰减（乘性），用于 hitBoundary 的一次性视觉反馈。 */
const BOUNDARY_PULSE_DECAY = 0.86
/** 点击判定：位移上限（DIP）与时长上限（ms）。 */
const CLICK_MAX_MOVE_DIP = 4
const CLICK_MAX_MS = 500
/** 拖动至少达到该位移才报告落地（与拖拽气泡阈值一致；快速点击/微调不触发摔跤）。 */
const LANDING_MIN_MOVED_DIP = 14
/**
 * 上报 landed 后等待 Main 下发 performance 的短暂冻结窗口（ms）。
 * 正常情况下快照在数毫秒内到达；超时则交还 MovementEngine，避免 Main 拒绝时卡死。
 */
const LANDING_HOLD_GRACE_MS = 450
/** overlay 刷新间隔（ms）。 */
const OVERLAY_INTERVAL_MS = 250
/** 指针交互后的高帧率保持窗口（ms）。 */
const POINTER_ACTIVE_MS = 400
/**
 * Mask 补传阈值：Main 只缓存 Mask + rectDip，不按快照平移，所以角色在窗口内
 * 移动/缩放超过阈值时补传（低频，≥250 ms 一次），否则穿透判定会与视觉错位。
 * 代次/布局变化时无条件立即上传。
 */
const MASK_RECT_MOVE_DIP = 3
/** 尺寸容差放宽到 8 DIP：轻微倾斜/呼吸造成的包络变化不值得重传（<8% 包络误差可接受）。 */
const MASK_RECT_SIZE_DIP = 8
const MASK_REUPLOAD_MIN_INTERVAL_MS = 100
/** Atlas 上传被拒绝后的重试退避，避免 64KB IPC 逐帧重传。 */
const MASK_ATLAS_RETRY_MS = 10_000
/** Main 的遥测前缀（固定，否则抓不到）。 */
const PROBE_FPS_PREFIX = 'PROBE-FPS '
const SELFTEST_PREFIX = 'SELFTEST '

type ReportedHit = Readonly<{ hit: boolean; area: CharacterHitArea }>

/** Main 侧穿透判定所用的 Mask 上传状态（overlay 显示 ok/rejected/pending）。 */
type MaskStatus = 'pending' | 'ok' | 'rejected'

/** 表现态的插值位置需要就地累加，不能用契约里的 Readonly<Point>。 */
type MutablePoint = { x: number; y: number }

type DragState = {
  active: boolean
  startX: number
  startY: number
  startScreenX: number
  startScreenY: number
  lastScreenX: number
  lastScreenY: number
  startedAt: number
  lastCheckpointAt: number
  movedDip: number
  /** 抓取点相对角色锚点的偏移（窗口 DIP），保证拖拽时抓哪跟哪。 */
  grabX: number
  grabY: number
}

/**
 * Main 尚未下发表演前，本地暂存的落地观测（松手瞬间的位移/速度/方向/纵坐标）。
 * 自由滑行停稳后用 resolveDrop() 结合 stopY 解析实际下坠与档位；异步上报后即清空。
 */
type PendingLanding = DropRelease

/** 落地摔跤的本地运行态（阶段 A）：Main 只给离散参数，Renderer 用单调 rAF 时间推进曲线。 */
type RenderTumblePerformance = Readonly<{
  id: number
  kind: 'tumble'
  severity: DropSeverity
  direction: -1 | 1
  durationMs: number
  startedAt: number
}>

/** 抱鼠标的本地执行阶段；'cancelled' 表示共享几何选边与 plan.side 不一致时本地退回普通移动。 */
type CuddleStage = 'waypoint' | 'target' | 'holding' | 'cancelled'

type RenderCuddlePerformance = {
  id: number
  kind: 'cuddle'
  cursor: Point
  side: PerformanceSide
  durationMs: number
  /** 整段 id 的起始时刻（同 id 快照不重置）。 */
  startedAt: number
  /** 本地阶段起始时刻（进入 holding 后用于贴贴倾斜/呼吸的本地单调时间）。 */
  stageStartedAt: number
  stage: CuddleStage
  /** 共享 chooseCuddleTarget(plan.cursor, stageDip, plan.side) 选出的目标；仅在 side 一致时有效。 */
  target: Point | null
  /** 共享 cuddleWaypoint(起点, 目标, stageDip) 算出的第一段路点。 */
  waypoint: Point | null
}

/** 窥边的本地运行态：phase 由 Main 快照推进，同 id 换 phase 只重置本阶段计时，不重置整段 id。 */
type RenderPeekPerformance = {
  id: number
  kind: 'peek'
  phase: PeekPerformance['phase']
  side: PerformanceSide
  /** 当前 phase 的起始时刻（approach/hidden/retreat 各自计时）。 */
  startedAt: number
  /** 整段 id 的起始时刻。 */
  totalStartedAt: number
  /** 进入目标 12 DIP 范围内的首个本地时刻；离开范围即清零。 */
  nearSince: number | null
  /** peek-arrived 已上报（防重复）。 */
  arrivedSent: boolean
  /** peek-retreated 已上报（防重复）。 */
  retreatedSent: boolean
}

/** 本地表演运行态：判别联合（tumble / cuddle / peek），与 Main 的 CharacterPerformance 对齐。 */
type RenderPerformance = RenderTumblePerformance | RenderCuddlePerformance | RenderPeekPerformance

/** peek 到点判定：距目标 <=6 且低速，或 <=12 DIP 连续 120ms；撤回容差 10 DIP。 */
const PEEK_ARRIVE_RADIUS_DIP = 6
const PEEK_NEAR_RADIUS_DIP = 12
const PEEK_NEAR_HOLD_MS = 120
const PEEK_RETREAT_TOLERANCE_DIP = 10
/** 受惊缩回姿势至少展示 360ms（切边仍贴边；随后短暂走回正常区）。 */
const PEEK_WAKE_HOLD_MS = 360
/** 撤回完成上报不早于进入 retreat 后 520ms，保证受惊→走回有可读动画。 */
const PEEK_RETREAT_MIN_MS = 520
/** 探头包络超过该阈值时从“悄悄探头”换成“好奇探出更多”的关键帧。 */
const PEEK_PROBE_FRAME_THRESHOLD = 0.05

function distance(a: Point, b: Point): number {
  const dx = b.x - a.x
  const dy = b.y - a.y
  return Math.sqrt(dx * dx + dy * dy)
}

function requireElement(id: string): HTMLElement {
  const element = document.getElementById(id)
  if (!element) throw Error('missing-element:' + id)
  return element
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return value < min ? min : value > max ? max : value
}

/**
 * 冻结模式（URL ?frozen=1，由 Main 的 --frozen 下发）。
 *
 * 为什么表现层也要冻结：Main 冻结时把权威位置钉在活动区中心，但 Renderer 自己的运动引擎
 * 仍会继续走，于是"画在哪里"和"窗口在哪里"分叉——点击穿透、首击、Mask 全部对不上，
 * 几何类验收会假失败（实测：穿透用例失败、DPI 自测报 anchor-outside-viewport）。
 */
function frozenRequested(search: string): boolean {
  try {
    return new URLSearchParams(search).get('frozen') === '1'
  } catch {
    return false
  }
}

const frozenMode = frozenRequested(location.search)

/** 运动引擎种子：URL ?seed= 优先（可复现），否则用固定默认值。 */
function resolveMovementSeed(search: string): number {
  try {
    const raw = new URLSearchParams(search).get('seed')
    if (raw !== null) {
      const parsed = Number.parseInt(raw, 10)
      if (Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 4_294_967_295) return parsed
    }
  } catch {
    // URLSearchParams 在极端输入下抛错：退回默认种子即可。
  }
  return DEFAULT_MOVEMENT_SEED
}

/**
 * 快照里没有 behavior 字段（只有 pose.action），这里按 Main 的
 * `ACTION_BY_STATE` 反推一个**只读**的行为粗分类喂给 MovementEngine。
 * 不是第二套行为状态机：不写回、不影响任何权威状态，只决定运动目标的形态。
 */
function behaviorFromAction(action: CharacterAction | undefined): BehaviorState {
  switch (action) {
    case 'walk':
      return 'wander'
    case 'look':
      return 'explore'
    case 'play':
    case 'jump':
    case 'poke':
      return 'play'
    case 'stretch':
      return 'rest'
    case 'sleep':
      return 'sleep'
    default:
      // idle / talk / dragged：停靠到最近锚点，交互模式另由 interactionMode 冻结。
      return 'idle'
  }
}

/** 运行时形状校验：契约保证类型，但宿主可能瞬时推 null/半成品，不能直接崩表现层。 */
function looksLikeSnapshot(value: unknown): value is AppSnapshot {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  if (typeof record['generation'] !== 'number' || !Number.isFinite(record['generation'])) return false
  if (typeof record['version'] !== 'number' || !Number.isFinite(record['version'])) return false
  if (record['strategy'] !== 'A' && record['strategy'] !== 'B') return false
  const layout = record['layout']
  if (typeof layout !== 'object' || layout === null) return false
  const character = record['character']
  if (typeof character !== 'object' || character === null) return false
  const characterRecord = character as Record<string, unknown>
  if (typeof characterRecord['x'] !== 'number' || !Number.isFinite(characterRecord['x'])) return false
  if (typeof characterRecord['y'] !== 'number' || !Number.isFinite(characterRecord['y'])) return false
  const pose = characterRecord['pose']
  return typeof pose === 'object' && pose !== null
}

function reportFatal(message: string): void {
  console.error('renderer-fatal: ' + message)
  const panel = document.createElement('div')
  panel.className = 'probe-overlay probe-overlay-fatal'
  panel.textContent = '渲染层错误：' + message
  document.body.append(panel)
}

async function main(): Promise<void> {
  const injected = window.appBridge
  if (injected === undefined) {
    reportFatal('window.appBridge 未注入（需要 Preload 暴露 AppBridge）')
    return
  }
  if (typeof injected.readSnapshot !== 'function') {
    reportFatal('window.appBridge 形状不完整（缺少 readSnapshot）')
    return
  }
  // 显式收窄后固定为不可选类型，闭包内使用不再触发 possibly undefined。
  const bridge: AppBridge = injected

  const characterRoot = requireElement('character-stack')
  const bubbleRoot = requireElement('bubble-stack')
  const overlayRoot = requireElement('overlay-stack')
  const chatRoot = requireElement('chat-stack')

  const puppet = new WhalePuppet()
  try {
    await puppet.mount(characterRoot)
  } catch (error) {
    reportFatal('角色挂载失败: ' + describe(error))
    return
  }

  const sound = new SoundEngine()
  const bubble = new BubbleView(() => {
    const gen = currentGeneration()
    if (gen >= 0) report(() => bridge.interact({ kind: 'interrupt-bubble', generation: gen }))
  })
  bubble.mount(bubbleRoot)
  // 菜单打开代次：关闭时始终用打开时那一代的代次回执，换代/重载后旧 close 会被 Main 丢弃。
  let menuGeneration = -1
  const menu = new ContextMenuView(
    (action: ContextMenuAction) => {
      const gen = currentGeneration()
      if (gen < 0) return
      touchInteraction()
      if (action === 'chat') { requestChatInput(gen); return }
      if (action === 'feed') sound.play('feed')
      else if (action === 'play-care') sound.play('play')
      report(() => bridge.interact({ kind: action, generation: gen }))
    },
    open => {
      // F4：菜单开关都会让 MovementEngine 立刻 hold（清掉自由滑行标志）；先清掉待判定的落地意图，
      // 避免把"被菜单冻结"误判成"自由滑行自然停稳"并向 Main 上报 landed。
      pendingLanding = null
      landingHoldUntil = 0
      const gen = open ? currentGeneration() : menuGeneration
      menuGeneration = open ? gen : -1
      if (gen < 0) return
      report(() => bridge.interact({ kind: open ? 'context-menu-open' : 'context-menu-close', generation: gen }))
    },
  )
  menu.mount(overlayRoot)

  const overlay = new DebugOverlay()
  overlay.mount(overlayRoot)
  const probeMode = probeRequested(location.search)
  overlay.setVisible(probeMode)

  let snapshot: AppSnapshot | null = null
  /**
 * 角色运动（Phase 3）：高频自主运动归 Renderer。引擎坐标系是**屏幕 DIP 移动舞台**
 * （由共享 `normalStageFor(layout, characterScale)` 推导）；绘制时减去真实窗口原点得到窗口局部 DIP。
   * 为什么不用窗口局部坐标系：B 策略 Main 按检查点把窗口重新居中到角色，
   * 窗口局部坐标会随窗口移动而漂移（每上报一次就偏一次），形成位置反馈回路。
   */
  const movement = new MovementEngine(resolveMovementSeed(location.search), {
    radiusDip: MOVEMENT_RADIUS_DIP,
    dockOnIdle: false,
  })
  let movementReady = false
  /** 当前绘制用的窗口局部 DIP（由运动状态减去实际窗口原点得到，只用于表现）。 */
  let drawLocal: MutablePoint = { x: 0, y: 0 }
  /** 喂给 RenderClock 的"上一帧角色屏幕位置"：用于判定 motion 档。 */
  let clockTarget: MutablePoint = { x: 0, y: 0 }
  let movementOut: MovementOutput | null = null
  /** 由水平速度推导的表现朝向（Main 的 facing 基于它收到的检查点，会滞后）。 */
  let renderFacing: -1 | 1 = 1
  /** 撞墙挤压脉冲（0–1，逐帧衰减）。 */
  let boundaryPulse = 0
  // ---- 落地摔跤：Main 的 performance 计划 + Renderer 本地时间轴
  /** 等待自由滑行停稳的落地意图；为 null 表示当前无需检测落地。 */
  let pendingLanding: PendingLanding | null = null
  /** 上报 landed 后冻结自主移动的截止时刻（rAF time origin），等待 Main 快照或超时。 */
  let landingHoldUntil = 0
  /** 与当前快照 performance.id 对齐的本地运行态；Main 清空计划后同步清空。 */
  let activePerformance: RenderPerformance | null = null
  // ---- 位置检查点节流状态
  let lastPositionReportAt = 0
  let lastPositionReported: Point | null = null
  let lastPositionDragging = false
  let pointer: Point | null = null
  let pointerAt = 0
  let hit: ReportedHit = { hit: false, area: 'none' }
  let reportedHit: ReportedHit | null = null
  let selftestResult: RendererSelftestResult | null = null
  let selftestKey: string | null = null
  let pendingSelftest: Readonly<{ id: string; deadline: number }> | null = null
  let animationFrame = 0
  // ---- 渲染降帧：全部交给 RenderClock；本文件只保留它的记账读数与最近一次 tick。
  const clock = new RenderClock()
  let lastTick: RenderTick | null = null
  /**
   * 最近一次用户交互时刻（ms）。初值必须是 -Infinity：0 在 performance.now() 很小的
   * 时候会被判成“刚刚交互过”，启动瞬间白白跑在 60 FPS。
   */
  let lastInteractionAtMs = Number.NEGATIVE_INFINITY
  /** app 自己数 tick 次数，作为 RenderClock 记账的独立参照（raf-liveness 用）。 */
  let tickCount = 0
  let framesInWindow = 0
  let fpsWindowStart = 0
  let fps = 0
  let lastOverlayAt = 0
  /** 异步自测（raf-liveness / rig-swap）进行中标志：避免同一快照重复启动。 */
  let asyncSelftestRunning = false
  let viewSize = { width: window.innerWidth, height: window.innerHeight }
  // ---- Alpha Mask 预载与轻量增量同步状态
  let maskStatus: MaskStatus = 'pending'
  let maskAtlasGeneration = -1
  let maskLastPoseIndex = -1
  let maskLastFlipped = false
  let maskUploadedRect: RectDip | null = null
  let maskUploadedAt = 0
  let maskUploadInFlight = false
  let maskUploadStartedAt = 0
  let maskRejected = false
  let maskUploadToken = 0
  let maskAtlasRetryNotBefore = 0
  const lastDataset: Record<string, string> = {}
  const setDataset = (key: string, value: string): void => {
    if (lastDataset[key] === value) return
    lastDataset[key] = value
    document.documentElement.dataset[key] = value
  }
  setDataset('mask', maskStatus)
  const drag: DragState = {
    active: false,
    startX: 0,
    startY: 0,
    startScreenX: 0,
    startScreenY: 0,
    lastScreenX: 0,
    lastScreenY: 0,
    startedAt: 0,
    lastCheckpointAt: 0,
    movedDip: 0,
    grabX: 0,
    grabY: 0,
  }
  puppet.resize(viewSize.width, viewSize.height)

  function currentGeneration(): number {
    return snapshot === null ? -1 : snapshot.generation
  }

  /** 所有上报都返回 Promise<boolean>；拒绝/异常一律忽略，不影响表现。 */
  function report(call: () => Promise<boolean>): void {
    try {
      void call().catch(() => undefined)
    } catch {
      // 桥接同步抛错也不能打断渲染循环。
    }
  }

  /**
   * 记录一次用户交互时刻：RenderClock 用它决定 active 档（交互窗口内 60 FPS）。
   * 只影响渲染档位，不参与任何权威状态。
   */
  function touchInteraction(): void {
    lastInteractionAtMs = performance.now()
  }

  /** 窗口真实屏幕原点（DIP）；取不到时退回布局声明值。 */
  function actualWindowOrigin(current: AppSnapshot): Point {
    const x = window.screenX
    const y = window.screenY
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      return { x: current.layout.windowDip.x, y: current.layout.windowDip.y }
    }
    return { x, y }
  }

  /** 指针的屏幕 DIP（窗口局部 → 屏幕）。拖拽/命中/运动引擎统一用屏幕坐标。 */
  function pointerToScreen(current: AppSnapshot, localX: number, localY: number): Point {
    const origin = actualWindowOrigin(current)
    return { x: origin.x + localX, y: origin.y + localY }
  }

  /**
   * 优先使用 MouseEvent.screenX/Y（OS 真实屏幕 DIP，不受窗口 setPosition 后 window.screenX
   * 异步延迟影响，彻底消除拖拽时的坐标振荡残影）；合成事件缺省时退回 origin + client。
   */
  function eventScreenPoint(current: AppSnapshot, event: MouseEvent): Point {
    const sx = event.screenX
    const sy = event.screenY
    if (Number.isFinite(sx) && Number.isFinite(sy) && (sx !== 0 || sy !== 0)) {
      return { x: sx, y: sy }
    }
    return pointerToScreen(current, event.clientX, event.clientY)
  }

  /**
   * 预测 B 策略下 Main `boundsForCharacter` 会把窗口放置的原点（屏幕 DIP）。
   * 用该原点算 drawLocal 时：屏幕内部角色始终稳居窗口中心，仅原生窗口随 60Hz 平滑位移，
   * 避免"窗内位移 + 窗口跳变"不同步造成的 DWM 双影与回弹；贴边时窗口不动、角色在窗内平滑贴边。
   */
  function predictedWindowOrigin(center: Point, current: AppSnapshot): Point {
    const layout = current.layout
    if (layout.strategy !== 'B') {
      return { x: layout.windowDip.x, y: layout.windowDip.y }
    }
    const scale = layout.scaleFactor > 0 ? layout.scaleFactor : 1
    const workX = layout.workPx.x / scale
    const workY = layout.workPx.y / scale
    const workW = layout.workPx.width / scale
    const workH = layout.workPx.height / scale
    const width = layout.windowDip.width
    const height = layout.windowDip.height
    return {
      x: clamp(Math.round(center.x - width / 2), workX, workX + workW - width),
      y: clamp(Math.round(center.y - height / 2), workY, workY + workH - height),
    }
  }

  /**
   * generation 重建 / 首次挂载：用 Main 的权威回显初始化运动位置。
   * 回显是窗口局部 DIP（含 100ms 滞后），换算成屏幕 DIP；无效或越界时退回活动区中心。
   */
  function resetMovement(current: AppSnapshot): void {
    const stage = normalStageFor(current.layout, current.character.scale)
    const bounds = normalMoveBounds(stage)
    const center = { x: (bounds.minX + bounds.maxX) / 2, y: (bounds.minY + bounds.maxY) / 2 }
    const echoed = pointerToScreen(current, current.character.x, current.character.y)
    const insideStage =
      Number.isFinite(echoed.x) &&
      Number.isFinite(echoed.y) &&
      echoed.x >= bounds.minX &&
      echoed.x <= bounds.maxX &&
      echoed.y >= bounds.minY &&
      echoed.y <= bounds.maxY
    movement.reset(insideStage ? echoed : center)
    movementReady = true
    const origin = frozenMode ? actualWindowOrigin(current) : predictedWindowOrigin(movement.state, current)
    drawLocal = { x: movement.state.x - origin.x, y: movement.state.y - origin.y }
    clockTarget = { x: movement.state.x, y: movement.state.y }
    movementOut = null
    renderFacing = current.character.facing === -1 ? -1 : 1
    boundaryPulse = 0
    lastPositionReportAt = 0
    lastPositionReported = null
    lastPositionDragging = false
  }

  /**
   * 位置检查点上报：按 POSITION_REPORT_MIN_INTERVAL_MS 节流（当前 16 ms，Stage 2 将实测定型 30Hz 合并频率），
   * 仅在位移 >0.5 DIP 或拖动状态变化时上报；静止零上报。
   * state 已是屏幕 DIP（传入的 stage 就是屏幕 DIP 活动区），直接上报。
   */
  function reportPositionIfNeeded(current: AppSnapshot, out: MovementOutput, now: number): void {
    const generation = current.generation
    const point = { x: out.state.x, y: out.state.y }
    const dragging = drag.active
    const delta =
      lastPositionReported === null ? Number.POSITIVE_INFINITY : distance(point, lastPositionReported)
    const changed = delta > POSITION_REPORT_MIN_DELTA_DIP || dragging !== lastPositionDragging
    if (!changed) return
    if (now - lastPositionReportAt < POSITION_REPORT_MIN_INTERVAL_MS) return
    lastPositionReportAt = now
    lastPositionReported = point
    lastPositionDragging = dragging
    report(() => bridge.reportPosition({ generation, x: point.x, y: point.y, dragging }))
  }

  // ---------------------------------------------------------------- 聊天输入模式
  function submitChat(text: string): void {
    const current = snapshot
    if (!current) return
    // 输入提交算一次交互：提交后仍要保持一段高帧率，让表情/气泡过渡顺畅。
    touchInteraction()
    const value = text.slice(0, LIMITS.inputChars)
    report(() => bridge.submitInput({ generation: current.generation, text: value }))
    report(() => bridge.interact({ kind: 'finish-input', generation: current.generation }))
  }

  function cancelChat(): void {
    const current = snapshot
    if (!current) return
    report(() => bridge.interact({ kind: 'cancel', generation: current.generation }))
  }

  const chat = new ChatInputView({
    onSubmit: text => submitChat(text),
    onCancel: () => cancelChat(),
  })
  chat.mount(chatRoot)

  /**
   * 焦点交互模式入口（SPEC 12.1.1）：先请求，Main 返回 true（已把窗口设为可聚焦）才显示并聚焦。
   * 托盘路径由 Preload 的 app:request-input 触发；双击角色是同一入口的本地入口。
   */
  function requestChatInput(generation: number): void {
    if (snapshot === null || generation !== snapshot.generation) return
    try {
      void bridge
        .interact({ kind: 'request-input', generation })
        .then(accepted => {
          // 代次在等待期间变化（重载/崩溃恢复）时不再抢焦点。
          if (!accepted || snapshot === null || snapshot.generation !== generation) return
          touchInteraction()
          chat.openInput()
        })
        .catch(() => undefined)
    } catch {
      // 忽略桥接异常。
    }
  }

  function handleRequestInput(payload: { generation: number }): void {
    const generation = payload?.generation
    if (typeof generation !== 'number' || !Number.isFinite(generation)) return
    requestChatInput(generation)
  }

  /** 输入框显隐以 Main 的 mode 为准；request-input 成功时已即时打开，这里是最终对齐。 */
  function syncChatMode(current: AppSnapshot): void {
    if (current.mode === 'chat-input') {
      if (!chat.isOpen) chat.openInput()
      return
    }
    if (chat.isOpen) chat.hide()
  }

  // ---------------------------------------------------------------- 状态同步
  function updateDomState(current: AppSnapshot): void {
    const dataset = document.documentElement.dataset
    dataset.generation = String(current.generation)
    dataset.strategy = current.strategy
    dataset.mode = current.mode
    dataset.expression = current.character.pose.expression
    dataset.version = String(current.version)
  }

  function scheduleSelftest(current: AppSnapshot): void {
    if (current.selftest === null) {
      selftestKey = null
      return
    }
    const key = current.generation + ':' + current.selftest
    if (key === selftestKey) return
    selftestKey = key
    // 首次快照可能早于 Main 把窗口尺寸摆到位（Windows 首次创建会先夹到工作区），
    // 等视口与 layout.windowDip 一致后再测；最多等 1.5 s，等不到也如实测。
    pendingSelftest = { id: current.selftest, deadline: performance.now() + 1500 }
  }

  /** generation 变化：清空全部表现状态，用新快照整体重建。 */
  function rebuild(next: AppSnapshot): void {
    puppet.resetPresentation()
    activePerformance = null
    pendingLanding = null
    landingHoldUntil = 0
    // 新代次 = 新的表现生命周期：档位与交互窗口都从零开始，避免旧代的高帧率残留。
    clock.reset()
    lastTick = null
    lastInteractionAtMs = Number.NEGATIVE_INFINITY
    asyncSelftestRunning = false
    bubble.reset()
    hit = { hit: false, area: 'none' }
    reportedHit = null
    drag.active = false
    drag.movedDip = 0
    selftestResult = null
    pendingSelftest = null
    selftestKey = null
    resetMaskUpload()
    // 运动位置：新代次用 Main 的权威回显重新初始化（活动区中心兜底）。
    resetMovement(next)
    // Main 已重置交互策略，静默关闭输入框且不回发 cancel。
    chat.hide()
    menu.hide()
    document.documentElement.dataset.ready = '0'
    document.documentElement.dataset.generation = String(next.generation)
  }

  /** 按 Main 的离散计划新建本地运行态；只有新 id（或换代后的首个计划）才会走到这里。 */
  function createLocalPerformance(plan: CharacterPerformance, now: number): RenderPerformance {
    switch (plan.kind) {
      case 'tumble':
        return {
          id: plan.id,
          kind: 'tumble',
          severity: plan.severity,
          direction: plan.direction,
          durationMs: plan.durationMs,
          startedAt: now,
        }
      case 'cuddle':
        return {
          id: plan.id,
          kind: 'cuddle',
          cursor: { x: plan.cursor.x, y: plan.cursor.y },
          side: plan.side,
          durationMs: plan.durationMs,
          startedAt: now,
          stageStartedAt: now,
          stage: 'waypoint',
          target: null,
          waypoint: null,
        }
      case 'peek':
        return {
          id: plan.id,
          kind: 'peek',
          phase: plan.phase,
          side: plan.side,
          startedAt: now,
          totalStartedAt: now,
          nearSince: null,
          arrivedSent: false,
          retreatedSent: false,
        }
    }
  }

  /**
   * 将 Main 的离散表演计划映射为本地运行态。
   * - 同一 id 的后续快照不重置计时（tumble/cuddle 整段保持）；
   * - peek 同 id 的 phase 变化（approach→hidden→retreat）：更新本地 phase、重置本阶段 startedAt、
   *   到达检测计时（nearSince）与对应阶段的上报标志，但不重置整段 id；
   * - Main 清空计划（null）立即清空本地表演状态（叠加/引导随即停止），换 id 则整体重建；绝不自行续播。
   */
  function syncPerformance(next: AppSnapshot): void {
    const plan = next.performance ?? null
    if (plan === null) {
      activePerformance = null
      return
    }
    const now = performance.now()
    const existing = activePerformance
    if (existing !== null && existing.id === plan.id) {
      if (existing.kind === 'peek' && plan.kind === 'peek') {
        if (existing.phase !== plan.phase) {
          existing.phase = plan.phase
          existing.startedAt = now
          existing.nearSince = null
          if (plan.phase === 'approach') {
            existing.arrivedSent = false
            existing.retreatedSent = false
          } else if (plan.phase === 'retreat') {
            existing.retreatedSent = false
          }
          // 进入 hidden/retreat 时保留 arrivedSent，避免重复上报 peek-arrived。
        }
        return
      }
      // 同 id 同 kind（tumble/cuddle）：保持本地计时与阶段，不重置。
      if (existing.kind === plan.kind) return
      // 同 id 但 kind 变化（契约上不应发生）：按新计划重建，避免类型错配。
    }
    activePerformance = createLocalPerformance(plan, now)
    // 新计划接管：清掉残留的点击姿势计时，避免表演姿势被更早的 poke 抢走（F3）。
    puppet.cancelPoke()
    pendingLanding = null
    landingHoldUntil = 0
  }

  function applySnapshot(next: AppSnapshot): boolean {
    if (!Number.isFinite(next.generation) || !Number.isFinite(next.version)) return false
    if (snapshot !== null) {
      if (next.generation < snapshot.generation) return false
      if (next.generation === snapshot.generation && next.version <= snapshot.version) return false
    }
    if (!Number.isFinite(next.character.x) || !Number.isFinite(next.character.y)) return false
    const fresh = snapshot === null || next.generation !== snapshot.generation
    snapshot = next
    if (fresh) rebuild(next)
    syncPerformance(next)

    puppet.applyPose(next.character.pose)
    sound.setEnabled(next.soundEnabled === true)
    if (next.renderMode === 'webgl' || next.renderMode === '2d-lite') {
      puppet.setRenderMode(next.renderMode)
    }
    // 主进程因全屏/隐藏/暂停或新的交互模式接管窗口时，浮层必须同步收起；
    // 否则恢复显示后会留下一个 Main 已不再保持可点击的菜单。
    if (next.mode !== 'none' || next.safety.phase !== 'shown') menu.hide()
    syncChatMode(next)
    // 气泡锚点是快照里的角色窗口局部坐标；偏移量相对角色，随绘制位置一起走。
    bubble.sync(next.bubble, { x: next.character.x, y: next.character.y })
    if (next.bubble !== null) bubble.place(drawLocal, viewSize)
    updateDomState(next)
    scheduleSelftest(next)
    document.documentElement.dataset.ready = '1'
    return true
  }

  // ---------------------------------------------------------------- Alpha Mask 预载与轻量增量更新
  function resetMaskUpload(): void {
    maskStatus = 'pending'
    maskAtlasGeneration = -1
    maskLastPoseIndex = -1
    maskLastFlipped = false
    maskUploadedRect = null
    maskUploadedAt = 0
    maskUploadInFlight = false
    maskUploadStartedAt = 0
    maskRejected = false
    maskUploadToken += 1
    maskAtlasRetryNotBefore = 0
    setDataset('mask', maskStatus)
  }

  /**
   * 挂载/换代时一次性预载 16 帧 64×64 Mask 字典（64 KB），之后仅在姿势/朝向/包络偏移超阈值时
   * 发送 ~60 B 的轻量增量更新（零 4KB 二进制重传、零同步磁盘日志）。
   */
  function maybeUploadMask(current: AppSnapshot, now: number): void {
    if (maskUploadInFlight && now - maskUploadStartedAt < 5000) return
    const rect = puppet.maskRectWindowDip()
    if (rect === null || rect.width <= 0 || rect.height <= 0) return
    const generation = current.generation
    const poseIndex = puppet.maskPoseIndex
    const flipped = puppet.maskFlipped
    const atlasBytes = puppet.maskAtlasBytes()

    // 路径 1：代次首次上传整套 16 帧 Mask 字典（支持新通道时每代次仅 1 次）。
    if (maskAtlasGeneration !== generation && atlasBytes !== null &&
        typeof bridge.uploadMaskAtlas === 'function' && now >= maskAtlasRetryNotBefore) {
      const token = ++maskUploadToken
      maskUploadInFlight = true
      maskUploadStartedAt = now
      maskUploadedAt = now
      maskUploadedRect = { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
      maskLastPoseIndex = poseIndex
      maskLastFlipped = flipped
      maskRejected = false
      const data = new Uint8Array(atlasBytes)
      void bridge
        .uploadMaskAtlas({ generation, size: MASK_SIZE, frames: puppet.maskFrameCount, data, poseIndex, flipped, rectDip: maskUploadedRect })
        .then(accepted => {
          if (token !== maskUploadToken || currentGeneration() !== generation) return
          if (accepted) {
            maskAtlasGeneration = generation
            maskAtlasRetryNotBefore = 0
          } else {
            maskAtlasRetryNotBefore = now + MASK_ATLAS_RETRY_MS
          }
          maskStatus = accepted ? 'ok' : 'rejected'
          maskRejected = !accepted
          setDataset('mask', maskStatus)
        })
        .catch(() => {
          if (token !== maskUploadToken || currentGeneration() !== generation) return
          maskStatus = 'rejected'
          maskRejected = true
          maskAtlasRetryNotBefore = now + MASK_ATLAS_RETRY_MS
          setDataset('mask', maskStatus)
        })
        .finally(() => {
          if (token === maskUploadToken) maskUploadInFlight = false
        })
      return
    }

    // 路径 2：字典已预载，仅发 ~60 B 姿势/朝向/包络增量（零二进制复制）。
    if (maskAtlasGeneration === generation && typeof bridge.updateMaskPose === 'function') {
      const poseChanged = poseIndex !== maskLastPoseIndex || flipped !== maskLastFlipped
      const moved = maskUploadedRect === null ||
        Math.abs(rect.x - maskUploadedRect.x) > MASK_RECT_MOVE_DIP ||
        Math.abs(rect.y - maskUploadedRect.y) > MASK_RECT_MOVE_DIP
      const resized = maskUploadedRect === null ||
        Math.abs(rect.width - maskUploadedRect.width) > MASK_RECT_SIZE_DIP ||
        Math.abs(rect.height - maskUploadedRect.height) > MASK_RECT_SIZE_DIP
      if (!poseChanged && !moved && !resized) return
      if (!poseChanged && now - maskUploadedAt < MASK_REUPLOAD_MIN_INTERVAL_MS) return
      maskLastPoseIndex = poseIndex
      maskLastFlipped = flipped
      maskUploadedAt = now
      maskUploadedRect = { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
      report(() => bridge.updateMaskPose!({ generation, poseIndex, flipped, rectDip: maskUploadedRect! }))
      return
    }

    // 兼容回退路径（无字典时沿用单帧 uploadMask）。
    const coverage = puppet.maskCoverage()
    if (coverage === null || maskRejected) return
    if (maskUploadedRect !== null && now - maskUploadedAt < MASK_REUPLOAD_MIN_INTERVAL_MS) return
    maskUploadedAt = now
    maskUploadedRect = { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
    maskUploadInFlight = true
    maskUploadStartedAt = now
    const token = ++maskUploadToken
    void bridge
      .uploadMask({ generation, size: MASK_SIZE, data: new Uint8Array(coverage), rectDip: maskUploadedRect })
      .then(accepted => {
        if (token !== maskUploadToken || currentGeneration() !== generation) return
        maskStatus = accepted ? 'ok' : 'rejected'
        maskRejected = !accepted
        setDataset('mask', maskStatus)
      })
      .catch(() => {
        if (token !== maskUploadToken || currentGeneration() !== generation) return
        maskStatus = 'rejected'
        maskRejected = true
        setDataset('mask', maskStatus)
      })
      .finally(() => { if (token === maskUploadToken) maskUploadInFlight = false })
  }

  // ---------------------------------------------------------------- 命中
  function setHit(next: ReportedHit): void {
    // 只在命中状态（布尔）变化时上报：拖动经过不同区域时不要制造 IPC 噪音。
    const changed = reportedHit === null || reportedHit.hit !== next.hit
    reportedHit = next
    hit = next
    document.documentElement.dataset.hit = next.hit ? next.area : 'none'
    if (!changed || currentGeneration() < 0) return
    report(() => bridge.hitReport({ generation: currentGeneration(), hit: next.hit, area: next.area }))
  }

  function evaluateHit(x: number, y: number): void {
    if (snapshot === null) return
    if (drag.active) {
      // 拖动收尾前保持“命中”，避免拖出实体边缘导致穿透反复切换。
      setHit({ hit: true, area: hit.area === 'none' ? 'body' : hit.area })
      return
    }
    const result = puppet.hitTest(x, y)
    setHit({ hit: result.hit, area: result.area })
  }

  // ---------------------------------------------------------------- 拖动
  function sendCheckpoint(screenX: number, screenY: number, now: number, force = false): void {
    if (currentGeneration() < 0) return
    if (!force && now - drag.lastCheckpointAt < DRAG_CHECKPOINT_MIN_INTERVAL_MS) return
    if (!snapshot) return
    drag.lastCheckpointAt = now
    report(() => bridge.dragCheckpoint({ generation: currentGeneration(), x: screenX, y: screenY }))
  }

  /**
   * 上报落地描述（离散事件）；随后短暂冻结自主移动，等待 Main 的 performance 快照。
   *
   * F1：severity 不取松手瞬间的累计纵移（慢拖向下会误判完整摔跤），而是用 resolveDrop()
   * 以"松手→停稳"期间实际向下的位移（stopY - releaseY）解析：自由滑行停稳后用 movement.state.y，
   * 原地松手传 stopY = releaseY（dropDip = 0）。
   */
  function emitLanded(generation: number, release: PendingLanding, now: number, stopY: number): void {
    if (generation < 0) return
    const drop = resolveDrop(release, stopY)
    landingHoldUntil = now + LANDING_HOLD_GRACE_MS
    report(() =>
      bridge.interact({ kind: 'landed', generation, severity: drop.severity, direction: drop.direction }),
    )
  }

  function beginDrag(event: MouseEvent): void {
    const current = snapshot
    if (!current) return
    const generation = current.generation
    const screenPt = eventScreenPoint(current, event)
    drag.active = true
    pendingLanding = null
    landingHoldUntil = 0
    drag.startX = event.clientX
    drag.startY = event.clientY
    drag.startScreenX = screenPt.x
    drag.startScreenY = screenPt.y
    drag.lastScreenX = screenPt.x
    drag.lastScreenY = screenPt.y
    drag.startedAt = performance.now()
    drag.lastCheckpointAt = 0
    drag.movedDip = 0
    drag.grabX = event.clientX - drawLocal.x
    drag.grabY = event.clientY - drawLocal.y
    const charScreen = { x: screenPt.x - drag.grabX, y: screenPt.y - drag.grabY }
    // 运动引擎也进入拖拽：按抓取偏移锚定角色中心，做到真正"抓哪跟哪"不跳变。
    movement.beginDrag(charScreen)
    try {
      void bridge
        .interact({ kind: 'press', generation })
        .then(accepted => {
          // Main 拒绝（例如正处于 chat-input）时退出本地拖拽表现。
          if (!accepted) {
            drag.active = false
            movement.endDrag(performance.now())
            movement.hold()
            if (pointer) evaluateHit(pointer.x, pointer.y)
          }
        })
        .catch(() => {
          drag.active = false
          movement.endDrag(performance.now())
          movement.hold()
        })
    } catch {
      drag.active = false
      movement.endDrag(performance.now())
      movement.hold()
    }
  }

  function abortDrag(): void {
    if (!drag.active) return
    drag.active = false
    pendingLanding = null
    landingHoldUntil = 0
    // 取消/失焦/pointercancel 不是用户松手：清掉拖拽速度与自由滑行，绝不带着残余惯性飞出。
    movement.endDrag(performance.now())
    movement.hold()
    report(() => bridge.interact({ kind: 'cancel', generation: currentGeneration() }))
    if (pointer) evaluateHit(pointer.x, pointer.y)
  }

  function onMouseMove(event: MouseEvent): void {
    if (snapshot === null) return
    pointer = { x: event.clientX, y: event.clientY }
    pointerAt = performance.now()
    touchInteraction()
    if (drag.active) {
      const current = snapshot
      const screenPt = eventScreenPoint(current, event)
      drag.lastScreenX = screenPt.x
      drag.lastScreenY = screenPt.y
      drag.movedDip = Math.max(
        drag.movedDip,
        distance({ x: drag.startScreenX, y: drag.startScreenY }, screenPt),
      )
      const charScreen = { x: screenPt.x - drag.grabX, y: screenPt.y - drag.grabY }
      movement.updateDrag(charScreen, pointerAt)
      sendCheckpoint(charScreen.x, charScreen.y, pointerAt)
      setHit({ hit: true, area: hit.area === 'none' ? 'body' : hit.area })
      return
    }
    evaluateHit(event.clientX, event.clientY)
  }

  function onMouseDown(event: MouseEvent): void {
    if (snapshot === null || event.button !== 0) return
    pointer = { x: event.clientX, y: event.clientY }
    pointerAt = performance.now()
    touchInteraction()
    const result = puppet.hitTest(event.clientX, event.clientY)
    setHit(result)
    if (!result.hit) return
    event.preventDefault()
    beginDrag(event)
  }

  function onMouseUp(event: MouseEvent): void {
    if (!drag.active || event.button !== 0) return
    const current = snapshot
    const now = performance.now()
    touchInteraction()
    if (current !== null) {
      const screenPt = eventScreenPoint(current, event)
      drag.lastScreenX = screenPt.x
      drag.lastScreenY = screenPt.y
      drag.movedDip = Math.max(
        drag.movedDip,
        distance({ x: drag.startScreenX, y: drag.startScreenY }, screenPt),
      )
    }
    const wasClick = drag.movedDip < CLICK_MAX_MOVE_DIP && now - drag.startedAt < CLICK_MAX_MS
    const area: CharacterHitArea = hit.area === 'none' ? 'body' : hit.area
    drag.active = false
    // 最终 mouseup 坐标可能与最后一次 mousemove 不同（合帧/快速甩出）：先无采样同步最终位置，
    // 再结束拖拽估算速度；这样 Main 最终 checkpoint、Renderer 位置与 releaseY 完全一致，不跳位回弹。
    movement.syncDragPosition({ x: drag.lastScreenX - drag.grabX, y: drag.lastScreenY - drag.grabY })
    movement.endDrag(now)
    const finalCharX = movement.state.x
    const finalCharY = movement.state.y
    let landing: PendingLanding | null = null
    if (!wasClick && drag.movedDip >= LANDING_MIN_MOVED_DIP) {
      const releaseSpeed = Math.hypot(movement.state.vx, movement.state.vy)
      const direction: -1 | 1 = movement.state.vx < -20 ? -1 : movement.state.vx > 20 ? 1 :
        drag.lastScreenX >= drag.startScreenX ? 1 : -1
      // F1：松手时只记录观测（不含 dropDip）；自由滑行停稳后再按"松手→停稳实际下坠"解析档位。
      landing = {
        movedDip: drag.movedDip,
        releaseSpeedDipPerSec: releaseSpeed,
        direction,
        releaseY: Number.isFinite(movement.state.y) ? movement.state.y : finalCharY,
      }
    }
    pendingLanding = null
    landingHoldUntil = 0
    if (!wasClick) sendCheckpoint(finalCharX, finalCharY, now, true)
    report(() => bridge.interact({ kind: 'release', generation: currentGeneration() }))
    if (wasClick) {
      puppet.poke(now)
      sound.play('poke')
      report(() => bridge.interact({ kind: 'poke', generation: currentGeneration(), area }))
    } else {
      sound.play('drop')
      // 甩出去的角色先滑行，停稳后再报落地；原地松手则立即上报。
      if (landing !== null) {
        if (movement.isFreeFlight) pendingLanding = landing
        else emitLanded(currentGeneration(), landing, now, movement.state.y)
      }
    }
    evaluateHit(event.clientX, event.clientY)
  }

  function onDoubleClick(event: MouseEvent): void {
    if (snapshot === null || event.button !== 0) return
    touchInteraction()
    const result = puppet.hitTest(event.clientX, event.clientY)
    if (!result.hit) return
    event.preventDefault()
    requestChatInput(currentGeneration())
  }

  // ---------------------------------------------------------------- 自测
  function overlayDiag(): OverlayDiag {
    const tick = lastTick
    const move = movementOut
    const speed =
      move === null ? 0 : Math.hypot(move.state.vx, move.state.vy)
    const now = performance.now()
    const plan = snapshot?.performance ?? null
    const local = activePerformance
    const localPhase = local === null
      ? '-'
      : local.kind + '/' + (local.kind === 'cuddle' ? local.stage : local.kind === 'peek' ? local.phase : local.severity)
    const perfPhase = local === null
      ? '-'
      : local.kind === 'cuddle' ? local.stage : local.kind === 'peek' ? local.phase : local.severity
    return {
      fps,
      // 还没有第一帧 tick 时按 idle 显示，避免 overlay 出现空白档位。
      tier: tick === null ? 'idle' : tick.tier,
      targetFps: tick === null ? 0 : tick.targetFps,
      frames: { rendered: clock.framesRendered, skipped: clock.framesSkipped },
      hit: { hit: hit.hit, area: hit.area },
      viewport: viewSize,
      devicePixelRatio: window.devicePixelRatio,
      selftest: selftestResult,
      mask: { status: maskStatus, rectDip: maskUploadedRect },
      move:
        move === null
          ? 'init'
          : (move.moving ? 'moving' : move.settled ? 'settled' : 'still') +
            ' ' + String(Math.round(speed)) + 'dip/s',
      // 只读调试：Main 计划 kind + 当前 phase（peek 用 Main 阶段，cuddle 用本地阶段）+ 本地阶段耗时。
      performance: plan === null || local === null
        ? null
        : { kind: plan.kind, phase: perfPhase, elapsedMs: Math.max(0, now - local.startedAt) },
      localPhase,
    }
  }

  /** 统一出口：Main 从 renderer console-message 抓 `SELFTEST ` 前缀（固定，不能改）。 */
  function publishSelftest(result: RendererSelftestResult): void {
    selftestResult = result
    console.log(SELFTEST_PREFIX + JSON.stringify(result))
    const current = snapshot
    if (current !== null && overlay.isVisible) overlay.update(current, overlayDiag())
  }

  function executeSelftest(id: string): void {
    const current = snapshot
    if (!current) return
    // 异步用例（Phase 2）：跨时间采样 / 构建离屏 puppet，结果稍后经同一通道上报。
    if (isAsyncSelftestCaseId(id)) {
      executeAsyncSelftest(id)
      return
    }
    const context: SelftestContext = {
      snapshot: current,
      viewport: viewSize,
      devicePixelRatio: window.devicePixelRatio,
      windowOrigin: actualWindowOrigin(current),
      sampleSolid: (x, y) => puppet.sampleSolid(x, y),
      artToWindow: (artX, artY) => puppet.artToWindow(artX, artY),
      artSize: PUPPET_ART_SIZE,
    }
    const result = runSelftest(id, context)
    if (result === null) {
      // 焦点类用例由 Main 侧的焦点流程负责，Renderer 不虚构结论。
      console.warn('SELFTEST skipped(renderer-does-not-own) ' + id)
      return
    }
    publishSelftest(result)
  }

  /** RenderClock 记账 + app 独立 tick 计数，供 raf-liveness 自测比对。 */
  function frameStats(): FrameStats {
    return { rendered: clock.framesRendered, skipped: clock.framesSkipped, ticks: tickCount }
  }

  /**
   * 用指定清单构建一个**不可见**的 puppet 探针。
   * rig-swap 自测要求"同一引擎 + 两份清单"，因此探针必须走与主 puppet 完全相同的类与挂载路径。
   */
  function createProbe(manifest: RigManifest): RigSwapProbe {
    const host = document.createElement('div')
    host.className = 'selftest-probe-host'
    host.hidden = true
    document.body.append(host)
    const probe = new Layered2DRenderer(manifest)
    let disposed = false
    return {
      mount: () => probe.mount(host),
      applyPose: pose => probe.applyPose(pose),
      renderFrame: frame => probe.renderFrame(frame),
      layerOrder: () => probe.layerOrder,
      renderedFrames: () => probe.renderedFrames,
      dispose: () => {
        // 幂等：自测里会故意连调两次，验证销毁是彻底的。
        if (disposed) return
        disposed = true
        probe.dispose()
        host.remove()
      },
    }
  }

  function executeAsyncSelftest(id: string): void {
    if (asyncSelftestRunning) {
      console.warn('SELFTEST skipped(busy) ' + id)
      return
    }
    asyncSelftestRunning = true
    const context: AsyncSelftestContext = {
      frameStats,
      wait: ms => new Promise<void>(resolve => setTimeout(resolve, Math.max(0, ms))),
      startFrameDriver: onFrame => {
        let active = true
        let handle = 0
        const step = (): void => {
          if (!active) return
          handle = requestAnimationFrame(step)
          onFrame()
        }
        handle = requestAnimationFrame(step)
        return () => {
          active = false
          cancelAnimationFrame(handle)
        }
      },
      createProbe,
      now: () => performance.now(),
    }
    void runAsyncSelftest(id, context)
      .then(result => {
        if (result !== null) publishSelftest(result)
      })
      .catch(error => {
        console.warn('SELFTEST async-failed ' + id + ' ' + describe(error))
      })
      .finally(() => {
        asyncSelftestRunning = false
      })
  }

  /** 视口是否已达到布局声明的尺寸（±1 DIP）。 */
  function viewportMatchesLayout(current: AppSnapshot): boolean {
    const layout = current.layout
    return (
      Math.abs(viewSize.width - layout.windowDip.width) <= 1 &&
      Math.abs(viewSize.height - layout.windowDip.height) <= 1
    )
  }

  // ---------------------------------------------------------------- 帧循环
  /**
   * 强制 active 档的**语义**条件（拖动、输入、气泡、指针刚交互、显著表情动作）。
   *
   * 位置是否在移动已经由 RenderClock 用"逐 tick 目标位移"判断，这里不再重复；
   * 一次性动作（poke/jump/...）由 pose.action 覆盖，保证动作期间不掉到 idle 档。
   */
  function needsActiveFrame(current: AppSnapshot, now: number): boolean {
    if (drag.active || chat.isOpen) return true
    // 落地前滑行、等待 Main 快照、表演播放期间都保持高帧率，避免旋转/挤压被降帧切碎。
    if (pendingLanding !== null || landingHoldUntil > now || activePerformance !== null || current.performance !== null) {
      return true
    }
    if (pointer !== null && now - pointerAt < POINTER_ACTIVE_MS) return true
    // 气泡仅在弹出淡入短窗口内保持 60 FPS，不再常驻强锁高帧率。
    if (bubble.isAnimatingIn(now)) return true
    if (current.mode !== 'none') return true
    const pose = current.character.pose
    if (Math.abs(pose.mouthOpen) > 0.05) return true
    if (Math.abs(pose.bodyLean) > 0.2) return true
    if (Math.abs(pose.bounce) > 0.5) return true
    if (pose.action === 'jump' || pose.action === 'poke') {
      return true
    }
    return false
  }

  /**
   * cuddle：用共享 chooseCuddleTarget(…, preferredSide = plan.side) 复核选中的一侧与目标。
   * 若返回 null 或 side 与 plan.side 不一致（Main 选的侧在共享几何下不可达/不占优），
   * 本地退回普通移动（stage='cancelled'）：不改写 Main 计划、不崩溃，等 Main 清空或超时。
   */
  function ensureCuddleRoute(perf: RenderCuddlePerformance, current: AppSnapshot, start: Point): void {
    if (perf.stage === 'cancelled' || perf.target !== null) return
    const normalStage = normalStageFor(current.layout, current.character.scale)
    const chosen = chooseCuddleTarget(perf.cursor, normalStage, perf.side, current.character.scale)
    if (chosen === null || chosen.side !== perf.side) {
      perf.stage = 'cancelled'
      return
    }
    perf.target = { x: chosen.target.x, y: chosen.target.y }
    // 第一段弧线路点：从引导开始时的引擎位置到目标（共享几何，夹进正常活动区）。
    perf.waypoint = cuddleWaypoint(start, perf.target, normalStage)
  }

  /** cuddle 本地阶段推进：路点容差 12 DIP 切第二段；终点 8 DIP 且低速 → holding（下一帧起改传 hold）。 */
  function advanceCuddle(perf: RenderCuddlePerformance, out: MovementOutput, now: number): void {
    if (perf.stage === 'waypoint' && perf.waypoint !== null) {
      if (distance(out.state, perf.waypoint) <= CUDDLE_GEOMETRY.approachToleranceDip) {
        perf.stage = 'target'
        perf.stageStartedAt = now
      }
      return
    }
    if (perf.stage === 'target' && perf.target !== null) {
      const speed = Math.hypot(out.state.vx, out.state.vy)
      if (
        distance(out.state, perf.target) <= CUDDLE_GEOMETRY.arriveToleranceDip &&
        speed <= MOVING_SPEED_EPS_DIP_PER_SEC
      ) {
        perf.stage = 'holding'
        perf.stageStartedAt = now
      }
    }
  }

  /**
   * peek 本地阶段推进（上报一律带当前快照 generation 与计划 id，每个阶段只报一次）：
   * - approach：距目标 <=6 DIP 且低速，或 <=12 DIP 连续 120ms → 上报 peek-arrived；
   *   之后保持引导/等待 Main 同 id 切 phase hidden（若 Main 改 retreat 则同步转撤回）。
   * - hidden：不判定、不上报（MovementEngine 保持 hold）。
   * - retreat：距撤退点 <=10 DIP 且低速，或引擎 settled → 上报 peek-retreated；
   *   之后继续引导/守候，不自自行重置 movement，等 Main 清空计划后由普通运动接管。
   */
  function advancePeek(
    perf: RenderPeekPerformance,
    current: AppSnapshot,
    out: MovementOutput,
    now: number,
    geo: PeekGeometry,
  ): void {
    const state = out.state
    const speed = Math.hypot(state.vx, state.vy)
    if (perf.phase === 'approach') {
      const dist = distance(state, geo.target)
      let arrived = false
      if (dist <= PEEK_ARRIVE_RADIUS_DIP && speed <= MOVING_SPEED_EPS_DIP_PER_SEC) {
        arrived = true
      } else if (dist <= PEEK_NEAR_RADIUS_DIP) {
        if (perf.nearSince === null) perf.nearSince = now
        if (now - perf.nearSince >= PEEK_NEAR_HOLD_MS) arrived = true
      } else {
        perf.nearSince = null
      }
      if (arrived) {
        perf.nearSince = null
        if (!perf.arrivedSent) {
          perf.arrivedSent = true
          const generation = current.generation
          const id = perf.id
          report(() => bridge.interact({ kind: 'peek-arrived', generation, id }))
        }
      }
      return
    }
    if (perf.phase === 'retreat') {
      const elapsed = Math.max(0, now - perf.startedAt)
      const dist = distance(state, geo.retreat)
      const atRetreat =
        (dist <= PEEK_RETREAT_TOLERANCE_DIP && speed <= MOVING_SPEED_EPS_DIP_PER_SEC) || out.settled
      if (elapsed >= PEEK_RETREAT_MIN_MS && atRetreat && !perf.retreatedSent) {
        perf.retreatedSent = true
        const generation = current.generation
        const id = perf.id
        report(() => bridge.interact({ kind: 'peek-retreated', generation, id }))
      }
    }
  }

  /**
   * 运动一帧：MovementEngine 推进物理/自主运动，然后据此绘制、上报、更新表现。
   * 注意坐标系：引擎的 stage 是由 normalStageFor 推导的**屏幕 DIP** 移动舞台（peek 时仅水平放宽）。
   */
  function stepMovement(current: AppSnapshot, dtMs: number, now: number): MovementOutput | null {
    if (!movementReady) return null
    const origin = actualWindowOrigin(current)
    const character = current.character
    const action = character.pose.action ?? 'idle'
    const behavior = behaviorFromAction(character.pose.action)

    // ---- 本地表演运行态：只认「Main 当前计划 id 与本地 id 对齐」的快照，避免半帧错配。 ----
    const plan = current.performance ?? null
    const local = activePerformance !== null && plan !== null && activePerformance.id === plan.id ? activePerformance : null
    const tumbleActive = local !== null && local.kind === 'tumble'
    const cuddle = local !== null && local.kind === 'cuddle' ? local : null
    const peek = local !== null && local.kind === 'peek' ? local : null

    // ---- 落地判定必须先于菜单 hold 与本帧 update（它们会清掉自由滑行标志，不能把冻结误当停稳）。 ----
    // F4：菜单打开期间不做落地判定（Main 会拒绝菜单期间的 landed；打开菜单时已清 pendingLanding）。
    if (pendingLanding !== null && !drag.active && !menu.isOpen && !movement.isFreeFlight) {
      // 自由滑行已自然停稳：用此刻的运动位置作为 stopY，按"松手→停稳"的实际下坠解析档位（F1）。
      const landing = pendingLanding
      pendingLanding = null
      emitLanded(current.generation, landing, now, movement.state.y)
    }

    // 停靠锁存已在 MovementEngine 内部按"停靠类 ↔ 游荡类"跨越释放（见 movement.ts
    // 的 lastDockClass），表现层不再需要额外 reset —— reset 会顺带重置引擎 RNG，
    // 那样长跑回放会重复同一段随机序列。
    const pointerScreen = drag.active
      ? { x: drag.lastScreenX - drag.grabX, y: drag.lastScreenY - drag.grabY }
      : null

    // ---- 表演引导计划（屏幕 DIP） ----
    // - 默认用 normalStageFor(layout, characterScale) 推导的正常舞台；仅 peek 的 approach/hidden/retreat 用共享 peekGeometry 放宽水平后的 stage（y 沿用正常舞台）。
    // - cuddle：第一段 guide→路点（12 DIP 容差切第二段），第二段 guide→共享选择的光标侧旁目标；
    //   进入 8 DIP 且低速后本地阶段转 holding，下一帧起 hold=true（不再 guide）。
    // - peek：approach→guide 边缘目标；hidden→hold；retreat→guide 撤回正常区。
    // - 拖拽/菜单期间不生成 guide/hold，表演叠加也不生效（拖拽 > 表演；菜单 hold 由引擎模式冻结保证）。
    const normalStage = normalStageFor(current.layout, current.character.scale)
    let movementStage: RectDip = normalStage
    let guide: MovementGuide | null = null
    let peekGeo: PeekGeometry | null = null
    if (drag.active) {
      // 拖拽优先：不产生表演引导。
    } else if (cuddle !== null && cuddle.stage !== 'cancelled') {
      ensureCuddleRoute(cuddle, current, movement.state)
      if (cuddle.stage === 'waypoint' && cuddle.waypoint !== null) {
        guide = { target: cuddle.waypoint, speedScale: CUDDLE_GEOMETRY.approachSpeedScale }
      } else if (cuddle.stage === 'target' && cuddle.target !== null) {
        guide = { target: cuddle.target, speedScale: CUDDLE_GEOMETRY.closeSpeedScale }
      }
    } else if (peek !== null) {
      peekGeo = peekGeometry(workAreaDipFromLayout(current.layout), normalStage, peek.side)
      movementStage = peekGeo.stage
      if (peek.phase === 'approach') {
        guide = { target: peekGeo.target, speedScale: PEEK_GEOMETRY.approachSpeedScale }
      } else if (peek.phase === 'retreat') {
        // 刚受惊时用 peek-wake 关键帧原地缩一下；360ms 后才起步走回正常区，避免瞬间清场。
        if (now - peek.startedAt >= PEEK_WAKE_HOLD_MS) {
          guide = { target: peekGeo.retreat, speedScale: PEEK_GEOMETRY.retreatSpeedScale }
        }
      }
    }

    // 表演冻结：tumble 全程 hold；cuddle holding / peek hidden 也 hold。
    // 等待 Main 落地计划的短窗（landingHoldUntil）冻结自主运动；拖拽中的 pendingLanding 与拖拽本身不冻结。
    const landingWait =
      pendingLanding === null && now < landingHoldUntil && local === null && !drag.active && !menu.isOpen
    let localHold = tumbleActive || landingWait
    if (cuddle !== null && cuddle.stage === 'holding') localHold = true
    if (peek !== null && peek.phase === 'hidden') localHold = true
    if (peek !== null && peek.phase === 'retreat' && now - peek.startedAt < PEEK_WAKE_HOLD_MS) localHold = true

    // 右键菜单固定在窗口内；若角色/窗口继续移动，按钮会随窗口漂移导致点不中。
    // 菜单打开期间让角色原地停驻（复用 talking 的停驻语义），关闭后立即恢复自主运动。
    if (menu.isOpen) movement.hold()
    const raw = movement.update({
      dtMs,
      behavior,
      action,
      interactionMode: menu.isOpen ? 'talking' : current.mode,
      // 屏幕 DIP 活动区：B 策略下 Main 会把窗口重新居中到角色，
      // 若用窗口局部坐标，窗口移动会让坐标系每帧漂移（位置反馈回路）。
      stage: movementStage,
      drag: drag.active ? { active: true, pointer: pointerScreen } : null,
      guide,
      hold: localHold,
    })
    // 冻结模式（--frozen，几何/穿透/DPI 验收用）：Main 把权威位置钉在活动区中心，
    // 表现层必须跟着钉住——否则"画在哪"和"窗口在哪"分叉，穿透/首击/Mask 全部对不上。
    // 注意不能直接跳过绘制：Mask 是从渲染后的布局算出来的，跳绘制会导致 mask 永不上传。
    const out: MovementOutput = frozenMode
      ? {
          state: {
            x: character.x + origin.x,
            y: character.y + origin.y,
            vx: 0,
            vy: 0,
            angularVelocity: 0,
          },
          settled: true,
          hitBoundary: false,
          moving: false,
        }
      : raw
    movementOut = out
    // 下一帧 RenderClock 用它判定 motion 档（逐 tick 位移）。
    clockTarget = { x: out.state.x, y: out.state.y }
    if (out.hitBoundary) boundaryPulse = 1
    boundaryPulse *= BOUNDARY_PULSE_DECAY

    // 朝向由水平速度决定（带迟滞，避免减速刹停时左右来回翻面）。
    if (out.state.vx > 20) renderFacing = 1
    else if (out.state.vx < -20) renderFacing = -1

    // B 策略（非冻结）：用与 Main boundsForCharacter 同源的预测窗口原点计算 drawLocal，
    // 消除"窗内偏移 + 窗口 setPosition 异步到达"造成的 DWM 双影残影与跳动。
    const renderOrigin = frozenMode ? origin : predictedWindowOrigin(out.state, current)
    drawLocal = { x: out.state.x - renderOrigin.x, y: out.state.y - renderOrigin.y }

    // ---- 本地表演阶段推进（用本帧引擎结果；到点只切本地阶段/上报离散事件，绝不自行改写 Main 计划） ----
    if (cuddle !== null && !drag.active) advanceCuddle(cuddle, out, now)
    if (peek !== null) {
      if (drag.active) {
        // 拖拽接管期间不判到点；松开后需重新在 12 DIP 内连续待满 120ms 才算 arrived。
        if (peek.phase === 'approach') peek.nearSince = null
      } else {
        advancePeek(
          peek,
          current,
          out,
          now,
          peekGeo ?? peekGeometry(workAreaDipFromLayout(current.layout), normalStage, peek.side),
        )
      }
    }

    // 表现：撞墙挤压脉冲叠加到 bounce；有横向速度时轻微倾斜（弧度制，puppet clamp ±0.5）。
    const bounce = Math.min(1, Math.max(character.pose.bounce, boundaryPulse * 0.8))
    const lean =
      Math.abs(out.state.vx) > 20
        ? clamp(out.state.vx / 900, -0.25, 0.25)
        : character.pose.bodyLean

    // 拖拽优先级最高（本地拖拽、Main 的 dragged 动作/模式）；菜单打开时同样不叠加表演。
    // 表演姿势/叠加只在本帧确实有对齐的表演且未被拖拽/菜单压制时产生；否则一律 undefined（不残留）。
    const draggedVisual = drag.active || action === 'dragged' || current.mode === 'dragged'
    const perfVisible = local !== null && !draggedVisual && !menu.isOpen

    // 表演叠加：tumble 曲线 / cuddle 贴贴倾斜+呼吸 / peek 稳边歪头+呼吸+仅渲染用的探头偏移。
    // Main 清空计划或换 id 时由 syncPerformance 同步清空本地状态，这里下一帧即不再设置任何叠加。
    let perfAction: CharacterAction | null = null
    let perfRotation: number | undefined
    let perfSquash: number | undefined
    let perfLift = 0
    let perfOffsetX = 0
    let facingOverride: -1 | 1 | null = null
    if (perfVisible && local !== null) {
      if (local.kind === 'tumble') {
        // 摔跤：soft 沿用旧软着地曲线（idle 姿势）；stagger/tumble 使用新素材关键帧，
        // 只叠加 tumbleKeyframeVisual 的轻微挤压/摇摆/弹跳，不整体旋转已画好的侧倒姿态。
        const elapsedMs = Math.max(0, now - local.startedAt)
        const motion = local.severity === 'soft' ? tumbleVisual({
          severity: local.severity,
          elapsedMs,
          durationMs: local.durationMs,
          direction: local.direction,
        }) : tumbleKeyframeVisual({
          severity: local.severity,
          elapsedMs,
          durationMs: local.durationMs,
          direction: local.direction,
        })
        perfRotation = motion.rotation
        perfSquash = motion.squash
        perfLift = motion.liftDip
        if (local.severity === 'tumble' && elapsedMs < local.durationMs) {
          perfAction = 'tumble'
          facingOverride = local.direction
        } else if (local.severity === 'stagger' && elapsedMs < local.durationMs) {
          perfAction = 'tumble-stagger'
          facingOverride = local.direction
        }
      } else if (local.kind === 'cuddle') {
        if (local.stage === 'waypoint') {
          // 第一段弧线：正常走向路点。
          perfAction = 'walk'
          facingOverride = local.side === 'left' ? 1 : -1
        } else if (local.stage === 'target') {
          // 第二段：张臂迎抱，朝光标（角色在光标左侧时朝右 +1，右侧取反）。
          perfAction = 'cuddle-reach'
          facingOverride = local.side === 'left' ? 1 : -1
        } else if (local.stage === 'holding') {
          // 贴贴：新素材环抱/贴贴关键帧 + 朝光标轻倾（左 +0.10 / 右 -0.10，±0.02 轻蹭）+ 0.985–1.0 呼吸挤压；
          // 朝向光标一侧（左边缘 +1 面向右侧光标，右边缘 -1）。
          const overlay = cuddleHoldingVisual(local.side, Math.max(0, now - local.stageStartedAt))
          perfAction = 'cuddle'
          perfRotation = overlay.rotation
          perfSquash = overlay.squash
          facingOverride = local.side === 'left' ? 1 : -1
        }
        // 'cancelled'：共享几何选边不一致，本地退回普通移动，不设任何表演动作/叠加。
      } else {
        // peek：新探头素材的切边在右侧；右边缘用原图（+1），左边缘镜像（-1），让切边始终贴屏幕边。
        if (local.phase === 'approach') {
          facingOverride = local.side === 'left' ? -1 : 1
          perfAction = 'walk'
        } else if (local.phase === 'hidden') {
          facingOverride = local.side === 'left' ? -1 : 1
          const elapsed = Math.max(0, now - local.startedAt)
          const envelope = peekProbeEnvelope(local.id, elapsed)
          // 关键帧已带探头姿态：不再叠加旧 0.34rad 歪头（会把切边转离屏幕边缘），只留呼吸挤压。
          perfAction = envelope > PEEK_PROBE_FRAME_THRESHOLD ? 'peek-out' : 'peek'
          perfRotation = 0
          perfSquash = breathSquash(elapsed, PEEK_BREATH_PERIOD_MS)
          // 局部探头：只偏移渲染位置（左边缘 +10 / 右边缘 -10 DIP）；不写 MovementEngine，
          // 不改变 drawLocal/checkpoint/位置检查点，窗口不会因探头移动。
          perfOffsetX = peekProbeOffset(local.id, elapsed, local.side)
        } else {
          const elapsed = Math.max(0, now - local.startedAt)
          if (elapsed < PEEK_WAKE_HOLD_MS) {
            // 先原地展示“受惊缩回”关键帧；切边仍贴边，不叠加旋转/探头偏移。
            facingOverride = local.side === 'left' ? -1 : 1
            perfAction = 'peek-wake'
          } else {
            // 再面向屏幕中心走回正常区（左边缘 +1、右边缘 -1）；上报完成后改 look 等待 Main 清空。
            facingOverride = local.side === 'left' ? 1 : -1
            perfAction = local.retreatedSent ? 'look' : 'walk'
          }
          perfRotation = 0
        }
      }
    }

    // 视觉动作（F3 纯函数）：拖拽 > 表演 > 气泡 talk > 基础动作。
    // tumble/cuddle/peek 是"表演覆盖"动作，只在 perfAction 显式给出时显示；perfAction 为空
    // （tumble 轻放/已结束、cuddle 本地退回 cancelled、被拖拽/菜单压制等）一律回退 idle，
    // 不会让普通移动漏出表演姿势。等待落地计划的短窗（landingWait）里不把 walk 塌回 idle，
    // 避免"停稳→下发 tumble"之间闪一帧普通待机；表演动作优先于气泡 talk（Main 表演时会清气泡）。
    const visualAction: CharacterAction = selectVisualAction({
      action,
      mode: current.mode,
      dragging: drag.active,
      menuOpen: menu.isOpen,
      bubble: current.bubble !== null,
      moving: out.moving,
      landingWait,
      perfAction,
      perfVisible,
    })

    const renderPose: PuppetPose = {
      ...character.pose, bodyLean: lean, bounce,
      action: visualAction,
      // 显式覆盖为 undefined（非表演/被拖拽/菜单时）：puppet 回退到 0 / 1，不残留上一帧的倾斜或挤压。
      rotation: perfRotation,
      squash: perfSquash,
    }
    // liftDip/探头偏移只影响表现位置：不写回 MovementEngine，不改变窗口锚点与位置检查点。
    const renderDrawLocal = { x: drawLocal.x + perfOffsetX, y: drawLocal.y - perfLift }

    puppet.renderFrame({
      x: renderDrawLocal.x,
      y: renderDrawLocal.y,
      scale: character.scale,
      // 表演的朝向覆盖（贴向光标 / 面向屏幕中心）；非表演帧仍用速度推导的 renderFacing。
      facing: facingOverride ?? renderFacing,
      pose: renderPose,
      mode: current.mode,
      dragging: drag.active,
      pointer:
        drag.active && pointer !== null
          ? { x: pointer.x - drawLocal.x - drag.grabX, y: pointer.y - drawLocal.y - drag.grabY }
          : null,
      nowMs: now,
      dtMs,
    })

    // 渲染之后才有确定的窗口局部变换，Mask 的 rectDip 必须与它同源。
    maybeUploadMask(current, now)
    if (current.bubble !== null) bubble.place(renderDrawLocal, viewSize)
    // 角色移动后（指针静止）也要重算命中：指针在角色边缘时不能漏切换。
    if (pointer !== null) evaluateHit(pointer.x, pointer.y)
    if (!drag.active) reportPositionIfNeeded(current, out, now)
    setDataset('move', out.moving ? 'moving' : out.settled ? 'settled' : 'still')
    setDataset('action', action)
    setDataset('behavior', behavior)
    setDataset('speed', String(Math.round(Math.hypot(out.state.vx, out.state.vy))))
    return out
  }

  function frame(now: number): void {
    animationFrame = requestAnimationFrame(frame)
    const current = snapshot
    if (current === null) return

    // RenderClock 显式接收 isMoving / isSleeping：自主移动稳跑 30 FPS、静止 18 FPS、睡眠 6 FPS、交互 60 FPS。
    const tick = clock.tick({
      nowMs: now,
      targetX: clockTarget.x,
      targetY: clockTarget.y,
      lastInteractionAtMs,
      forcedActive: needsActiveFrame(current, now),
      isMoving: movementOut?.moving === true,
      isSleeping: current.character.pose.action === 'sleep',
    })
    lastTick = tick
    tickCount += 1
    // 被降帧跳过的帧：直接等下一帧，**不做任何 DOM/style 计算**（静止档的 CPU 目标靠它）。
    if (!tick.shouldRender) return

    // dt 用 RenderClock 给的"真实渲染间隔"：跳过的帧不会让物理变慢，也不用 16.7 常量。
    const dtMs = tick.dtMs

    stepMovement(current, dtMs, now)

    // ---- fps 统计（overlay / 验收遥测）
    framesInWindow += 1
    if (fpsWindowStart === 0) fpsWindowStart = now
    if (now - fpsWindowStart >= 1000) {
      fps = (framesInWindow * 1000) / (now - fpsWindowStart)
      framesInWindow = 0
      fpsWindowStart = now
      document.documentElement.dataset.fps = String(Math.round(fps))
      if (probeMode) console.log(PROBE_FPS_PREFIX + fps.toFixed(1))
    }

    if (pendingSelftest !== null) {
      if (viewportMatchesLayout(current) || now >= pendingSelftest.deadline) {
        const id = pendingSelftest.id
        pendingSelftest = null
        executeSelftest(id)
      }
    }

    if (overlay.isVisible && now - lastOverlayAt >= OVERLAY_INTERVAL_MS) {
      lastOverlayAt = now
      overlay.update(current, overlayDiag())
    }
  }

  // ---------------------------------------------------------------- 事件接线
  let capturedPointerId: number | null = null
  window.addEventListener('pointerdown', event => {
    if (event.button !== 0 || !drag.active) return
    try {
      document.documentElement.setPointerCapture(event.pointerId)
      capturedPointerId = event.pointerId
    } catch { /* 合成事件或无有效指针时忽略 */ }
  })
  const releaseCapture = (): void => {
    if (capturedPointerId === null) return
    try { document.documentElement.releasePointerCapture(capturedPointerId) } catch { /* 已释放 */ }
    capturedPointerId = null
  }
  window.addEventListener('mousemove', onMouseMove, { passive: true })
  window.addEventListener('mousedown', onMouseDown)
  window.addEventListener('mouseup', event => { releaseCapture(); onMouseUp(event) })
  window.addEventListener('pointercancel', () => { releaseCapture(); abortDrag() })
  document.addEventListener('mouseleave', () => {
    if (!drag.active) pointer = null
  })
  window.addEventListener('dblclick', onDoubleClick)
  let lastWheelPetAt = 0
  window.addEventListener('contextmenu', event => {
    if (snapshot === null) return
    if (menu.containsTarget(event.target)) return
    const result = puppet.hitTest(event.clientX, event.clientY)
    if (!result.hit) return
    event.preventDefault()
    if (snapshot.mode !== 'none') return
    touchInteraction()
    menu.show(event.clientX, event.clientY, viewSize, snapshot.lifeSummary)
  })
  window.addEventListener('wheel', event => {
    if (snapshot === null || drag.active) return
    const now = performance.now()
    if (now - lastWheelPetAt < 1800) return
    if (!puppet.hitTest(event.clientX, event.clientY).hit) return
    lastWheelPetAt = now
    touchInteraction()
    sound.play('pet')
    report(() => bridge.interact({ kind: 'pet-hold', generation: currentGeneration() }))
  }, { passive: true })
  window.addEventListener('keydown', event => {
    if (event.key === 'Escape') menu.hide()
  })
  window.addEventListener('mousedown', event => {
    if (menu.containsTarget(event.target)) return
    menu.hide()
  })
  window.addEventListener('blur', () => { menu.hide(); releaseCapture(); abortDrag() })
  window.addEventListener('resize', () => {
    viewSize = { width: window.innerWidth, height: window.innerHeight }
    puppet.resize(viewSize.width, viewSize.height)
  })

  const unsubscribe = bridge.subscribe(value => {
    if (looksLikeSnapshot(value)) applySnapshot(value)
  })
  // Main 的托盘请求输入通道（Preload 新增）；缺失时仍可用双击角色入口。
  let unsubscribeRequestInput: (() => void) | null = null
  if (typeof bridge.onRequestInput === 'function') {
    try {
      unsubscribeRequestInput = bridge.onRequestInput(handleRequestInput)
    } catch {
      unsubscribeRequestInput = null
    }
  }
  window.addEventListener(
    'pagehide',
    () => {
      unsubscribe()
      unsubscribeRequestInput?.()
      cancelAnimationFrame(animationFrame)
      chat.dispose()
      bubble.dispose()
      menu.dispose()
      sound.dispose()
      overlay.dispose()
      puppet.dispose()
    },
    { once: true },
  )

  try {
    const initial = await bridge.readSnapshot()
    if (looksLikeSnapshot(initial)) applySnapshot(initial)
  } catch (error) {
    // 初始读取失败不能把渲染循环一起停掉：继续等订阅推送即可。
    console.warn('renderer:readSnapshot-failed ' + describe(error))
  }
  animationFrame = requestAnimationFrame(frame)
}

void main().catch(error => {
  reportFatal(describe(error))
})

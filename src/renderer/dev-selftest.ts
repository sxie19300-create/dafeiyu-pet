// 探测模式自测。Main 把用例代号放进快照的 selftest 字段，Renderer 执行后把结构化结果
// 打到 console：`SELFTEST <json>`（Main 从 renderer console-message 抓取），
// 同时由 overlay 显示最后结果。
//
// 用例分两类：
// - 同步（Phase 0.1）：dpi-corners / hit-accuracy，纯计算，立即返回结果；
// - 异步（Phase 2）：raf-liveness / rig-swap，需要跨时间采样或构建离屏 puppet，
//   由 app.ts 走 `runAsyncSelftest` 并在完成后上报（前缀不变）。
// focus-mode / input-focus-restore 属于 Main 的焦点流程，这里返回 null，绝不虚构通过结论。
//
// 全部坐标用窗口局部 DIP；不做任何 UI 或状态变更（离屏探针容器由调用方提供且不可见）。

import type {
  AppSnapshot,
  LayerId,
  Point,
  PuppetPose,
  RigManifest,
  SelftestCaseId,
  SelftestResult,
} from '../shared/contracts.js'
import type { PuppetFrame } from './character/puppet.js'
import { DEFAULT_RIG_MANIFEST, SWAP_RIG_MANIFEST } from './character/rig-manifest.js'

/**
 * SELFTEST 通道实际承载的结果类型。
 *
 * 为什么不直接用 contract 的 `SelftestResult`：`SelftestCaseId` 冻结在 Phase 0 的四个用例，
 * 而 Phase 2 的 `raf-liveness` / `rig-swap` 也必须经同一通道上报。Main 侧是按字符串抓
 * console 的（app-main.ts 用 `id as SelftestResult['id']`），所以这里在 Renderer 侧用更宽的
 * id 类型承载，**不改 contracts.ts**（该文件属别的阶段的冻结契约）。
 */
export type RendererSelftestResult = Readonly<{
  id: string
  ok: boolean
  detail: string
  samples: number
}>

/** 同步用例返回值的别名：老代码仍按 contract 类型书写，两者结构兼容。 */
export type SyncSelftestResult = SelftestResult

const CASE_IDS: readonly SelftestCaseId[] = [
  'dpi-corners',
  'hit-accuracy',
  'focus-mode',
  'input-focus-restore',
]

/** Phase 2 新增的异步用例（需要跨时间采样 / 离屏 puppet）。 */
const ASYNC_CASE_IDS = ['raf-liveness', 'rig-swap'] as const

export type AsyncSelftestCaseId = (typeof ASYNC_CASE_IDS)[number]

export function isSelftestCaseId(value: string): value is SelftestCaseId {
  return (CASE_IDS as readonly string[]).includes(value)
}

export function isAsyncSelftestCaseId(value: string): value is AsyncSelftestCaseId {
  return (ASYNC_CASE_IDS as readonly string[]).includes(value)
}

export type SelftestContext = Readonly<{
  snapshot: AppSnapshot
  viewport: Readonly<{ width: number; height: number }>
  devicePixelRatio: number
  /** 窗口真实屏幕原点（DIP）；用于校正 Main 布局声明与实际 setBounds 的偏差。 */
  windowOrigin: Point
  /** 窗口局部 DIP → 是否落在实心轮廓（无迟滞）。 */
  sampleSolid: (x: number, y: number) => boolean
  /** 素材局部坐标 → 窗口局部 DIP。 */
  artToWindow: (artX: number, artY: number) => Point
  artSize: number
}>

/** dpi-corners 的容差常量（写死在此便于复核）。 */
const DPR_ABS_TOLERANCE = 0.01
const DPR_REL_TOLERANCE = 0.005
/** 窗口 CSS 尺寸与布局 DIP 的允许偏差（DIP）。 */
const INNER_SIZE_TOLERANCE_DIP = 1
/** 物理像素换算的允许偏差（物理 px）。 */
const PHYSICAL_TOLERANCE_PX = 1
/** 坐标往返的数值容差（DIP）。 */
const ROUNDTRIP_EPSILON_DIP = 1e-6
/** SELFTEST detail 上限（Main 侧再截 400，这里先保证不超）。 */
const DETAIL_MAX_CHARS = 400

function trimDetail(text: string): string {
  return text.length <= DETAIL_MAX_CHARS ? text : text.slice(0, DETAIL_MAX_CHARS - 1) + '…'
}

function finite(value: number): boolean {
  return Number.isFinite(value)
}

/**
 * 把快照里的角色局部坐标校正成“当前窗口内真实局部坐标”。
 * Main 在 B 策略移动原生窗口后 layout.windowDip 可能滞后，校正量为 0 表示布局一致。
 */
function correctedCharacterLocal(ctx: SelftestContext): Point {
  const layout = ctx.snapshot.layout
  const correction = originCorrection(layout.windowDip, ctx.windowOrigin)
  return {
    x: ctx.snapshot.character.x + correction.x,
    y: ctx.snapshot.character.y + correction.y,
  }
}

function originCorrection(
  layout: Readonly<{ x: number; y: number }>,
  actual: Point,
): Point {
  return { x: layout.x - actual.x, y: layout.y - actual.y }
}

/** 在窗口局部 DIP 里取 stageDip 的 4 角 + 中心，回算屏幕 DIP 与物理像素。 */
function runDpiCorners(ctx: SelftestContext): SelftestResult {
  const layout = ctx.snapshot.layout
  const issues: string[] = []
  const fail = (message: string): void => {
    issues.push(message)
  }

  const dpr = ctx.devicePixelRatio
  const dprTolerance = Math.max(DPR_ABS_TOLERANCE, layout.scaleFactor * DPR_REL_TOLERANCE)
  if (!finite(dpr) || Math.abs(dpr - layout.scaleFactor) > dprTolerance) {
    fail('dpr=' + dpr + '!=scaleFactor=' + layout.scaleFactor)
  }

  const innerWidth = ctx.viewport.width
  const innerHeight = ctx.viewport.height
  if (!finite(innerWidth) || Math.abs(innerWidth - layout.windowDip.width) > INNER_SIZE_TOLERANCE_DIP) {
    fail('innerWidth=' + innerWidth + '!=windowDip.width=' + layout.windowDip.width)
  }
  if (!finite(innerHeight) || Math.abs(innerHeight - layout.windowDip.height) > INNER_SIZE_TOLERANCE_DIP) {
    fail('innerHeight=' + innerHeight + '!=windowDip.height=' + layout.windowDip.height)
  }

  const physicalWidth = innerWidth * dpr
  const expectedPhysicalWidth = layout.windowDip.width * layout.scaleFactor
  if (
    !finite(physicalWidth) ||
    Math.abs(physicalWidth - expectedPhysicalWidth) > PHYSICAL_TOLERANCE_PX
  ) {
    fail('innerWidth*dpr=' + physicalWidth + '!=windowDip.width*scaleFactor=' + expectedPhysicalWidth)
  }

  const stage = layout.stageDip
  const samples: readonly Point[] = [
    { x: stage.x, y: stage.y },
    { x: stage.x + stage.width, y: stage.y },
    { x: stage.x, y: stage.y + stage.height },
    { x: stage.x + stage.width, y: stage.y + stage.height },
    { x: stage.x + stage.width / 2, y: stage.y + stage.height / 2 },
  ]
  let insideViewport = 0
  for (const sample of samples) {
    // 屏幕 DIP → 窗口局部 DIP → 再回屏幕 DIP，必须无损（与 stageDip 边界逐点比对）。
    const localX = sample.x - layout.windowDip.x
    const localY = sample.y - layout.windowDip.y
    const backX = layout.windowDip.x + localX
    const backY = layout.windowDip.y + localY
    if (Math.abs(backX - sample.x) > ROUNDTRIP_EPSILON_DIP || Math.abs(backY - sample.y) > ROUNDTRIP_EPSILON_DIP) {
      fail('roundtrip(' + sample.x + ',' + sample.y + ')')
      continue
    }
    const inViewport =
      localX >= -INNER_SIZE_TOLERANCE_DIP &&
      localY >= -INNER_SIZE_TOLERANCE_DIP &&
      localX <= innerWidth + INNER_SIZE_TOLERANCE_DIP &&
      localY <= innerHeight + INNER_SIZE_TOLERANCE_DIP
    if (!inViewport) {
      // A 策略窗口覆盖整屏，stage 必然在窗口内；B 策略 window 只跟随角色，允许 stage 在外。
      if (ctx.snapshot.strategy === 'A') fail('stage-sample-outside-window(' + sample.x + ',' + sample.y + ')')
      continue
    }
    insideViewport += 1
    const physicalX = localX * layout.scaleFactor
    const physicalY = localY * layout.scaleFactor
    if (!finite(physicalX) || !finite(physicalY)) fail('physical-nan(' + sample.x + ',' + sample.y + ')')
  }

  // 角色锚点（校正后）必须在视口内，否则角色不可见。
  const anchor = correctedCharacterLocal(ctx)
  if (
    !finite(anchor.x) ||
    !finite(anchor.y) ||
    anchor.x < 0 ||
    anchor.y < 0 ||
    anchor.x > innerWidth ||
    anchor.y > innerHeight
  ) {
    fail('character-anchor-outside-viewport(' + Math.round(anchor.x) + ',' + Math.round(anchor.y) + ')')
  }

  // 非致命诊断：Main 的 windowDip 声明值与真实窗口原点不一致时写进 detail（不改变 ok）。
  const delta = originCorrection(layout.windowDip, ctx.windowOrigin)
  const deltaText =
    Math.abs(delta.x) > INNER_SIZE_TOLERANCE_DIP || Math.abs(delta.y) > INNER_SIZE_TOLERANCE_DIP
      ? '; layoutOriginDelta=' + Math.round(delta.x) + ',' + Math.round(delta.y)
      : ''

  return {
    id: 'dpi-corners',
    ok: issues.length === 0,
    detail: trimDetail(
      issues.length === 0
        ? 'dpr=' + dpr + ' scale=' + layout.scaleFactor + '; inner=' + Math.round(innerWidth) + '×' +
          Math.round(innerHeight) + '; samplesInViewport=' + insideViewport + '/5' + deltaText
        : issues.join('; ') + deltaText,
    ),
    samples: samples.length,
  }
}

/** hit-accuracy 的采样与判据常量。 */
const HIT_GRID = 9
const HIT_COVERAGE_MIN = 0.25
const HIT_COVERAGE_MAX = 0.9

/** 在角色外接框内做 9×9 网格采样，核对实心/透明分布是否符合占位 rig 的几何预期。 */
function runHitAccuracy(ctx: SelftestContext): SelftestResult {
  const issues: string[] = []
  const size = ctx.artSize
  let solid = 0
  let total = 0
  for (let iy = 0; iy < HIT_GRID; iy += 1) {
    for (let ix = 0; ix < HIT_GRID; ix += 1) {
      const artX = ((ix + 0.5) / HIT_GRID) * size
      const artY = ((iy + 0.5) / HIT_GRID) * size
      const point = ctx.artToWindow(artX, artY)
      total += 1
      if (ctx.sampleSolid(point.x, point.y)) solid += 1
    }
  }
  const coverage = total === 0 ? 0 : solid / total

  // 身体中心必须实心。
  const center = ctx.artToWindow(size / 2, size / 2)
  if (!ctx.sampleSolid(center.x, center.y)) issues.push('body-center-not-solid')

  // 占位 rig 的四个角必然透明（轮廓是圆钝团块）。
  const corners: readonly Point[] = [
    { x: 1, y: 1 },
    { x: size - 1, y: 1 },
    { x: 1, y: size - 1 },
    { x: size - 1, y: size - 1 },
  ]
  for (const corner of corners) {
    const point = ctx.artToWindow(corner.x, corner.y)
    if (ctx.sampleSolid(point.x, point.y)) issues.push('corner-solid(' + corner.x + ',' + corner.y + ')')
  }

  if (coverage < HIT_COVERAGE_MIN || coverage > HIT_COVERAGE_MAX) {
    issues.push('coverage-outlier=' + coverage.toFixed(3))
  }

  return {
    id: 'hit-accuracy',
    ok: issues.length === 0,
    detail: trimDetail(
      issues.length === 0
        ? 'coverage=' + coverage.toFixed(3) + ' grid=' + HIT_GRID + 'x' + HIT_GRID
        : issues.join('; '),
    ),
    samples: total,
  }
}

/**
 * 执行自测；只有 dpi-corners 与 hit-accuracy 由 Renderer 负责，
 * 其余代号返回 null（Main 的焦点流程自己产出结论）。
 */
export function runSelftest(id: string, ctx: SelftestContext): SelftestResult | null {
  if (!isSelftestCaseId(id)) return null
  if (id === 'dpi-corners') return runDpiCorners(ctx)
  if (id === 'hit-accuracy') return runHitAccuracy(ctx)
  return null
}

// ---------------------------------------------------------------- 异步用例（Phase 2）

/** Renderer 的帧统计：rendered/skipped 来自 RenderClock，ticks 由 app.ts 独立计数。 */
export type FrameStats = Readonly<{ rendered: number; skipped: number; ticks: number }>

/**
 * 离屏探针 puppet：rig-swap 需要"同一引擎 + 两份清单"，所以由 app 注入构建方式，
 * 自测只负责喂同一串 pose 并比对图层顺序。
 */
export type RigSwapProbe = Readonly<{
  mount(): Promise<void>
  applyPose(pose: Readonly<PuppetPose>): void
  renderFrame(frame: PuppetFrame): void
  layerOrder(): readonly LayerId[]
  renderedFrames(): number
  dispose(): void
}>

/**
 * 异步用例的运行环境（全部由 app.ts 注入，便于替换成确定性驱动）。
 * `wait` / `startFrameDriver` / `now` 都是注入而非直接读全局，避免自测把自己焊死在 rAF 上。
 */
export type AsyncSelftestContext = Readonly<{
  frameStats: () => FrameStats
  wait: (ms: number) => Promise<void>
  /** 启动一个逐帧驱动循环（app 用 requestAnimationFrame 实现），返回停止函数。 */
  startFrameDriver: (onFrame: () => void) => () => void
  /** 用指定清单构建一个不可见容器里的 puppet（rig-swap 用两份清单）。 */
  createProbe: (manifest: RigManifest) => RigSwapProbe
  now: () => number
}>

/** raf-liveness 的判据常量（写死在此便于复核）。 */
const RAF_MEASURE_MS = 3000
/** 3 秒内必须有真帧，但不能"每帧都画"（240+ 说明降帧失效）。 */
const RAF_RENDERED_MIN = 10
const RAF_RENDERED_MAX = 200
/** rendered + skipped 与 app 独立 tick 计数的容差。 */
const RAF_TICK_TOLERANCE = 2
/** dispose 之后观察窗口（ms）。 */
const RAF_DISPOSE_SETTLE_MS = 500
/** 探针在 dispose 前必须先证明"能画"。 */
const RAF_PROBE_WARMUP_FRAMES = 3

/** rig-swap 的喂帧序列：3 种表情（含一次性动作）+ 拖动帧。 */
const RIG_SWAP_POSES: readonly PuppetPose[] = [
  { expression: 'happy', action: 'idle', gaze: { x: 0.4, y: -0.2 }, mouthOpen: 0.35, bodyLean: 0.06, bounce: 0 },
  { expression: 'angry', action: 'poke', gaze: { x: -0.7, y: 0.3 }, mouthOpen: 0.8, bodyLean: -0.12, bounce: 0.9 },
  { expression: 'sleepy', action: 'sleep', gaze: { x: 0, y: 0.8 }, mouthOpen: 0.05, bodyLean: 0.02, bounce: 0 },
]
const RIG_SWAP_FRAMES_PER_POSE = 3

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 构造探针帧：位置/缩放/朝向都固定，只有 pose 与拖动状态在变。 */
function makeProbeFrame(
  nowMs: number,
  pose: Readonly<PuppetPose>,
  index: number,
  dragging: boolean,
): PuppetFrame {
  return {
    x: 24 + index,
    y: 32 + (index % 3),
    scale: 1,
    facing: 1,
    pose,
    mode: dragging ? 'dragged' : 'none',
    dragging,
    pointer: dragging ? { x: 12, y: -8 } : null,
    nowMs,
    dtMs: 16,
  }
}

/**
 * raf-liveness：3 秒窗口内的真帧/跳帧计数是否符合静止降帧，以及 dispose 后是否真的静默。
 *
 * 三个数字（rendered / skipped / ticks）都写进 detail：
 * - rendered ∈ [10,200]：既不是 0（循环没跑/全被跳过），也不是 240+（每帧都画，降帧失效）；
 * - rendered + skipped ≈ ticks（±2）：RenderClock 的记账与 app 的独立计数一致；
 * - dispose 后 500ms 内 rendered 不再增加：证明销毁是彻底的（不是"没画但还在跑"）。
 */
async function runRafLiveness(ctx: AsyncSelftestContext): Promise<RendererSelftestResult> {
  const issues: string[] = []
  const start = ctx.frameStats()
  await ctx.wait(RAF_MEASURE_MS)
  const end = ctx.frameStats()
  const rendered = end.rendered - start.rendered
  const skipped = end.skipped - start.skipped
  const ticks = end.ticks - start.ticks

  if (rendered < RAF_RENDERED_MIN || rendered > RAF_RENDERED_MAX) {
    issues.push('rendered-out-of-range=' + rendered)
  }
  if (skipped < 0 || Math.abs(rendered + skipped - ticks) > RAF_TICK_TOLERANCE) {
    issues.push('tick-mismatch=' + rendered + '+' + skipped + '!=' + ticks)
  }

  let driverFrames = 0
  let disposeDelta = 0
  try {
    const probe = ctx.createProbe(DEFAULT_RIG_MANIFEST)
    await probe.mount()
    const pose: Readonly<PuppetPose> = RIG_SWAP_POSES[0]
    probe.applyPose(pose)
    for (let i = 0; i < RAF_PROBE_WARMUP_FRAMES; i += 1) {
      probe.renderFrame(makeProbeFrame(ctx.now(), pose, i, false))
    }
    const beforeDispose = probe.renderedFrames()
    if (beforeDispose <= 0) issues.push('probe-did-not-render')
    // dispose 必须幂等：连调两次不允许抛错。
    probe.dispose()
    probe.dispose()
    const stop = ctx.startFrameDriver(() => {
      driverFrames += 1
      try {
        probe.renderFrame(makeProbeFrame(ctx.now(), pose, driverFrames, false))
      } catch (error) {
        issues.push('disposed-render-threw=' + describeError(error))
      }
    })
    await ctx.wait(RAF_DISPOSE_SETTLE_MS)
    stop()
    disposeDelta = probe.renderedFrames() - beforeDispose
  } catch (error) {
    issues.push('dispose-probe-error=' + describeError(error))
  }

  if (driverFrames <= 0) issues.push('driver-no-frames')
  if (disposeDelta !== 0) issues.push('dispose-rendered-delta=' + disposeDelta)

  const counts = 'rendered=' + rendered + ' skipped=' + skipped + ' ticks=' + ticks
  return {
    id: 'raf-liveness',
    ok: issues.length === 0,
    detail: trimDetail(issues.length === 0 ? counts + ' windowMs=' + RAF_MEASURE_MS : issues.join('; ') + ' | ' + counts),
    samples: ticks,
  }
}

type SwapRun = Readonly<{ order: readonly LayerId[]; frames: number }>

/**
 * rig-swap："素材替换不改动核心逻辑"的运行时证明。
 *
 * 用默认清单与"整份换素材"清单（asset id 全换 + 锚点平移 + scale 1.2）分别建 puppet，
 * 喂同一串 pose/拖动帧，断言两次的图层 id 顺序完全一致且都不抛错 —— 只有几何不同。
 */
async function runRigSwap(ctx: AsyncSelftestContext): Promise<RendererSelftestResult> {
  const issues: string[] = []
  const play = async (manifest: RigManifest, label: string): Promise<SwapRun | null> => {
    const probe = ctx.createProbe(manifest)
    try {
      await probe.mount()
      let frames = 0
      for (const pose of RIG_SWAP_POSES) {
        probe.applyPose(pose)
        for (let index = 0; index < RIG_SWAP_FRAMES_PER_POSE; index += 1) {
          // 最后一个 poke 帧按拖动帧喂，覆盖 dragging/pointer 分支。
          const dragging = pose.action === 'poke' && index === RIG_SWAP_FRAMES_PER_POSE - 1
          probe.renderFrame(makeProbeFrame(ctx.now() + frames * 16, pose, frames, dragging))
          frames += 1
        }
      }
      const order = probe.layerOrder()
      if (order.length === 0) issues.push(label + '-no-layers')
      return { order, frames }
    } catch (error) {
      issues.push(label + '-threw=' + describeError(error))
      return null
    } finally {
      probe.dispose()
    }
  }

  const base = await play(DEFAULT_RIG_MANIFEST, 'default')
  const swap = await play(SWAP_RIG_MANIFEST, 'swap')
  let sameOrder = false
  let layerCount = 0
  if (base !== null && swap !== null) {
    layerCount = base.order.length
    if (base.order.length !== swap.order.length) {
      issues.push('layer-count-differs=' + base.order.length + '/' + swap.order.length)
    } else {
      sameOrder = base.order.every((id, index) => id === swap.order[index])
      if (!sameOrder) issues.push('layer-order-differs')
    }
  }

  return {
    id: 'rig-swap',
    ok: issues.length === 0 && sameOrder,
    detail: trimDetail(
      'layers=' + layerCount + ' same-order=' + sameOrder +
        (issues.length === 0 ? '' : ' | ' + issues.join('; ')),
    ),
    samples: (base?.frames ?? 0) + (swap?.frames ?? 0),
  }
}

/** 异步用例分发；未知 id 返回 null（与同步用例同样的"不虚构结论"约定）。 */
export async function runAsyncSelftest(
  id: string,
  ctx: AsyncSelftestContext,
): Promise<RendererSelftestResult | null> {
  if (!isAsyncSelftestCaseId(id)) return null
  if (id === 'raf-liveness') return runRafLiveness(ctx)
  return runRigSwap(ctx)
}

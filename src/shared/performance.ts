import type {
  CharacterPerformance,
  DropSeverity,
  PerformanceSide,
  Point,
  RectDip,
  WindowLayout,
} from './contracts.js'

/**
 * 落地表演的三档时长（毫秒）。轻放只做短促抖动；踉跄与完整摔倒包含起势、倒地和回正。
 * 时长由 Main 写进 CharacterPerformance.durationMs，Renderer 只执行，不在两边各算一套。
 */
export const TUMBLE_DURATION_MS: Readonly<Record<DropSeverity, number>> = Object.freeze({
  soft: 420,
  stagger: 760,
  tumble: 1_700,
})

export const DROP_SEVERITIES: readonly DropSeverity[] = Object.freeze(['soft', 'stagger', 'tumble'])

export function isDropSeverity(value: unknown): value is DropSeverity {
  return value === 'soft' || value === 'stagger' || value === 'tumble'
}

/** 非有限/负数一律回退，避免坏输入制造 NaN 时长。 */
export function tumbleDurationMs(severity: DropSeverity): number {
  return isDropSeverity(severity) ? TUMBLE_DURATION_MS[severity] : TUMBLE_DURATION_MS.soft
}

/** 角色中心的正常活动半径（DIP），与 MovementEngine 和 Main 的位置检查点一致。 */
export const CHARACTER_LIVE_RADIUS_DIP = 96

/** 角色 1.0× 时渲染画布的可见半尺寸（DIP）：176 DIP 方形画布的一半。 */
export const CHARACTER_VISUAL_HALF_DIP = 88

/** 抱鼠标的起始参数；均为可调表现参数，Main 只负责时机与选择哪一侧。 */
export const CUDDLE_GEOMETRY = Object.freeze({
  offsetXPad: 86,
  offsetYPad: 34,
  // 理想贴贴距离约 92.5 DIP；收紧到 100 后，光标在屏幕角落、目标被夹到 (margin,margin)
  // 而相距 ≥107 DIP 时不会远距离“隔空贴贴”，角落会留给窥边/普通待机。
  maxDistanceDip: 100,
  approachToleranceDip: 12,
  arriveToleranceDip: 8,
  waypointOffsetDip: 55,
  approachSpeedScale: 0.23,
  closeSpeedScale: 0.14,
  approachPoseScale: 0.23,
  durationMs: 9_000,
})

/** 窥边几何与阶段超时的起始参数（SPEC 9.6 / 后续阶段方案 3.2–3.3）。 */
export const PEEK_GEOMETRY = Object.freeze({
  /**
   * 专用探头素材的切边在 400 格内对齐 x=386；配合 176 DIP 画布，
   * 角色中心工作区侧边内缩约 82 DIP 时，切边正好贴合屏幕边缘（左/右镜像同理）。
   * 正常安全边距为 92 DIP，因此窥边只比正常范围多向边缘靠近 10 DIP。
   */
  targetInsetDip: 82,
  /** Main 位置检查点仍保留的水平过冲余量（DIP）；稳态目标在 [work.x+82, work.right-82] 之内。 */
  overhangDip: 32,
  approachSpeedScale: 0.3,
  // 2026-12-14 实机验收：0.28 在 192 DIP 撤回距离上实测约 0.83s，慢于验收期望的 0.4–0.6s；
  // 调到 0.44 后仍慢于靠近速度，但醒来更利落（其余超时/冷却不变）。
  retreatSpeedScale: 0.44,
  approachTimeoutMs: 12_000,
  retreatTimeoutMs: 4_000,
  cooldownMs: 30_000,
  idleThresholdMs: 120_000,
  probeOutDip: 10,
})

export function isPerformanceSide(value: unknown): value is PerformanceSide {
  return value === 'left' || value === 'right'
}

function finitePoint(point: Point): boolean {
  return Number.isFinite(point.x) && Number.isFinite(point.y)
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return (min + max) / 2
  return value < min ? min : value > max ? max : value
}

function clampPointToBounds(point: Point, bounds: MoveBounds): Point {
  return { x: clamp(point.x, bounds.minX, bounds.maxX), y: clamp(point.y, bounds.minY, bounds.maxY) }
}

export type MoveBounds = Readonly<{ minX: number; maxX: number; minY: number; maxY: number }>

/**
 * 正常角色中心到工作区边缘所需的最小安全边距（DIP）。
 *
 * 旧实现用 layout.stageDip（工作区内缩 64）再叠加 96 中心半径，实际把中心限制在离
 * 工作区边缘 160 DIP 处，导致 176 DIP 高的角色底部离任务栏还有约 72 DIP，拖不到
 * 屏幕下方区域。这里改为按真实画布半宽推导：1.0× 至少 92 DIP（88 半宽 + 4 余量），
 * 放大到 1.25×/1.5× 时同步增大，避免被窗口边缘裁切。
 */
export function characterMoveMarginDip(characterScale = 1): number {
  const scale = Number.isFinite(characterScale) ? Math.min(1.5, Math.max(0.75, characterScale)) : 1
  return Math.max(92, Math.ceil(CHARACTER_VISUAL_HALF_DIP * scale + 2))
}

/**
 * 传给 MovementEngine 的“正常舞台”：配合 CHARACTER_LIVE_RADIUS_DIP=96 时，
 * 引擎夹出的角色中心恰好满足 characterMoveMarginDip 的工作区安全边距。
 * 默认 1.0× 时为工作区向外扩 4 DIP；放大角色时会相应内缩。layout.stageDip 保持旧语义
 * 仅用于兼容布局快照/DPI 自测，运动与拖拽路径必须使用本函数。
 */
export function normalStageFor(layout: WindowLayout, characterScale = 1): RectDip {
  const work = workAreaDipFromLayout(layout)
  const inset = characterMoveMarginDip(characterScale) - CHARACTER_LIVE_RADIUS_DIP
  return Object.freeze({
    x: work.x + inset,
    y: work.y + inset,
    width: Math.max(0, work.width - inset * 2),
    height: Math.max(0, work.height - inset * 2),
  })
}

/** 正常活动区的角色中心范围（DIP）；stageDip 是 MovementEngine 使用的舞台（+96 半径）。 */
export function normalMoveBounds(stageDip: RectDip): MoveBounds {
  return Object.freeze({
    minX: stageDip.x + CHARACTER_LIVE_RADIUS_DIP,
    maxX: stageDip.x + stageDip.width - CHARACTER_LIVE_RADIUS_DIP,
    minY: stageDip.y + CHARACTER_LIVE_RADIUS_DIP,
    maxY: stageDip.y + stageDip.height - CHARACTER_LIVE_RADIUS_DIP,
  })
}

/** 直接由当前布局与显示缩放得到正常角色中心范围（Main 检查点 / 几何共用）。 */
export function normalMoveBoundsFor(layout: WindowLayout, characterScale = 1): MoveBounds {
  return normalMoveBounds(normalStageFor(layout, characterScale))
}

/** WindowLayout.workPx 是物理像素，窥边几何统一经唯一 scaleFactor 换成 DIP。 */
export function workAreaDipFromLayout(layout: WindowLayout): RectDip {
  const scale = Number.isFinite(layout.scaleFactor) && layout.scaleFactor > 0 ? layout.scaleFactor : 1
  return Object.freeze({
    x: layout.workPx.x / scale,
    y: layout.workPx.y / scale,
    width: layout.workPx.width / scale,
    height: layout.workPx.height / scale,
  })
}

export type CuddleTarget = Readonly<{ side: PerformanceSide; target: Point }>

/**
 * 贴贴水平偏移随角色显示缩放增大：默认 1.0× 仍为 86 DIP；放大后的角色按 88*scale + 4 DIP
 * 让身体边缘不压住光标热点。设置范围 0.75–1.5，超出按边界夹取。
 */
export function cuddleHorizontalOffset(characterScale = 1): number {
  const scale = Number.isFinite(characterScale) ? Math.min(1.5, Math.max(0.75, characterScale)) : 1
  if (scale <= 1) return CUDDLE_GEOMETRY.offsetXPad
  return Math.max(CUDDLE_GEOMETRY.offsetXPad, Math.ceil(88 * scale + 4))
}

/**
 * 选择能放下角色的光标侧旁目标。
 *
 * 角色中心理想位置是角色在左/右侧时分别相对光标偏移 -86 / +86 DIP，纵向 +34 DIP。
 * 先经正常活动区夹取；夹取后离光标超过 140 DIP 的一侧不可行。优先选可用空间更大
 * （离屏幕边更远）的一侧，两侧相同或只有单侧可行时返回确定结果。
 */
export function chooseCuddleTarget(
  cursor: Point,
  stageDip: RectDip,
  preferredSide?: PerformanceSide,
  characterScale = 1,
): CuddleTarget | null {
  if (!finitePoint(cursor)) return null
  const bounds = normalMoveBounds(stageDip)
  if (bounds.maxX < bounds.minX || bounds.maxY < bounds.minY) return null

  const normalizedScale = Number.isFinite(characterScale) ? Math.min(1.5, Math.max(0.75, characterScale)) : 1
  const offsetX = cuddleHorizontalOffset(characterScale)
  // 1.0×/更小缩放保持 100 DIP 容差（理想约 92.5，角落夹取约 107–130 时跳过）；
  // 放大角色时为增大的水平偏移留出等量额外余量，避免正常贴贴被误拒。
  const maxDistance = normalizedScale > 1
    ? Math.max(CUDDLE_GEOMETRY.maxDistanceDip, offsetX + 40)
    : CUDDLE_GEOMETRY.maxDistanceDip
  const build = (side: PerformanceSide): { target: Point; valid: boolean; space: number } => {
    const direction = side === 'left' ? -1 : 1
    const ideal = {
      x: cursor.x + direction * offsetX,
      y: cursor.y + CUDDLE_GEOMETRY.offsetYPad,
    }
    const clamped = clampPointToBounds(ideal, bounds)
    const target = { x: Math.round(clamped.x), y: Math.round(clamped.y) }
    const distance = Math.hypot(target.x - cursor.x, target.y - cursor.y)
    const space = side === 'left' ? cursor.x - bounds.minX : bounds.maxX - cursor.x
    return { target, valid: Number.isFinite(distance) && distance <= maxDistance, space }
  }

  const left = build('left')
  const right = build('right')
  const preference = preferredSide === 'right' ? 'right' : 'left'
  if (!left.valid && !right.valid) return null
  if (left.valid && !right.valid) return { side: 'left', target: left.target }
  if (right.valid && !left.valid) return { side: 'right', target: right.target }
  if (left.space > right.space) return { side: 'left', target: left.target }
  if (right.space > left.space) return { side: 'right', target: right.target }
  return preference === 'right'
    ? { side: 'right', target: right.target }
    : { side: 'left', target: left.target }
}

/**
 * 两段弧线的中间路点：从起点→目标的连线中点向一侧垂直偏移 55 DIP，夹进正常活动区。
 * 选偏移方向时优先让路点离活动区边界更远（“空侧”）；起点与目标重合或坏输入返回目标。
 */
export function cuddleWaypoint(start: Point, target: Point, stageDip: RectDip): Point {
  if (!finitePoint(start) || !finitePoint(target)) return target
  const bounds = normalMoveBounds(stageDip)
  const dx = target.x - start.x
  const dy = target.y - start.y
  const length = Math.hypot(dx, dy)
  if (!Number.isFinite(length) || length < 1) return target
  const midX = (start.x + target.x) / 2
  const midY = (start.y + target.y) / 2
  const nx = -dy / length
  const ny = dx / length
  const offset = CUDDLE_GEOMETRY.waypointOffsetDip
  const first = clampPointToBounds({ x: midX + nx * offset, y: midY + ny * offset }, bounds)
  const second = clampPointToBounds({ x: midX - nx * offset, y: midY - ny * offset }, bounds)
  const openness = (point: Point): number => Math.min(
    point.x - bounds.minX,
    bounds.maxX - point.x,
    point.y - bounds.minY,
    bounds.maxY - point.y,
  )
  if (openness(second) > openness(first)) return { x: Math.round(second.x), y: Math.round(second.y) }
  return { x: Math.round(first.x), y: Math.round(first.y) }
}

export type PeekGeometry = Readonly<{
  /** 藏到边缘后的角色中心（屏幕 DIP），在侧边内缩 targetInsetDip DIP。 */
  target: Point
  /** 唤醒后撤回到的正常活动区目标。 */
  retreat: Point
  /** 窥边期间 Renderer 传给 MovementEngine 的 stage（仅比正常舞台多包住 10 DIP 边缘）。 */
  stage: RectDip
}>

/**
 * 窥边几何的唯一来源（SPEC 9.6 / 后续阶段方案 3.2 表格）。
 *
 * 新探头素材自带“被边缘遮住”的切边：正常角色中心在离工作区边 82 DIP 时，素材切边
 * 正好落在屏幕边缘；原生窗口仍夹在工作区内。MovementEngine stage 随之比正常舞台
 * 多包住 10 DIP 边缘；Main 对 peek 检查点仍保留水平过冲余量，正常通道不经过这里。
 */
export function peekGeometry(workAreaDip: RectDip, normalStageDip: RectDip, side: PerformanceSide): PeekGeometry {
  const normal = normalMoveBounds(normalStageDip)
  // 窥边时头部会叠加旋转，纵向仍放在离工作区顶 160 DIP 的安全高度；正常边界放宽后
  // （例如 1.0× 的 92 DIP）不能把 y 降到会裁掉头顶的位置，只把它夹进当前正常范围。
  const preferredY = workAreaDip.y + 160
  const y = Number.isFinite(normal.minY) && Number.isFinite(normal.maxY) && normal.maxY >= normal.minY
    ? clamp(preferredY, normal.minY, normal.maxY)
    : preferredY
  const inset = PEEK_GEOMETRY.targetInsetDip
  const targetX = side === 'left'
    ? workAreaDip.x + inset
    : workAreaDip.x + workAreaDip.width - inset
  const retreatX = side === 'left' ? normal.minX : normal.maxX
  // MovementEngine 半径 96 + 舞台内缩量 = 中心范围：默认 1.0× 时 stage.x = work.x - 14，
  // 引擎夹出的中心范围为 [work.x+82, work.right-82]，刚好覆盖隐藏目标。
  const stageInset = inset - CHARACTER_LIVE_RADIUS_DIP
  const stage: RectDip = Object.freeze({
    x: workAreaDip.x + stageInset,
    y: normalStageDip.y,
    width: Math.max(0, workAreaDip.width - stageInset * 2),
    height: normalStageDip.height,
  })
  return Object.freeze({
    target: Object.freeze({ x: Math.round(targetX), y: Math.round(y) }),
    retreat: Object.freeze({ x: Math.round(retreatX), y: Math.round(y) }),
    stage,
  })
}

/** 只对 peek 放宽水平边界；其余表演和日常路径仍严格使用正常范围。 */
export function checkpointBoundsFor(
  performance: CharacterPerformance | null,
  stageDip: RectDip,
  layout: WindowLayout,
): MoveBounds {
  const normal = normalMoveBounds(stageDip)
  if (performance?.kind !== 'peek') return normal
  const work = workAreaDipFromLayout(layout)
  return Object.freeze({
    minX: work.x - PEEK_GEOMETRY.overhangDip,
    maxX: work.x + work.width + PEEK_GEOMETRY.overhangDip,
    minY: normal.minY,
    maxY: normal.maxY,
  })
}

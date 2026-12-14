// ICharacterPuppet 的 V1 实现：Layered2DRenderer（SPECIFICATION 5.2）。
//
// 职责边界：只负责"表现"，不持有权威状态、不决定行为。
// - 位置/缩放/朝向来自 Main 快照，app.ts 用 RenderClock 的真实 dt 插值后通过 renderFrame 交进来；
// - 命中查询使用加载时预生成的 64×64 AlphaMask，纯内存查表；
// - 动画全部由 motion/ 下的纯逻辑原语驱动（Spring / BlinkMachine / breathe / finSway / ease /
//   envelope），本文件只负责把它们的输出写进 DOM；
// - 图层集合来自 Rig 清单（rig-manifest.ts），本文件不认识任何具体图形，只按 LayerId 驱动。
// - generation 变化时 resetPresentation() 清空全部动画状态，避免旧代速度残留。

import type {
  CharacterHitArea,
  CharacterHitResult,
  CharacterAction,
  EmotionType,
  ICharacterPuppet,
  InteractionMode,
  PuppetPose,
  RectDip,
  RigLayerSpec,
  RigManifest,
} from '../../shared/contracts.js'
import {
  buildRigFromManifest,
  classifyHitArea,
  pivotRotateTransform,
  pivotScaleTransform,
  type RigLayerHandle,
  type RigLayers,
} from './rig.js'
import { ART_ANCHOR, ART_SIZE } from './rig-assets.js'
import { DEFAULT_RIG_MANIFEST } from './rig-manifest.js'
import {
  buildAlphaMask,
  sampleSolidAt,
  HitHysteresis,
  type AlphaMask,
} from './alphamask.js'
import { SPRING_PRESETS, Spring, SpringPair } from './motion/spring.js'
import { breathe, finSway } from './motion/oscillator.js'
import { BlinkMachine } from './motion/blink.js'
import { ease, envelope } from './motion/easing.js'
import { finEnergyFor, resolveEmotionMotion } from './expression.js'

export type { ICharacterPuppet }

/** 动画常量（写死在此，便于复核）：呼吸周期/幅度、瞳孔跟随范围等。 */
const BREATH_PERIOD_MS = 4000
const SLEEP_BREATH_FACTOR = 1.7
const BREATH_SCALE = 0.024
const EYE_GAZE_DIP = 3.2
/** bodyLean 按弧度解释（Main 当前给 ±0.06 量级），clamp 到 ±0.5 rad（≈28.6°）。 */
const MAX_LEAN_RAD = 0.5
const DRAG_MAX_TILT_RAD = 0.22
const BOUNCE_LIFT_DIP = 12
const FIN_SWING_DEG = 7
/** 一次性动作（跳/戳）的挤压脉冲时长（ms）。 */
const ACTION_PULSE_MS = 320
// 位置/朝向的平滑由 RenderClock 的真实 dt + Spring 预设（SPRING_PRESETS）决定，
// 不再有 TAU_* 常量：弹簧的 stiffness/damping 才是手感参数，改它只改表现，不回写权威状态。

export type PuppetFrame = Readonly<{
  /** 角色锚点（窗口局部 DIP），已由 app.ts 平滑。 */
  x: number
  y: number
  scale: number
  facing: -1 | 1
  pose: Readonly<PuppetPose>
  mode: InteractionMode
  dragging: boolean
  /** 拖动时指针相对角色锚点的偏移（窗口 DIP），用于倾斜；非拖动为 null。 */
  pointer: Readonly<{ x: number; y: number }> | null
  nowMs: number
  /** RenderClock 给出的"真实渲染间隔"，跳帧期间是累计间隔。 */
  dtMs: number
}>

/** 每帧要写的动画目标（mount 时按清单算一次，renderFrame 里不再查表/查找）。 */
type RigTargets = Readonly<{
  /** 有视线子组的图层（眼睛类素材自带），引擎只写 translate。 */
  gaze: readonly SVGGElement[]
  lidLeft: RigLayerHandle | null
  lidRight: RigLayerHandle | null
  mouth: RigLayerHandle | null
  finLeft: RigLayerHandle | null
  finRight: RigLayerHandle | null
}>

const VALID_EXPRESSIONS: readonly EmotionType[] = [
  'happy',
  'sad',
  'angry',
  'shy',
  'sleepy',
  'curious',
  'excited',
  'neutral',
]

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return value < min ? min : value > max ? max : value
}

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback
}

function px(value: number): string {
  // 保留两位小数，减少无谓的 style 变更与布局抖动。
  return String(Math.round(value * 100) / 100)
}

function num(value: number): string {
  return String(Math.round(value * 1000) / 1000)
}

/** 允许触发一次性挤压脉冲的动作。 */
function isPulseAction(action: CharacterAction | undefined): boolean {
  return action === 'poke' || action === 'jump'
}

export class Layered2DRenderer implements ICharacterPuppet<HTMLElement> {
  /** Rig 清单：换素材只改它（或构造时传另一份），引擎与动画代码不动。 */
  private readonly manifest: RigManifest

  private rootEl: HTMLDivElement | null = null
  private leanEl: HTMLDivElement | null = null
  private squashEl: HTMLDivElement | null = null
  private rig: RigLayers | null = null
  private targets: RigTargets | null = null
  private mask: AlphaMask | null = null
  private readonly hysteresis = new HitHysteresis()

  // ---- 动画原语（mount 时重建，dispose 后仍在但没有任何 DOM 可写）
  private leanSpring: Spring = new Spring(0, SPRING_PRESETS.soft)
  private gazeSpring: SpringPair = new SpringPair(0, 0, SPRING_PRESETS.snappy)
  private lidSpring: Spring = new Spring(0, SPRING_PRESETS.drag)
  private bounceSpring: Spring = new Spring(0, SPRING_PRESETS.snappy)
  private blink: BlinkMachine = new BlinkMachine()

  private pose: Readonly<PuppetPose> = {
    expression: 'neutral',
    gaze: { x: 0, y: 0 },
    mouthOpen: 0,
    bodyLean: 0,
    bounce: 0,
  }
  private appliedExpression: EmotionType | null = null

  /** 一次性动作脉冲的起点（动作变化时重置）。 */
  private pulseAction: CharacterAction | null = null
  private pulseStartMs = 0

  // 最近一次渲染的变换，hitTest 用它做窗口坐标 → 素材坐标的逆变换。
  private renderX = 0
  private renderY = 0
  private renderScale = 1
  private renderFacing: -1 | 1 = 1
  private renderLean = 0
  /** 动画平滑值（renderFrame 每帧末尾写回，供自测/调试读取）。 */
  private lean = 0
  private gaze = { x: 0, y: 0 }
  private lid = 0

  /** 本实例真正绘制过多少帧（raf-liveness 自测用它验证 dispose 后不再增加）。 */
  private renderedFramesInternal = 0
  private disposed = false

  constructor(manifest: RigManifest = DEFAULT_RIG_MANIFEST) {
    this.manifest = manifest
  }

  /** 绘制帧计数：只统计"真正写了 DOM"的帧，dispose 之后不再增长。 */
  get renderedFrames(): number {
    return this.renderedFramesInternal
  }

  /** 当前图层顺序（按 z 升序）；未挂载时为空。rig-swap 自测用它比对两份清单。 */
  get layerOrder(): readonly RigLayerSpec['id'][] {
    return this.rig === null ? [] : this.rig.order
  }

  get manifestVersion(): number {
    return this.manifest.version
  }

  async mount(root: HTMLElement): Promise<void> {
    // 重复 mount 视为"整体重建"，先彻底拆掉旧的，避免残留 DOM/计数器。
    this.dispose()
    this.disposed = false
    const rootEl = document.createElement('div')
    rootEl.id = 'character'
    rootEl.className = 'character'
    rootEl.dataset.expression = 'neutral'

    // 三层包装：translate(锚点) → rotate(倾斜) → scale(缩放/挤压/朝向)。
    // 分开是为了旋转不被非等比缩放拉斜，且 transform-origin 都固定在同一锚点。
    const leanEl = document.createElement('div')
    leanEl.className = 'char-lean'
    const squashEl = document.createElement('div')
    squashEl.className = 'char-squash'

    const rig = buildRigFromManifest(this.manifest)
    squashEl.append(rig.svg)
    leanEl.append(squashEl)
    rootEl.append(leanEl)
    root.append(rootEl)

    this.rootEl = rootEl
    this.leanEl = leanEl
    this.squashEl = squashEl
    this.rig = rig
    this.targets = {
      gaze: rig.handles.flatMap(handle => (handle.gaze === null ? [] : [handle.gaze])),
      lidLeft: rig.layer('eyelidLeft'),
      lidRight: rig.layer('eyelidRight'),
      mouth: rig.layer('mouth'),
      finLeft: rig.layer('finLeft'),
      finRight: rig.layer('finRight'),
    }
    // 全部素材就位后立刻预生成 AlphaMask，运行期只剩查表。
    // 轮廓路径来自清单里 hitSilhouette 的图层，保证"看到的轮廓"与"命中的格点"同源。
    this.mask = buildAlphaMask(rig.silhouettePaths)
    this.blink = new BlinkMachine()
    this.leanSpring = new Spring(0, SPRING_PRESETS.soft)
    this.gazeSpring = new SpringPair(0, 0, SPRING_PRESETS.snappy)
    this.lidSpring = new Spring(0, SPRING_PRESETS.drag)
    this.bounceSpring = new Spring(0, SPRING_PRESETS.snappy)
    this.appliedExpression = null
    this.applyPose(this.pose)
  }

  applyPose(pose: Readonly<PuppetPose>): void {
    const expression = VALID_EXPRESSIONS.includes(pose.expression) ? pose.expression : 'neutral'
    this.pose = pose
    const rootEl = this.rootEl
    // dispose 之后的调用必须静默忽略（页面卸载竞态会产生这种调用）。
    if (rootEl === null) return
    if (rootEl.dataset.expression !== expression) rootEl.dataset.expression = expression
    if (this.appliedExpression !== expression && this.rig !== null) {
      // 表情变体由素材表提供，引擎不判断具体图层/路径。
      this.rig.applyExpression(expression)
      this.appliedExpression = expression
    }
  }

  resize(width: number, height: number): void {
    // 预留接口：当前命中与绘制都只用 CSS transform（锚点在窗口局部 DIP 里），
    // 不需要视口尺寸；将来做视口相关的 LOD 时在这里接。保留是为了满足 ICharacterPuppet。
    void width
    void height
  }

  /**
   * 窗口局部 DIP → 素材局部坐标的逆变换（SPEC 3.3 第 2–3 步）。
   * 先减去锚点、反向旋转 bodyLean、再除以缩放与朝向；挤压/呼吸 <3% 忽略不计。
   * 返回 null 表示参数不可用（无效数、非正缩放），调用方按未命中处理。
   */
  windowToArt(windowX: number, windowY: number): Readonly<{ x: number; y: number }> | null {
    if (!Number.isFinite(windowX) || !Number.isFinite(windowY) || this.renderScale <= 0) return null
    const dx = windowX - this.renderX
    const dy = windowY - this.renderY
    const cos = Math.cos(this.renderLean)
    const sin = Math.sin(this.renderLean)
    const rx = dx * cos + dy * sin
    const ry = -dx * sin + dy * cos
    return {
      x: ART_ANCHOR.x + rx / (this.renderScale * this.renderFacing),
      y: ART_ANCHOR.y + ry / this.renderScale,
    }
  }

  /** 素材局部 → 窗口局部 DIP（自测的坐标往返校验用）。 */
  artToWindow(artX: number, artY: number): Readonly<{ x: number; y: number }> {
    const rx = (artX - ART_ANCHOR.x) * this.renderScale * this.renderFacing
    const ry = (artY - ART_ANCHOR.y) * this.renderScale
    const cos = Math.cos(this.renderLean)
    const sin = Math.sin(this.renderLean)
    return {
      x: this.renderX + rx * cos - ry * sin,
      y: this.renderY + rx * sin + ry * cos,
    }
  }

  /** 窗口局部 DIP 的原始（无迟滞）实心判定；自测 hit-accuracy 用。 */
  sampleSolid(windowX: number, windowY: number): boolean {
    if (this.mask === null) return false
    const art = this.windowToArt(windowX, windowY)
    if (!art) return false
    return sampleSolidAt(this.mask, art.x, art.y)
  }

  /** 64×64 原始覆盖率（0–255），供 app 上传给 Main；未挂载时为 null。 */
  maskCoverage(): Uint8Array | null {
    return this.mask === null ? null : this.mask.coverage
  }

  /**
   * 角色 Mask 在**窗口局部 DIP** 里的外接矩形：素材矩形 [0,artSize]² 经当前渲染变换
   * （位移/缩放/朝向/倾斜，含弹跳位移）后的 AABB。与 hitTest 用的是同一个逆变换，
   * 因此 Main 的穿透判定与视觉完全同源。挤压/呼吸 <3% 且 hitTest 也忽略，故不计入。
   */
  maskRectWindowDip(): RectDip | null {
    if (this.mask === null) return null
    const size = this.manifest.artSize
    const corners = [
      this.artToWindow(0, 0),
      this.artToWindow(size, 0),
      this.artToWindow(0, size),
      this.artToWindow(size, size),
    ]
    const xs = corners.map(corner => corner.x)
    const ys = corners.map(corner => corner.y)
    const minX = Math.min(...xs)
    const minY = Math.min(...ys)
    const maxX = Math.max(...xs)
    const maxY = Math.max(...ys)
    return { x: minX, y: minY, width: maxX - minX, height: maxY - minY }
  }

  hitTest(localX: number, localY: number): CharacterHitResult {
    const mask = this.mask
    if (!mask) return { hit: false, area: 'none' }
    const art = this.windowToArt(localX, localY)
    if (!art) {
      this.hysteresis.reset()
      return { hit: false, area: 'none' }
    }
    if (!this.hysteresis.query(mask, art.x, art.y)) return { hit: false, area: 'none' }
    const area: CharacterHitArea = classifyHitArea(art.x, art.y)
    return { hit: true, area: area === 'none' ? 'body' : area }
  }

  /** generation 变化（Renderer 重载/崩溃恢复）时清空所有动画与迟滞状态。 */
  resetPresentation(): void {
    this.hysteresis.reset()
    this.lean = 0
    this.gaze = { x: 0, y: 0 }
    this.lid = 0
    this.leanSpring.reset(0)
    this.gazeSpring = new SpringPair(0, 0, SPRING_PRESETS.snappy)
    this.lidSpring.reset(0)
    this.bounceSpring.reset(0)
    this.blink.reset(0)
    this.pulseAction = null
    this.pulseStartMs = 0
    this.renderX = 0
    this.renderY = 0
    this.renderLean = 0
    this.appliedExpression = null
    this.applyPose(this.pose)
  }

  /** 逐帧表现。app.ts 已按 RenderClock 的档位节流，这里只做纯本地计算 + 写 DOM。 */
  renderFrame(frame: PuppetFrame): void {
    const rig = this.rig
    const rootEl = this.rootEl
    const leanEl = this.leanEl
    const squashEl = this.squashEl
    const targets = this.targets
    // dispose 之后的迟到帧必须静默丢弃：不写 DOM、不计帧数。
    if (this.disposed || rig === null || rootEl === null || leanEl === null || squashEl === null || targets === null) {
      return
    }
    this.renderedFramesInternal += 1

    // RenderClock 首帧 dtMs 为 0；clamp 到 [1,100] 保证弹簧/包络不会除零或瞬移。
    const dt = clamp(finiteOr(frame.dtMs, 16), 1, 100)
    const now = finiteOr(frame.nowMs, 0)
    const pose = frame.pose
    const action = pose.action
    const expression = VALID_EXPRESSIONS.includes(pose.expression) ? pose.expression : 'neutral'
    const dragging = frame.dragging
    const scale = clamp(finiteOr(frame.scale, 1), 0.05, 4)

    // ---- 情绪 → 动画表现查表（expression.ts），表现层不决策行为
    const emotionMotion = resolveEmotionMotion(expression, pose.emotionIntensity)

    // ---- 呼吸：breathe 返回 0..1 的升余弦，映射回 -1..1 后驱动非等比缩放
    const breathPeriodFactor = action === 'sleep'
      ? Math.max(emotionMotion.breathPeriodFactor, SLEEP_BREATH_FACTOR)
      : emotionMotion.breathPeriodFactor
    const breath = breathe(now, BREATH_PERIOD_MS * breathPeriodFactor) * 2 - 1
    const breathAmp = BREATH_SCALE * emotionMotion.breathScaleFactor
    let squashX = 1 + breath * breathAmp * 0.8
    let squashY = 1 + breath * breathAmp

    // ---- 弹跳/挤压拉伸：bounce 是 Main 给的 0..1 冲量，结合情绪活力倍率后弹簧平滑
    const bounceInput = clamp(finiteOr(pose.bounce, 0) * emotionMotion.bounceFactor, 0, 1.2)
    const bounce = clamp(this.bounceSpring.step(bounceInput, dt), 0, 1.2)
    squashY *= 1 + bounce * 0.1
    squashX *= 1 - bounce * 0.05
    if (action === 'stretch' || action === 'jump') {
      squashY *= 1.05
      squashX *= 0.97
    }
    if (action === 'poke') {
      squashX *= 1.03
      squashY *= 0.97
    }
    if (dragging) {
      squashX *= 1.02
      squashY *= 0.985
    }

    // ---- 一次性动作脉冲：动作切换瞬间起算，用 envelope（戳）或 ease（跳）衰减
    if (action !== this.pulseAction) {
      this.pulseAction = action ?? null
      this.pulseStartMs = now
    }
    if (isPulseAction(action)) {
      const progress = clamp((now - this.pulseStartMs) / ACTION_PULSE_MS, 0, 1)
      if (action === 'poke') {
        const pulse = envelope(progress)
        squashX *= 1 + pulse * 0.05
        squashY *= 1 - pulse * 0.035
      } else {
        const decay = 1 - ease('easeOutCubic', progress)
        squashY *= 1 + decay * 0.04
        squashX *= 1 - decay * 0.025
      }
    }

    // ---- 倾斜：bodyLean 叠加情绪偏头（按朝向对称）；拖动时叠加朝指针方向倾
    let leanTarget = clamp(
      finiteOr(pose.bodyLean, 0) + emotionMotion.leanBiasRad * (frame.facing === -1 ? -1 : 1),
      -MAX_LEAN_RAD,
      MAX_LEAN_RAD,
    )
    if (dragging && frame.pointer) {
      leanTarget += clamp(finiteOr(frame.pointer.x, 0) / 160, -1, 1) * DRAG_MAX_TILT_RAD
    }
    this.lean = this.leanSpring.step(leanTarget, dt)

    // ---- 眨眼：BlinkMachine 负责节奏与随机源，强制闭眼（情绪/睡眠）取 max
    const forced = Math.max(emotionMotion.forcedEyelid, action === 'sleep' ? 0.95 : 0)
    this.blink.setForcedClosure(forced)
    const blink = this.blink.update(now)
    this.lid = clamp(this.lidSpring.step(clamp(Math.max(blink.eyelid, forced), 0, 1), dt), 0, 1)

    // ---- 眼球跟随：gaze 归一化到 -1..1，叠加情绪视线垂直偏置
    const gazeX = clamp(finiteOr(pose.gaze.x, 0), -1, 1) * EYE_GAZE_DIP
    const gazeY = clamp(finiteOr(pose.gaze.y, 0) + emotionMotion.gazeBiasY, -1, 1) * EYE_GAZE_DIP
    this.gaze = { ...this.gazeSpring.step(gazeX, gazeY, dt) }

    // ---- 鱼鳍：由情绪映射表与动作能量共同驱动；拖动时整体朝同一侧压
    const energy = finEnergyFor(action, emotionMotion, dragging)
    const sway = finSway(now, energy, FIN_SWING_DEG)
    const dragBias = dragging ? 8 : 0
    const leftAngle = sway + dragBias
    const rightAngle = -sway - dragBias

    // ---- 嘴：mouthOpen 0..1 纵向张开
    const mouthOpen = clamp(finiteOr(pose.mouthOpen, 0), 0, 1)
    const mouthScaleY = 1 + mouthOpen * 2.4
    const mouthScaleX = 1 - mouthOpen * 0.12

    // ---- 写 DOM：全部走 style/attr，不做 innerHTML 拼接
    const bounceLift = -bounce * BOUNCE_LIFT_DIP
    this.renderX = finiteOr(frame.x, 0)
    this.renderY = finiteOr(frame.y, 0) + bounceLift
    this.renderScale = scale
    this.renderFacing = frame.facing === -1 ? -1 : 1
    this.renderLean = this.lean

    rootEl.style.transform =
      'translate3d(' + px(this.renderX) + 'px,' + px(this.renderY) + 'px,0)'
    leanEl.style.transform = 'rotate(' + num(this.lean) + 'rad)'
    squashEl.style.transform =
      'scale(' + num(scale * squashX * this.renderFacing) + ',' + num(scale * squashY) + ')'

    // 图层动画：只写清单给出的图层句柄，不引用任何具体图形。
    const gazeValue = 'translate(' + num(this.gaze.x) + ' ' + num(this.gaze.y) + ')'
    for (const group of targets.gaze) group.setAttribute('transform', gazeValue)

    const lidScale = Math.max(this.lid, 0.001)
    if (targets.lidLeft !== null) {
      targets.lidLeft.anim.setAttribute(
        'transform',
        pivotScaleTransform(targets.lidLeft.anchor, 1, lidScale),
      )
    }
    if (targets.lidRight !== null) {
      targets.lidRight.anim.setAttribute(
        'transform',
        pivotScaleTransform(targets.lidRight.anchor, 1, lidScale),
      )
    }
    if (targets.finLeft !== null) {
      targets.finLeft.anim.setAttribute(
        'transform',
        pivotRotateTransform(targets.finLeft.anchor, leftAngle),
      )
    }
    if (targets.finRight !== null) {
      targets.finRight.anim.setAttribute(
        'transform',
        pivotRotateTransform(targets.finRight.anchor, rightAngle),
      )
    }
    if (targets.mouth !== null) {
      targets.mouth.anim.setAttribute(
        'transform',
        pivotScaleTransform(targets.mouth.anchor, mouthScaleX, mouthScaleY),
      )
    }

    // 表情差异的静态部分交给 CSS 变量（颜色/腮红），这里只标记当前表情。
    if (rootEl.dataset.expression !== expression) rootEl.dataset.expression = expression
  }

  /**
   * 彻底拆除表现层，**幂等**。
   *
   * 本实现不持有 rAF、定时器或事件监听（逐帧由 app 的 RenderClock 驱动），
   * 所以这里要做的就是：清空 DOM、释放 AlphaMask、把内部引用置 null。
   * dispose 之后再 applyPose/hitTest/renderFrame 都必须静默无害。
   */
  dispose(): void {
    this.disposed = true
    this.hysteresis.reset()
    const rig = this.rig
    this.rig = null
    if (rig !== null) rig.dispose()
    this.targets = null
    this.rootEl?.remove()
    this.rootEl = null
    this.leanEl = null
    this.squashEl = null
    this.mask = null
    this.appliedExpression = null
    this.pulseAction = null
    this.pulseStartMs = 0
    this.renderX = 0
    this.renderY = 0
    this.renderLean = 0
    this.lean = 0
    this.gaze = { x: 0, y: 0 }
    this.lid = 0
  }
}

/** 供 overlay/自测使用的常量导出（避免多处重复魔数）。 */
export const PUPPET_ART_SIZE = ART_SIZE

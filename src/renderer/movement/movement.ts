// MovementEngine：Renderer 侧的自主运动/物理/碰撞/停靠/拖拽惯性（SPECIFICATION 6.2 / 2.2 / 9.1）。
//
// 职责边界（硬约束）：
// - 只读 `behavior` / `action` / `interactionMode`：它们是 Main 侧 BehaviorEngine 的权威状态，
//   Renderer 若在这里改动就变成"第二套行为状态机"（违反 SPEC 9.1 / AGENTS.md 3.5）；
// - 只决定"此刻角色在哪、往哪滑、撞没撞墙"，不决定"去干什么"；目标点由 behavior 类型的
//   粗分类映射而来，是表现层的局部插值，不构成行为决策；
// - 不读 Date.now()/performance.now()：所有时间（dtMs、拖拽采样 tMs）由调用方注入，
//   这样同一 seed + 同一输入序列必然逐帧同输出，Phase 3 的长时间回归才能复现。
//
// 随机性：构造时注入 seed，内部用 mulberry32 生成确定性伪随机序列，除目标点选择/停留时长外
// 不消耗随机数；RNG 调用顺序固定（先角度、后距离），因此两次运行完全一致。
//
// 坐标约定：本引擎不解释坐标系——`stage` 给什么坐标系，state/checkpoint 就是什么坐标系。
// 接线方直接传入屏幕 DIP 移动舞台（app.ts 使用共享 normalStageFor(layout, characterScale)），
// `checkpoint()` 即可原样作为 PositionCheckpoint 上报；若传窗口局部舞台，调用方需自行加窗口原点。

import type { BehaviorState, CharacterAction, InteractionMode } from '../../shared/contracts.js'
import { bounceVelocity, clampToStage, dockingPoint, type DockingSlot, type StageRect } from './collision.js'
import {
  estimateThrowVelocity,
  integrateFree,
  integrateToward,
  motionSpeed,
  resolvePhysicsConfig,
  type MotionState,
  type PhysicsConfig,
} from './physics.js'

export type MovementInput = Readonly<{
  dtMs: number
  /** 当前行为状态（只读！MovementEngine 不得修改它、不得决定它）。 */
  behavior: BehaviorState
  /** 当前动作（只读，用于速度档位：walk/play 快、idle/rest 慢）。 */
  action: CharacterAction
  interactionMode: InteractionMode
  stage: StageRect
  /** 用户拖动：给出指针位置就跟随；release 时给 null 并附带抛出速度。 */
  drag: Readonly<{ active: boolean; pointer: Readonly<{ x: number; y: number }> | null }> | null
  /**
   * 短时表演（如落地摔跤）期间冻结自主位移：清残余速度并原地保持，不消耗随机数。
   * 缺省/false 时行为与此前完全一致，不伪造 talking 交互模式。
   */
  hold?: boolean
  /**
   * 表演引导（抱鼠标 / 窥边）：朝显式屏幕 DIP 目标积分（到点半径 6 DIP，速度系数相对物理上限）。
   * 优先级：拖拽 > interactionMode 冻结 > guide > hold > 自由滑行 > 自主运动。
   * 引导只移动位置，不改 behavior/action、不消耗 RNG；目标先按角色半径夹进注入的 stage。
   */
  guide?: MovementGuide | null
}>

export type MovementGuide = Readonly<{
  target: Readonly<{ x: number; y: number }>
  /** 相对物理速度上限的系数，夹到 [0.05, 1.5]，缺省/坏值为 1（积分器再夹到 [0,1]）。 */
  speedScale?: number
}>

export type MovementOutput = Readonly<{
  state: MotionState
  /** 是否已停靠（用于 idle/rest/sleep 的表现切换）。 */
  settled: boolean
  /** 该帧是否撞墙（供表现层做挤压反馈）。 */
  hitBoundary: boolean
  /** 是否在移动（表现层据此挑 walk/idle）。 */
  moving: boolean
}>

export type MovementConfig = Readonly<{
  physics?: Partial<PhysicsConfig>
  /** 角色碰撞半径（DIP，角色中心到身体边缘）。 */
  radiusDip?: number
  /** 三档巡航速度（DIP/秒），实际值再受 physics.maxSpeedDipPerSec 约束。 */
  speedDipPerSec?: Readonly<{ slow: number; normal: number; fast: number }>
  /**
   * 空闲/休息/睡眠时是否自动前往屏幕停靠点（默认 true，保持既有单测语义）。
   * 实机表现层传 false：停下或被用户拖到某处后就地安顿，不再自己跑回屏幕边缘。
   */
  dockOnIdle?: boolean
}>

/** 五个停靠槽位；顺序固定，保证"最近停靠点"的选择可复现。 */
export const DOCKING_SLOTS: readonly DockingSlot[] = ['left', 'right', 'center', 'bottom', 'top']

/** 判定"在动"的速度阈值（DIP/秒）：低于它视为静止（与 RenderClock 的静止档语义一致）。 */
export const MOVING_SPEED_EPS_DIP_PER_SEC = 12

/** 自由滑行（抛出/惯性）停下来交还自主控制的速度阈值；比"在动"高，避免刚停就重新起步的抖。 */
export const FREE_FLIGHT_STOP_SPEED_DIP_PER_SEC = 24

/**
 * 松手速度新鲜度阈值（ms）：最后一次拖拽采样距松手超过该值，视为"停住后才松手"，
 * 抛出速度必须是 0（不进入自由滑行），避免把几百毫秒前的拖动速度误当成抛出。
 */
export const RELEASE_STALE_MS = 150

/** 引导速度系数的合法范围：过小会永远到不了点，过大没有意义（积分器最终仍夹到物理上限）。 */
const GUIDE_SPEED_SCALE_MIN = 0.05
const GUIDE_SPEED_SCALE_MAX = 1.5

/** 到点半径（DIP）：进入后目标速度归零并吸附，避免长期亚像素抖动。 */
const ARRIVE_RADIUS_DIP = 6

/** 拖拽采样保留窗口（ms）：只保留估算抛出速度需要的一小段。 */
const DRAG_SAMPLE_WINDOW_MS = 300

/** 拖拽采样上限：防止调用方每帧回调把数组撑爆。 */
const MAX_DRAG_SAMPLES = 32

/** 默认碰撞半径：320×336 紧凑窗内约 140 DIP 的角色取 44，留出贴边余量。 */
const DEFAULT_RADIUS_DIP = 44

/** 默认三档速度：慢=休息/观察，正常=游荡，快=玩耍/被逗（放缓节奏，避免满屏乱窜）。 */
const DEFAULT_SPEEDS = { slow: 68, normal: 135, fast: 205 } as const

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return value < min ? min : value > max ? max : value
}

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback
}

function distanceBetween(a: Readonly<{ x: number; y: number }>, b: Readonly<{ x: number; y: number }>): number {
  return Math.hypot(a.x - b.x, a.y - b.y)
}

function guideSpeedScale(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 1
  if (value < GUIDE_SPEED_SCALE_MIN) return GUIDE_SPEED_SCALE_MIN
  if (value > GUIDE_SPEED_SCALE_MAX) return GUIDE_SPEED_SCALE_MAX
  return value
}

function isValidGuide(guide: MovementGuide | null | undefined): guide is MovementGuide {
  return guide !== null && guide !== undefined &&
    typeof guide.target === 'object' && guide.target !== null &&
    Number.isFinite(guide.target.x) && Number.isFinite(guide.target.y)
}

type DragBook = {
  active: boolean
  pointer: Readonly<{ x: number; y: number }> | null
  samples: { x: number; y: number; tMs: number }[]
}

export class MovementEngine {
  private readonly physics: PhysicsConfig
  private readonly radiusDip: number
  private readonly speeds: Readonly<{ slow: number; normal: number; fast: number }>
  private readonly dockOnIdle: boolean
  private readonly seed: number

  /** mulberry32 状态：32 位整数，跨平台位运算一致，保证确定性回放。 */
  private rngState: number

  private motion: MotionState
  private target: Readonly<{ x: number; y: number }> | null = null
  private arrived = false
  private dwellMsRemaining = 0
  /**
   * 上一次 update 看到的行为属于"停靠类"还是"游荡类"。
   *
   * 为什么必须记：停靠类（idle/rest/sleep）到点后永远不换目标（它就该待着），
   * 如果行为随后切到 wander/play，旧目标仍是那个停靠点，引擎会"以为已经在目标上"，
   * 于是角色永久钉在停靠点。记住类别才能在跨越的那一帧把旧目标释放掉。
   *
   * 只在这一个字段上判定（而不是给每个 target 赋值点都补清理），
   * 是为了让"释放目标"只有一处逻辑，新增重置路径也不会漏。
   */
  private lastDockClass: boolean | null = null
  /** 抛出/惯性滑行中：自由衰减，撞墙反弹，停稳后交还自主控制。 */
  private freeFlight = false
  /** 上一帧是否由 guide 驱动：用于识别"进入引导"的首帧与退出引导时交还自主运动。 */
  private guiding = false
  /** 最近一次 update 的 stage：updateDrag 没有 stage 参数，靠它把指针夹进活动区。 */
  private stage: StageRect | null = null
  private readonly drag: DragBook = { active: false, pointer: null, samples: [] }

  constructor(seed: number, config?: MovementConfig) {
    this.seed = Number.isFinite(seed) ? Math.floor(seed) : 0
    this.rngState = this.seed >>> 0
    this.physics = resolvePhysicsConfig(config?.physics)
    this.radiusDip = Math.max(0, finiteOr(config?.radiusDip ?? DEFAULT_RADIUS_DIP, DEFAULT_RADIUS_DIP))
    const speeds = config?.speedDipPerSec
    this.speeds = {
      slow: Math.max(0, finiteOr(speeds?.slow ?? DEFAULT_SPEEDS.slow, DEFAULT_SPEEDS.slow)),
      normal: Math.max(0, finiteOr(speeds?.normal ?? DEFAULT_SPEEDS.normal, DEFAULT_SPEEDS.normal)),
      fast: Math.max(0, finiteOr(speeds?.fast ?? DEFAULT_SPEEDS.fast, DEFAULT_SPEEDS.fast)),
    }
    this.dockOnIdle = config?.dockOnIdle ?? true
    this.motion = { x: 0, y: 0, vx: 0, vy: 0, angularVelocity: 0 }
  }

  /**
   * 初始化到给定点（通常是活动区中心）。
   *
   * 同时把 RNG 状态重置回构造时的 seed：Renderer 重载/generation 重建后重放，
   * 必须能复现同一段自主运动，否则 Phase 3 的回归无法比对。
   */
  reset(position: Readonly<{ x: number; y: number }>): void {
    this.rngState = this.seed >>> 0
    this.motion = {
      x: finiteOr(position.x, 0),
      y: finiteOr(position.y, 0),
      vx: 0,
      vy: 0,
      angularVelocity: 0,
    }
    this.target = null
    this.arrived = false
    this.dwellMsRemaining = 0
    this.freeFlight = false
    this.guiding = false
    this.drag.active = false
    this.drag.pointer = null
    this.drag.samples.length = 0
  }

  get state(): MotionState {
    return this.motion
  }

  /** 拖拽抛出后的自由滑行是否仍在进行（Renderer 据此识别“落地停稳”时刻）。 */
  get isFreeFlight(): boolean {
    return this.freeFlight
  }

  /**
   * 交互浮层（右键菜单）打开期间原地停驻：立即清残余速度、目标与惯性，不消耗/重排 RNG。
   * 与 reset() 的区别：不改变随机序列，关闭菜单后仍能接着走原本的自主运动轨迹。
   */
  hold(): void {
    this.motion = { ...this.motion, vx: 0, vy: 0, angularVelocity: 0 }
    this.target = null
    this.arrived = false
    this.dwellMsRemaining = 0
    this.freeFlight = false
    this.guiding = false
  }

  /** 供 Main 的窗口跟随使用的 DIP 检查点（坐标系与注入的 stage 一致）。 */
  checkpoint(): Readonly<{ x: number; y: number }> {
    return { x: this.motion.x, y: this.motion.y }
  }

  /** 拖拽开始：立即抓在指针处，清掉残余速度与目标（抓起来的鱼不应继续自己游）。 */
  beginDrag(pointer: Readonly<{ x: number; y: number }>): void {
    const anchored = this.anchorToPointer(pointer)
    this.motion = { x: anchored.x, y: anchored.y, vx: 0, vy: 0, angularVelocity: 0 }
    this.drag.active = true
    this.drag.pointer = { x: anchored.x, y: anchored.y }
    this.drag.samples.length = 0
    this.target = null
    this.arrived = false
    this.dwellMsRemaining = 0
    this.freeFlight = false
    this.guiding = false
  }

  /**
   * 拖拽中：跟随指针并记录采样。
   *
   * 采样存的是**夹取前**的指针位置：抛出手感应该反映用户手速，而不是"贴着墙滑"的位移；
   * 速度上限由 physics 统一裁剪，不会因此穿墙。
   */
  updateDrag(pointer: Readonly<{ x: number; y: number }>, nowMs: number): void {
    if (!this.drag.active) return
    if (!Number.isFinite(pointer.x) || !Number.isFinite(pointer.y)) return
    this.syncDragPosition(pointer)
    const time = Number.isFinite(nowMs) ? nowMs : null
    if (time !== null) {
      this.drag.samples.push({ x: pointer.x, y: pointer.y, tMs: time })
      this.pruneSamples(time)
    }
  }

  /**
   * 仅把角色同步到拖拽的最终指针位置，不追加时间采样。
   *
   * 用于 mouseup 坐标与最后一次 mousemove 不同（快速甩出/合帧）的情况：松手位置必须与
   * Main 接受的 checkpoint 一致，否则松手后会先跳位再回弹；同时不伪造“刚移动过”的采样，
   * 因此不会绕过 RELEASE_STALE_MS 的停住判断，也不改变抛出速度估算。
   */
  syncDragPosition(pointer: Readonly<{ x: number; y: number }>): void {
    if (!this.drag.active) return
    if (!Number.isFinite(pointer.x) || !Number.isFinite(pointer.y)) return
    const anchored = this.anchorToPointer(pointer)
    this.motion = { x: anchored.x, y: anchored.y, vx: 0, vy: 0, angularVelocity: 0 }
    this.drag.pointer = { x: anchored.x, y: anchored.y }
  }

  /**
   * 拖拽结束：用最近一小段位移估算抛出速度，进入惯性滑行。
   *
   * `nowMs` 用于裁剪采样窗口（时钟由调用方给，本类不读真实时钟）。
   */
  endDrag(nowMs: number): void {
    if (!this.drag.active) return
    this.drag.active = false
    const time = Number.isFinite(nowMs) ? nowMs : null
    if (time !== null) this.pruneSamples(time)
    // 松手速度新鲜度（阶段 A 修复 F2）：最后一次采样距松手超过 RELEASE_STALE_MS，或时钟不可用，
    // 说明用户已经停住再松手 —— 抛出速度必须为 0，不进入自由滑行（不能把几百毫秒前的拖动速度当抛出）。
    const lastSample = this.drag.samples.length > 0 ? this.drag.samples[this.drag.samples.length - 1] : null
    const stale = time === null || lastSample === null || time - lastSample.tMs > RELEASE_STALE_MS
    const throwVelocity = stale ? { vx: 0, vy: 0 } : estimateThrowVelocity(this.drag.samples, this.physics)
    this.drag.samples.length = 0
    this.drag.pointer = null
    this.motion = {
      x: this.motion.x,
      y: this.motion.y,
      vx: throwVelocity.vx,
      vy: throwVelocity.vy,
      angularVelocity: this.motion.angularVelocity,
    }
    this.target = null
    this.arrived = false
    this.dwellMsRemaining = 0
    this.freeFlight = motionSpeed(this.motion) > FREE_FLIGHT_STOP_SPEED_DIP_PER_SEC
    this.guiding = false
  }

  /**
   * 主入口：按真实 dt 推进一帧。
   *
   * 优先级（写死在顺序里，不靠调用方保证）：
   *   拖动跟随 > 交互模式冻结 > 表演引导(guide) > 表演冻结(hold) > 自由滑行（抛出惯性）> 自主运动（目标点/停靠）。
   * 任何分支结束后都统一夹进活动区并在撞墙时反弹，因此"位置永远在 stage 内"是全局不变量。
   */
  update(input: MovementInput): MovementOutput {
    const stage = input.stage
    this.stage = stage
    const radius = this.radiusDip

    // ---- 1. 拖动优先：直接跟随指针（不积分、不留速度）
    if (input.drag !== null && input.drag.active) {
      const pointer = input.drag.pointer
      if (pointer !== null && Number.isFinite(pointer.x) && Number.isFinite(pointer.y)) {
        const clamped = clampToStage(pointer, stage, radius)
        this.motion = { x: clamped.x, y: clamped.y, vx: 0, vy: 0, angularVelocity: 0 }
        this.target = null
        this.arrived = false
        this.dwellMsRemaining = 0
        this.freeFlight = false
        this.guiding = false
        return {
          state: this.motion,
          settled: false,
          hitBoundary: clamped.hitX || clamped.hitY,
          moving: false,
        }
      }
      // 指针坏值/缺失：保持原位，拖动中不能让角色乱飞。
      this.guiding = false
      return this.emit(false, false)
    }

    // ---- 2. beginDrag/updateDrag 路径：拖拽期间同样不积分
    if (this.drag.active) {
      this.guiding = false
      return this.emit(false, false)
    }

    // ---- 3. 交互模式冻结：说话/输入/拖动占位时不做自主位移（只把残余速度衰减掉）。
    // 这不是决定行为，只是响应 Main 的 InteractionMode 覆盖（SPEC 9.1 的表现覆盖表）。
    const mode = input.interactionMode
    if (mode === 'talking' || mode === 'chat-input' || mode === 'dragged') {
      const decaying = integrateFree(this.motion, input.dtMs, this.physics)
      const bounded = this.applyBounds(decaying, stage)
      this.motion = bounded.state
      this.target = null
      this.arrived = false
      this.dwellMsRemaining = 0
      this.freeFlight = false
      this.guiding = false
      return this.emit(true, bounded.hitBoundary)
    }

    // ---- 3b. 表演引导（抱鼠标/窥边）：朝显式目标积分；优先于 hold/自由滑行/自主运动，不消耗 RNG、不改 behavior/action。
    // 目标先按角色半径夹进注入的 stage，积分结果仍走统一的 applyBounds。
    if (isValidGuide(input.guide)) {
      const clampedTarget = clampToStage(input.guide.target, stage, radius)
      const target = { x: clampedTarget.x, y: clampedTarget.y }
      if (!this.guiding) {
        // 进入引导的首帧：清掉拖拽抛出/自主运动的残余速度（自由滑行就此被接管），随后由积分器重新加速。
        // 引导持续期间（含两段引导切换目标）保留速度，速度系数才真正体现在巡航速度上。
        this.guiding = true
        this.motion = { ...this.motion, vx: 0, vy: 0, angularVelocity: 0 }
      }
      this.target = null
      this.arrived = false
      this.dwellMsRemaining = 0
      this.freeFlight = false
      const guideDt = Number.isFinite(input.dtMs) && input.dtMs > 0 ? input.dtMs : 0
      const stepped = integrateToward(this.motion, target, guideDt, this.physics, {
        arriveRadiusDip: ARRIVE_RADIUS_DIP,
        speedScale: guideSpeedScale(input.guide.speedScale),
      })
      const bounded = this.applyBounds(stepped, stage)
      const arrived =
        distanceBetween(bounded.state, target) <= ARRIVE_RADIUS_DIP &&
        motionSpeed(bounded.state) <= MOVING_SPEED_EPS_DIP_PER_SEC
      this.motion = arrived
        ? { x: target.x, y: target.y, vx: 0, vy: 0, angularVelocity: 0 }
        : bounded.state
      return {
        state: this.motion,
        settled: arrived,
        hitBoundary: bounded.hitBoundary,
        moving: motionSpeed(this.motion) > MOVING_SPEED_EPS_DIP_PER_SEC,
      }
    }
    // guide 缺省/无效：退出引导标记，后续分支（hold/自由滑行/自主运动）自然接管。
    this.guiding = false

    // ---- 4. 短时表演冻结：停在原地完成姿势/旋转，不选择新目标、不消耗 RNG。
    // 阶段 A 缺口修复：hold 也把当前位置夹进注入的 stage（换布局/缩窗后不会停在活动区外）。
    if (input.hold === true) {
      const clamped = clampToStage(this.motion, stage, radius)
      this.motion = { x: clamped.x, y: clamped.y, vx: 0, vy: 0, angularVelocity: 0 }
      this.target = null
      this.arrived = false
      this.dwellMsRemaining = 0
      this.freeFlight = false
      return this.emit(false, clamped.hitX || clamped.hitY)
    }

    const dtMs = Number.isFinite(input.dtMs) && input.dtMs > 0 ? input.dtMs : 0
    const behavior = input.behavior

    let next = this.motion
    if (this.freeFlight) {
      // 抛出后的惯性：只受阻尼与边界影响，速度衰减到阈值以下再交还自主控制。
      next = integrateFree(next, dtMs, this.physics)
      if (motionSpeed(next) <= FREE_FLIGHT_STOP_SPEED_DIP_PER_SEC) {
        this.freeFlight = false
        this.target = null
        this.arrived = false
        this.dwellMsRemaining = 0
      }
    } else {
      next = this.stepAutonomous(next, behavior, input.action, stage, dtMs)
    }

    const bounded = this.applyBounds(next, stage)
    this.motion = bounded.state
    return this.emit(!this.freeFlight && this.arrived, bounded.hitBoundary)
  }

  // ---------------------------------------------------------------- 内部：自主运动

  /** 自主运动一步：确保目标 → 朝目标积分 → 到点停留/换目标。 */
  private stepAutonomous(
    state: MotionState,
    behavior: BehaviorState,
    action: CharacterAction,
    stage: StageRect,
    dtMs: number,
  ): MotionState {
    if (dtMs <= 0) return state

    const isDock = isDockBehavior(behavior)
    // 行为在"停靠类 ↔ 游荡类"之间跨越时释放旧目标：否则停靠点会被一直当成当前目标。
    if (this.lastDockClass !== null && this.lastDockClass !== isDock) {
      this.target = null
      this.arrived = false
      this.dwellMsRemaining = 0
    }
    this.lastDockClass = isDock

    if (this.target === null) {
      this.target = this.pickTarget(behavior, stage)
      this.arrived = false
      this.dwellMsRemaining = 0
    }
    // stage 变化（窗口 resize/换屏）时目标点也要夹回活动区，否则角色会一直顶着墙推。
    const clampedTarget = clampToStage(this.target, stage, this.radiusDip)
    const target: Readonly<{ x: number; y: number }> = { x: clampedTarget.x, y: clampedTarget.y }
    this.target = target

    const speedScale = this.speedScaleFor(action)
    let next = integrateToward(state, target, dtMs, this.physics, {
      arriveRadiusDip: ARRIVE_RADIUS_DIP,
      speedScale,
    })

    const distance = distanceBetween(next, target)
    const slowEnough = motionSpeed(next) <= MOVING_SPEED_EPS_DIP_PER_SEC
    if (distance <= ARRIVE_RADIUS_DIP && slowEnough) {
      // 到点吸附：消除亚像素抖动（与 app.ts 的收敛吸附同理），并保证 settled 稳定为 true。
      next = { x: target.x, y: target.y, vx: 0, vy: 0, angularVelocity: next.angularVelocity }
      if (!this.arrived) {
        this.arrived = true
        this.dwellMsRemaining = this.dwellFor(behavior)
      } else if (this.dwellMsRemaining > 0) {
        this.dwellMsRemaining -= dtMs
        if (this.dwellMsRemaining <= 0) {
          this.dwellMsRemaining = 0
          // 休息类行为停靠后不再换目标（它就是要待在那里）；游荡类停一会儿去下一个点。
          if (!isDockBehavior(behavior)) {
            this.target = null
            this.arrived = false
          }
        }
      }
    } else {
      this.arrived = false
    }
    return next
  }

  /** 目标点选择：休息类取最近停靠点（或就地安顿），其余按行为类型取不同尺度的随机点。 */
  private pickTarget(behavior: BehaviorState, stage: StageRect): Readonly<{ x: number; y: number }> {
    if (isDockBehavior(behavior)) {
      if (!this.dockOnIdle) {
        const clampedHere = clampToStage(this.motion, stage, this.radiusDip)
        return { x: clampedHere.x, y: clampedHere.y }
      }
      return this.nearestDock(stage)
    }

    const width = Math.max(0, finiteOr(stage.width, 0))
    const height = Math.max(0, finiteOr(stage.height, 0))
    let reach = Math.hypot(width, height) / 2
    if (behavior === 'wander') reach = Math.min(reach, 210)
    if (behavior === 'explore') reach = Math.min(reach, 240)
    // play：只在附近小范围轻松活动，不跨整个窗口。
    if (behavior === 'play') reach = Math.min(reach, Math.min(width, height) * 0.22, 100)

    // 先角度后距离：RNG 消耗顺序固定，换实现时也不能打乱，否则回放会变。
    const angle = this.nextRandom() * Math.PI * 2
    const distance = reach * (0.35 + this.nextRandom() * 0.65)
    const candidate = {
      x: this.motion.x + Math.cos(angle) * distance,
      y: this.motion.y + Math.sin(angle) * distance,
    }
    const clamped = clampToStage(candidate, stage, this.radiusDip)
    return { x: clamped.x, y: clamped.y }
  }

  /** 最近的停靠点：从当前位置选，避免"要睡觉却横穿整个窗口"。 */
  private nearestDock(stage: StageRect): Readonly<{ x: number; y: number }> {
    let best = dockingPoint(stage, this.radiusDip, 'center')
    let bestDistance = distanceBetween(this.motion, best)
    for (const slot of DOCKING_SLOTS) {
      const point = dockingPoint(stage, this.radiusDip, slot)
      const distance = distanceBetween(this.motion, point)
      if (distance < bestDistance - 1e-9) {
        best = point
        bestDistance = distance
      }
    }
    return best
  }

  /** 到点后的停留时长（ms）；拉长停顿，避免刚停稳就立刻满屏乱跑。 */
  private dwellFor(behavior: BehaviorState): number {
    switch (behavior) {
      case 'play':
        return 2_400 + this.nextRandom() * 2_800
      case 'wander':
        return 3_800 + this.nextRandom() * 4_600
      case 'explore':
        return 4_800 + this.nextRandom() * 5_200
      case 'approach':
        return 2_800 + this.nextRandom() * 3_200
      default:
        // idle/rest/sleep 是不换目标的停靠行为，不消耗随机数（保持 RNG 序列稳定）。
        return 0
    }
  }

  /** 动作 → 巡航速度系数：动作比行为更直接地反映"此刻该多快"（SPEC 9.1 映射表）。 */
  private speedScaleFor(action: CharacterAction): number {
    const tier: 'slow' | 'normal' | 'fast' =
      action === 'walk'
        ? 'normal'
        : action === 'play' || action === 'jump' || action === 'poke'
          ? 'fast'
          : 'slow'
    const maxSpeed = this.physics.maxSpeedDipPerSec
    if (maxSpeed <= 0) return 0
    return clamp(this.speeds[tier] / maxSpeed, 0, 1)
  }

  // ---------------------------------------------------------------- 内部：边界与输出

  /** 统一夹取 + 撞墙反弹；不修改入参，返回新状态。 */
  private applyBounds(state: MotionState, stage: StageRect): Readonly<{ state: MotionState; hitBoundary: boolean }> {
    const clamped = clampToStage(state, stage, this.radiusDip)
    if (!clamped.hitX && !clamped.hitY) {
      return {
        state: { x: clamped.x, y: clamped.y, vx: state.vx, vy: state.vy, angularVelocity: state.angularVelocity },
        hitBoundary: false,
      }
    }
    const bounced = bounceVelocity(state, clamped)
    return {
      state: { x: clamped.x, y: clamped.y, vx: bounced.vx, vy: bounced.vy, angularVelocity: bounced.angularVelocity },
      hitBoundary: true,
    }
  }

  private emit(settled: boolean, hitBoundary: boolean): MovementOutput {
    const moving = motionSpeed(this.motion) > MOVING_SPEED_EPS_DIP_PER_SEC
    return { state: this.motion, settled: settled && !moving, hitBoundary, moving }
  }

  /** 把指针夹进活动区；还没收到过 stage 时原样返回（第一帧之前无法判断边界）。 */
  private anchorToPointer(pointer: Readonly<{ x: number; y: number }>): Readonly<{ x: number; y: number }> {
    if (!Number.isFinite(pointer.x) || !Number.isFinite(pointer.y)) return { x: this.motion.x, y: this.motion.y }
    if (this.stage === null) return { x: pointer.x, y: pointer.y }
    const clamped = clampToStage(pointer, this.stage, this.radiusDip)
    return { x: clamped.x, y: clamped.y }
  }

  /** 采样裁剪：只保留时间窗口内的点，并限制数量上限。 */
  private pruneSamples(nowMs: number): void {
    const cutoff = nowMs - DRAG_SAMPLE_WINDOW_MS
    while (this.drag.samples.length > 0 && this.drag.samples[0].tMs < cutoff) {
      this.drag.samples.shift()
    }
    while (this.drag.samples.length > MAX_DRAG_SAMPLES) this.drag.samples.shift()
  }

  /**
   * 确定性伪随机（mulberry32）。
   *
   * 为什么不用 Math.random：种子必须可注入，否则长时间回归无法复现，也无法在两次运行间
   * 逐帧比对。mulberry32 只用一个 32 位状态、纯整数位运算，任何平台/任何 Node 版本同结果。
   */
  private nextRandom(): number {
    this.rngState = (this.rngState + 0x6d2b79f5) >>> 0
    let value = this.rngState
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

function isDockBehavior(behavior: BehaviorState): boolean {
  return behavior === 'idle' || behavior === 'rest' || behavior === 'sleep'
}

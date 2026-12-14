// V1.1.1 第 5.1 / 2.3 / 18 章的唯一共享契约来源。
// Main、Preload、Renderer 与测试都只从这里取类型；不得在别处重复声明同名枚举。
// 本文件只放类型与常量，不含运行时依赖，可被两边同时编译。

// ---------------------------------------------------------------- 角色与表现

export type EmotionType =
  | 'happy'
  | 'sad'
  | 'angry'
  | 'shy'
  | 'sleepy'
  | 'curious'
  | 'excited'
  | 'neutral'

export type BehaviorState =
  | 'idle'
  | 'wander'
  | 'explore'
  | 'play'
  | 'rest'
  | 'sleep'
  | 'approach'

export type InteractionMode = 'none' | 'dragged' | 'talking' | 'chat-input'

export type CharacterAction =
  | 'idle'
  | 'walk'
  | 'look'
  | 'jump'
  | 'stretch'
  | 'poke'
  | 'sleep'
  | 'play'
  | 'talk'
  | 'dragged'
  /** 落地摔跤表演：软着地、踉跄或摔倒再爬起；由 Main 的 CharacterPerformance 驱动。 */
  | 'tumble'
  /** 视觉子动作：轻踉跄关键帧（不叠加整圈旋转）。 */
  | 'tumble-stagger'
  /** 抱鼠标表演：靠近后在光标侧旁贴贴。 */
  | 'cuddle'
  /** 视觉子动作：张臂迎抱的接近段。 */
  | 'cuddle-reach'
  /** 窥边表演：藏到屏幕边缘只探头。 */
  | 'peek'
  /** 视觉子动作：好奇地探出更多。 */
  | 'peek-out'
  /** 视觉子动作：受惊缩回。 */
  | 'peek-wake'

export type CharacterHitArea = 'none' | 'head' | 'face' | 'body' | 'fin'

export type CharacterHitResult = Readonly<{ hit: boolean; area: CharacterHitArea }>

export type PuppetPose = Readonly<{
  expression: EmotionType
  /** 情绪强度 0–1（Phase 4，省略时表现层按 0.5 处理；只读快照，不逐帧 IPC）。 */
  emotionIntensity?: number
  action?: CharacterAction
  gaze: Readonly<{ x: number; y: number }>
  mouthOpen: number
  bodyLean: number
  bounce: number
  /** 表现层叠加的整体旋转（弧度，顺时针为正）；惩罚性/表演动作使用，不影响命中逻辑。 */
  rotation?: number
  /** 表现层叠加的纵向挤压系数（1 为原始，<1 压扁）；缺省为 1。 */
  squash?: number
}>

/** 落地反馈强度：轻放抖动 / 踉跄 / 完整摔倒再爬起。 */
export type DropSeverity = 'soft' | 'stagger' | 'tumble'

/**
 * Main 决策的短时表演计划（SPEC 9.6）。
 *
 * 不是第二套行为状态机：它由 BehaviorEngine 所在的主进程创建与过期，Renderer 只按计划
 * 执行时间轴并回报离散事件；不进入生命/行为状态，也不随每帧姿势变化写 IPC。
 */
export type PerformanceSide = 'left' | 'right'

export type TumblePerformance = Readonly<{
  id: number
  kind: 'tumble'
  severity: DropSeverity
  direction: -1 | 1
  durationMs: number
}>

export type CuddlePerformance = Readonly<{
  id: number
  kind: 'cuddle'
  /** 触发时锁定的光标屏幕 DIP 坐标；抱持期间不随光标抖动改写。 */
  cursor: Readonly<{ x: number; y: number }>
  /** 角色站在光标的哪一侧。 */
  side: PerformanceSide
  durationMs: number
}>

export type PeekPhase = 'approach' | 'hidden' | 'retreat'

export type PeekPerformance = Readonly<{
  id: number
  kind: 'peek'
  phase: PeekPhase
  side: PerformanceSide
}>

export type CharacterPerformance = TumblePerformance | CuddlePerformance | PeekPerformance

/**
 * 角色挂载接口（SPEC 5.2）。
 *
 * 为什么用泛型挂载点而不是直接写 `HTMLElement`：契约文件同时被 Main 与 Renderer 编译，
 * Main 侧没有 DOM 类型库。泛型参数让 Renderer 传 `HTMLElement`、Main 只看到结构约束。
 * 该接口是 Rendering 引擎的唯一替换边界：未来的 Live2D/Spine 实现同一接口即可。
 */
export interface ICharacterPuppet<Root = unknown> {
  mount(root: Root): Promise<void>
  applyPose(pose: Readonly<PuppetPose>): void
  hitTest(localX: number, localY: number): CharacterHitResult
  resize(width: number, height: number): void
  dispose(): void
}

/** 渲染分层标识：Rig 清单与动画帧都用它对齐图层，避免两处各写一套名字。 */
export type LayerId =
  | 'body'
  | 'eyeLeft'
  | 'eyeRight'
  | 'eyelidLeft'
  | 'eyelidRight'
  | 'mouth'
  | 'finLeft'
  | 'finRight'
  | 'blush'

/**
 * Rig 图层描述（数据，不是代码）。
 *
 * 「素材替换不改动核心逻辑」的落点：换美术只改这份清单（素材 id / 锚点 / 层级 / 缩放），
 * 动画引擎按 id 取层、按锚点做逆变换，不认识具体图形。
 */
export type RigLayerSpec = Readonly<{
  id: LayerId
  /** 素材标识；正式素材替换时只改这里。 */
  asset: string
  /** 素材坐标系里的锚点（像素）。 */
  anchor: Readonly<{ x: number; y: number }>
  /** 绘制顺序，数字越小越靠后。 */
  z: number
  /** 相对素材坐标系的固定缩放。 */
  scale: number
  /** 是否参与命中轮廓（眼睛、腮红这类内部细节不参与）。 */
  hitSilhouette: boolean
}>

export type RigManifest = Readonly<{
  /** 素材坐标系边长（方形画布）。 */
  artSize: number
  /** 角色锚点（素材坐标）。 */
  anchor: Readonly<{ x: number; y: number }>
  /** 语义版本：换素材时递增，便于日志与回归比对。 */
  version: number
  layers: readonly RigLayerSpec[]
}>

/** 渲染档位：静止降帧不是"卡住"，而是明确的档位切换。 */
export type RenderTier = 'sleep' | 'idle' | 'motion' | 'active'

export type RenderClockConfig = Readonly<{
  /** 睡眠档目标帧率（低功耗降帧，默认 6）。 */
  sleepFps?: number
  /** 静止档目标帧率（15–20，SPEC 17 章要求静止降帧）。 */
  idleFps: number
  /** 运动档目标帧率。 */
  motionFps: number
  /** 交互档目标帧率（拖动/输入/连续动作）。 */
  activeFps: number
  /** 判为"在运动"的位移阈值（DIP）。 */
  motionEpsilonDip: number
  /** 判为"活跃"的最近交互窗口（ms）。 */
  activeWindowMs: number
}>


export type Point = Readonly<{ x: number; y: number }>

// ---------------------------------------------------------------- 窗口策略

export type Strategy = 'A' | 'B'

/** A：单活动屏透明覆盖窗；B：紧凑窗 + Main 节流 setBounds。 */
export const WINDOW_SHAPES = {
  A: { kind: 'cover' },
  B: { kind: 'compact', widthDip: 320, heightDip: 336, marginDip: 24 },
} as const

// ---------------------------------------------------------------- 全屏保护策略 B

/** 固定原因码；0 表示无异常。多原因取最小非零码，其余只计数。 */
export type SafetyReason = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7

export const SAFETY_REASON = {
  none: 0,
  scope: 1,
  topology: 2,
  enumeration: 3,
  identity: 4,
  dwm: 5,
  geometry: 6,
  capacity: 7,
} as const satisfies Record<string, SafetyReason>

export type SafetyVerdict = 'safe' | 'candidate' | 'unknown'

export type SafetyPhase =
  /** 启动即隐藏，安全计数为 0。 */
  | 'hidden-unsafe'
  /** 已连续取得 safe 样本但不足 3 次，仍隐藏。 */
  | 'pending-safe'
  /** Main 放行显示。 */
  | 'shown'
  /** 用户经托盘/热键手动隐藏，优先级最高。 */
  | 'hidden-manual'
  /** 用户暂停自主生活，窗口隐藏且不再自动放行。 */
  | 'paused'

export type ScreenFact = Readonly<{
  name: string
  x: number
  y: number
  w: number
  h: number
  wx: number
  wy: number
  ww: number
  wh: number
  dpi: number
  primary: boolean
}>

export type ForegroundFact = Readonly<{
  hwnd: string
  pid: number
  class: string
  exe: string
  visible: boolean
  iconic: boolean
  maximized: boolean
  caption: boolean
  cloaked: number
  own: boolean
  shell: boolean
  fullscreen: boolean
  rect: readonly [number, number, number, number] | null
  frame: readonly [number, number, number, number] | null
  monitor: readonly [number, number, number, number] | null
}>

/** native/desktop-observer/Observer.cs 的 sample 帧。 */
export type ObserverSample = Readonly<{
  v: 1
  type: 'sample'
  seq: number
  t: number
  ok: boolean
  reason?: string
  quns: number
  layout: string
  screenCount: number
  screens: readonly ScreenFact[]
  fg: ForegroundFact | null
  fgFullscreen: boolean
  fgClass: string
  fgExe: string
  fgPid: number
  fgHandle: string
  dwmWorkingSet: number
  /** 观察器子进程自身的工作集与私有字节（纳入统一透明口径，避免遗漏独立子进程内存）。 */
  selfWorkingSet?: number
  selfPrivateBytes?: number
}>

/** Main 侧 fail-closed 判定结果，Renderer 只读展示。 */
export type SafetyStatus = Readonly<{
  phase: SafetyPhase
  verdict: SafetyVerdict
  reason: SafetyReason
  safeStreak: number
  /** 同一稳定布局下已连续取得的完整 safe 样本数，上限 3。 */
  requiredStreak: number
  layout: string
  screenCount: number
  observerConnected: boolean
  quns: number
  lastSampleAt: number
  lastHideAt: number
  hideCause: string
}>

export type QunsName =
  | 'QUNS_NOT_PRESENT'
  | 'QUNS_BUSY'
  | 'QUNS_RUNNING_D3D_FULL_SCREEN'
  | 'QUNS_PRESENTATION_MODE'
  | 'QUNS_ACCEPTS_NOTIFICATIONS'
  | 'QUNS_QUIET_TIME'
  | 'QUNS_APP'
  | 'QUNS_UNKNOWN'

export function qunsName(state: number): QunsName {
  switch (state) {
    case 1: return 'QUNS_NOT_PRESENT'
    case 2: return 'QUNS_BUSY'
    case 3: return 'QUNS_RUNNING_D3D_FULL_SCREEN'
    case 4: return 'QUNS_PRESENTATION_MODE'
    case 5: return 'QUNS_ACCEPTS_NOTIFICATIONS'
    case 6: return 'QUNS_QUIET_TIME'
    case 7: return 'QUNS_APP'
    default: return 'QUNS_UNKNOWN'
  }
}

// ---------------------------------------------------------------- 布局与窗口几何

export type RectDip = Readonly<{ x: number; y: number; width: number; height: number }>

export type WindowLayout = Readonly<{
  /** 布局代次，显示器拓扑或缩放变化即递增；旧代响应一律作废。 */
  generation: number
  strategy: Strategy
  displayId: string
  scaleFactor: number
  /** 物理像素。 */
  screenPx: RectDip
  /** 物理像素工作区。 */
  workPx: RectDip
  /** DIP 下的窗口外接矩形（A 为整屏，B 为紧凑窗）。 */
  windowDip: RectDip
  /** DIP 下布局活动区域（保留旧布局留白语义，供兼容快照/DPI 自测；实际移动舞台由 normalStageFor 推导）。 */
  stageDip: RectDip
  /** 追踪角色中心的窗口包围盒（B 用）。 */
  chaseDip: RectDip
}>

// ---------------------------------------------------------------- 快照与 IPC

export type CharacterSnapshot = Readonly<{
  /** 窗口局部 DIP，左上角为 0,0。 */
  x: number
  y: number
  facing: -1 | 1
  scale: number
  pose: PuppetPose
}>

export type BubbleSnapshot = Readonly<{
  id: number
  text: string
  /** 窗口局部 DIP 锚点（角色中心上方）。 */
  anchor: Point
  /** 0–1 说话/展示进度（IOutputChannel 驱动 mouthOpen）。 */
  progress?: number
  /** 是否为主动气泡（安静模式/防打扰下不得弹出主动气泡）。 */
  proactive?: boolean
}>

export type ProcessMetricSnapshot = Readonly<{
  pid: number
  type: string
  name: string
  cpuPercent: number
  workingSetBytes: number
  peakWorkingSetBytes: number
  privateBytes: number
  sharedBytes: number
}>

export type MetricsSnapshot = Readonly<{
  sampledAt: number
  processCount: number
  treeWorkingSetBytes: number
  treePrivateBytes: number
  treeSharedBytes: number
  totalCpuPercent: number
  rendererFps: number
  dwmWorkingSetBytes: number
  /** 独立原生观察器子进程内存（未含在 app.getAppMetrics() 中，单独显式记录）。 */
  observerWorkingSetBytes?: number
  observerPrivateBytes?: number
  processes: readonly ProcessMetricSnapshot[]
}>

/** 给表现层只读展示的生命摘要（不含任何写入权限，严守 Main 权威）。 */
export type LifeSummarySnapshot = Readonly<{
  needs: Readonly<{ energy: number; curiosity: number; boredom: number; socialNeed: number }>
  emotion: EmotionType
  emotionIntensity: number
  bond: number
  bondTier: BondTier
  behavior: BehaviorState
  cumulativeSleepMs: number
  cumulativeAwakeMs: number
  pomodoroRemainingMs: number
  onBattery: boolean
}>

export type AppSnapshot = Readonly<{
  /** 单调递增的权威状态版本号。 */
  version: number
  /** Renderer 重载/崩溃后递增；旧代事件一律拒绝。 */
  generation: number
  strategy: Strategy
  layout: WindowLayout
  /** 渲染模式：立体 WebGL 或节能 2D（可随配置/低电量动态切换）。 */
  renderMode?: 'webgl' | '2d-lite'
  /** 角色视觉缩放（0.75–1.5，默认 1）。 */
  characterScale?: number
  /** 轻量音效是否启用（跟随安静/全屏/防打扰自动静默）。 */
  soundEnabled?: boolean
  /** 只读生命状态摘要，供角色右键浮卡展示。 */
  lifeSummary?: LifeSummarySnapshot
  safety: SafetyStatus
  character: CharacterSnapshot
  bubble: BubbleSnapshot | null
  mode: InteractionMode
  /** 当前短时表演计划；无表演为 null。只含离散起始参数，逐帧位移/旋转仍在 Renderer。 */
  performance?: CharacterPerformance | null
  /** 仅开发/探测模式提供的聚合诊断（不包含原始光标轨迹或键盘内容）。 */
  performanceDebug?: Readonly<{ cursorStillMs: number; idleSeconds: number }> | null
  /** 仅探测模式下非空。 */
  metrics: MetricsSnapshot | null
  /** 仅探测模式：当前执行的自测用例代号。 */
  selftest: string | null
}>

/** Renderer → Main 的白名单事件。 */
export type RendererInteraction =
  | Readonly<{ kind: 'press'; generation: number }>
  | Readonly<{ kind: 'release'; generation: number }>
  /** 拖拽后的落地描述：Renderer 检测到抛掷停稳后上报，由 Main 决定是否开始摔跤表演。 */
  | Readonly<{ kind: 'landed'; generation: number; severity: DropSeverity; direction: -1 | 1 }>
  /** 窥边到达屏幕边缘：Renderer 在进入目标点后回报，Main 校验 id 与阶段后切到 hidden。 */
  | Readonly<{ kind: 'peek-arrived'; generation: number; id: number }>
  /** 窥边从屏幕边缘撤回正常活动区：Renderer 到达后回报，Main 校验后清除计划。 */
  | Readonly<{ kind: 'peek-retreated'; generation: number; id: number }>
  | Readonly<{ kind: 'cancel'; generation: number }>
  | Readonly<{ kind: 'request-input'; generation: number }>
  | Readonly<{ kind: 'finish-input'; generation: number }>
  | Readonly<{ kind: 'poke'; generation: number; area: CharacterHitArea }>
  | Readonly<{ kind: 'interrupt-bubble'; generation: number }>
  | Readonly<{ kind: 'cursor-near'; generation: number }>
  | Readonly<{ kind: 'feed'; generation: number }>
  | Readonly<{ kind: 'play-care'; generation: number }>
  | Readonly<{ kind: 'nap'; generation: number }>
  | Readonly<{ kind: 'pet-hold'; generation: number }>
  | Readonly<{ kind: 'open-settings'; generation: number }>
  | Readonly<{ kind: 'toggle-pause'; generation: number }>
  | Readonly<{ kind: 'start-pomodoro'; generation: number }>
  /** 右键浮层开关：打开期间 Main 暂停按角色轮廓切换鼠标穿透，保证伸到角色外的按钮也可点击。 */
  | Readonly<{ kind: 'context-menu-open'; generation: number }>
  | Readonly<{ kind: 'context-menu-close'; generation: number }>

export type DragCheckpoint = Readonly<{
  generation: number
  /** 屏幕 DIP 坐标。 */
  x: number
  y: number
}>

/**
 * 自主运动的位置检查点（Renderer → Main，节流上报）。
 *
 * 分工（SPEC 2.2）：高频局部运动与视觉物理在 Renderer；Main 只接收**合并后的检查点**，
 * 作为权威位置的锚点并据此移动原生窗口（B 策略）。Renderer 不写权威状态，Main 不信赖未校验坐标。
 */
export type PositionCheckpoint = Readonly<{
  generation: number
  /** 角色中心，屏幕 DIP。 */
  x: number
  y: number
  /** 是否处于用户拖动（拖动期间点击/穿透语义不同）。 */
  dragging: boolean
}>

export type HitReport = Readonly<{
  generation: number
  hit: boolean
  area: CharacterHitArea
}>

export type InputSubmit = Readonly<{
  generation: number
  text: string
}>

/**
 * 角色 Alpha Mask 上传（Renderer → Main，每次代次/布局变化一次）。
 *
 * 为什么必须上传到 Main：`setIgnoreMouseEvents(true)` 生效时 Renderer 收不到 mousemove，
 * 若只靠 Renderer 上报命中就会死锁（永远等不到"首击命中"）。因此 Main 必须持有缓存的
 * 64×64 Mask，用光标轮询（窗口外 8Hz / 进入外接矩形 60Hz）自己判定穿透，见 Q1。
 */
export type AlphaMaskUpload = Readonly<{
  generation: number
  /** 网格边长，固定 64（V1）。 */
  size: number
  /** 网格覆盖率，长度 size*size，取值 0–255。 */
  data: Uint8Array
  /** Mask 覆盖的窗口局部 DIP 矩形。 */
  rectDip: RectDip
}>

/** 一次性预载全姿势 Alpha Mask 字典（Renderer → Main，每代次 1 次，64KB）。 */
export type AlphaMaskAtlasUpload = Readonly<{
  generation: number
  size: number
  frames: number
  data: Uint8Array
  poseIndex: number
  flipped: boolean
  rectDip: RectDip
}>

/** 极轻量姿势/包络增量更新（~60B），彻底消除热路径 4KB Mask 重复上传。 */
export type AlphaMaskPoseUpdate = Readonly<{
  generation: number
  poseIndex: number
  flipped: boolean
  rectDip: RectDip
}>

export const IPC = {
  readSnapshot: 'app:read-snapshot',
  subscribe: 'app:snapshot',
  requestInput: 'app:request-input',
  interact: 'app:interact',
  dragCheckpoint: 'app:drag-checkpoint',
  hitReport: 'app:hit-report',
  inputSubmit: 'app:input-submit',
  maskUpload: 'app:mask-upload',
  maskAtlasUpload: 'app:mask-atlas-upload',
  maskPoseUpdate: 'app:mask-pose-update',
  positionCheckpoint: 'app:position-checkpoint',
} as const

/** Q2：Alpha 进入/退出阈值与迟滞（冻结值由 Phase 0.0 提案，待用户签认）。 */
export const HIT_THRESHOLDS = {
  /** 进入：覆盖率 ≥ 128/255 视为实体区。 */
  enterAlpha: 128,
  /** 退出：覆盖率 < 96/255 才判定离开（迟滞带 97–127）。 */
  exitAlpha: 96,
  /** 退出时额外向外扩张的网格数（抵消边缘抖动）。 */
  exitDilationCells: 2,
  /** 矩形外、隐藏或暂停时 10Hz。 */
  idlePollMs: 100,
  /** 矩形内约 60Hz。 */
  activePollMs: 16,
} as const

export const LIMITS = {
  /** 文本输入上限（字符）。 */
  inputChars: 280,
  /** Bubble 文本上限（字符）。 */
  bubbleChars: 280,
  /** Main → Renderer 快照最小间隔（ms）。 */
  snapshotMinIntervalMs: 100,
  /** 拖动检查点最小间隔（ms）。 */
  dragCheckpointMinIntervalMs: 90,
} as const

/** Preload 暴露给 Renderer 的唯一 API 形状。 */
export type AppBridge = Readonly<{
  readSnapshot(): Promise<AppSnapshot>
  subscribe(listener: (value: AppSnapshot) => void): () => void
  onRequestInput(listener: (value: { generation: number }) => void): () => void
  interact(action: RendererInteraction): Promise<boolean>
  dragCheckpoint(value: DragCheckpoint): Promise<boolean>
  hitReport(value: HitReport): Promise<boolean>
  submitInput(value: InputSubmit): Promise<boolean>
  /** 上传 64×64 Alpha Mask（每代次/布局变化一次），供 Main 做穿透判定。 */
  uploadMask(value: AlphaMaskUpload): Promise<boolean>
  /** 一次性预载全姿势 Mask 字典（每代次 1 次）。 */
  uploadMaskAtlas?(value: AlphaMaskAtlasUpload): Promise<boolean>
  /** 极轻量姿势/包络增量更新（零二进制传输）。 */
  updateMaskPose?(value: AlphaMaskPoseUpdate): Promise<boolean>
  /** 上报节流后的位置检查点（Renderer 负责高频运动，Main 负责窗口跟随）。 */
  reportPosition(value: PositionCheckpoint): Promise<boolean>
}>

// ---------------------------------------------------------------- 自测用例（探测模式）

export type SelftestCaseId =
  | 'dpi-corners'
  | 'hit-accuracy'
  | 'focus-mode'
  | 'input-focus-restore'
  /** Phase 2：渲染节流/RAF 生命周期自测（静止降帧、跳帧计数、dispose 后不再出帧）。 */
  | 'raf-liveness'
  /** Phase 2：换素材不改引擎自测（两份 Rig 清单产出同样的图层顺序）。 */
  | 'rig-swap'

export type SelftestResult = Readonly<{
  id: SelftestCaseId
  ok: boolean
  detail: string
  samples: number
}>

// ---------------------------------------------------------------- 冻结的 L0 探针契约（deprecated）
//
// 下列类型只被 Phase 0 的 L0 探针管线（electron/main/{state,ipc,single-display}.ts、
// src/renderer/app.ts、tests/unit/*）使用，属于已验证的 L0 证据工件。真实应用改用上面的
// AppSnapshot 契约后，这些类型在 ADR-001 收口时随探针一起删除。不得在新代码中引用。

export type ProbeSnapshot = Readonly<{
  generation: number
  version: number
  eventWatermark: number
  strategy: Strategy
  mode: InteractionMode
  hunger: number
  bond: number
  emotion: EmotionType
  behavior: BehaviorState
  origin: Point
  center: Point
  elapsedMs: number
  speed: 120 | 240
  fps: 30 | 60
  moveHz: 10 | 20
}>

export type Interaction = Readonly<{
  generation: number
  kind: 'press' | 'release' | 'cancel' | 'request-input' | 'finish-input'
}>

export type ProbeBridge = Readonly<{
  read(): Promise<ProbeSnapshot>
  subscribe(listener: (value: ProbeSnapshot) => void): () => void
  interact(action: Interaction): Promise<boolean>
}>

// ---------------------------------------------------------------- 人格（第 11.2 节）
//
// V1 人格固定：coreIdentity 不允许 LLM 修改，traits 只在 0–1 内取值且不自动演化（第 11.2 节）。
// 放在 shared 而不是 Main 私有模块里，是因为行为权重与 LLM 上下文两侧要读同一份定义
// （第 18 章"contracts.ts 必须预先定义的接口"第 5 项）。

export type PersonalityCoreIdentity = Readonly<{
  /** 角色名，展示与称呼用。 */
  name: string
  /** 自我认同的一句话，供 LLM 上下文使用；运行时不得改写。 */
  identity: string
  /** 固定说话风格提示；运行时不得改写。 */
  speakingStyle: string
}>

export type PersonalityTraits = Readonly<{
  /** 玩耍倾向。 */
  playfulness: number
  /** 亲昵倾向。 */
  affection: number
  /** 独立倾向。 */
  independence: number
  /** 夜猫子程度，与第 8.4 节昼夜节律权重相乘。 */
  nightOwl: number
}>

export type PersonalityProfile = Readonly<{
  coreIdentity: PersonalityCoreIdentity
  traits: PersonalityTraits
}>

// ---------------------------------------------------------------- 关系与情绪动画（Phase 4）

/** 亲密度分段（RelationshipEngine 唯一产出；0–100 连续值的语义分层）。 */
export type BondTier = 'stranger' | 'acquaintance' | 'friend' | 'close' | 'soulmate'

/**
 * 情绪 → 表现动画的纯数据配置（SPEC 11.1 / 第 4 章）。
 *
 * 表现层按情绪查表并用 emotionIntensity 与 neutral 插值，不在这里写行为决策。
 */
export type EmotionAnimationProfile = Readonly<{
  /** 呼吸周期倍率（>1 更慢更慵懒，<1 更急促）。 */
  breathPeriodFactor: number
  /** 呼吸幅度倍率。 */
  breathScaleFactor: number
  /** 鱼鳍摆动能量倍率。 */
  finEnergyFactor: number
  /** 强制眼睑闭合下限（0–1，如 sleepy 半眯眼）。 */
  forcedEyelid: number
  /** 身体倾斜附加偏置（弧度，正向朝右侧偏头）。 */
  leanBiasRad: number
  /** 视线垂直偏置（-1 向上，+1 向下，如 sad 略低垂）。 */
  gazeBiasY: number
  /** 弹跳脉冲倍率。 */
  bounceFactor: number
  /** 腮红不透明度倍率（0–1.4）。 */
  blushFactor: number
}>

// ---------------------------------------------------------------- 环境感知与交互通道（Phase 5，SPEC 10/12/13/18）

export type WorldFactPermission = 'allowed' | 'denied'

export type WorldFact<T = unknown> = Readonly<{
  source: string
  key: string
  value: T
  updatedAt: number
  expiresAt?: number
  permission: WorldFactPermission
}>

export interface IPerceptionProvider {
  start(): Promise<void>
  stop(): Promise<void>
}

export type UserActivityState = 'active' | 'idle' | 'locked' | 'unknown'

export type TimeOfDayBucket =
  | 'dawn'
  | 'morning'
  | 'noon'
  | 'afternoon'
  | 'evening'
  | 'late-night'
  | 'sleep-hours'

export type ClockFactValue = Readonly<{
  hour: number
  minute: number
  dayOfWeek: number
  bucket: TimeOfDayBucket
}>

export type IdleFactValue = Readonly<{
  state: UserActivityState
  idleSeconds: number
  justReturned: boolean
}>

export type UserUtterance = Readonly<{
  text: string
  timestamp: number
  source: 'text' | 'voice'
}>

export interface IInputChannel {
  onUtterance(listener: (utterance: UserUtterance) => void): () => void
  open(): void
  close(): void
  dispose(): void
}

export type OutputChannelEvents = Readonly<{
  onStart?: (id: number, text: string) => void
  onProgress?: (id: number, progress: number, mouthOpen: number) => void
  onEnd?: (id: number, interrupted: boolean) => void
}>

export interface IOutputChannel {
  speak(text: string, durationMs?: number): number
  interrupt(): boolean
  subscribe(events: OutputChannelEvents): () => void
  dispose(): void
}

/** SPEC 13.2：安静 / 普通 / 活泼三档互动模式。 */
export type ActivityProfileMode = 'quiet' | 'normal' | 'lively'

/** 防打扰时段（跨午夜支持，如 23→7）。 */
export type QuietHoursConfig = Readonly<{
  enabled: boolean
  startHour: number
  endHour: number
}>

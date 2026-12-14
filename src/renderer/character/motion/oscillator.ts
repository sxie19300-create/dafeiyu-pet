// 周期振荡原语（SPECIFICATION 4.3：呼吸、身体浮动、鱼鳍摆动）。
//
// 设计约束：全部是**纯函数**——只依赖入参，不读 Date.now()、不持相位状态。
// 原因：
// - app.ts 的渲染帧率会因档位在 18/30/60 之间切换，如果振荡器靠“每帧累加相位”，
//   掉帧就会让呼吸/鱼鳍节奏变慢，视觉上表现为"一卡就变慢"；
// - 相位由绝对时间算出，跳帧与改帧率都不改变节奏，也天然可复现、可在 Node 下单测；
// - 没有内部状态，就不需要 reset，也不会在 generation 重建时留下旧相位。
//
// 单位约定（重要）：
// - oscillate 的 amplitude 由调用方解释（DIP、弧度、比例都行）；
// - breathe 返回 0..1 的归一化起伏；
// - finSway 返回**角度（度）**，右鳍由调用方取反或加 π，左右反相形成对称摆动。

export type OscillatorConfig = Readonly<{ frequencyHz: number; amplitude: number; phase?: number }>

const TAU = Math.PI * 2

/** 默认呼吸周期：0.25Hz = 4 秒一次，接近安静状态下的呼吸节奏。 */
const DEFAULT_BREATH_PERIOD_MS = 4000

/** 默认鱼鳍摆幅（度），与 puppet.ts 里 FIN_SWING_DEG 保持同一手感基线。 */
const DEFAULT_FIN_AMPLITUDE_DEG = 7

/**
 * 能量系数的夹取范围：0 = 完全静止（睡眠），2.4 ≈ 拖动/兴奋的极限。
 * 上限不是物理限制，是防止外部传入 100 时鱼鳍转成螺旋桨。
 */
const MAX_FIN_ENERGY = 2.4

/** 鱼鳍基础频率与随能量增长的斜率（Hz）。能量越高，摆得越快也越开。 */
const FIN_BASE_FREQUENCY_HZ = 1.1
const FIN_FREQUENCY_PER_ENERGY = 0.55

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return value < min ? min : value > max ? max : value
}

/**
 * 单频正弦振荡，返回 [-amplitude, amplitude]。
 *
 * `nowMs` 允许为负（测试/模拟时钟可能从 0 之前起算），结果依然确定：
 * 相位只由 nowMs 决定，不依赖"第一次调用的时刻"。
 */
export function oscillate(nowMs: number, config: OscillatorConfig): number {
  if (!Number.isFinite(nowMs)) return 0
  if (!Number.isFinite(config.frequencyHz) || !Number.isFinite(config.amplitude)) return 0
  const phase = Number.isFinite(config.phase ?? 0) ? (config.phase ?? 0) : 0
  const angle = (nowMs / 1000) * config.frequencyHz * TAU + phase
  return config.amplitude * Math.sin(angle)
}

/**
 * 呼吸起伏：返回 0..1。
 *
 * 用升余弦 (1 - cos(2πt/T))/2 而不是 sin：
 * - 值域天然 [0,1]，可以直接映射成 scaleX/scaleY 的"满/空"比例；
 * - 起止导数为 0，吸满与呼尽两个转折点不会有折角。
 * 睡眠时由调用方传入更长的 periodMs（puppet 原本用 1.7 倍），本函数不判断状态。
 */
export function breathe(nowMs: number, periodMs: number = DEFAULT_BREATH_PERIOD_MS): number {
  if (!Number.isFinite(nowMs)) return 0
  const period = Number.isFinite(periodMs) && periodMs > 0 ? periodMs : DEFAULT_BREATH_PERIOD_MS
  const raw = 0.5 - 0.5 * Math.cos((nowMs / period) * TAU)
  return raw <= 0 ? 0 : raw >= 1 ? 1 : raw
}

/**
 * 鱼鳍摆动角度（度）。
 *
 * energy 语义（与 puppet.ts 的 finEnergy 对齐）：
 * - 0：完全不动（睡眠/深度休息）；
 * - 1：常态游动；
 * - >1：兴奋、生气、被拖动，摆幅与频率同时提高。
 *
 * 返回单侧角度；左右鳍反相由调用方处理（左 sin(φ)，右 sin(φ+π) 或直接取反），
 * 这样本函数保持无状态、无需成对调用。
 */
export function finSway(
  nowMs: number,
  energy: number,
  amplitudeDeg: number = DEFAULT_FIN_AMPLITUDE_DEG,
): number {
  if (!Number.isFinite(nowMs)) return 0
  const level = clamp(energy, 0, MAX_FIN_ENERGY)
  const maxAmplitude = clamp(amplitudeDeg, 0, 90)
  if (level <= 0 || maxAmplitude <= 0) return 0
  const frequencyHz = FIN_BASE_FREQUENCY_HZ + level * FIN_FREQUENCY_PER_ENERGY
  return maxAmplitude * level * Math.sin((nowMs / 1000) * frequencyHz * TAU)
}

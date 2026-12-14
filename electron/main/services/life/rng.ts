// 可注入的确定性伪随机源（SPECIFICATION 7.2「测试必须支持固定随机种子」、AGENTS.md 5.2/5.3）。
//
// 为什么不用 Math.random：生命模拟必须可复现——同一个存档、同一串输入，重放出来的序列必须
// 一致，否则 Phase 4 验收里的"随机种子能够复现测试"不成立，线上出现"行为怪怪的"也没法复现。
// 所以凡是要随机性的模块（BehaviorEngine 的评分噪声、未来的生活事件）都只接受注入的 rng。
//
// 为什么选 mulberry32 家族：状态只有一个 32 位整数，只用 >>> / ^ / Math.imul 这类整数运算，
// 不依赖浮点舍入差异，因此同一种子在任何平台、任何 Node 版本上都给出同一序列；统计质量足够
// 用于"让行为看起来不那么机械"，但不用于任何安全用途（不可作为 token / 密钥来源）。

/** 随机源：每次调用返回 [0,1) 内的一个有限数；同一种子必然给出同一序列。 */
export type Rng = () => number

/** 2^32：mulberry32 的状态空间，用来把 32 位整数折算成 [0,1)。 */
const U32 = 4_294_967_296

/** 非法种子（NaN / Infinity）的稳定退化值：取黄金分割常数，避免退化成 0 后与种子 0 重合。 */
const FALLBACK_SEED = 0x9e3779b9

/** FNV-1a 32 位哈希的初始值与质数乘子（RFC 之外的经典参数，纯整数运算）。 */
const FNV_OFFSET_BASIS = 0x811c9dc5
const FNV_PRIME = 0x01000193

/**
 * 创建确定性随机源。
 *
 * @param seed 任意数字；非有限值退化为固定种子（不让一次坏输入污染成 NaN 序列）。
 */
export function createRng(seed: number): Rng {
  let state = normalizeSeed(seed)
  return () => {
    // mulberry32：一次加法推进状态，再做两轮异或-乘法混淆，最后丢弃高位取小数。
    state = (state + 0x6d2b79f5) >>> 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / U32
  }
}

/**
 * 由字符串/数字派生稳定的 32 位种子（用于按会话、日期、宠物 id 分区随机流）。
 *
 * 为什么要独立派生而不是直接用 Date.now()：那样每次启动的"随机生活"都不同，测试无法复现；
 * 用"会话 id / 日期"派生则同一分区得到同一序列，同时不同分区之间互不相关。
 *
 * 类型前缀（"s:" / "n:"）让字符串 "3" 与数字 3 得到不同种子——否则把它们当同一个分区会让
 * 日志里的分区标识不可信。
 */
export function seedFrom(text: string | number): number {
  const input = typeof text === 'number' ? `n:${String(text)}` : `s:${text}`
  let hash = FNV_OFFSET_BASIS
  for (let index = 0; index < input.length; index += 1) {
    // 逐 UTF-16 码元混入：中文、emoji 也稳定（码元序列在任何平台一致）。
    hash ^= input.charCodeAt(index)
    hash = Math.imul(hash, FNV_PRIME)
  }
  return hash >>> 0
}

/**
 * 在 [min, max) 内取整（含 min、不含 max）。
 *
 * 边界约定：
 *   - min / max 允许非整数，按"实际能取到的整数"收缩（ceil(min) 与 floor(max)）；
 *   - 范围为空（max <= min）时返回 min 且**不消耗随机数**，这样调用方的随机序列不会因为
 *     一次空范围查询而整体错位；
 *   - 边界非有限（NaN / Infinity）时返回中性整数 0 且不消耗随机数：那种"区间"本身不可用，
 *     返回 NaN 会把坏值继续往下游传；
 *   - rng 返回 1 / NaN / 负数等越界值时按最近的合法值处理，绝不返回区间外的整数。
 */
export function randomInt(rng: Rng, min: number, max: number): number {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return 0
  const low = Math.ceil(min)
  const high = Math.floor(max)
  if (high <= low) return low
  return low + Math.floor(unitInterval(rng) * (high - low))
}

/** 从数组取一个元素；空数组返回 undefined（不抛错，调用方用 ?? 兜底即可）。 */
export function pick<T>(rng: Rng, items: readonly T[]): T | undefined {
  if (items.length === 0) return undefined
  return items[randomInt(rng, 0, items.length)]
}

// ---------------------------------------------------------------- 内部

/** 把任意数字折叠成 32 位无符号整数（小数截断、负数按 2^32 取模）。 */
function normalizeSeed(seed: number): number {
  if (!Number.isFinite(seed)) return FALLBACK_SEED
  return seed >>> 0
}

/**
 * 把 rng 的输出夹到 [0,1)：
 * 注入的 rng 可能来自用户的调试代码（返回 1、NaN、负数），这里统一收敛，
 * 保证下游"乘以整数范围再 floor"不会越界。
 */
function unitInterval(rng: Rng): number {
  const raw = rng()
  if (!Number.isFinite(raw) || raw <= 0) return 0
  if (raw >= 1) return 1 - Number.EPSILON
  return raw
}

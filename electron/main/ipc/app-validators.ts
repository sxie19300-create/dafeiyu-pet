// Renderer → Main 载荷校验。所有来自渲染进程的数据都视为不可信输入（SPEC 2.3 / 16 章）。

import type {
  AlphaMaskAtlasUpload,
  AlphaMaskPoseUpdate,
  AlphaMaskUpload,
  CharacterHitArea,
  DragCheckpoint,
  HitReport,
  InputSubmit,
  PositionCheckpoint,
  RendererInteraction,
} from '../../../src/shared/contracts.js'
import { LIMITS } from '../../../src/shared/contracts.js'
import { isDropSeverity } from '../../../src/shared/performance.js'

const HIT_AREAS = new Set<CharacterHitArea>(['none', 'head', 'face', 'body', 'fin'])
const INTERACTION_KINDS = new Set([
  'press',
  'release',
  'landed',
  'cancel',
  'request-input',
  'finish-input',
  'poke',
  'interrupt-bubble',
  'cursor-near',
  'feed',
  'play-care',
  'nap',
  'pet-hold',
  'open-settings',
  'toggle-pause',
  'start-pomodoro',
  'context-menu-open',
  'context-menu-close',
  'peek-arrived',
  'peek-retreated',
] as const)

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype
}

function keysEqual(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  const keys = Reflect.ownKeys(value)
  if (keys.length !== allowed.length) return false
  for (const key of keys) {
    if (typeof key !== 'string' || !allowed.includes(key)) return false
  }
  return true
}

function isGeneration(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 2_147_483_647
}

/** 表演计划 id：导演从 1 起单调递增；0、负数、小数、字符串或越界一律拒绝。 */
function isPlanId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 2_147_483_647
}

function isCoordinate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 1_000_000
}

export function isRendererInteraction(value: unknown): value is RendererInteraction {
  if (!isPlainObject(value)) return false
  const kind = value['kind']
  if (typeof kind !== 'string' || !INTERACTION_KINDS.has(kind as never)) return false
  if (kind === 'poke') {
    if (!keysEqual(value, ['kind', 'generation', 'area'])) return false
    const area = value['area']
    return isGeneration(value['generation']) && typeof area === 'string' && HIT_AREAS.has(area as CharacterHitArea) &&
      area !== 'none'
  }
  if (kind === 'landed') {
    if (!keysEqual(value, ['kind', 'generation', 'severity', 'direction'])) return false
    return isGeneration(value['generation']) && isDropSeverity(value['severity']) &&
      (value['direction'] === -1 || value['direction'] === 1)
  }
  if (kind === 'peek-arrived' || kind === 'peek-retreated') {
    if (!keysEqual(value, ['kind', 'generation', 'id'])) return false
    return isGeneration(value['generation']) && isPlanId(value['id'])
  }
  return keysEqual(value, ['kind', 'generation']) && isGeneration(value['generation'])
}

export function isDragCheckpoint(value: unknown): value is DragCheckpoint {
  return isPlainObject(value) && keysEqual(value, ['generation', 'x', 'y']) &&
    isGeneration(value['generation']) && isCoordinate(value['x']) && isCoordinate(value['y'])
}

/**
 * 自主运动的位置检查点（Renderer → Main）。
 *
 * Renderer 负责高频运动，Main 只接收合并后的锚点：坐标必须有限、带代次、带拖动标记，
 * 且不接受额外字段（防止 Renderer 借这个通道塞其他意图进来）。
 */
export function isPositionCheckpoint(value: unknown): value is PositionCheckpoint {
  if (!isPlainObject(value) || !keysEqual(value, ['generation', 'x', 'y', 'dragging'])) return false
  return isGeneration(value['generation']) && isCoordinate(value['x']) && isCoordinate(value['y']) &&
    typeof value['dragging'] === 'boolean'
}

export function isHitReport(value: unknown): value is HitReport {
  if (!isPlainObject(value) || !keysEqual(value, ['generation', 'hit', 'area'])) return false
  const area = value['area']
  const hit = value['hit']
  if (typeof area !== 'string' || !HIT_AREAS.has(area as CharacterHitArea)) return false
  if (typeof hit !== 'boolean') return false
  // 命中则区域必须非 none；未命中则区域必须是 none（两者必须自洽）。
  return hit === (area !== 'none')
}

export function isInputSubmit(value: unknown): value is InputSubmit {
  if (!isPlainObject(value) || !keysEqual(value, ['generation', 'text'])) return false
  const text = value['text']
  if (typeof text !== 'string') return false
  if (text.length > LIMITS.inputChars) return false
  // 拒绝控制字符（保留常规空白）。
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0
    if (code < 0x20 && code !== 0x09 && code !== 0x0a) return false
    if (code === 0x7f) return false
  }
  return isGeneration(value['generation'])
}

/**
 * Alpha Mask 上传的严格校验：固定 64×64、长度必须精确匹配、覆盖率必须是 0–255 的整数、
 * 矩形必须是有限正尺寸。任何不合规的上传都会被丢弃，穿透保持为"全部忽略"的保守状态。
 */
export function isAlphaMaskUpload(value: unknown): value is AlphaMaskUpload {
  if (!isPlainObject(value) || !keysEqual(value, ['generation', 'size', 'data', 'rectDip'])) return false
  if (!isGeneration(value['generation'])) return false
  const size = value['size']
  if (size !== 64) return false
  const raw = value['data']
  // Preload 之后到达 Main 的是 Uint8Array（structured clone），也接受普通数组以便测试。
  let data: Uint8Array | null = null
  if (raw instanceof Uint8Array) data = raw
  else if (Array.isArray(raw)) data = Uint8Array.from(raw as number[])
  if (data === null) return false
  if (data.length !== 64 * 64) return false
  for (const byte of data) {
    if (!Number.isInteger(byte) || byte < 0 || byte > 255) return false
  }
  const rect = value['rectDip']
  return isValidRectDip(rect)
}

function isValidRectDip(rect: unknown): boolean {
  if (!isPlainObject(rect) || !keysEqual(rect, ['x', 'y', 'width', 'height'])) return false
  if (!isCoordinate(rect['x']) || !isCoordinate(rect['y'])) return false
  const width = rect['width']
  const height = rect['height']
  if (typeof width !== 'number' || typeof height !== 'number') return false
  if (!Number.isFinite(width) || !Number.isFinite(height)) return false
  return width > 0 && height > 0 && width <= 8192 && height <= 8192
}

export function isAlphaMaskAtlasUpload(value: unknown): value is AlphaMaskAtlasUpload {
  if (!isPlainObject(value) || !keysEqual(value, ['generation', 'size', 'frames', 'data', 'poseIndex', 'flipped', 'rectDip'])) return false
  if (!isGeneration(value['generation']) || value['size'] !== 64) return false
  const frames = value['frames']
  const poseIndex = value['poseIndex']
  if (typeof frames !== 'number' || !Number.isInteger(frames) || frames < 1 || frames > 32) return false
  if (typeof poseIndex !== 'number' || !Number.isInteger(poseIndex) || poseIndex < 0 || poseIndex >= frames) return false
  if (typeof value['flipped'] !== 'boolean' || !isValidRectDip(value['rectDip'])) return false
  const raw = value['data']
  const data = raw instanceof Uint8Array ? raw : Array.isArray(raw) ? Uint8Array.from(raw as number[]) : null
  if (data === null || data.length !== frames * 64 * 64) return false
  return true
}

export function isAlphaMaskPoseUpdate(value: unknown): value is AlphaMaskPoseUpdate {
  if (!isPlainObject(value) || !keysEqual(value, ['generation', 'poseIndex', 'flipped', 'rectDip'])) return false
  if (!isGeneration(value['generation'])) return false
  const poseIndex = value['poseIndex']
  if (typeof poseIndex !== 'number' || !Number.isInteger(poseIndex) || poseIndex < 0 || poseIndex >= 32) return false
  if (typeof value['flipped'] !== 'boolean') return false
  return isValidRectDip(value['rectDip'])
}

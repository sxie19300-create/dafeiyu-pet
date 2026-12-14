export const target = '9842F67BA531E740AD363F2635E8734BB1168DFC785A1B1565B6802F145728F7'
export const alternate = '0BB8E71F105600BC1A40C265D8BEB19D95C4BAE11F9DB60AA4CD274E820542C4'

export function maskFor(digest: string) {
  if (digest !== target && digest !== alternate) throw Error('unrecognized-target')
  const alpha = new Uint8Array(4096)
  const start = digest === target ? 26 : 20
  for (let y = 2; y < 60; y++) {
    const offset = y * 64
    alpha.fill(y < 4 ? 128 : 255, offset + 4, offset + 60)
    if (y >= 26 && y < 38) alpha.fill(0, offset + start, offset + 38)
  }
  return alpha
}

export type Point = Readonly<{ x: number; y: number }>
export type Pose = Readonly<{
  origin: Point
  anchor: Point
  scale: Point
  degrees: number
  generation: number
}>

// Screen and window coordinates are already calibrated DIP. Never round an
// off-target point back onto the sprite, including on negative monitors.
export function cell(point: Point, pose: Pose) {
  const dx = point.x - pose.origin.x - pose.anchor.x
  const dy = point.y - pose.origin.y - pose.anchor.y
  const angle = pose.degrees * Math.PI / 180
  const { x: sx, y: sy } = pose.scale
  if (![dx, dy, sx, sy, angle].every(Number.isFinite) || sx <= 0 || sy <= 0) return -1
  const x = 64 + (dx * Math.cos(angle) + dy * Math.sin(angle)) / sx
  const y = 64 + (dy * Math.cos(angle) - dx * Math.sin(angle)) / sy
  if (!(x >= 0 && y >= 0 && x < 128 && y < 128)) return -1
  return Math.floor(y / 2) * 64 + Math.floor(x / 2)
}

// Q2 experimental thresholds, not an OS-level hit test.
export function hysteresis(alpha: number, previous: boolean) {
  return Number.isInteger(alpha) && alpha <= 255 && (alpha >= 160 || (alpha > 96 && previous))
}

export class HitModel {
  private readonly alpha: Uint8Array
  private readonly generation: number
  private hit = false
  constructor(digest: string, generation: number) {
    if (!Number.isSafeInteger(generation) || generation < 1) throw Error('generation')
    this.generation = generation
    this.alpha = maskFor(digest)
  }

  sample(point: Point, generation: number, pose: Pose) {
    const index = generation === this.generation && pose.generation === generation ? cell(point, pose) : -1
    this.hit = index >= 0 && hysteresis(this.alpha[index], this.hit)
    return this.hit
  }
}

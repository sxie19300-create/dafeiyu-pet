import type { Point, Strategy, ProbeSnapshot } from './contracts.js'

export type Bounds = Point & Readonly<{ width: number; height: number }>

// One complete cycle is 960 DIP. Derive position from elapsed time so
// dropping a frame or changing the refresh rate cannot change the path.
export function position(center: Point, speed: 120 | 240, elapsedMs: number): Point {
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0 || elapsedMs > Number.MAX_SAFE_INTEGER) {
    throw Error('invalid-clock')
  }
  const distance = (elapsedMs * speed / 1000) % 960
  return { x: center.x + 240 - Math.abs(distance - 480), y: center.y }
}

export function boundsFor(strategy: Strategy, screens: readonly Bounds[], anchor: Point): Bounds {
  if (!screens.length || ![anchor.x, anchor.y].every(Number.isFinite) ||
      screens.some(r => !validBounds(r))) throw Error('layout')
  if (strategy === 'B') return { x: Math.round(anchor.x) - 160, y: Math.round(anchor.y) - 208,
    width: 320, height: 336 }
  if (strategy !== 'A') throw Error('strategy')
  const x = Math.min(...screens.map(r => r.x))
  const y = Math.min(...screens.map(r => r.y))
  return { x, y, width: Math.max(...screens.map(r => r.x + r.width)) - x,
    height: Math.max(...screens.map(r => r.y + r.height)) - y }
}

export type Display = Readonly<{ dip: Bounds; physical: Bounds; scale: number }>

function validBounds(r: Bounds) {
  return [r.x, r.y, r.width, r.height, r.x + r.width, r.y + r.height].every(Number.isSafeInteger) &&
    r.width > 0 && r.height > 0
}

// Never infer ownership from the nearest screen across a gap.
export function convert(point: Point, displays: readonly Display[], from: 'dip' | 'physical'): Point | null {
  const owners = displays.filter(d => {
    const rect = d[from]
    return point.x >= rect.x && point.x < rect.x + rect.width &&
      point.y >= rect.y && point.y < rect.y + rect.height
  })
  if (owners.length !== 1 || displays.some(d => !validBounds(d.dip) || !validBounds(d.physical) ||
      d.scale <= 0 || !Number.isFinite(d.scale))) return null
  const d = owners[0]
  const dest = from === 'dip' ? d.physical : d.dip
  const ratio = from === 'dip' ? d.scale : 1 / d.scale
  const x = dest.x + (point.x - d[from].x) * ratio
  const y = dest.y + (point.y - d[from].y) * ratio
  if (!(x >= dest.x && x < dest.x + dest.width && y >= dest.y && y < dest.y + dest.height)) return null
  return { x, y }
}

export function viewport(point: Point, content: Bounds, inner: Point, from: 'dip' | 'css'): Point {
  if (!validBounds(content) || ![inner.x, inner.y, point.x, point.y].every(Number.isFinite) ||
    inner.x <= 0 || inner.y <= 0) throw Error('viewport')
  return from === 'dip'
    ? { x: (point.x - content.x) * inner.x / content.width, y: (point.y - content.y) * inner.y / content.height }
    : { x: content.x + point.x * content.width / inner.x, y: content.y + point.y * content.height / inner.y }
}

// Between checkpoints B predicts the scheduled window delta. This cannot
// measure actual setBounds latency. W1 must compare with the real origin.
export class ViewClock {
  private snapshot?: ProbeSnapshot
  private received = 0

  accept(next: ProbeSnapshot, now: number): boolean {
    const s = this.snapshot
    if (!Number.isFinite(now) || !Number.isFinite(next.elapsedMs) || next.elapsedMs < 0 ||
        next.elapsedMs > Number.MAX_SAFE_INTEGER) return false
    if (s && (next.generation < s.generation || (next.generation === s.generation &&
        (next.version <= s.version || next.elapsedMs < s.elapsedMs)))) return false
    if (!s || next.generation !== s.generation || next.elapsedMs !== s.elapsedMs) this.received = now
    this.snapshot = next
    return true
  }

  local(now: number): Point {
    const s = this.snapshot
    if (!s) throw Error('uninitialized')
    const at = Math.min(Number.MAX_SAFE_INTEGER, s.elapsedMs + Math.max(0, now - this.received))
    const p = position(s.center, s.speed, at)
    const scheduledX = (t: number) => Math.round(position(s.center, s.speed,
      Math.floor(t * s.moveHz / 1000) * 1000 / s.moveHz).x)
    const delta = s.strategy === 'B' ? scheduledX(at) - scheduledX(s.elapsedMs) : 0
    return { x: p.x - s.origin.x - delta, y: p.y - s.origin.y }
  }
}

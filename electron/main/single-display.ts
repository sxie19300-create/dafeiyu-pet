import type { Strategy } from '../../src/shared/contracts.js'
import { boundsFor, position, type Bounds } from '../../src/shared/motion.js'

export type LayoutSample = Readonly<{
  paths: number
  monitors: number
  displays: number
  // Verified identity of the active output, not its friendly name.
  identity: string
  mappingVerified: boolean
  primary: boolean
  physical: Bounds
  bounds: Bounds
  workArea: Bounds
  scaleFactor: number
  rotation: number
}>

function valid(r: Bounds) {
  return r.width > 0 && r.height > 0 &&
    [r.x,r.y,r.width,r.height,r.x+r.width,r.y+r.height].every(Number.isSafeInteger)
}

function admissible(s: LayoutSample) {
  if (s.paths !== 1 || s.monitors !== 1 || s.displays !== 1 || s.primary !== true ||
      s.mappingVerified !== true || typeof s.identity !== 'string' || !s.identity.trim() ||
      !Number.isFinite(s.scaleFactor) || s.scaleFactor <= 0 || ![0,90,180,270].includes(s.rotation) ||
      !valid(s.bounds) || !valid(s.physical) || !valid(s.workArea)) return false
  const { bounds: b, workArea: w, physical: p, scaleFactor: scale } = s
  // At most one rounded DIP difference between the two reported extents.
  return p.x === 0 && p.y === 0 && b.x === 0 && b.y === 0 &&
    Math.abs(p.width / scale - b.width) <= 1 && Math.abs(p.height / scale - b.height) <= 1 &&
    w.x >= b.x && w.y >= b.y && w.x+w.width <= b.x+b.width && w.y+w.height <= b.y+b.height &&
    w.width >= 800 && w.height >= 416
}

function fingerprint(s: LayoutSample) {
  return JSON.stringify([s.identity, s.scaleFactor, s.rotation,
    ...[s.physical,s.bounds,s.workArea].map(r => [r.x,r.y,r.width,r.height])])
}

// One selected strategy per round. Layout readiness is only a prerequisite
// for the hidden checks. This class never grants visibility or keyboard focus.
export class SingleDisplay {
  private revision = 1
  private previous?: string
  private layout?: LayoutSample
  private readonly strategy: Strategy
  private readonly reset: () => void

  constructor(strategy: Strategy, reset: () => void) {
    this.strategy = strategy
    this.reset = reset
  }
  get generation() { return this.revision }

  invalidate() {
    this.revision++
    this.previous = undefined
    this.layout = undefined
    this.reset()
  }

  observe(sample: LayoutSample | null, generation: number) {
    if (generation !== this.revision) return false
    if (!sample || !admissible(sample)) {
      this.invalidate()
      return false
    }
    const key = fingerprint(sample)
    if (this.previous !== key) {
      if (this.previous !== undefined) this.invalidate()
      this.previous = key
      return false
    }
    this.layout = structuredClone(sample)
    return true
  }

  frame(generation: number, elapsedMs: number, speed: 120 | 240, moveHz: 10 | 20) {
    if (!this.layout || generation !== this.revision) throw Error('layout-unavailable')
    const w = this.layout.workArea
    const center = {x:w.x+w.width/2, y:w.y+w.height/2}
    const at = Math.floor(elapsedMs * moveHz / 1000) * 1000 / moveHz
    const anchor = position(center,speed,elapsedMs)
    const windowAnchor = this.strategy === 'B' ? position(center,speed,at) : anchor
    return { center, anchor, windowAnchor, bounds: boundsFor(this.strategy,[this.layout.bounds],windowAnchor) }
  }
}

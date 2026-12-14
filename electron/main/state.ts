import type { Interaction, ProbeSnapshot, Strategy, Point } from '../../src/shared/contracts.js'

export function strategyFrom(argv: readonly string[]): Strategy {
  const options = argv.filter(arg => /^--strategy/i.test(arg))
  if (options.length !== 1) throw Error('strategy')
  if (options[0] === '--strategy=A') return 'A'
  if (options[0] === '--strategy=B') return 'B'
  throw Error('strategy')
}

function interaction(raw: unknown, generation: number): raw is Interaction {
  if (typeof raw !== 'object' || !raw || Object.getPrototypeOf(raw) !== Object.prototype ||
      Reflect.ownKeys(raw).length !== 2) return false
  const kind: unknown = Object.getOwnPropertyDescriptor(raw, 'kind')?.value
  return Object.getOwnPropertyDescriptor(raw, 'generation')?.value === generation &&
    (kind === 'press' || kind === 'release' || kind === 'cancel' ||
      kind === 'request-input' || kind === 'finish-input')
}

// One instance per probe window. No renderer-supplied positions, dialogue,
// behavior instructions or clock updates are accepted.
export class ProbeState {
  private state: ProbeSnapshot
  constructor(strategy: Strategy, origin: Point, center: Point) {
    this.state = { strategy, version: 1, generation: 1, eventWatermark: 0, mode: 'none',
      origin: { ...origin }, center: { ...center }, elapsedMs: 0, speed: 120, fps: 60, moveHz: 10,
      hunger: 37, bond: 41, emotion: 'curious', behavior: 'wander' }
  }

  read(): ProbeSnapshot { return structuredClone(this.state) }

  checkpoint(elapsedMs: number, origin: Point) {
    if (!Number.isFinite(elapsedMs) || elapsedMs > Number.MAX_SAFE_INTEGER || elapsedMs < this.state.elapsedMs ||
        !Number.isSafeInteger(origin.x) || !Number.isSafeInteger(origin.y)) throw Error('checkpoint')
    this.state = { ...this.state, version: this.state.version + 1, elapsedMs, origin: { ...origin } }
  }

  detach() {
    this.state = { ...this.state, generation: this.state.generation + 1,
      version: this.state.version + 1, mode: 'none', eventWatermark: this.state.eventWatermark + 1 }
  }

  act(value: unknown, allowed: boolean) {
    const s = this.state
    if (allowed !== true || !interaction(value, s.generation)) return false
    let mode: ProbeSnapshot['mode']
    if (value.kind === 'press' && s.mode === 'none') mode = 'dragged'
    else if (value.kind === 'request-input' && s.mode === 'none') mode = 'chat-input'
    else if ((value.kind === 'release' && s.mode === 'dragged') ||
      (value.kind === 'finish-input' && s.mode === 'chat-input') ||
      (value.kind === 'cancel' && s.mode !== 'none')) mode = 'none'
    else return false
    this.state = { ...s, mode, version: s.version + 1, eventWatermark: s.eventWatermark + 1 }
    return true
  }
}

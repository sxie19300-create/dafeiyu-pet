// Reference model for closed, synthetic fixtures only. No desktop or IPC access.
// The collector must prove scope and identity independently. No live "safe" override.
export type Rect = Readonly<{ x: number; y: number; w: number; h: number }>
type Evidence = Rect & { c: number; u: number }
type Global = 'safe' | 'candidate' | 'unknown'
const max = 0x7fffffff
const integer = (n: number, min = 0, limit = max) =>
  Number.isInteger(n) && n >= min && n <= limit && !Object.is(n, -0)

function valid(r: Rect): boolean {
  return integer(r.x, -max - 1) && integer(r.y, -max - 1) &&
    integer(r.w, 1) && integer(r.h, 1) && r.x + r.w <= max && r.y + r.h <= max
}
function intersects(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
}
function covers(r: Rect, s: Rect): boolean {
  return intersects(r, s) && r.x <= s.x + 2 && r.y <= s.y + 2 &&
    r.x + r.w >= s.x + s.w - 2 && r.y + r.h >= s.y + s.h - 2
}
const key = (r: Rect) => [r.x, r.y, r.w, r.h].join(',')
function topology(screens: readonly Rect[]): string {
  if (!screens.length) throw Error('empty')
  screens.forEach((r, i) => {
    const prev = screens[i - 1]
    if (!valid(r) || (prev && (prev.x > r.x || (prev.x === r.x && prev.y >= r.y))) ||
        screens.slice(0, i).some(other => intersects(other, r))) throw Error('layout')
  })
  return screens.map(key).join('/')
}

// Only definitely excluded/minimized windows may be omitted by a fixture.
// null models failed geometry. No foreground or occlusion parameter exists.
export function classify(screens: readonly Rect[], windows: readonly (readonly [Rect, Rect] | null)[]) {
  topology(screens)
  const result = screens.map(r => ({ ...r, c: 0, u: 0 }))
  let cross = false
  for (const pair of windows) {
    const usable = pair?.filter(r => r && valid(r)) ?? []
    for (const rect of usable) {
      const hits = result.filter(s => intersects(rect, s))
      if (hits.length > 1) cross = true
      for (const s of hits) if (covers(rect, s)) s.c = 1
    }
    if (!pair || usable.length !== 2) {
      for (const s of result) s.u = 6
      continue
    }
    const [frame, client] = pair
    const touched = result.filter(s => intersects(frame, s) || intersects(client, s))
    const inconsistent = !intersects(frame, client) || touched.length === 0 ||
      client.x < frame.x - 2 || client.y < frame.y - 2 ||
      client.x + client.w > frame.x + frame.w + 2 || client.y + client.h > frame.y + frame.h + 2
    for (const s of result) {
      const outer = covers(frame, s)
      const inner = covers(client, s)
      if (inconsistent || outer !== inner || intersects(frame, s) !== intersects(client, s)) s.u = 6
    }
  }
  return { screens: result, cross }
}

function parseScreens(raw: string): Evidence[] {
  if (!raw) return []
  const rows = raw.split('/').map((part, i) => {
    const numbers = part.split(',').map(Number)
    const [id, x, y, w, h, c, u] = numbers
    if (numbers.length !== 7 || numbers.join(',') !== part || id !== i + 1 ||
        !integer(c, 0, 1) || !integer(u, 0, 7)) throw Error('screen')
    return { x, y, w, h, c, u }
  })
  topology(rows)
  return rows
}

const prefix = ['v', 'type', 'sid', 'seq']
const fields = {
  hello: [...prefix, 'mainPid', 'hwnd'],
  ready: prefix, poll: prefix, stop: prefix,
  sample: [...prefix, 'layout', 'changed', 'complete', 'cross', 'unclassified', 'screens', 'global', 'reason']
} as const

// One complete LF-terminated frame. Every legal v3 token is ASCII.
// Read raw keys before constructing an object. Reject escaped or repeated keys.
function tokens(line: string): Map<string, string> {
  if (line.length > 512 || !line.endsWith('\n') || /[^\t\x20-\x7e]/.test(line.slice(0,-1))) {
    throw Error('framing')
  }
  let pos = 0
  const out = new Map<string, string>()
  function space() {
    while (line[pos] === ' ' || line[pos] === '\t') pos++
  }
  function take(ch: string) {
    space()
    if (line[pos++] !== ch) throw Error('syntax')
    space()
  }
  function quoted() {
    if (line[pos++] !== '"') throw Error('string')
    const start = pos
    while (pos < line.length && line[pos] !== '"') {
      if (line[pos] === '\\' || line[pos] === '\t') throw Error('escape')
      pos++
    }
    if (pos >= line.length) throw Error('unterminated')
    return line.slice(start, pos++)
  }
  take('{')
  for (;;) {
    const k = quoted()
    if (out.has(k)) throw Error('duplicate')
    take(':')
    const start = pos
    if (line[pos] === '"') quoted()
    else while (pos < line.length && /[a-z0-9]/.test(line[pos])) pos++
    out.set(k, line.slice(start, pos))
    space()
    if (line[pos] !== ',') break
    take(',')
  }
  take('}')
  if (pos !== line.length - 1) throw Error('trailing')
  return out
}

export function decode(line: string) {
  const m = tokens(line)
  const str = (k: string) => {
    const t = m.get(k)
    if (!t || !t.startsWith('"')) throw Error(k)
    return t.slice(1, -1)
  }
  const num = (k: string, min = 0, limit = max) => {
    const t = m.get(k)
    const n = Number(t)
    if (String(n) !== t || !integer(n, min, limit)) throw Error(k)
    return n
  }
  const flag = (k: string) => {
    const t = m.get(k)
    if (t !== 'true' && t !== 'false') throw Error(k)
    return t === 'true'
  }
  const type = str('type')
  if (type !== 'hello' && type !== 'ready' && type !== 'poll' &&
      type !== 'sample' && type !== 'stop') throw Error('type')
  const names = [...m.keys()]
  if (names.length !== fields[type].length || names.some((k,i) => fields[type][i] !== k)) {
    throw Error('schema')
  }
  const sid = str('sid')
  const seq = num('seq')
  if (num('v') !== 3 || !/^[a-f0-9]{32}$/.test(sid) ||
      (seq === 0) !== (type === 'hello' || type === 'ready')) throw Error('envelope')
  if (type === 'hello') {
    const hwnd = str('hwnd')
    if (!/^[a-f0-9]{16}$/.test(hwnd) || /^0+$/.test(hwnd)) throw Error('hwnd')
    return { type, sid, seq, mainPid: num('mainPid', 1, 0xffffffff), hwnd } as const
  }
  if (type !== 'sample') return { type, sid, seq } as const
  const layout = num('layout', 1)
  const changed = flag('changed')
  const complete = flag('complete')
  const cross = flag('cross')
  const unclassified = flag('unclassified')
  const screens = parseScreens(str('screens'))
  const reason = num('reason', 0, 7)
  const unknown = screens.map(s => s.u).filter(n => n !== 0)
  if (complete !== (reason === 0) || (!screens.length && complete) ||
      (screens.length && reason !== (unknown.length ? Math.min(...unknown) : 0)) ||
      (changed && screens.some(s => s.u !== 1 && s.u !== 2)) ||
      (complete && (changed || unclassified || (cross && screens.length < 2)))) throw Error('evidence')
  const global: Global = !complete ? 'unknown' : screens.some(s => s.c === 1) ? 'candidate' : 'safe'
  if (str('global') !== global) throw Error('aggregate')
  return { type, sid, seq, layout, changed, complete, cross, unclassified, screens, global, reason } as const
}

// One instance per successfully bound synthetic session. Each step represents
// exactly one scheduled poll slot. A missed slot is explicit, never a safe vote.
export type Slot = Readonly<{
  frame: string | null
  expected: readonly Rect[]
  localGeneration: number
  interrupted: boolean
  scopeProven: boolean
}>
export type Intent = Readonly<{
  wantsDisplay: boolean
  manualHidden: boolean
  paused: boolean
  fault: boolean
  jobVerified: boolean
  fresh: boolean
}>

export class SafetyModel {
  private readonly sid: string
  private seq = 0
  private layout = 0
  private generation = 0
  private map = ''
  private count = 0
  private failed = false

  constructor(sid: string) {
    this.sid = sid
  }

  accept(slot: Slot, intent: Intent) {
    if (slot.frame === null || this.failed) {
      this.failed = true
      this.count = 0
      return { count: 0, permitted: false }
    }
    try {
      const s = decode(slot.frame)
      if (s.type !== 'sample' || s.sid !== this.sid || s.seq !== this.seq + 1 ||
          s.layout < this.layout || !integer(slot.localGeneration, 1) ||
          slot.localGeneration < this.generation) throw Error('session')
      const map = topology(slot.expected)
      const stable = this.layout === s.layout && map === this.map &&
        this.generation === slot.localGeneration && !s.changed
      if (s.screens.length && topology(s.screens) !== map) throw Error('mismatch')
      if (!this.seq && (!s.changed || s.layout !== 1)) throw Error('initial')
      // A topology revision is not a vote. The same screen count may mask
      // a replacement monitor; a silent geometry change is a protocol fault.
      if (this.seq && !s.changed && (s.layout !== this.layout || map !== this.map)) {
        throw Error('silent-change')
      }
      if (this.seq && map !== this.map && s.layout === this.layout) throw Error('stale-layout')
      this.seq = s.seq
      this.map = map
      this.layout = s.layout
      this.generation = slot.localGeneration
      this.count = stable && slot.interrupted === false && slot.scopeProven === true &&
        intent.fresh === true && s.global === 'safe' ? Math.min(3, this.count + 1) : 0
    } catch {
      this.failed = true
      this.count = 0
    }
    return {
      count: this.count,
      permitted: this.count === 3 && intent.wantsDisplay === true && intent.manualHidden === false &&
        intent.paused === false && intent.fault === false && intent.jobVerified === true
    }
  }
}

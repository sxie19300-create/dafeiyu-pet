import { decode } from './coverage-fixture.js'

// The wire budget includes LF. Buffer bytes, never partial UTF-8 characters.
export class Lines {
  private readonly bytes = new Uint8Array(512)
  private used = 0
  private closed = false

  push(chunk: Uint8Array, receive: (line: string) => void) {
    if (this.closed) throw Error('closed')
    try {
      for (const byte of chunk) {
        if (byte === 13) throw Error('CR')
        this.bytes[this.used++] = byte
        if (this.used === 3 && this.bytes[0] === 239 && this.bytes[1] === 187 && byte === 191) {
          throw Error('BOM')
        }
        if (byte === 10) {
          if (this.used === 1) throw Error('empty')
          const line = new TextDecoder('utf-8', { fatal: true }).decode(this.bytes.subarray(0, this.used))
          this.used = 0
          receive(line)
        } else if (this.used === 512) throw Error('overflow')
      }
    } catch {
      this.closed = true
      throw Error('invalid-stream')
    }
  }

  get partial() { return this.used !== 0 }

  end() {
    this.closed = true
    if (this.used) throw Error('truncated')
  }
}

// Synthetic Main-side clock. One instance per bound child. Caller supplies
// elapsed milliseconds since hello and ticks even while the pipe is silent.
export class Exchange {
  private readonly lines = new Lines()
  private readonly sid: string
  private readonly child: object
  private now = 0
  private ready = false
  private lastReply = 0
  private next = 0
  private pending: number | undefined
  private seq = 0
  private dead = false
  private missed = false
  private interruptedAtSend = false

  constructor(sid: string, child: object) {
    if (!/^[a-f0-9]{32}$/.test(sid) || !child) throw Error('binding')
    this.sid = sid
    this.child = child
  }

  private fail(): never {
    this.dead = true
    throw Error('invalid-session')
  }

  tick(at: number) {
    if (this.dead || !Number.isFinite(at) || at < this.now) this.fail()
    this.now = at
    if (!this.ready) {
      if (at >= 5000) this.fail()
      return false
    }
    if (at - this.lastReply >= 1000 || (this.pending !== undefined && at - this.pending >= 1000)) this.fail()
    if (at >= this.next + 250 || (at >= this.next && this.pending !== undefined)) this.missed = true
    return this.missed
  }

  poll(at: number) {
    this.tick(at)
    if (!this.ready || this.pending !== undefined || at < this.next || this.seq >= 0x7ffffffe) this.fail()
    this.interruptedAtSend = this.missed
    this.missed = false
    this.next += (1 + Math.floor((at - this.next) / 250)) * 250
    this.pending = at
    return { seq: ++this.seq, interrupted: this.interruptedAtSend }
  }

  receive(at: number, source: object, bytes: Uint8Array, channel: 'stdout' | 'stderr' = 'stdout') {
    if (source !== this.child) return // detached callback from an older instance
    this.tick(at)
    if (!bytes.length) return
    if (channel !== 'stdout' || (this.ready && this.pending === undefined)) this.fail()
    let sample: { frame: string; interrupted: boolean } | undefined
    try {
      this.lines.push(bytes, frame => {
        const message = decode(frame)
        if (message.sid !== this.sid || message.seq !== this.seq) this.fail()
        if (!this.ready) {
          if (message.type !== 'ready') this.fail()
          this.ready = true
          this.next = at
        } else {
          if (message.type !== 'sample' || this.pending === undefined) this.fail()
          sample = { frame, interrupted: this.interruptedAtSend || this.missed }
          this.pending = undefined
        }
        this.lastReply = at
      })
      if (this.ready && this.pending === undefined && this.lines.partial) this.fail()
    } catch {
      this.fail()
    }
    return sample
  }

  disconnected(): never { return this.fail() }
}

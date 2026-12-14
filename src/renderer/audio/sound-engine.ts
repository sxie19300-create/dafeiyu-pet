// 轻量化纯 Web Audio API 程序化音效引擎（零外部音频资源包、零网络请求）。
// 默认遵循静音/安静模式/全屏隐藏，静音时挂起 AudioContext 零后台开销。

export type SoundCue = 'poke' | 'bubble' | 'feed' | 'play' | 'pet' | 'drop'

export class SoundEngine {
  private ctx: AudioContext | null = null
  private enabled = false

  setEnabled(next: boolean): void {
    this.enabled = next
    if (!next && this.ctx && this.ctx.state === 'running') {
      void this.ctx.suspend().catch(() => undefined)
    }
  }

  play(cue: SoundCue): void {
    if (!this.enabled || typeof AudioContext === 'undefined') return
    try {
      if (this.ctx === null) this.ctx = new AudioContext()
      if (this.ctx.state === 'suspended') void this.ctx.resume().catch(() => undefined)
      const now = this.ctx.currentTime
      const osc = this.ctx.createOscillator()
      const gain = this.ctx.createGain()
      osc.connect(gain)
      gain.connect(this.ctx.destination)
      if (cue === 'poke' || cue === 'bubble') {
        osc.type = 'sine'
        osc.frequency.setValueAtTime(cue === 'poke' ? 520 : 660, now)
        osc.frequency.exponentialRampToValueAtTime(cue === 'poke' ? 780 : 920, now + 0.08)
        gain.gain.setValueAtTime(0.06, now)
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.1)
        osc.start(now); osc.stop(now + 0.11)
      } else if (cue === 'feed' || cue === 'play') {
        osc.type = 'triangle'
        osc.frequency.setValueAtTime(440, now)
        osc.frequency.setValueAtTime(587, now + 0.06)
        osc.frequency.setValueAtTime(784, now + 0.12)
        gain.gain.setValueAtTime(0.07, now)
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.22)
        osc.start(now); osc.stop(now + 0.23)
      } else {
        osc.type = 'sine'
        osc.frequency.setValueAtTime(cue === 'pet' ? 360 : 280, now)
        osc.frequency.exponentialRampToValueAtTime(cue === 'pet' ? 480 : 190, now + 0.14)
        gain.gain.setValueAtTime(0.05, now)
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.16)
        osc.start(now); osc.stop(now + 0.17)
      }
    } catch { /* 自动播放策略受限时静默忽略 */ }
  }

  dispose(): void {
    const ctx = this.ctx
    this.ctx = null
    if (ctx) void ctx.close().catch(() => undefined)
  }
}

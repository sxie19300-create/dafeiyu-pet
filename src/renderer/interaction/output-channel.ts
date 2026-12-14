// V1 文字气泡输出通道实现（SPEC 12.2 IOutputChannel）。
// 支持 onStart / onProgress / onEnd / interrupt，驱动气泡表现与统一 mouthOpen 口型参数；
// 未来扩展 TTS 与音频振幅口型时实现同一 IOutputChannel 接口。

import type {
  BubbleSnapshot,
  IOutputChannel,
  OutputChannelEvents,
  Point,
} from '../../shared/contracts.js'
import { BubbleView } from '../bubble.js'

export class BubbleOutputChannel implements IOutputChannel {
  private readonly view: BubbleView
  private readonly subscribers = new Set<OutputChannelEvents>()
  private activeId: number | null = null
  private localSeq = 0

  constructor(view: BubbleView = new BubbleView()) {
    this.view = view
  }

  mount(root: HTMLElement): void {
    this.view.mount(root)
  }

  get isVisible(): boolean {
    return this.view.isVisible
  }

  /** 快照同步：触发 onStart / onProgress / onEnd 回调。 */
  syncSnapshot(bubble: BubbleSnapshot | null, characterAnchor: Point): void {
    if (bubble === null) {
      if (this.activeId !== null) {
        const ended = this.activeId
        this.activeId = null
        this.emitEnd(ended, false)
      }
      this.view.sync(null, characterAnchor)
      return
    }
    if (bubble.id !== this.activeId) {
      if (this.activeId !== null) this.emitEnd(this.activeId, true)
      this.activeId = bubble.id
      this.emitStart(bubble.id, bubble.text)
    }
    const progress = bubble.progress ?? 0
    const mouthOpen = progress < 0.75 ? 0.35 : 0
    this.emitProgress(bubble.id, progress, mouthOpen)
    this.view.sync(bubble, characterAnchor)
  }

  place(presented: Point, viewport: Readonly<{ width: number; height: number }>): void {
    this.view.place(presented, viewport)
  }

  speak(text: string, _durationMs?: number): number {
    this.localSeq += 1
    const id = this.localSeq
    this.activeId = id
    this.emitStart(id, text)
    return id
  }

  interrupt(): boolean {
    if (this.activeId === null) return false
    const id = this.activeId
    this.activeId = null
    this.view.hide()
    this.emitEnd(id, true)
    return true
  }

  subscribe(events: OutputChannelEvents): () => void {
    this.subscribers.add(events)
    return () => {
      this.subscribers.delete(events)
    }
  }

  reset(): void {
    this.activeId = null
    this.view.reset()
  }

  dispose(): void {
    this.subscribers.clear()
    this.activeId = null
    this.view.dispose()
  }

  private emitStart(id: number, text: string): void {
    for (const sub of [...this.subscribers]) sub.onStart?.(id, text)
  }

  private emitProgress(id: number, progress: number, mouthOpen: number): void {
    for (const sub of [...this.subscribers]) sub.onProgress?.(id, progress, mouthOpen)
  }

  private emitEnd(id: number, interrupted: boolean): void {
    for (const sub of [...this.subscribers]) sub.onEnd?.(id, interrupted)
  }
}

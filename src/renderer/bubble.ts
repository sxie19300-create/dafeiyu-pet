// 文字气泡（SPECIFICATION 12.2 的 V1 输出通道）。
//
// 显隐与自动消失完全由 Main 驱动：快照 bubble 非空就显示，变 null 就隐藏；
// 这里只做“锚点 + 角色当前位置”的贴附与视口内夹取，不改任何权威状态。
// 文本只用 textContent 写入，禁止 innerHTML 拼接。

import type { BubbleSnapshot, Point } from '../shared/contracts.js'

/** 气泡离视口边缘的最小留白（DIP）。 */
const VIEWPORT_PADDING_DIP = 8

export class BubbleView {
  private readonly el: HTMLDivElement = document.createElement('div')
  private readonly textEl: HTMLSpanElement = document.createElement('span')
  private visible = false
  private currentId = -1
  /** 锚点相对角色锚点的偏移；角色插值移动时气泡跟着走。 */
  private offset: Point = { x: 0, y: 0 }
  /** 缓存气泡尺寸，避免每帧在 place() 中读 offsetWidth/offsetHeight 触发同步 reflow。 */
  private cachedWidth = 80
  private cachedHeight = 28
  private lastPlacedX = Number.NaN
  private lastPlacedY = Number.NaN
  private observer: ResizeObserver | null = null
  private lastShownAt = Number.NEGATIVE_INFINITY

  constructor(onInterrupt?: () => void) {
    this.el.id = 'bubble'
    this.el.className = 'bubble'
    this.el.setAttribute('role', 'status')
    this.el.setAttribute('aria-live', 'polite')
    this.el.hidden = true
    this.el.style.pointerEvents = 'auto'
    this.el.style.cursor = 'pointer'
    if (onInterrupt) {
      this.el.addEventListener('click', event => {
        event.stopPropagation()
        onInterrupt()
      })
    }
    this.textEl.className = 'bubble-text'
    this.el.append(this.textEl)
  }

  mount(root: HTMLElement): void {
    root.append(this.el)
    if (typeof ResizeObserver === 'function' && this.observer === null) {
      this.observer = new ResizeObserver(entries => {
        const entry = entries[0]
        if (!entry) return
        const box = entry.borderBoxSize?.[0]
        const w = box ? box.inlineSize : entry.contentRect.width
        const h = box ? box.blockSize : entry.contentRect.height
        if (w > 0) this.cachedWidth = w
        if (h > 0) this.cachedHeight = h
      })
      this.observer.observe(this.el)
    }
  }

  get isVisible(): boolean {
    return this.visible
  }

  /** 气泡是否处于刚弹出淡入的短窗口内（仅此期间需要 60 FPS，不长期锁高帧率）。 */
  isAnimatingIn(nowMs: number, windowMs = 350): boolean {
    return this.visible && nowMs - this.lastShownAt < windowMs
  }

  /** 快照驱动的内容同步；characterAnchor 是快照里的角色锚点（窗口 DIP）。 */
  sync(bubble: BubbleSnapshot | null, characterAnchor: Point): void {
    if (!bubble) {
      this.hide()
      return
    }
    this.offset = {
      x: bubble.anchor.x - characterAnchor.x,
      y: bubble.anchor.y - characterAnchor.y,
    }
    if (bubble.id !== this.currentId) {
      this.currentId = bubble.id
      this.lastShownAt = typeof performance !== 'undefined' ? performance.now() : Date.now()
      this.lastPlacedX = Number.NaN
      this.lastPlacedY = Number.NaN
      // 新气泡重新触发淡入（同一条文本也允许再次弹出）。
      this.el.classList.remove('visible')
      this.textEl.textContent = bubble.text
      this.el.hidden = false
      // 仅在文本变更时同步测量一次尺寸并缓存，热路径 place() 零 reflow。
      const measuredW = this.el.offsetWidth
      const measuredH = this.el.offsetHeight
      if (measuredW > 0) this.cachedWidth = measuredW
      if (measuredH > 0) this.cachedHeight = measuredH
      this.el.classList.add('visible')
    }
    this.el.hidden = false
    this.visible = true
  }

  /** 逐帧跟随角色：presented 是插值后的角色锚点（窗口 DIP）；热路径零布局读取。 */
  place(presented: Point, viewport: Readonly<{ width: number; height: number }>): void {
    if (!this.visible) return
    const width = Number.isFinite(viewport.width) ? viewport.width : 0
    const height = Number.isFinite(viewport.height) ? viewport.height : 0
    const halfWidth = Math.max(40, this.cachedWidth / 2)
    const bubbleHeight = Math.max(28, this.cachedHeight)
    let x = presented.x + this.offset.x
    let y = presented.y + this.offset.y
    if (width > VIEWPORT_PADDING_DIP * 2) {
      const minX = Math.min(width / 2, halfWidth + VIEWPORT_PADDING_DIP)
      const maxX = Math.max(width / 2, width - halfWidth - VIEWPORT_PADDING_DIP)
      x = Math.min(Math.max(x, minX), maxX)
    }
    if (height > VIEWPORT_PADDING_DIP) {
      const minY = bubbleHeight + VIEWPORT_PADDING_DIP
      y = Math.min(Math.max(y, minY), height - VIEWPORT_PADDING_DIP)
    }
    const rx = Math.round(x)
    const ry = Math.round(y)
    if (rx === this.lastPlacedX && ry === this.lastPlacedY) return
    this.lastPlacedX = rx
    this.lastPlacedY = ry
    // 锚点是气泡底边中心：先平移到锚点，再按自身尺寸向左上偏移。
    this.el.style.transform =
      'translate3d(' + rx + 'px,' + ry + 'px,0) translate(-50%,-100%)'
  }

  hide(): void {
    if (!this.visible && this.el.hidden) return
    this.visible = false
    this.el.classList.remove('visible')
    this.el.hidden = true
    this.currentId = -1
    this.lastPlacedX = Number.NaN
    this.lastPlacedY = Number.NaN
  }

  /** generation 变化时彻底重置。 */
  reset(): void {
    this.hide()
    this.offset = { x: 0, y: 0 }
  }

  dispose(): void {
    this.observer?.disconnect()
    this.observer = null
    this.reset()
    this.el.remove()
  }
}

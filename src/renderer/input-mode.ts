// 焦点交互模式（SPECIFICATION 12.1.1）。
//
// 默认桌面模式绝不抢占键盘焦点、不装全局键盘监听；只有 Main 明确放行
// （快照 mode === 'chat-input'，或 request-input 返回 true）时才显示输入框并聚焦。
// Enter 提交、Escape 取消、失焦立即回到被动模式；中文输入法组合期间不提交。

import { LIMITS } from '../shared/contracts.js'

export type ChatInputCallbacks = Readonly<{
  onSubmit: (text: string) => void
  onCancel: () => void
}>

const WRAPPER_ID = 'chat-input'

export class ChatInputView {
  private readonly wrap: HTMLDivElement = document.createElement('div')
  private readonly input: HTMLInputElement = document.createElement('input')
  private readonly callbacks: ChatInputCallbacks
  private open = false
  private composing = false
  private readonly onKeyDown = (event: KeyboardEvent): void => this.handleKeyDown(event)
  private readonly onCompositionStart = (): void => {
    this.composing = true
  }
  private readonly onCompositionEnd = (): void => {
    this.composing = false
  }
  private readonly onBlur = (): void => {
    // 失焦即退出：不得遗留永久可聚焦状态（SPEC 12.1.1 第 6 条）。
    if (!this.open) return
    this.hide()
    this.callbacks.onCancel()
  }

  constructor(callbacks: ChatInputCallbacks) {
    this.callbacks = callbacks
    this.wrap.id = WRAPPER_ID
    this.wrap.className = 'chat-input'
    this.wrap.hidden = true
    this.input.className = 'chat-input-field'
    this.input.type = 'text'
    this.input.maxLength = LIMITS.inputChars
    this.input.autocomplete = 'off'
    this.input.spellcheck = false
    this.input.placeholder = '和大肥鱼说点什么… Enter 发送 / Esc 取消'
    this.input.setAttribute('aria-label', '聊天输入')
    this.wrap.append(this.input)
    this.input.addEventListener('keydown', this.onKeyDown)
    this.input.addEventListener('compositionstart', this.onCompositionStart)
    this.input.addEventListener('compositionend', this.onCompositionEnd)
    this.input.addEventListener('blur', this.onBlur)
  }

  mount(root: HTMLElement): void {
    root.append(this.wrap)
  }

  get isOpen(): boolean {
    return this.open
  }

  /** 由 Main 的 mode 或已获接受的 request-input 触发。 */
  openInput(): void {
    if (this.open) {
      this.input.focus()
      return
    }
    this.open = true
    this.wrap.hidden = false
    this.input.value = ''
    this.input.focus()
  }

  /** 只隐藏与清理，不回调 onCancel（供 Main 主导的关闭与提交后复用）。 */
  hide(): void {
    if (!this.open && this.wrap.hidden) return
    this.open = false
    this.composing = false
    this.wrap.hidden = true
    this.input.value = ''
    this.input.blur()
  }

  dispose(): void {
    this.input.removeEventListener('keydown', this.onKeyDown)
    this.input.removeEventListener('compositionstart', this.onCompositionStart)
    this.input.removeEventListener('compositionend', this.onCompositionEnd)
    this.input.removeEventListener('blur', this.onBlur)
    this.wrap.remove()
  }

  private handleKeyDown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      event.preventDefault()
      if (!this.open) return
      this.hide()
      this.callbacks.onCancel()
      return
    }
    if (event.key !== 'Enter') return
    // 输入法组合中（含部分 IME 用 keyCode 229 标记）绝不能当提交。
    if (this.composing || event.isComposing || event.keyCode === 229) return
    event.preventDefault()
    if (!this.open) return
    const text = this.input.value.trim().slice(0, LIMITS.inputChars)
    this.hide()
    if (text === '') {
      this.callbacks.onCancel()
      return
    }
    this.callbacks.onSubmit(text)
  }
}

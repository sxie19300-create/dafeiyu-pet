// V1 文本输入通道实现（SPEC 12.1 IInputChannel）。
// 包装焦点交互模式的 ChatInputView，对外产出统一 UserUtterance（source: 'text'），
// 未来新增语音输入通道只需实现同一 IInputChannel 接口。

import type { IInputChannel, UserUtterance } from '../../shared/contracts.js'
import { ChatInputView } from '../input-mode.js'

export class TextInputChannel implements IInputChannel {
  private readonly view: ChatInputView
  private readonly listeners = new Set<(utterance: UserUtterance) => void>()

  constructor(onCancel: () => void) {
    this.view = new ChatInputView({
      onSubmit: text => {
        const utterance: UserUtterance = Object.freeze({
          text,
          timestamp: Date.now(),
          source: 'text',
        })
        for (const listener of [...this.listeners]) listener(utterance)
      },
      onCancel,
    })
  }

  mount(root: HTMLElement): void {
    this.view.mount(root)
  }

  get isOpen(): boolean {
    return this.view.isOpen
  }

  onUtterance(listener: (utterance: UserUtterance) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  open(): void {
    this.view.openInput()
  }

  close(): void {
    this.view.hide()
  }

  dispose(): void {
    this.listeners.clear()
    this.view.dispose()
  }
}

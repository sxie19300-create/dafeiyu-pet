// 角色右键轻交互浮层菜单与只读生命状态浮卡（全使用 textContent，严禁 innerHTML）。

import type { LifeSummarySnapshot } from '../shared/contracts.js'

export type ContextMenuAction =
  | 'chat'
  | 'feed'
  | 'play-care'
  | 'nap'
  | 'start-pomodoro'
  | 'toggle-pause'
  | 'open-settings'

const TIER_LABEL: Record<string, string> = {
  stranger: '初识', acquaintance: '熟络', friend: '好友', close: '亲密', soulmate: '灵魂伙伴',
}
const BEHAVIOR_LABEL: Record<string, string> = {
  idle: '发呆中', wander: '漫步中', explore: '探索中', play: '玩耍中', rest: '小憩中', sleep: '熟睡中', approach: '靠近你',
}

export class ContextMenuView {
  private readonly el: HTMLDivElement = document.createElement('div')
  private readonly headerEl: HTMLDivElement = document.createElement('div')
  private readonly barsEl: HTMLDivElement = document.createElement('div')
  private readonly actionsEl: HTMLDivElement = document.createElement('div')
  private visible = false
  private readonly onSelect: (action: ContextMenuAction) => void
  private readonly onOpenChange: (open: boolean) => void

  constructor(
    onSelect: (action: ContextMenuAction) => void,
    onOpenChange: (open: boolean) => void = () => undefined,
  ) {
    this.onSelect = onSelect
    this.onOpenChange = onOpenChange
    this.el.id = 'pet-context-menu'
    this.el.style.cssText =
      'position:fixed;z-index:50;min-width:172px;padding:8px;border-radius:10px;' +
      'background:rgba(255,255,255,0.96);border:1px solid #b8d8e6;box-shadow:0 6px 18px rgba(15,50,70,0.2);' +
      'font:12px/1.4 "Microsoft YaHei",sans-serif;color:#164e63;user-select:none;' +
      // 父级 overlay-stack/body 为 pointer-events:none（透明区域穿透），菜单必须显式恢复指针命中，
      // 否则按钮永远不会成为事件 target，点击会被窗口级监听器当成点击透明背景吞掉。
      'pointer-events:auto;'
    this.el.hidden = true
    this.headerEl.style.cssText = 'font-weight:600;margin-bottom:4px;font-size:12px;'
    this.barsEl.style.cssText = 'font-size:11px;color:#335c6e;margin-bottom:6px;padding-bottom:6px;border-bottom:1px solid #e2eff5;'
    this.actionsEl.style.cssText = 'display:grid;grid-template-columns:1fr 1fr;gap:4px;'
    const items: ReadonlyArray<readonly [ContextMenuAction, string]> = [
      ['chat', '💬 聊天'], ['feed', '🐟 喂小鱼干'],
      ['play-care', '🎈 陪玩'], ['nap', '💤 哄睡'],
      ['start-pomodoro', '⏱ 番茄25分'], ['toggle-pause', '⏸ 暂停/继续'],
      ['open-settings', '⚙ 设置'],
    ]
    for (const [action, label] of items) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.textContent = label
      btn.style.cssText =
        'padding:4px 6px;border:1px solid #cde4ee;border-radius:6px;background:#f0f9fc;' +
        'color:#0e556b;cursor:pointer;font-size:11px;text-align:left;'
      btn.addEventListener('click', ev => {
        ev.stopPropagation()
        this.hide()
        this.onSelect(action)
      })
      this.actionsEl.append(btn)
    }
    // 菜单内的按下事件不能冒泡到 window：否则会先被“点击外部关闭菜单”及角色 mousedown
    // （命中测试后开始拖拽）接管，按钮的 click 在菜单被隐藏后就不会再派发。
    this.el.addEventListener('mousedown', event => { event.stopPropagation() })
    this.el.addEventListener('contextmenu', event => {
      event.preventDefault()
      event.stopPropagation()
    })
    this.el.append(this.headerEl, this.barsEl, this.actionsEl)
  }

  mount(root: HTMLElement): void { root.append(this.el) }
  get isOpen(): boolean { return this.visible }
  containsTarget(target: EventTarget | null): boolean {
    return target instanceof Node && this.el.contains(target)
  }

  show(x: number, y: number, viewport: Readonly<{ width: number; height: number }>, summary?: LifeSummarySnapshot): void {
    if (summary) {
      const b = BEHAVIOR_LABEL[summary.behavior] ?? summary.behavior
      const tier = TIER_LABEL[summary.bondTier] ?? summary.bondTier
      this.headerEl.textContent = `大肥鱼 · ${b} · ${tier}(${Math.round(summary.bond)})`
      const pomo = summary.pomodoroRemainingMs > 0
        ? ` | 专注剩 ${Math.ceil(summary.pomodoroRemainingMs / 60_000)}m`
        : ''
      this.barsEl.textContent =
        `精力 ${Math.round(summary.needs.energy)} · 好奇 ${Math.round(summary.needs.curiosity)} · 无聊 ${Math.round(summary.needs.boredom)}${pomo}`
    } else {
      this.headerEl.textContent = '大肥鱼桌面生命体'
      this.barsEl.textContent = '右键快捷互动'
    }
    this.el.hidden = false
    if (!this.visible) {
      this.visible = true
      this.onOpenChange(true)
    }
    const left = Math.max(8, Math.min(x, Math.max(8, viewport.width - 188)))
    const top = Math.max(8, Math.min(y, Math.max(8, viewport.height - 170)))
    this.el.style.left = `${Math.round(left)}px`
    this.el.style.top = `${Math.round(top)}px`
  }

  hide(): void {
    if (!this.visible) return
    this.visible = false
    this.el.hidden = true
    this.onOpenChange(false)
  }

  dispose(): void {
    this.hide()
    this.el.remove()
  }
}

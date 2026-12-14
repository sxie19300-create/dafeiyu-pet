// 设置窗口脚本（只通过受限 window.settingsBridge 与 Main 通信，禁用 innerHTML）。

export {}

type SettingsConfig = Readonly<{
  schemaVersion: 1
  activityMode: 'quiet' | 'normal' | 'lively'
  quietHours: Readonly<{ enabled: boolean; startHour: number; endHour: number }>
  hideOnFullscreen: boolean
  idlePerceptionEnabled: boolean
  maxOfflineRecoveryMs: number
  circadianShiftHours: number
  autoLaunch: boolean
  renderMode?: 'webgl' | '2d-lite'
  characterScale?: number
  soundEnabled?: boolean
  batteryAutoSaver?: boolean
  sedentaryReminder?: boolean
  sedentaryIntervalMin?: number
  /** 主动互动：鼠标静止后靠近贴贴（缺省 true）。 */
  proactivePerformanceEnabled?: boolean
  /** 长时间空闲后躲到屏幕边缘（缺省 true）。 */
  idleHideEnabled?: boolean
  ai: Readonly<{ enabled: boolean; endpoint: string; model: string; timeoutMs: number }>
  memory: Readonly<{ enabled: boolean; allowRemember: boolean }>
}>

type MemoryItem = Readonly<{ id: string; category: string; content: string; version: number }>

type SettingsBridge = Readonly<{
  readConfig(): Promise<SettingsConfig>
  saveConfig(next: SettingsConfig): Promise<{ ok: boolean; error?: string }>
  listMemories(): Promise<readonly MemoryItem[]>
  addMemory(input: { category: string; content: string }): Promise<{ ok: boolean; reason: string }>
  updateMemory(input: { id: string; content: string }): Promise<{ ok: boolean; reason: string }>
  forgetMemory(id: string): Promise<boolean>
  exportMemories(): Promise<{ ok: boolean; filePath?: string; error?: string }>
  resetMemories(): Promise<boolean>
  exportDiagnostics(): Promise<{ ok: boolean; filePath?: string; error?: string }>
  testAiEndpoint?(input: { endpoint: string; model: string }): Promise<{ ok: boolean; status: number; latencyMs: number; error: string | null }>
  readCompanionArchive?(): Promise<Readonly<{
    needs: Readonly<{ energy: number; curiosity: number; boredom: number; socialNeed: number }>
    behavior: string
    emotion: string
    bond: number
    bondTier: string
    cumulativeSleepMs: number
    cumulativeAwakeMs: number
    recentLifeEvents: ReadonlyArray<Readonly<{ atMs: number; kind: string; detail: string }>>
    onBattery: boolean
  }> | null>
}>

declare global {
  interface Window {
    readonly settingsBridge?: SettingsBridge
  }
}

function el<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id)
  if (!found) throw Error(`missing:${id}`)
  return found as T
}

function setStatus(text: string): void {
  el<HTMLSpanElement>('status').textContent = text
}

async function init(): Promise<void> {
  const bridge = window.settingsBridge
  if (!bridge) {
    setStatus('缺少 settingsBridge 预加载接口')
    return
  }

  let currentConfig = await bridge.readConfig()
  const activityMode = el<HTMLSelectElement>('activityMode')
  const quietEnabled = el<HTMLInputElement>('quietEnabled')
  const quietStart = el<HTMLInputElement>('quietStart')
  const quietEnd = el<HTMLInputElement>('quietEnd')
  const hideOnFullscreen = el<HTMLInputElement>('hideOnFullscreen')
  const idleEnabled = el<HTMLInputElement>('idleEnabled')
  const autoLaunch = el<HTMLInputElement>('autoLaunch')
  const offlineHours = el<HTMLInputElement>('offlineHours')
  const renderMode = el<HTMLSelectElement>('renderMode')
  const characterScale = el<HTMLSelectElement>('characterScale')
  const soundEnabled = el<HTMLInputElement>('soundEnabled')
  const batteryAutoSaver = el<HTMLInputElement>('batteryAutoSaver')
  const sedentaryReminder = el<HTMLInputElement>('sedentaryReminder')
  const sedentaryIntervalMin = el<HTMLInputElement>('sedentaryIntervalMin')
  const proactivePerformanceEnabled = el<HTMLInputElement>('proactivePerformanceEnabled')
  const idleHideEnabled = el<HTMLInputElement>('idleHideEnabled')
  const aiEnabled = el<HTMLInputElement>('aiEnabled')
  const aiEndpoint = el<HTMLInputElement>('aiEndpoint')
  const aiModel = el<HTMLInputElement>('aiModel')
  const memEnabled = el<HTMLInputElement>('memEnabled')
  const memAllowWrite = el<HTMLInputElement>('memAllowWrite')
  const memCategory = el<HTMLSelectElement>('memCategory')
  const memNewText = el<HTMLInputElement>('memNewText')
  const memList = el<HTMLDivElement>('memList')
  const archiveSummary = el<HTMLDivElement>('archiveSummary')
  const archiveEvents = el<HTMLDivElement>('archiveEvents')

  const applyToForm = (cfg: SettingsConfig): void => {
    activityMode.value = cfg.activityMode
    quietEnabled.checked = cfg.quietHours.enabled
    quietStart.value = String(cfg.quietHours.startHour)
    quietEnd.value = String(cfg.quietHours.endHour)
    hideOnFullscreen.checked = cfg.hideOnFullscreen
    idleEnabled.checked = cfg.idlePerceptionEnabled
    autoLaunch.checked = cfg.autoLaunch
    offlineHours.value = String(Math.round(cfg.maxOfflineRecoveryMs / 3_600_000))
    renderMode.value = cfg.renderMode ?? 'webgl'
    characterScale.value = String(cfg.characterScale ?? 1)
    soundEnabled.checked = cfg.soundEnabled === true
    batteryAutoSaver.checked = cfg.batteryAutoSaver !== false
    sedentaryReminder.checked = cfg.sedentaryReminder === true
    sedentaryIntervalMin.value = String(cfg.sedentaryIntervalMin ?? 45)
    proactivePerformanceEnabled.checked = cfg.proactivePerformanceEnabled !== false
    idleHideEnabled.checked = cfg.idleHideEnabled !== false
    aiEnabled.checked = cfg.ai.enabled
    aiEndpoint.value = cfg.ai.endpoint
    aiModel.value = cfg.ai.model
    memEnabled.checked = cfg.memory.enabled
    memAllowWrite.checked = cfg.memory.allowRemember
  }

  const refreshMemories = async (): Promise<void> => {
    const items = await bridge.listMemories()
    memList.replaceChildren()
    if (items.length === 0) {
      const empty = document.createElement('div')
      empty.textContent = '暂无已保存记忆'
      memList.append(empty)
      return
    }
    for (const item of items) {
      const row = document.createElement('div')
      row.className = 'mem-item'
      const span = document.createElement('span')
      span.textContent = `[${item.category}] ${item.content}`
      const delBtn = document.createElement('button')
      delBtn.type = 'button'
      delBtn.className = 'danger'
      delBtn.textContent = '删除'
      delBtn.addEventListener('click', () => {
        void bridge.forgetMemory(item.id).then(ok => {
          if (!ok) return setStatus('删除失败，记忆未更改')
          setStatus('已删除并写入防复活 tombstone')
          return refreshMemories()
        })
      })
      const editBtn = document.createElement('button')
      editBtn.type = 'button'
      editBtn.textContent = '编辑'
      editBtn.addEventListener('click', () => {
        const field = document.createElement('input')
        field.value = item.content
        field.maxLength = 240
        field.setAttribute('aria-label', '编辑记忆')
        const save = document.createElement('button')
        save.textContent = '保存'
        const cancel = document.createElement('button')
        cancel.textContent = '取消'
        cancel.onclick = () => row.replaceChildren(span, editBtn, delBtn)
        save.onclick = async () => {
          save.disabled = true
          try {
            const result = await bridge.updateMemory({ id: item.id, content: field.value.trim() })
            if (!result.ok) return setStatus('编辑失败：' + result.reason)
            setStatus('记忆已更新')
            await refreshMemories()
          } catch { setStatus('无法更新记忆') } finally { save.disabled = false }
        }
        row.replaceChildren(field, save, cancel)
        field.focus()
      })
      row.append(span, editBtn, delBtn)
      memList.append(row)
    }
  }

  const refreshArchive = async (): Promise<void> => {
    if (!bridge.readCompanionArchive) return
    const data = await bridge.readCompanionArchive()
    if (!data) { archiveSummary.textContent = '暂无陪伴档案数据'; return }
    const sleepMin = Math.round(data.cumulativeSleepMs / 60_000)
    const awakeMin = Math.round(data.cumulativeAwakeMs / 60_000)
    archiveSummary.textContent =
      `状态:${data.behavior} · 情绪:${data.emotion} · 亲密:${Math.round(data.bond)}(${data.bondTier}) · 精力:${Math.round(data.needs.energy)} · 累计清醒 ${awakeMin}m / 睡眠 ${sleepMin}m${data.onBattery ? ' · 电池供电' : ''}`
    archiveEvents.replaceChildren()
    if (data.recentLifeEvents.length === 0) {
      const empty = document.createElement('div')
      empty.textContent = '暂无近期生活事件'
      archiveEvents.append(empty)
      return
    }
    for (const ev of [...data.recentLifeEvents].reverse().slice(0, 10)) {
      const item = document.createElement('div')
      item.className = 'mem-item'
      item.textContent = `${new Date(ev.atMs).toLocaleTimeString()} [${ev.kind}] ${ev.detail}`
      archiveEvents.append(item)
    }
  }

  applyToForm(currentConfig)
  await refreshMemories()
  await refreshArchive()

  el<HTMLButtonElement>('saveBtn').addEventListener('click', () => {
    const hours = Math.min(24, Math.max(1, Number.parseInt(offlineHours.value, 10) || 2))
    const next: SettingsConfig = {
      ...currentConfig,
      activityMode: (activityMode.value as SettingsConfig['activityMode']) || 'normal',
      quietHours: {
        enabled: quietEnabled.checked,
        startHour: Math.min(23, Math.max(0, Number.parseInt(quietStart.value, 10) || 0)),
        endHour: Math.min(23, Math.max(0, Number.parseInt(quietEnd.value, 10) || 0)),
      },
      hideOnFullscreen: hideOnFullscreen.checked,
      idlePerceptionEnabled: idleEnabled.checked,
      autoLaunch: autoLaunch.checked,
      maxOfflineRecoveryMs: hours * 3_600_000,
      renderMode: renderMode.value === '2d-lite' ? '2d-lite' : 'webgl',
      characterScale: Number.parseFloat(characterScale.value) || 1,
      soundEnabled: soundEnabled.checked,
      batteryAutoSaver: batteryAutoSaver.checked,
      sedentaryReminder: sedentaryReminder.checked,
      sedentaryIntervalMin: Math.min(180, Math.max(15, Number.parseInt(sedentaryIntervalMin.value, 10) || 45)),
      proactivePerformanceEnabled: proactivePerformanceEnabled.checked,
      idleHideEnabled: idleHideEnabled.checked,
      ai: { ...currentConfig.ai, enabled: aiEnabled.checked, endpoint: aiEndpoint.value.trim(), model: aiModel.value.trim() },
      memory: { enabled: memEnabled.checked, allowRemember: memAllowWrite.checked },
    }
    void bridge.saveConfig(next).then(res => {
      if (res.ok) {
        currentConfig = next
        setStatus('设置已保存并立即生效')
      } else {
        setStatus(`保存失败：${res.error ?? 'unknown'}`)
      }
    })
  })

  el<HTMLButtonElement>('memAddBtn').addEventListener('click', () => {
    const content = memNewText.value.trim()
    if (content.length === 0) return
    const category = memCategory.value || 'preference'
    void bridge.addMemory({ category, content }).then(res => {
      setStatus(res.ok ? '已记录新记忆' : `拒绝记录：${res.reason}`)
      if (res.ok) memNewText.value = ''
      return refreshMemories()
    })
  })

  el<HTMLButtonElement>('aiTestBtn').addEventListener('click', () => {
    if (!bridge.testAiEndpoint) return
    setStatus('正在测试本地 AI 端点连通性…')
    void bridge.testAiEndpoint({ endpoint: aiEndpoint.value.trim(), model: aiModel.value.trim() }).then(res => {
      setStatus(res.ok ? `连接成功（HTTP ${res.status}，耗时 ${res.latencyMs} ms）` : `连接失败：${res.error ?? 'unknown'}`)
    })
  })

  el<HTMLButtonElement>('memExportBtn').addEventListener('click', () => {
    void bridge.exportMemories().then(res => setStatus(res.ok ? '已导出记忆文件至 reports 目录' : `导出失败：${res.error ?? ''}`))
  })

  el<HTMLButtonElement>('memResetBtn').addEventListener('click', () => {
    void bridge.resetMemories().then(ok => {
      if (!ok) return setStatus('清空失败，记忆未更改')
      setStatus('已清空全部记忆并写入防复活 tombstone')
      return refreshMemories()
    })
  })

  el<HTMLButtonElement>('diagBtn').addEventListener('click', () => {
    void bridge.exportDiagnostics().then(res => setStatus(res.ok ? '已导出脱敏诊断包至 reports 目录' : `导出失败：${res.error ?? ''}`))
  })
}

void init()

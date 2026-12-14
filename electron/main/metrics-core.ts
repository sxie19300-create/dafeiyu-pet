// 纯逻辑资源指标聚合器（不依赖 Electron，可在纯 Node 下确定性单测）。

import type { MetricsSnapshot, ProcessMetricSnapshot } from '../../src/shared/contracts.js'

export type MetricsOptions = Readonly<{
  intervalMs: number
  capacity: number
}>

export const DEFAULT_METRICS_OPTIONS: MetricsOptions = { intervalMs: 1000, capacity: 600 }

export type RawProcessMetric = Readonly<{
  pid: number
  type: string
  name?: string
  cpu?: Readonly<{ percentCPUUsage?: number }>
  memory?: Readonly<{
    workingSetSize?: number
    peakWorkingSetSize?: number
    privateBytes?: number
    sharedBytes?: number
  }>
}>

export type MetricsSummary = Readonly<{
  samples: number
  cpuAvg: number
  cpuMax: number
  workingSetAvg: number
  workingSetMax: number
  privateBytesAvg: number
  privateBytesMax: number
  observerWorkingSetAvg: number
  observerPrivateAvg: number
  fpsAvg: number
  dwmWorkingSetAvg: number
}>

function round(value: number, digits: number): number {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

export class PureMetricsCollector {
  private readonly options: MetricsOptions
  private readonly source: () => readonly RawProcessMetric[]
  private samples: MetricsSnapshot[] = []
  private lastRendererFps = 0
  private lastDwmWorkingSet = -1
  private lastObserverWorkingSet = -1
  private lastObserverPrivate = -1

  constructor(source: () => readonly RawProcessMetric[], options: MetricsOptions = DEFAULT_METRICS_OPTIONS) {
    this.source = source
    this.options = options
  }

  get intervalMs(): number { return this.options.intervalMs }
  setRendererFps(fps: number): void {
    if (Number.isFinite(fps) && fps >= 0 && fps <= 240) this.lastRendererFps = Math.round(fps * 10) / 10
  }
  setDwmWorkingSet(bytes: number): void {
    if (Number.isSafeInteger(bytes) && bytes >= 0) this.lastDwmWorkingSet = bytes
  }
  setObserverMemory(workingSetBytes: number, privateBytes: number): void {
    if (Number.isSafeInteger(workingSetBytes) && workingSetBytes >= 0) this.lastObserverWorkingSet = workingSetBytes
    if (Number.isSafeInteger(privateBytes) && privateBytes >= 0) this.lastObserverPrivate = privateBytes
  }

  sample(now: number): MetricsSnapshot {
    const processes: ProcessMetricSnapshot[] = this.source().map(metric => {
      const memory = metric.memory ?? {}
      const cpu = metric.cpu ?? {}
      return {
        pid: metric.pid,
        type: metric.type,
        name: metric.name ?? '',
        cpuPercent: round(Math.max(0, cpu.percentCPUUsage ?? 0), 2),
        workingSetBytes: (memory.workingSetSize ?? 0) * 1024,
        peakWorkingSetBytes: (memory.peakWorkingSetSize ?? 0) * 1024,
        privateBytes: (memory.privateBytes ?? 0) * 1024,
        sharedBytes: (memory.sharedBytes ?? 0) * 1024,
      }
    })
    const snapshot: MetricsSnapshot = {
      sampledAt: now,
      processCount: processes.length,
      treeWorkingSetBytes: processes.reduce((total, item) => total + item.workingSetBytes, 0),
      treePrivateBytes: processes.reduce((total, item) => total + item.privateBytes, 0),
      treeSharedBytes: processes.reduce((total, item) => total + item.sharedBytes, 0),
      totalCpuPercent: round(processes.reduce((total, item) => total + item.cpuPercent, 0), 2),
      rendererFps: this.lastRendererFps,
      dwmWorkingSetBytes: this.lastDwmWorkingSet,
      ...(this.lastObserverWorkingSet >= 0 ? { observerWorkingSetBytes: this.lastObserverWorkingSet } : {}),
      ...(this.lastObserverPrivate >= 0 ? { observerPrivateBytes: this.lastObserverPrivate } : {}),
      processes,
    }
    if (this.samples.length >= this.options.capacity) this.samples.shift()
    this.samples.push(snapshot)
    return snapshot
  }

  get latest(): MetricsSnapshot | null {
    return this.samples.length === 0 ? null : this.samples[this.samples.length - 1] ?? null
  }

  summary(): MetricsSummary {
    if (this.samples.length === 0) {
      return {
        samples: 0, cpuAvg: 0, cpuMax: 0, workingSetAvg: 0, workingSetMax: 0,
        privateBytesAvg: 0, privateBytesMax: 0, observerWorkingSetAvg: -1, observerPrivateAvg: -1,
        fpsAvg: 0, dwmWorkingSetAvg: 0,
      }
    }
    const count = this.samples.length
    let cpuTotal = 0, cpuMax = 0, wsTotal = 0, wsMax = 0, privTotal = 0, privMax = 0
    let obsWsTotal = 0, obsWsCount = 0, obsPrivTotal = 0, obsPrivCount = 0
    let fpsTotal = 0, fpsCount = 0, dwmTotal = 0, dwmCount = 0
    for (const s of this.samples) {
      cpuTotal += s.totalCpuPercent; cpuMax = Math.max(cpuMax, s.totalCpuPercent)
      wsTotal += s.treeWorkingSetBytes; wsMax = Math.max(wsMax, s.treeWorkingSetBytes)
      privTotal += s.treePrivateBytes; privMax = Math.max(privMax, s.treePrivateBytes)
      if (typeof s.observerWorkingSetBytes === 'number' && s.observerWorkingSetBytes >= 0) { obsWsTotal += s.observerWorkingSetBytes; obsWsCount += 1 }
      if (typeof s.observerPrivateBytes === 'number' && s.observerPrivateBytes >= 0) { obsPrivTotal += s.observerPrivateBytes; obsPrivCount += 1 }
      if (s.rendererFps > 0) { fpsTotal += s.rendererFps; fpsCount += 1 }
      if (s.dwmWorkingSetBytes >= 0) { dwmTotal += s.dwmWorkingSetBytes; dwmCount += 1 }
    }
    return {
      samples: count, cpuAvg: round(cpuTotal / count, 2), cpuMax: round(cpuMax, 2),
      workingSetAvg: Math.round(wsTotal / count), workingSetMax: wsMax,
      privateBytesAvg: Math.round(privTotal / count), privateBytesMax: privMax,
      observerWorkingSetAvg: obsWsCount === 0 ? -1 : Math.round(obsWsTotal / obsWsCount),
      observerPrivateAvg: obsPrivCount === 0 ? -1 : Math.round(obsPrivTotal / obsPrivCount),
      fpsAvg: fpsCount === 0 ? 0 : round(fpsTotal / fpsCount, 1),
      dwmWorkingSetAvg: dwmCount === 0 ? -1 : Math.round(dwmTotal / dwmCount),
    }
  }

  get all(): readonly MetricsSnapshot[] { return this.samples }
}

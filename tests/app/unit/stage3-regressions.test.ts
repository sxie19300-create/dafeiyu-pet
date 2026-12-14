// Stage 3 双口径内存指标、Observer 自报内存、负 CPU 钳制、渲染双模与配置校验回归测试。

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, it } from 'node:test'
import { DEFAULT_PERSISTED_CONFIG, validateConfig } from '../../../electron/main/services/storage/storage-schema.js'
import { PureMetricsCollector } from '../../../electron/main/metrics-core.js'

describe('Stage 3 · 配置双模渲染与缩放校验', () => {
  it('支持 webgl / 2d-lite 渲染模式与 0.75–1.5 缩放，非法值安全回退默认', () => {
    const lite = validateConfig({ ...DEFAULT_PERSISTED_CONFIG, renderMode: '2d-lite', characterScale: 1.25 })
    assert.equal(lite.renderMode, '2d-lite')
    assert.equal(lite.characterScale, 1.25)

    const fallback = validateConfig({ ...DEFAULT_PERSISTED_CONFIG, renderMode: 'invalid', characterScale: 9 })
    assert.equal(fallback.renderMode, 'webgl')
    assert.equal(fallback.characterScale, 1)
  })
})

describe('Stage 3 · 双口径指标摘要、负 CPU 钳制与零 CLR 观察器源码', () => {
  it('PureMetricsCollector 钳制负 CPU 并准确统计 Private/WorkingSet 与 Observer 子进程内存', () => {
    const collector = new PureMetricsCollector(() => [
      { pid: 1, type: 'Browser', cpu: { percentCPUUsage: -0.13 }, memory: { workingSetSize: 100_000, privateBytes: 50_000 } },
      { pid: 2, type: 'GPU', cpu: { percentCPUUsage: 0.45 }, memory: { workingSetSize: 80_000, privateBytes: 70_000 } },
    ], { intervalMs: 1000, capacity: 10 })
    collector.setDwmWorkingSet(200_000_000)
    collector.setObserverMemory(25_000_000, 12_000_000)
    const snap = collector.sample(1000)
    assert.equal(snap.processes[0]?.cpuPercent, 0)
    assert.equal(snap.totalCpuPercent, 0.45)
    assert.equal(snap.observerWorkingSetBytes, 25_000_000)
    assert.equal(snap.observerPrivateBytes, 12_000_000)
    const summary = collector.summary()
    assert.equal(summary.privateBytesAvg, 120_000 * 1024)
    assert.equal(summary.workingSetAvg, 180_000 * 1024)
    assert.equal(summary.observerWorkingSetAvg, 25_000_000)
    assert.equal(summary.observerPrivateAvg, 12_000_000)
  })

  it('零 CLR 纯 C Win32 轻量观察器源文件存在且可由 build-native 探测', () => {
    assert.equal(existsSync(resolve(process.cwd(), 'native', 'desktop-observer-c', 'observer.c')), true)
  })
})

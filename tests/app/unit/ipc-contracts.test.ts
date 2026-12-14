// IPC 载荷校验与启动参数解析测试。
// Renderer 侧输入一律不可信：这里验证"多一个键、少一个键、类型不对、越界、原型被污染"都会被拒绝。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { LIMITS } from '../../../src/shared/contracts.js'
import { parseArgs, rendererQuery } from '../../../electron/main/app-args.js'
import {
  isDragCheckpoint,
  isHitReport,
  isInputSubmit,
  isRendererInteraction,
} from '../../../electron/main/ipc/app-validators.js'

describe('启动参数（严格白名单）', () => {
  const base = ['electron.exe', 'app-main.js']

  it('必须显式给出策略，且只接受 A/B', () => {
    assert.throws(() => parseArgs([...base]), /arg-strategy-required/)
    assert.equal(parseArgs([...base, '--strategy=A']).strategy, 'A')
    assert.equal(parseArgs([...base, '--strategy=B']).strategy, 'B')
    assert.throws(() => parseArgs([...base, '--strategy=C']), /arg-strategy/)
    assert.throws(() => parseArgs([...base, '--strategy']), /arg-strategy/)
  })

  it('Chromium 开关在入口脚本之前时仍能解析（--no-sandbox）', () => {
    const parsed = parseArgs(['electron.exe', '--no-sandbox', 'app-main.js', '--strategy=B', '--allow-unsandboxed'])
    assert.equal(parsed.strategy, 'B')
    assert.equal(parsed.allowUnsandboxed, true)
  })

  it('缺入口脚本直接拒绝', () => {
    assert.throws(() => parseArgs(['electron.exe', '--strategy=A']), /arg-entry-missing/)
  })

  it('支持 `electron .` 形态（入口为应用目录）', () => {
    const parsed = parseArgs(['electron.exe', '.', '--strategy=B'])
    assert.equal(parsed.strategy, 'B')
    const withSwitch = parseArgs(['electron.exe', '--no-sandbox', '.', '--strategy=A', '--allow-unsandboxed'])
    assert.equal(withSwitch.strategy, 'A')
    assert.equal(withSwitch.allowUnsandboxed, true)
  })

  it('拒绝未知、重复与未知位置参数', () => {
    assert.throws(() => parseArgs([...base, '--strategy=A', '--wat']), /arg-unknown/)
    assert.throws(() => parseArgs([...base, '--strategy=A', '--strategy=B']), /arg-duplicate/)
    assert.throws(() => parseArgs([...base, '--strategy=A', 'stray']), /arg-unexpected/)
  })

  it('枚举取值受限', () => {
    assert.equal(parseArgs([...base, '--strategy=B', '--move-hz=20']).moveHz, 20)
    assert.throws(() => parseArgs([...base, '--strategy=B', '--move-hz=15']), /arg-move-hz/)
    assert.equal(parseArgs([...base, '--strategy=A', '--fps=30']).fps, 30)
    assert.throws(() => parseArgs([...base, '--strategy=A', '--fps=144']), /arg-fps/)
    assert.equal(parseArgs([...base, '--strategy=A', '--speed=240']).speed, 240)
    assert.throws(() => parseArgs([...base, '--strategy=A', '--speed=999']), /arg-speed/)
  })

  it('report / duration / selftest 只接受安全字符与范围', () => {
    assert.equal(parseArgs([...base, '--strategy=A', '--report=run-A-1']).report, 'run-A-1')
    assert.throws(() => parseArgs([...base, '--strategy=A', '--report=../evil']), /arg-report/)
    assert.equal(parseArgs([...base, '--strategy=A', '--duration-ms=5000']).durationMs, 5000)
    assert.throws(() => parseArgs([...base, '--strategy=A', '--duration-ms=1']), /arg-duration-ms/)
    assert.throws(() => parseArgs([...base, '--strategy=A', '--duration-ms=9999999']), /arg-duration-ms/)
    assert.equal(parseArgs([...base, '--strategy=A', '--selftest=dpi-corners']).selftest, 'dpi-corners')
    assert.throws(() => parseArgs([...base, '--strategy=A', '--selftest=Bad Case']), /arg-selftest/)
  })

  it('布尔开关不接受取值', () => {
    assert.equal(parseArgs([...base, '--strategy=A', '--probe']).probe, true)
    assert.throws(() => parseArgs([...base, '--strategy=A', '--probe=1']), /arg-value-forbidden/)
    assert.throws(() => parseArgs([...base, '--strategy=A', '--allow-unsandboxed=yes']), /arg-value-forbidden/)
  })

  it('渲染器查询串只带探测开关', () => {
    assert.equal(rendererQuery(parseArgs([...base, '--strategy=A'])), '')
    assert.equal(rendererQuery(parseArgs([...base, '--strategy=A', '--probe'])), '?probe=1')
    assert.equal(
      rendererQuery(parseArgs([...base, '--strategy=A', '--probe', '--selftest=dpi-corners'])),
      '?probe=1&selftest=dpi-corners',
    )
  })
})

describe('Renderer 交互载荷', () => {
  it('接受合法事件', () => {
    assert.equal(isRendererInteraction({ kind: 'press', generation: 1 }), true)
    assert.equal(isRendererInteraction({ kind: 'poke', generation: 2, area: 'head' }), true)
  })

  it('拒绝多余键、缺失键、非法枚举与错误类型', () => {
    assert.equal(isRendererInteraction({ kind: 'press', generation: 1, x: 10 }), false)
    assert.equal(isRendererInteraction({ kind: 'press' }), false)
    assert.equal(isRendererInteraction({ kind: 'explode', generation: 1 }), false)
    assert.equal(isRendererInteraction({ kind: 'press', generation: '1' }), false)
    assert.equal(isRendererInteraction({ kind: 'press', generation: -1 }), false)
    assert.equal(isRendererInteraction({ kind: 'poke', generation: 1, area: 'none' }), false)
    assert.equal(isRendererInteraction(null), false)
    assert.equal(isRendererInteraction([]), false)
  })

  it('拒绝被污染原型的对象', () => {
    const polluted = Object.create({ kind: 'press', generation: 1 }) as Record<string, unknown>
    assert.equal(isRendererInteraction(polluted), false)
  })

  it('拖动检查点坐标必须有限且在有界范围内', () => {
    assert.equal(isDragCheckpoint({ generation: 1, x: 100, y: -50 }), true)
    assert.equal(isDragCheckpoint({ generation: 1, x: Number.NaN, y: 0 }), false)
    assert.equal(isDragCheckpoint({ generation: 1, x: 1e9, y: 0 }), false)
    assert.equal(isDragCheckpoint({ generation: 1, x: 0 }), false)
  })

  it('命中上报必须自洽：hit 与 area 不能互相矛盾', () => {
    assert.equal(isHitReport({ generation: 1, hit: true, area: 'body' }), true)
    assert.equal(isHitReport({ generation: 1, hit: false, area: 'none' }), true)
    assert.equal(isHitReport({ generation: 1, hit: true, area: 'none' }), false)
    assert.equal(isHitReport({ generation: 1, hit: false, area: 'body' }), false)
  })

  it('文本输入长度与控制字符受限', () => {
    assert.equal(isInputSubmit({ generation: 1, text: '你好' }), true)
    assert.equal(isInputSubmit({ generation: 1, text: 'a'.repeat(LIMITS.inputChars + 1) }), false)
    assert.equal(isInputSubmit({ generation: 1, text: 'bad\u0000text' }), false)
    assert.equal(isInputSubmit({ generation: 1, text: 123 }), false)
  })
})

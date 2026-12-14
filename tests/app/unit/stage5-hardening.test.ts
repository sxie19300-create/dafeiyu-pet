// Stage 5 多屏主屏安全驻留、真实本地 HTTP/SSE 端到端、IPC 校验器与安全门回归测试。

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { describe, it } from 'node:test'
import { SafetyGate } from '../../../electron/main/safety/safety-gate.js'
import { computeLayout } from '../../../electron/main/window/layout.js'
import {
  isAlphaMaskAtlasUpload,
  isAlphaMaskPoseUpdate,
  isRendererInteraction,
} from '../../../electron/main/ipc/app-validators.js'
import { LoopbackHttpDshTransport, testLocalEndpoint } from '../../../electron/main/services/adapters/dsh-bridge.js'
import type { ObserverSample } from '../../../src/shared/contracts.js'

function dualScreenSample(seq: number, overrides: Partial<ObserverSample> = {}): ObserverSample {
  return {
    v: 1, type: 'sample', seq, t: 1000 + seq * 250, ok: true, quns: 5,
    layout: '0,0,1920,1080,96;1920,0,1920,1080,96',
    screenCount: 2,
    screens: [
      { name: 'DISPLAY1', x: 0, y: 0, w: 1920, h: 1080, wx: 0, wy: 0, ww: 1920, wh: 1040, dpi: 96, primary: true },
      { name: 'DISPLAY2', x: 1920, y: 0, w: 1920, h: 1080, wx: 1920, wy: 0, ww: 1920, wh: 1040, dpi: 96, primary: false },
    ],
    fg: {
      hwnd: '0x123', pid: 10, class: 'Notepad', exe: 'notepad.exe',
      visible: true, iconic: false, maximized: false, caption: true,
      cloaked: 0, own: false, shell: false, fullscreen: false,
      rect: [100, 100, 800, 600], frame: [100, 100, 800, 600], monitor: [0, 0, 1920, 1080],
    },
    fgFullscreen: false, fgClass: 'Notepad', fgExe: 'notepad.exe', fgPid: 10, fgHandle: '0x123', dwmWorkingSet: 100,
    ...overrides,
  }
}

describe('Stage 5 · 多显示器 Phase 5A 主屏安全驻留与 fail-closed', () => {
  it('primary-anchor 模式在双屏正常桌面上连续 3 次安全样本放行，全屏或无主屏立即 fail-closed 隐藏', () => {
    const gate = new SafetyGate({ requiredStreak: 3, staleAfterMs: 1200, requiredScreenCount: 1, multiDisplayMode: 'primary-anchor' })
    for (let i = 1; i <= 3; i += 1) {
      gate.evaluate({ sample: dualScreenSample(i), now: i * 250, expectedLayoutGeneration: 1, observerConnected: true })
    }
    assert.equal(gate.status().phase, 'shown')

    // 任意前台全屏仍立即 fail-closed 隐藏
    gate.evaluate({ sample: dualScreenSample(4, { fgFullscreen: true }), now: 1000, expectedLayoutGeneration: 1, observerConnected: true })
    assert.equal(gate.status().phase, 'hidden-unsafe')

    // 缺少明确主屏时 fail-closed 隐藏
    const noPrimary = dualScreenSample(5, {
      screens: [
        { name: 'DISPLAY1', x: 0, y: 0, w: 1920, h: 1080, wx: 0, wy: 0, ww: 1920, wh: 1040, dpi: 96, primary: false },
        { name: 'DISPLAY2', x: 1920, y: 0, w: 1920, h: 1080, wx: 1920, wy: 0, ww: 1920, wh: 1040, dpi: 96, primary: false },
      ],
    })
    gate.evaluate({ sample: noPrimary, now: 1250, expectedLayoutGeneration: 1, observerConnected: true })
    assert.equal(gate.status().phase, 'hidden-unsafe')
  })

  it('computeLayout 在 primary-anchor 模式下正确锚定主屏或指定副屏', () => {
    const displays = [
      { id: 'd2', boundsDip: { x: 1920, y: 0, width: 1280, height: 720 }, workAreaDip: { x: 1920, y: 0, width: 1280, height: 680 }, scaleFactor: 1, primary: false },
      { id: 'd1', boundsDip: { x: 0, y: 0, width: 1920, height: 1080 }, workAreaDip: { x: 0, y: 0, width: 1920, height: 1040 }, scaleFactor: 1.5, primary: true },
    ]
    assert.equal(computeLayout(displays, 'B', 1), null)
    const primary = computeLayout(displays, 'B', 1, { multiDisplayMode: 'primary-anchor' })
    assert.equal(primary?.displayId, 'd1')
    const preferred = computeLayout(displays, 'B', 2, { multiDisplayMode: 'primary-anchor', preferredDisplayId: 'd2' })
    assert.equal(preferred?.displayId, 'd2')
  })
})

describe('Stage 5 · IPC 白名单校验全覆盖与本地环回 HTTP/SSE 端到端', () => {
  it('校验器放行合法 Stage 2/4 新载荷并严格拒绝越界与多余字段', () => {
    for (const kind of [
      'feed', 'play-care', 'nap', 'pet-hold', 'open-settings', 'toggle-pause', 'start-pomodoro',
      'context-menu-open', 'context-menu-close',
    ]) {
      assert.equal(isRendererInteraction({ kind, generation: 1 }), true)
      assert.equal(isRendererInteraction({ kind, generation: 1, extra: 1 }), false)
    }
    assert.equal(isRendererInteraction({ kind: 'exec-shell', generation: 1 }), false)
    assert.equal(isAlphaMaskPoseUpdate({ generation: 1, poseIndex: 15, flipped: true, rectDip: { x: 0, y: 0, width: 176, height: 176 } }), true)
    assert.equal(isAlphaMaskPoseUpdate({ generation: 1, poseIndex: 99, flipped: false, rectDip: { x: 0, y: 0, width: 176, height: 176 } }), false)
    assert.equal(isAlphaMaskAtlasUpload({ generation: 1, size: 64, frames: 1, data: new Uint8Array(64 * 64), poseIndex: 0, flipped: false, rectDip: { x: 0, y: 0, width: 176, height: 176 } }), true)
    assert.equal(isAlphaMaskAtlasUpload({ generation: 1, size: 64, frames: 2, data: new Uint8Array(64 * 64), poseIndex: 0, flipped: false, rectDip: { x: 0, y: 0, width: 176, height: 176 } }), false)
  })

  it('LoopbackHttpDshTransport 与 testLocalEndpoint 端到端验证 JSON/SSE/错误码', async t => {
    const server = createServer((req, res) => {
      if (req.url === '/sse') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write('data: {"choices":[{"delta":{"content":"{\\"text\\":\\"流式"}}]}\n\n')
        res.write('data: {"choices":[{"delta":{"content":"成功\\"}"}}]}\n\n')
        res.end('data: [DONE]\n\n')
        return
      }
      if (req.url === '/err') {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end('{"error":"boom"}')
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ text: '本地连通' }) } }] }))
    })
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', () => resolve())
      })
    } catch {
      t.skip('sandbox forbids loopback listen')
      return
    }
    try {
      const addr = server.address()
      assert.ok(addr && typeof addr === 'object')
      const base = `http://127.0.0.1:${addr.port}`
      const transport = new LoopbackHttpDshTransport()
      const okRes = await transport.complete({ endpoint: `${base}/v1`, model: 'm', messages: [{ role: 'user', content: 'hi' }], timeoutMs: 3000 })
      assert.equal(okRes.ok, true)
      assert.ok(okRes.rawText.includes('本地连通'))

      const deltas: string[] = []
      const sseRes = await transport.complete({
        endpoint: `${base}/sse`, model: 'm', messages: [{ role: 'user', content: 'hi' }], timeoutMs: 3000,
        onDelta: d => deltas.push(d),
      })
      assert.equal(sseRes.ok, true)
      assert.equal(deltas.length, 2)
      assert.ok(sseRes.rawText.includes('流式成功'))

      const errRes = await transport.complete({ endpoint: `${base}/err`, model: 'm', messages: [{ role: 'user', content: 'hi' }], timeoutMs: 3000 })
      assert.equal(errRes.ok, false)
      assert.equal(errRes.error, 'http-500')

      const ping = await testLocalEndpoint(`${base}/v1`, 'm', 3000)
      assert.equal(ping.ok, true)
      assert.equal(ping.status, 200)
    } finally {
      server.close()
    }
  })
})

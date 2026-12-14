// Stage 2 高频零冗余、AlphaMask 字典预载、四档 RenderClock 与异步热路径 I/O 回归测试。

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { createBufferedFileSink } from '../../../electron/main/app-logger.js'
import { HitTracker } from '../../../electron/main/input/hit-tracker.js'
import { isAlphaMaskAtlasUpload, isAlphaMaskPoseUpdate } from '../../../electron/main/ipc/app-validators.js'
import { StorageService } from '../../../electron/main/services/storage/storage-service.js'
import { createDefaultPersistedState } from '../../../electron/main/services/storage/storage-schema.js'
import { RenderClock } from '../../../src/renderer/render-clock.js'

describe('Stage 2 · AlphaMask 16 帧字典预载与轻量增量协议', () => {
  it('预载字典后按 poseIndex + flipped 原地镜像索引，且切姿势不重置 hit 迟滞状态', () => {
    const stride = 64 * 64
    const data = new Uint8Array(2 * stride)
    // 帧 0：左半区实体（x < 32）；帧 1：右半区实体（x >= 32）
    for (let y = 0; y < 64; y += 1) {
      for (let x = 0; x < 32; x += 1) data[y * 64 + x] = 255
      for (let x = 32; x < 64; x += 1) data[stride + y * 64 + x] = 255
    }
    const rect = { x: 0, y: 0, width: 128, height: 128 }
    const upload = { generation: 1, size: 64, frames: 2, data, poseIndex: 0, flipped: false, rectDip: rect }
    assert.equal(isAlphaMaskAtlasUpload(upload), true)

    const tracker = new HitTracker()
    tracker.loadMaskAtlas(upload)
    // x=20 落在帧 0 左半区 → 命中
    assert.equal(tracker.sample({ x: 20, y: 64 }, rect).hit, true)
    assert.equal(tracker.sample({ x: 100, y: 64 }, rect).hit, false)

    // 轻量翻转帧 0（不重传 4KB），原左半区镜像到右半区
    const poseUpd = { generation: 1, poseIndex: 0, flipped: true, rectDip: rect }
    assert.equal(isAlphaMaskPoseUpdate(poseUpd), true)
    assert.equal(tracker.updateMaskPose(poseUpd), true)
    assert.equal(tracker.sample({ x: 100, y: 64 }, rect).hit, true)
    // 切换帧 1（不翻转，右半区仍为实体），hit 状态不因切帧而误清空
    assert.equal(tracker.updateMaskPose({ generation: 1, poseIndex: 1, flipped: false, rectDip: rect }), true)
    assert.equal(tracker.hitState, true)
    assert.equal(tracker.sample({ x: 100, y: 64 }, rect).hit, true)
  })
})

describe('Stage 2 · RenderClock 四档真降帧与异步缓冲日志/持久化', () => {
  it('RenderClock 支持 sleep(6) / idle(18) / motion(30) / active(60) 四档稳定切换', () => {
    const clock = new RenderClock()
    const base = { targetX: 100, targetY: 100, lastInteractionAtMs: Number.NEGATIVE_INFINITY, forcedActive: false }
    assert.equal(clock.tick({ ...base, nowMs: 0, isSleeping: true }).targetFps, 6)
    assert.equal(clock.tick({ ...base, nowMs: 20, isSleeping: true }).shouldRender, false)
    assert.equal(clock.tick({ ...base, nowMs: 200, isSleeping: false, isMoving: false }).tier, 'idle')
    assert.equal(clock.tick({ ...base, nowMs: 300, isMoving: true }).tier, 'motion')
    assert.equal(clock.tick({ ...base, nowMs: 316, isMoving: true }).targetFps, 30)
    assert.equal(clock.tick({ ...base, nowMs: 340, forcedActive: true }).tier, 'active')
  })

  it('缓冲日志支持自动轮转与同步 flush；StorageService.saveStateAsync 异步落盘成功', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dafeiyu-s2-io-'))
    try {
      const logPath = join(dir, 'app.log')
      const sink = createBufferedFileSink(logPath, { maxBytes: 120, maxFiles: 2, flushMs: 50 })
      sink.write('A'.repeat(130) + '\n')
      sink.flushSync()
      sink.write('B'.repeat(130) + '\n')
      sink.flushSync()
      assert.equal(existsSync(logPath), true)
      assert.equal(existsSync(`${logPath}.1`), true)
      assert.ok(readFileSync(logPath, 'utf8').includes('B'))

      const storage = new StorageService(dir, () => 123_456)
      const res = await storage.saveStateAsync({ ...createDefaultPersistedState(123_456), bond: 77 })
      assert.equal(res.ok, true)
      assert.equal(storage.loadState().data.bond, 77)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

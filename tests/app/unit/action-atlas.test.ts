// 新动作素材图集：26 帧索引连续、4×7 网格与 WebP 画布尺寸必须和 WhalePuppet 加载假设一致。

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, it } from 'node:test'
import { atlasColumns, atlasRows, frameCount, frames } from '../../../src/renderer/character/whale-mesh.js'

describe('action 图集（2026-12-15 接入的 10 张新动作素材）', () => {
  it('旧 16 帧编号不变，新帧 16–25 连续且名称一一对应', () => {
    assert.equal(frames.smile, 0)
    assert.equal(frames.back, 15)
    assert.deepEqual(
      [frames.tumbleStagger, frames.tumbleFallen, frames.tumbleDazed, frames.tumbleGetup,
        frames.cuddleReach, frames.cuddleHug, frames.cuddleNuzzle,
        frames.peekIn, frames.peekOut, frames.peekWake],
      [16, 17, 18, 19, 20, 21, 22, 23, 24, 25],
    )
    assert.equal(frameCount, 26)
    assert.equal(atlasColumns, 4)
    assert.equal(atlasRows, 7)
  })

  it('motion.webp 为 1600×2800 的 RIFF/WebP 画布（4 列 × 7 行 × 400px）', () => {
    const bytes = readFileSync(resolve(process.cwd(), 'assets/whale/motion.webp'))
    assert.equal(bytes.subarray(0, 4).toString('ascii'), 'RIFF')
    assert.equal(bytes.subarray(8, 12).toString('ascii'), 'WEBP')
    const chunk = bytes.subarray(12, 16).toString('ascii')
    let width: number
    let height: number
    if (chunk === 'VP8X') {
      width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16))
      height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16))
    } else {
      // lossless WebP（VP8L）：签名 0x2f 后 32 位依次为 width-1(14bit)、height-1(14bit)、alpha(1bit)、version(3bit)。
      assert.equal(chunk, 'VP8L')
      assert.equal(bytes[20], 0x2f)
      const bits = (bytes[21]! | (bytes[22]! << 8) | (bytes[23]! << 16) | (bytes[24]! << 24)) >>> 0
      width = 1 + (bits & 0x3fff)
      height = 1 + ((bits >>> 14) & 0x3fff)
    }
    assert.equal(width, atlasColumns * 400)
    assert.equal(height, atlasRows * 400)
  })
})

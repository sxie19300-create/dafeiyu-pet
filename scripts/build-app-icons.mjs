// 生成运行期需要的图标资源（纯 Node，无第三方依赖）。
//
// Tray 需要真实图标文件：这里用 zlib 现场编码 PNG，避免把二进制素材塞进仓库历史，
// 也避免 Tray 用空图标导致"托盘消失、用户无法退出"。

import { deflateSync } from 'node:zlib'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const outDir = join(root, 'dist', 'app', 'assets')

function crc32(buffer) {
  let table = crc32.table
  if (!table) {
    table = new Int32Array(256)
    for (let i = 0; i < 256; i += 1) {
      let value = i
      for (let j = 0; j < 8; j += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
      table[i] = value
    }
    crc32.table = table
  }
  let crc = -1
  for (const byte of buffer) crc = (crc >>> 8) ^ table[(crc ^ byte) & 0xff]
  return (crc ^ -1) >>> 0
}

function chunk(type, body) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(body.length, 0)
  const typeBuffer = Buffer.from(type, 'ascii')
  const crcBuffer = Buffer.alloc(4)
  crcBuffer.writeUInt32BE(crc32(Buffer.concat([typeBuffer, body])), 0)
  return Buffer.concat([length, typeBuffer, body, crcBuffer])
}

/** 生成一条大肥鱼剪影图标（RGBA）。 */
function drawFish(size) {
  const pixels = Buffer.alloc(size * size * 4, 0)
  const cx = size / 2
  const cy = size / 2
  const put = (x, y, r, g, b, a) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return
    const offset = (y * size + x) * 4
    const alpha = pixels[offset + 3] / 255
    const nextAlpha = a / 255
    const blend = nextAlpha + alpha * (1 - nextAlpha)
    if (blend <= 0) return
    pixels[offset] = Math.round((r * nextAlpha + pixels[offset] * alpha * (1 - nextAlpha)) / blend)
    pixels[offset + 1] = Math.round((g * nextAlpha + pixels[offset + 1] * alpha * (1 - nextAlpha)) / blend)
    pixels[offset + 2] = Math.round((b * nextAlpha + pixels[offset + 2] * alpha * (1 - nextAlpha)) / blend)
    pixels[offset + 3] = Math.round(blend * 255)
  }
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const dx = (x + 0.5 - cx) / (size * 0.40)
      const dy = (y + 0.5 - cy) / (size * 0.28)
      const inBody = dx * dx + dy * dy <= 1
      const tailX = (x + 0.5 - size * 0.12) / (size * 0.16)
      const tailY = (y + 0.5 - cy) / (size * 0.30)
      const inTail = Math.abs(tailX) <= 1 && Math.abs(tailY) <= 1 - Math.abs(tailX) * 0.6
      if (inBody) put(x, y, 0xf5, 0x9a, 0x2e, 255)
      else if (inTail) put(x, y, 0xe0, 0x7f, 0x1c, 235)
    }
  }
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const dx = x + 0.5 - (cx + size * 0.16)
      const dy = y + 0.5 - (cy - size * 0.05)
      if (dx * dx + dy * dy <= (size * 0.045) ** 2) put(x, y, 0x1c, 0x1c, 0x22, 255)
    }
  }
  return pixels
}

function encodePng(size, pixels) {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(size, 0)
  header.writeUInt32BE(size, 4)
  header[8] = 8
  header[9] = 6
  const raw = Buffer.alloc(size * (size * 4 + 1))
  for (let y = 0; y < size; y += 1) {
    raw[y * (size * 4 + 1)] = 0
    pixels.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4)
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

function encodeIco(entries) {
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(entries.length, 4)
  const dir = Buffer.alloc(entries.length * 16)
  let offset = 6 + dir.length
  for (let i = 0; i < entries.length; i += 1) {
    const { size, png } = entries[i]
    const base = i * 16
    dir[base] = size >= 256 ? 0 : size
    dir[base + 1] = size >= 256 ? 0 : size
    dir[base + 2] = 0
    dir[base + 3] = 0
    dir.writeUInt16LE(1, base + 4)
    dir.writeUInt16LE(32, base + 6)
    dir.writeUInt32LE(png.length, base + 8)
    dir.writeUInt32LE(offset, base + 12)
    offset += png.length
  }
  return Buffer.concat([header, dir, ...entries.map(e => e.png)])
}

mkdirSync(outDir, { recursive: true })
const png32 = encodePng(32, drawFish(32))
const target = join(outDir, 'tray.png')
writeFileSync(target, png32)
const ico = encodeIco([
  { size: 32, png: png32 },
  { size: 48, png: encodePng(48, drawFish(48)) },
  { size: 256, png: encodePng(256, drawFish(256)) },
])
const icoTarget = join(outDir, 'app.ico')
writeFileSync(icoTarget, ico)
process.stdout.write(`icons: ${target} ${png32.length} bytes, ${icoTarget} ${ico.length} bytes\n`)

// Rig 清单（**数据**，不是代码）：Phase 2 门禁"素材替换不修改引擎"的落点。
//
// 引擎（rig.ts / puppet.ts）只认三样东西：
//   1. `layers[].id`（LayerId 语义分层，contracts 定义）——决定"哪一层做什么动画"；
//   2. `layers[].z` ——绘制顺序；
//   3. `layers[].anchor` / `scale` ——注册点（同时是动画枢轴）与固定缩放。
// 几何、路径、颜色类名都在 rig-assets.ts 的素材表里。因此换正式大肥鱼素材时，
// 只需要产出新素材 + 改这份清单，引擎一行不改。
//
// 校验放在这里而不是引擎里：清单是开发期工件，写错要在构建/启动时就炸，
// 绝不能带着半份清单进渲染循环（半份清单 = 眼睛画到身体外面还静默通过）。

import type { LayerId, RigLayerSpec, RigManifest } from '../../shared/contracts.js'
import { ART_ANCHOR, ART_SIZE, RIG_PIVOTS } from './rig-assets.js'

/** LayerId 的运行时全集；清单校验与自测都用它，避免各处再写一份字符串数组。 */
export const LAYER_IDS: readonly LayerId[] = [
  'body',
  'eyeLeft',
  'eyeRight',
  'eyelidLeft',
  'eyelidRight',
  'mouth',
  'finLeft',
  'finRight',
  'blush',
]

export function isLayerId(value: string): value is LayerId {
  return (LAYER_IDS as readonly string[]).includes(value)
}

/** 默认占位素材清单：与旧内联 Rig 的几何完全等价，AlphaMask 因此不变。 */
export const DEFAULT_RIG_MANIFEST: RigManifest = {
  artSize: ART_SIZE,
  anchor: ART_ANCHOR,
  version: 1,
  layers: [
    layer('body', 'placeholder.body.v1', RIG_PIVOTS.body, 0, 1, true),
    layer('finLeft', 'placeholder.fin-left.v1', RIG_PIVOTS.finLeft, 1, 1, true),
    layer('finRight', 'placeholder.fin-right.v1', RIG_PIVOTS.finRight, 2, 1, true),
    layer('eyeLeft', 'placeholder.eye-left.v1', RIG_PIVOTS.eyeLeft, 3, 1, false),
    layer('eyeRight', 'placeholder.eye-right.v1', RIG_PIVOTS.eyeRight, 4, 1, false),
    layer('eyelidLeft', 'placeholder.eyelid-left.v1', RIG_PIVOTS.eyelidLeft, 5, 1, false),
    layer('eyelidRight', 'placeholder.eyelid-right.v1', RIG_PIVOTS.eyelidRight, 6, 1, false),
    layer('mouth', 'placeholder.mouth.v1', RIG_PIVOTS.mouth, 7, 1, false),
    layer('blush', 'placeholder.blush.v1', RIG_PIVOTS.blush, 8, 1, false),
  ],
}

/**
 * 第二份清单：整份换素材（asset id 全部换成 v2）+ 锚点平移 + scale 1.2。
 *
 * 它存在的唯一目的就是给 `rig-swap` 自测当证据材料：同一引擎喂两份不同清单，
 * 输出的图层 id 集合与 z 顺序必须完全一致 —— 只有几何不同。
 */
const SWAP_ANCHOR_DELTA = { x: 3, y: -2 } as const
const SWAP_SCALE = 1.2

function shifted(anchor: Readonly<{ x: number; y: number }>): Readonly<{ x: number; y: number }> {
  return { x: anchor.x + SWAP_ANCHOR_DELTA.x, y: anchor.y + SWAP_ANCHOR_DELTA.y }
}

export const SWAP_RIG_MANIFEST: RigManifest = validateManifest({
  artSize: ART_SIZE,
  anchor: { x: ART_ANCHOR.x + SWAP_ANCHOR_DELTA.x, y: ART_ANCHOR.y + SWAP_ANCHOR_DELTA.y },
  version: 2,
  layers: [
    layer('body', 'placeholder.body.v2', shifted(RIG_PIVOTS.body), 0, SWAP_SCALE, true),
    layer('finLeft', 'placeholder.fin-left.v2', shifted(RIG_PIVOTS.finLeft), 1, SWAP_SCALE, true),
    layer('finRight', 'placeholder.fin-right.v2', shifted(RIG_PIVOTS.finRight), 2, SWAP_SCALE, true),
    layer('eyeLeft', 'placeholder.eye-left.v2', shifted(RIG_PIVOTS.eyeLeft), 3, SWAP_SCALE, false),
    layer('eyeRight', 'placeholder.eye-right.v2', shifted(RIG_PIVOTS.eyeRight), 4, SWAP_SCALE, false),
    layer('eyelidLeft', 'placeholder.eyelid-left.v2', shifted(RIG_PIVOTS.eyelidLeft), 5, SWAP_SCALE, false),
    layer('eyelidRight', 'placeholder.eyelid-right.v2', shifted(RIG_PIVOTS.eyelidRight), 6, SWAP_SCALE, false),
    layer('mouth', 'placeholder.mouth.v2', shifted(RIG_PIVOTS.mouth), 7, SWAP_SCALE, false),
    layer('blush', 'placeholder.blush.v2', shifted(RIG_PIVOTS.blush), 8, SWAP_SCALE, false),
  ],
})

function layer(
  id: LayerId,
  asset: string,
  anchor: Readonly<{ x: number; y: number }>,
  z: number,
  scale: number,
  hitSilhouette: boolean,
): RigLayerSpec {
  return { id, asset, anchor, z, scale, hitSilhouette }
}

/** 清单里的图层按 z 升序（DOM 后插入者覆盖前者）。返回新数组，不改入参。 */
export function sortedLayers(manifest: RigManifest): readonly RigLayerSpec[] {
  return [...manifest.layers].sort((a, b) => a.z - b.z)
}

/** 清单里参与命中轮廓的图层（Phase 2 是 body + 左右鱼鳍）。 */
export function silhouetteLayers(manifest: RigManifest): readonly RigLayerSpec[] {
  return sortedLayers(manifest).filter(spec => spec.hitSilhouette)
}

function assertFinite(value: number, what: string): void {
  if (!Number.isFinite(value)) throw Error('rig-manifest-invalid:' + what + '-not-finite')
}

/**
 * 纯函数校验：不合法直接抛错（带原因码，便于日志与测试断言）。
 * 检查项：画布/角色锚点范围、层 id 唯一且属于 LayerId、z 不重复、锚点在画布内、scale > 0。
 */
export function validateManifest(manifest: RigManifest): RigManifest {
  assertFinite(manifest.artSize, 'artSize')
  if (manifest.artSize <= 0) throw Error('rig-manifest-invalid:artSize-not-positive')
  assertFinite(manifest.version, 'version')
  if (!Number.isInteger(manifest.version) || manifest.version < 1) {
    throw Error('rig-manifest-invalid:version')
  }

  assertFinite(manifest.anchor.x, 'anchor.x')
  assertFinite(manifest.anchor.y, 'anchor.y')
  if (
    manifest.anchor.x < 0 ||
    manifest.anchor.y < 0 ||
    manifest.anchor.x > manifest.artSize ||
    manifest.anchor.y > manifest.artSize
  ) {
    throw Error('rig-manifest-invalid:anchor-out-of-art')
  }

  if (manifest.layers.length === 0) throw Error('rig-manifest-invalid:no-layers')

  const seenIds = new Set<string>()
  const seenZ = new Set<number>()
  for (const spec of manifest.layers) {
    if (!isLayerId(spec.id)) throw Error('rig-manifest-invalid:layer-id:' + spec.id)
    if (seenIds.has(spec.id)) throw Error('rig-manifest-invalid:duplicate-layer-id:' + spec.id)
    seenIds.add(spec.id)

    if (spec.asset.trim() === '') throw Error('rig-manifest-invalid:asset-empty:' + spec.id)

    assertFinite(spec.z, 'z:' + spec.id)
    if (seenZ.has(spec.z)) throw Error('rig-manifest-invalid:duplicate-z:' + String(spec.z))
    seenZ.add(spec.z)

    assertFinite(spec.scale, 'scale:' + spec.id)
    if (spec.scale <= 0) throw Error('rig-manifest-invalid:scale-not-positive:' + spec.id)

    assertFinite(spec.anchor.x, 'anchor.x:' + spec.id)
    assertFinite(spec.anchor.y, 'anchor.y:' + spec.id)
    if (
      spec.anchor.x < 0 ||
      spec.anchor.y < 0 ||
      spec.anchor.x > manifest.artSize ||
      spec.anchor.y > manifest.artSize
    ) {
      throw Error('rig-manifest-invalid:layer-anchor-out-of-art:' + spec.id)
    }

    if (typeof spec.hitSilhouette !== 'boolean') {
      throw Error('rig-manifest-invalid:hit-silhouette:' + spec.id)
    }
  }

  return manifest
}

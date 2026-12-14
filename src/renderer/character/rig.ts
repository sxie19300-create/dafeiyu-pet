// 分层 Rig 引擎（manifest-driven）：引擎只认识"语义分层 + 清单"，不认识具体图形。
//
// 分工：
// - `rig-assets.ts`：素材表（路径/椭圆/颜色类名等 art data）；
// - `rig-manifest.ts`：清单（图层 id / asset / 锚点 / z / scale / 是否参与命中轮廓）；
// - 本文件：按清单查素材、按 z 排序、按锚点与 scale 定位，产出可动画的 DOM 结构。
//
// 每个图层产出三层 DOM：
//   placement（清单决定，运行期不变） → anim（puppet 每帧只写这一层） → 图形原语 / gaze 子组
// placement = translate(anchor) scale(scale) translate(-anchor)：锚点既是注册点又是动画枢轴，
// 所以动画代码只需要素材坐标里的枢轴，不需要知道任何图形长什么样。
//
// 兼容性：`ART_SIZE` / `ART_ANCHOR` / `SILHOUETTE_PATHS` / `mouthPath` / `classifyHitArea` /
// `buildRig` 保留原有导出（alphamask 与自测仍按老名字引用），默认清单下几何与旧内联 Rig 逐点一致。

import type { CharacterHitArea, EmotionType, Point, RigLayerSpec, RigManifest } from '../../shared/contracts.js'
import {
  ART_ANCHOR,
  ART_SIZE,
  EYE,
  FIN_PIVOT,
  MOUTH_CENTER,
  RIG_SVG_NAMESPACE,
  lookupRigAsset,
  mouthPath,
  type RigAsset,
  type RigPrimitive,
} from './rig-assets.js'
import {
  DEFAULT_RIG_MANIFEST,
  sortedLayers,
  validateManifest,
} from './rig-manifest.js'

// 旧名字继续对外可用（alphamask.ts / 其它模块按这名字引用）。
export { ART_ANCHOR, ART_SIZE, EYE, FIN_PIVOT, MOUTH_CENTER, mouthPath }

/** 创建 SVG 元素的工厂；自测/单测可注入假实现，避免依赖真实 document。 */
export type RigDocFactory = <K extends keyof SVGElementTagNameMap>(
  tag: K,
) => SVGElementTagNameMap[K]

function defaultDocFactory<K extends keyof SVGElementTagNameMap>(
  tag: K,
): SVGElementTagNameMap[K] {
  return document.createElementNS(RIG_SVG_NAMESPACE, tag) as SVGElementTagNameMap[K]
}

/** 单个图层的运行期句柄：puppet 通过它驱动动画，不再持有任何图形引用。 */
export type RigLayerHandle = Readonly<{
  id: RigLayerSpec['id']
  asset: string
  /** 素材坐标里的锚点（= 动画枢轴），来自清单。 */
  anchor: Point
  scale: number
  z: number
  hitSilhouette: boolean
  /** 清单定位组：运行期不变。 */
  placement: SVGGElement
  /** 动画组：puppet 每帧只写这里的 transform。 */
  anim: SVGGElement
  /** 视线子组（素材自带；没有则为 null）。 */
  gaze: SVGGElement | null
}>

export type RigLayers = Readonly<{
  svg: SVGSVGElement
  artSize: number
  anchor: Point
  /** 按 z 升序的图层 id：换素材后必须保持不变（rig-swap 自测断言它）。 */
  order: readonly RigLayerSpec['id'][]
  handles: readonly RigLayerHandle[]
  /** 按 id 取图层；清单里没有该层时返回 null（引擎不假设每个清单都有全部层）。 */
  layer(id: RigLayerSpec['id']): RigLayerHandle | null
  /** 参与命中轮廓的素材路径（素材坐标）；AlphaMask 由它栅格化，保证"看到的=命中的"。 */
  silhouettePaths: readonly string[]
  /** 表情切换：只替换带表情变体的图层（如嘴），引擎不判断具体是哪个图层。 */
  applyExpression(expression: EmotionType): void
  dispose(): void
}>

/** 素材坐标 → 属性字符串（保留 3 位小数，减少无谓的 style/attr 变更）。 */
function num(value: number): string {
  return String(Math.round(value * 1000) / 1000)
}

/** 绕锚点做非等比缩放的 transform（眼睑闭合、嘴张合都走它）。 */
export function pivotScaleTransform(anchor: Point, scaleX: number, scaleY: number): string {
  return (
    'translate(' + num(anchor.x) + ' ' + num(anchor.y) + ') scale(' + num(scaleX) + ' ' +
    num(scaleY) + ') translate(' + num(-anchor.x) + ' ' + num(-anchor.y) + ')'
  )
}

/** 绕锚点旋转（鱼鳍摆动）。 */
export function pivotRotateTransform(anchor: Point, degrees: number): string {
  return 'rotate(' + num(degrees) + ' ' + num(anchor.x) + ' ' + num(anchor.y) + ')'
}

/** 清单定位变换：translate(锚点) → scale → 反向 translate，锚点因此是不动点。 */
export function placementTransform(anchor: Point, scale: number): string {
  return (
    'translate(' + num(anchor.x) + ' ' + num(anchor.y) + ') scale(' + num(scale) + ') translate(' +
    num(-anchor.x) + ' ' + num(-anchor.y) + ')'
  )
}

function appendPrimitive(parent: Element, primitive: RigPrimitive, factory: RigDocFactory): void {
  switch (primitive.kind) {
    case 'path': {
      const element = factory('path')
      element.setAttribute('d', primitive.d)
      element.setAttribute('class', primitive.class)
      parent.append(element)
      return
    }
    case 'ellipse': {
      const element = factory('ellipse')
      element.setAttribute('cx', num(primitive.cx))
      element.setAttribute('cy', num(primitive.cy))
      element.setAttribute('rx', num(primitive.rx))
      element.setAttribute('ry', num(primitive.ry))
      element.setAttribute('class', primitive.class)
      parent.append(element)
      return
    }
    case 'circle': {
      const element = factory('circle')
      element.setAttribute('cx', num(primitive.cx))
      element.setAttribute('cy', num(primitive.cy))
      element.setAttribute('r', num(primitive.r))
      element.setAttribute('class', primitive.class)
      parent.append(element)
      return
    }
  }
}

function appendPrimitives(
  parent: Element,
  primitives: readonly RigPrimitive[],
  factory: RigDocFactory,
): void {
  for (const primitive of primitives) appendPrimitive(parent, primitive, factory)
}

/** 图层的初始图形：有表情变体的用 neutral 变体，否则用静态原语。 */
function initialPrimitives(asset: RigAsset): readonly RigPrimitive[] {
  const variant = asset.expressions?.neutral
  return variant === undefined ? asset.primitives : variant
}

/**
 * 由清单构建 Rig。
 * 传入未知 asset id 或非法清单会立刻抛错（清单与素材不同步属于开发期错误）。
 */
export function buildRigFromManifest(
  manifest: RigManifest,
  docFactory: RigDocFactory = defaultDocFactory,
): RigLayers {
  validateManifest(manifest)
  const layers = sortedLayers(manifest)

  const svg = docFactory('svg')
  svg.setAttribute('viewBox', '0 0 ' + num(manifest.artSize) + ' ' + num(manifest.artSize))
  svg.setAttribute('width', num(manifest.artSize))
  svg.setAttribute('height', num(manifest.artSize))
  svg.setAttribute('class', 'rig')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('focusable', 'false')

  const handles: RigLayerHandle[] = []
  // 表情变体容器：只有带变体的图层才有；applyExpression 时整组替换。
  const variantGroups = new Map<SVGGElement, RigAsset>()

  for (const spec of layers) {
    const asset = lookupRigAsset(spec.asset)

    const placement = docFactory('g')
    placement.setAttribute('class', 'rig-layer')
    placement.setAttribute('data-layer', spec.id)
    placement.setAttribute('transform', placementTransform(spec.anchor, spec.scale))

    const anim = docFactory('g')
    anim.setAttribute('class', 'rig-anim')
    anim.setAttribute('data-layer-anim', spec.id)

    const hasVariants = asset.expressions !== undefined
    if (hasVariants) {
      const variants = docFactory('g')
      variants.setAttribute('class', 'rig-variant')
      appendPrimitives(variants, initialPrimitives(asset), docFactory)
      anim.append(variants)
      variantGroups.set(variants, asset)
    } else {
      appendPrimitives(anim, asset.primitives, docFactory)
    }

    let gaze: SVGGElement | null = null
    if (asset.gaze !== undefined) {
      gaze = docFactory('g')
      gaze.setAttribute('class', 'rig-gaze')
      appendPrimitives(gaze, asset.gaze, docFactory)
      anim.append(gaze)
    }

    placement.append(anim)
    svg.append(placement)
    handles.push({
      id: spec.id,
      asset: spec.asset,
      anchor: { x: spec.anchor.x, y: spec.anchor.y },
      scale: spec.scale,
      z: spec.z,
      hitSilhouette: spec.hitSilhouette,
      placement,
      anim,
      gaze,
    })
  }

  const byId = new Map(handles.map(handle => [handle.id, handle]))
  const silhouettePaths: string[] = []
  for (const handle of handles) {
    if (!handle.hitSilhouette) continue
    for (const primitive of lookupRigAsset(handle.asset).primitives) {
      if (primitive.kind === 'path') silhouettePaths.push(primitive.d)
    }
  }

  let disposed = false
  return {
    svg,
    artSize: manifest.artSize,
    anchor: { x: manifest.anchor.x, y: manifest.anchor.y },
    order: handles.map(handle => handle.id),
    handles,
    layer: id => byId.get(id) ?? null,
    silhouettePaths,
    applyExpression: expression => {
      if (disposed) return
      for (const [container, asset] of variantGroups) {
        const primitives = asset.expressions?.[expression] ?? asset.primitives
        container.replaceChildren()
        appendPrimitives(container, primitives, docFactory)
      }
    },
    dispose: () => {
      if (disposed) return
      disposed = true
      variantGroups.clear()
      svg.remove()
    },
  }
}

/** 默认清单构建（旧 `buildRig()` 的等价物）。 */
export function buildRig(docFactory: RigDocFactory = defaultDocFactory): RigLayers {
  return buildRigFromManifest(DEFAULT_RIG_MANIFEST, docFactory)
}

/** 清单里 silhouettePaths 的便捷计算（不建 DOM，自测与 AlphaMask 复用）。 */
export function silhouettePathsFor(manifest: RigManifest): readonly string[] {
  validateManifest(manifest)
  const paths: string[] = []
  for (const spec of sortedLayers(manifest)) {
    if (!spec.hitSilhouette) continue
    for (const primitive of lookupRigAsset(spec.asset).primitives) {
      if (primitive.kind === 'path') paths.push(primitive.d)
    }
  }
  return paths
}

/** 只用于 AlphaMask 的实心轮廓：默认清单的 body + 左右鱼鳍（刻意不含眼睛/嘴/腮红）。 */
export const SILHOUETTE_PATHS: readonly string[] = silhouettePathsFor(DEFAULT_RIG_MANIFEST)

// ---------------------------------------------------------------- 命中区域划分

/** 身体（含鱼鳍）近似的椭圆，用于鱼鳍/头/身的区域划分。 */
const BODY_ELLIPSE = { cx: 64, cy: 64, rx: 50, ry: 50 } as const
/** 脸部（眼睛 + 嘴所在的中部区域）。 */
const FACE_ELLIPSE = { cx: 64, cy: 66, rx: 30, ry: 27 } as const

function insideEllipse(
  x: number,
  y: number,
  ellipse: Readonly<{ cx: number; cy: number; rx: number; ry: number }>,
): boolean {
  const nx = (x - ellipse.cx) / ellipse.rx
  const ny = (y - ellipse.cy) / ellipse.ry
  return nx * nx + ny * ny <= 1
}

/**
 * 命中区域划分（ICharacterPuppet.hitTest 的 area 部分）：
 * 鱼鳍 → 脸部 → 头部（上半身） → 身体（下半身）。
 * 纯几何近似即可，SPEC 5.2 允许各渲染器自行解释 CharacterHitArea。
 */
export function classifyHitArea(artX: number, artY: number): CharacterHitArea {
  const inBody = insideEllipse(artX, artY, BODY_ELLIPSE)
  const inLeftFin = artX < 34 && artY > 58 && artY < 104
  const inRightFin = artX > 94 && artY > 58 && artY < 104
  if (!inBody && (inLeftFin || inRightFin)) return 'fin'
  if (insideEllipse(artX, artY, FACE_ELLIPSE)) return 'face'
  if (artY < ART_ANCHOR.y) return 'head'
  return 'body'
}

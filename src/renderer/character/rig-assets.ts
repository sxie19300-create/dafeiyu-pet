// 占位素材表（art data）：Rig 引擎**只**按清单里的 `asset` 字符串查这张表。
//
// 为什么把几何单独拎出来：Phase 2 门禁是"素材替换不修改引擎"。引擎（rig.ts / puppet.ts）
// 只认识 LayerId（语义分层，contracts 定义）与锚点/层级/缩放（清单定义），任何路径数据、
// 椭圆半径、颜色类名都留在本文件；换正式大肥鱼素材时替换本表 + 清单即可，引擎一行不改。
//
// 坐标系约定：
// - 占位素材按 128×128「素材坐标系」直接绘制（与旧内联 SVG 完全一致，AlphaMask 因此保持同源）；
// - 清单的 `anchor` 是图层在素材坐标里的**注册点/动画枢轴**，`scale` 绕该点缩放；
// - 因此 scale=1 时 `translate(a) scale(1) translate(-a)` 是恒等变换，视觉与 AlphaMask 精确对齐。

import type { EmotionType } from '../../shared/contracts.js'

/** 素材坐标系边长（方形画布）。 */
export const ART_SIZE = 128
/** 角色锚点（素材坐标）。 */
export const ART_ANCHOR = { x: 64, y: 64 } as const

const SVG_NS = 'http://www.w3.org/2000/svg'
export const RIG_SVG_NAMESPACE = SVG_NS

/** 身体：头与躯干一体的圆钝团块。 */
const BODY_PATH =
  'M64 14 C99 14 114 37 114 62 C114 90 96 114 64 114 C32 114 14 90 14 62 C14 37 29 14 64 14 Z'
/** 第二套占位身体（"换美术"演示用）：略窄一点，证明引擎不认识具体图形。 */
const BODY_PATH_ALT =
  'M64 16 C96 16 110 38 110 62 C110 88 94 111 64 111 C34 111 18 88 18 62 C18 38 32 16 64 16 Z'
const FIN_LEFT_PATH = 'M17 64 C5 69 -1 82 5 98 C13 87 23 78 31 74 Z'
const FIN_RIGHT_PATH = 'M111 64 C123 69 129 82 123 98 C115 87 105 78 97 74 Z'

/** 嘴部中心，动画按这个点做纵向缩放。 */
export const MOUTH_CENTER = { x: 64, y: 88 } as const

const MOUTH_PATHS: Readonly<Record<EmotionType, string>> = {
  neutral: 'M55 84 Q64 89 73 84 Q64 88 55 84 Z',
  happy: 'M53 82 Q64 96 75 82 Q64 92 53 82 Z',
  sad: 'M55 90 Q64 82 73 90 Q64 87 55 90 Z',
  angry: 'M54 85 L74 85 L74 89 L54 89 Z',
  shy: 'M59 86 Q64 91 69 86 Q64 90 59 86 Z',
  sleepy: 'M57 88 Q64 93 71 88 Q64 91 57 88 Z',
  curious: 'M58 83 Q64 92 70 83 Q64 90 58 83 Z',
  excited: 'M51 80 Q64 97 77 80 Q64 95 51 80 Z',
}

export function mouthPath(expression: EmotionType): string {
  return MOUTH_PATHS[expression]
}

/** 眼睛几何：左右眼在素材坐标系里的中心与半径。 */
export const EYE = {
  left: { x: 48, y: 52 },
  right: { x: 80, y: 52 },
  rx: 11,
  ry: 12,
  pupilRx: 5.5,
  pupilRy: 6.2,
} as const

/** 眼睑的枢轴：眼睛顶端。闭眼 = 绕这条线做 scaleY(0→1)。 */
const LID_PIVOT = {
  left: { x: EYE.left.x, y: EYE.left.y - EYE.ry - 1 },
  right: { x: EYE.right.x, y: EYE.right.y - EYE.ry - 1 },
} as const

/** 腮红几何（表情差异用 CSS 透明度控制，不逐帧改属性）。 */
const BLUSH = {
  left: { x: 34, y: 72, rx: 8, ry: 5 },
  right: { x: 94, y: 72, rx: 8, ry: 5 },
} as const

/** 鱼鳍绕附着点摆动，这个点就是清单里鱼鳍图层的锚点。 */
export const FIN_PIVOT = {
  left: { x: 22, y: 70 },
  right: { x: 106, y: 70 },
} as const

/**
 * 素材原语：引擎唯一认识的"图形语言"。
 * 用判别联合而不是属性字典，是为了让替换素材时的字段拼写错误在编译期就暴露。
 */
export type RigPrimitive =
  | Readonly<{ kind: 'path'; d: string; class: string }>
  | Readonly<{ kind: 'ellipse'; cx: number; cy: number; rx: number; ry: number; class: string }>
  | Readonly<{ kind: 'circle'; cx: number; cy: number; r: number; class: string }>

/**
 * 单个图层素材。
 * - `primitives`：静态几何（按数组顺序绘制，后面的盖前面的）；
 * - `gaze`：跟随视线的子组（只有眼睛类素材有，引擎只做 translate，不认识图形）；
 * - `expressions`：表情变体（只有嘴这类会换形的素材有）。
 */
export type RigAsset = Readonly<{
  primitives: readonly RigPrimitive[]
  gaze?: readonly RigPrimitive[]
  expressions?: Readonly<Partial<Record<EmotionType, readonly RigPrimitive[]>>>
}>

// ---------------------------------------------------------------- 默认占位素材（v1）

const BODY_ASSET: RigAsset = {
  primitives: [
    { kind: 'path', d: BODY_PATH, class: 'rig-body' },
    { kind: 'ellipse', cx: 64, cy: 82, rx: 27, ry: 22, class: 'rig-belly' },
    // 轮廓单独一层画在填充之上，与旧实现完全一致。
    { kind: 'path', d: BODY_PATH, class: 'rig-body-outline' },
  ],
}

const FIN_LEFT_ASSET: RigAsset = {
  primitives: [{ kind: 'path', d: FIN_LEFT_PATH, class: 'rig-fin-shape' }],
}

const FIN_RIGHT_ASSET: RigAsset = {
  primitives: [{ kind: 'path', d: FIN_RIGHT_PATH, class: 'rig-fin-shape' }],
}

function eyeAsset(centerX: number, centerY: number): RigAsset {
  return {
    primitives: [
      { kind: 'ellipse', cx: centerX, cy: centerY, rx: EYE.rx, ry: EYE.ry, class: 'rig-eye' },
    ],
    gaze: [
      {
        kind: 'ellipse',
        cx: centerX,
        cy: centerY,
        rx: EYE.pupilRx,
        ry: EYE.pupilRy,
        class: 'rig-pupil',
      },
      { kind: 'circle', cx: centerX - 2, cy: centerY - 3, r: 2.2, class: 'rig-shine' },
    ],
  }
}

function lidAsset(centerX: number, centerY: number): RigAsset {
  return {
    primitives: [
      {
        kind: 'ellipse',
        cx: centerX,
        cy: centerY,
        rx: EYE.rx + 1,
        ry: EYE.ry + 1,
        class: 'rig-lid',
      },
    ],
  }
}

const MOUTH_ASSET: RigAsset = {
  primitives: [{ kind: 'path', d: MOUTH_PATHS.neutral, class: 'rig-mouth' }],
  expressions: Object.fromEntries(
    (Object.keys(MOUTH_PATHS) as EmotionType[]).map(expression => [
      expression,
      [{ kind: 'path', d: MOUTH_PATHS[expression], class: 'rig-mouth' }] as const,
    ]),
  ) as Readonly<Partial<Record<EmotionType, readonly RigPrimitive[]>>>,
}

const BLUSH_ASSET: RigAsset = {
  primitives: [
    { kind: 'ellipse', cx: BLUSH.left.x, cy: BLUSH.left.y, rx: BLUSH.left.rx, ry: BLUSH.left.ry, class: 'rig-blush' },
    { kind: 'ellipse', cx: BLUSH.right.x, cy: BLUSH.right.y, rx: BLUSH.right.rx, ry: BLUSH.right.ry, class: 'rig-blush' },
  ],
}

/**
 * 图层几何枢轴（由素材自身决定，不是引擎猜的）。
 * 清单的 anchor 取这里的值 —— 换素材时改锚点即可，动画代码不动。
 */
export const RIG_PIVOTS = {
  body: ART_ANCHOR,
  eyeLeft: EYE.left,
  eyeRight: EYE.right,
  eyelidLeft: LID_PIVOT.left,
  eyelidRight: LID_PIVOT.right,
  mouth: MOUTH_CENTER,
  finLeft: FIN_PIVOT.left,
  finRight: FIN_PIVOT.right,
  blush: ART_ANCHOR,
} as const

// ---------------------------------------------------------------- 第二套占位素材（"换美术"演示）
//
// 只用于 rig-swap 自测：id 全换、几何略有差异。同一引擎必须输出相同的图层 id 顺序，
// 这就是"换素材不改引擎"的可核验证据。

/** 把数值属性按因子收缩，得到一套形状不同的占位素材。 */
function shrinkPrimitive(primitive: RigPrimitive, factor: number): RigPrimitive {
  switch (primitive.kind) {
    case 'path':
      return { ...primitive, d: primitive.d === BODY_PATH ? BODY_PATH_ALT : primitive.d }
    case 'ellipse':
      return { ...primitive, rx: primitive.rx * factor, ry: primitive.ry * factor }
    case 'circle':
      return { ...primitive, r: primitive.r * factor }
  }
}

function toAlternate(asset: RigAsset, factor: number): RigAsset {
  const mapped: RigAsset = {
    primitives: asset.primitives.map(primitive => shrinkPrimitive(primitive, factor)),
  }
  const withGaze =
    asset.gaze === undefined
      ? mapped
      : { ...mapped, gaze: asset.gaze.map(primitive => shrinkPrimitive(primitive, factor)) }
  return asset.expressions === undefined
    ? withGaze
    : { ...withGaze, expressions: asset.expressions }
}

const ALT_FACTOR = 0.96

/**
 * 素材工厂表：`asset` 字符串 → 素材。引擎只做查表，未知 id 会抛错（清单写错要立刻暴露）。
 */
export const RIG_ASSETS: Readonly<Record<string, RigAsset>> = {
  'placeholder.body.v1': BODY_ASSET,
  'placeholder.fin-left.v1': FIN_LEFT_ASSET,
  'placeholder.fin-right.v1': FIN_RIGHT_ASSET,
  'placeholder.eye-left.v1': eyeAsset(EYE.left.x, EYE.left.y),
  'placeholder.eye-right.v1': eyeAsset(EYE.right.x, EYE.right.y),
  'placeholder.eyelid-left.v1': lidAsset(EYE.left.x, EYE.left.y),
  'placeholder.eyelid-right.v1': lidAsset(EYE.right.x, EYE.right.y),
  'placeholder.mouth.v1': MOUTH_ASSET,
  'placeholder.blush.v1': BLUSH_ASSET,

  'placeholder.body.v2': toAlternate(BODY_ASSET, ALT_FACTOR),
  'placeholder.fin-left.v2': toAlternate(FIN_LEFT_ASSET, ALT_FACTOR),
  'placeholder.fin-right.v2': toAlternate(FIN_RIGHT_ASSET, ALT_FACTOR),
  'placeholder.eye-left.v2': toAlternate(eyeAsset(EYE.left.x, EYE.left.y), ALT_FACTOR),
  'placeholder.eye-right.v2': toAlternate(eyeAsset(EYE.right.x, EYE.right.y), ALT_FACTOR),
  'placeholder.eyelid-left.v2': toAlternate(lidAsset(EYE.left.x, EYE.left.y), ALT_FACTOR),
  'placeholder.eyelid-right.v2': toAlternate(lidAsset(EYE.right.x, EYE.right.y), ALT_FACTOR),
  'placeholder.mouth.v2': toAlternate(MOUTH_ASSET, ALT_FACTOR),
  'placeholder.blush.v2': toAlternate(BLUSH_ASSET, ALT_FACTOR),
}

/** 按 id 查素材；未知 id 直接抛错（清单/素材不同步属于开发期错误，不能静默降级）。 */
export function lookupRigAsset(asset: string): RigAsset {
  const found = RIG_ASSETS[asset]
  if (found === undefined) throw Error('rig-asset-unknown:' + asset)
  return found
}

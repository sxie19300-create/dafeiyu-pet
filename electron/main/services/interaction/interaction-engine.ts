// InteractionEngine：主动互动、三档互动模式、防打扰与气泡输出生命周期（SPEC 12.2 / 13.1–13.3）。
//
// 职责边界：
//   - 管理安静/普通/活泼三档模式、防打扰时段、主动气泡冷却与台词去重；
//   - 用户控制与全屏保护永远高于主动互动（allowsVisible=false 时立即抑制并清空主动气泡）；
//   - 只产出气泡文本与口型包络（mouthOpen），绝不直接切换 BehaviorState。

import type {
  ActivityProfileMode,
  BehaviorState,
  BubbleSnapshot,
  CharacterHitArea,
  EmotionType,
  QuietHoursConfig,
} from '../../../../src/shared/contracts.js'
import { LIMITS } from '../../../../src/shared/contracts.js'

export type ProactiveTriggerKind =
  | 'cursor-near'
  | 'user-return'
  | 'long-no-interaction'
  | 'behavior-event'
  | 'time-greeting'

export type InteractionEngineConfig = Readonly<{
  mode: ActivityProfileMode
  quietHours: QuietHoursConfig
  bubbleDurationMs: number
  proactiveCooldownMs: Readonly<Record<ActivityProfileMode, number>>
  dedupeHistorySize: number
}>

export const DEFAULT_QUIET_HOURS: QuietHoursConfig = Object.freeze({
  enabled: false,
  startHour: 23,
  endHour: 7,
})

export const DEFAULT_INTERACTION_CONFIG: InteractionEngineConfig = Object.freeze({
  mode: 'normal',
  quietHours: DEFAULT_QUIET_HOURS,
  bubbleDurationMs: 4_800,
  proactiveCooldownMs: Object.freeze({
    quiet: Number.POSITIVE_INFINITY,
    normal: 22_000,
    lively: 14_000,
  }),
  dedupeHistorySize: 10,
})

export type ActiveBubbleState = Readonly<{
  id: number
  text: string
  startedAt: number
  durationMs: number
  proactive: boolean
  progress: number
  mouthOpen: number
}>

const PROACTIVE_LINES: Readonly<Record<ProactiveTriggerKind, readonly string[]>> = Object.freeze({
  'cursor-near': [
    '嗯？路过我这边啦～',
    '要摸摸头吗，我可以乖乖不动哦',
    '我在偷偷跟着你的鼠标看呢',
    '戳我一下会有惊喜，双击还能聊天哦',
    '鼠标晃来晃去的，有点像小鱼饵！',
    '忙累了吗？停下来捏捏我歇两秒吧',
  ],
  'user-return': [
    '欢迎回来！刚才我自己在桌面上发呆呢',
    '你回来啦，我还以为你偷偷去摸鱼了',
    '嘿，终于又见到你啦～',
    '你不在的时候我乖乖看家了哦',
    '叮咚，专属桌宠重新上线陪你！',
  ],
  'long-no-interaction': [
    '冒个泡泡提醒一下：我一直在这儿陪你哦',
    '好安静呀……要不要双击和我聊两句？',
    '盯屏幕好久啦，眨眨眼、伸个懒腰吧～',
    '咕噜咕噜，记得喝口水润润喉咙哦',
    '在专心忙大事吗？那我小声陪着你',
    '偷偷看看你在忙什么……加油呀！',
  ],
  'behavior-event': [
    '慢慢溜达一圈也挺舒服的～',
    '刚才在发呆，忽然想到一件好玩的事',
    '晃累了就歇一会儿，不急不急',
    '桌面上的风今天好像很温柔呢',
  ],
  'time-greeting': [
    '新时段啦，记得喝口水～',
    '这个点刚刚好，一起摸会儿鱼？',
    '注意护眼，别一直盯着屏幕哦',
  ],
})

const TIME_GREETING_LINES: Readonly<Record<'dawn' | 'morning' | 'noon' | 'afternoon' | 'evening' | 'late-night', readonly string[]>> = Object.freeze({
  dawn: ['这么早就醒啦？还是刚熬完夜呀', '清晨的屏幕光软软的，早安～'],
  morning: ['早安呀！今天也要元气满满哦', '早上好～先喝口水再开工吧', '新的一天开始啦，我来陪你！'],
  noon: ['中午啦，记得好好吃顿饭哦', '午间容易犯困，歇一会儿再继续吧～', '咕噜咕噜，我也有点想午休了'],
  afternoon: ['下午好呀，要不要来杯续命水？', '下午容易走神，我陪你一起撑过去！', '伸个懒腰，下午也要顺顺利利～'],
  evening: ['辛苦一天啦，晚上放松一下吧～', '傍晚好呀，今天过得还开心吗？', '忙完记得犒劳一下自己哦'],
  'late-night': ['夜深啦，还在忙呀？我陪你待一会儿～', '这么晚还没睡吗，注意别太累着自己哦', '深夜限定陪伴模式开启，轻声陪着你～'],
})

const POKE_LINES: Readonly<Record<CharacterHitArea, readonly string[]>> = Object.freeze({
  head: [
    '摸头最舒服啦～',
    '嘿嘿，继续摸摸嘛',
    '头顶被你摸暖呼呼的',
    '唔……再多揉两下也行哦',
    '被摸头的时候最安心啦',
  ],
  face: [
    '哎呀别捏脸啦！',
    '脸颊都被你戳鼓起来了',
    '有点害羞呢……',
    '轻一点嘛，脸蛋很软的',
    '再捏我就要鼓成河豚啦！',
  ],
  fin: [
    '痒痒的，小手手在扑腾！',
    '别挠这边啦，要笑出声了',
    '拍拍手，准备好出发～',
    '嘿嘿，握握手交个朋友！',
  ],
  body: [
    '哎哟，戳到肚子啦',
    '软软的吧？不许笑我胖哦',
    '咕噜咕噜，我在听呢～',
    '怎么啦，想和我聊天就双击我呀',
    '诶？是在喊我吗？',
  ],
  none: ['哎哟'],
})

const DRAG_PICKUP_LINES: readonly string[] = Object.freeze([
  '诶诶，被拎起来啦！',
  '要带我去哪儿呀～',
  '抓稳一点哦，我有点恐高！',
  '起飞咯——准备换个地方待着吗？',
])

const DRAG_GENTLE_LINES: readonly string[] = Object.freeze([
  '落地啦，这里视野真不错～',
  '新位置挺舒服的，谢谢呀！',
  '我就乖乖待在这儿陪你吧～',
  '嗯嗯，靠这边看着你刚刚好',
])

const DRAG_ROUGH_LINES: readonly string[] = Object.freeze([
  '呜哇转晕啦！慢点慢点！',
  '喂——差点把我甩飞出去啦！',
  '头晕晕的，要摸摸头才能哄好！',
])

const BEHAVIOR_LINES: Readonly<Partial<Record<BehaviorState, readonly string[]>>> = Object.freeze({
  idle: ['安安静静待一会儿也很棒～', '发会儿呆，陪你慢慢忙'],
  wander: ['起来稍微活动一下～', '慢慢溜达两步，透透气'],
  explore: ['去那边看看有什么好玩的～', '嗯？那边好像有点意思'],
  play: ['心情真好，转个圈玩一会儿～', '今天精力满满的！'],
  rest: ['活动够啦，先歇口气～', '靠在这儿充会儿电'],
  sleep: ['困啦……先眯一会儿哦', '晚安模式启动，zzZ'],
  approach: ['溜达过来看看你在忙什么～', '过来靠你近一点待着'],
})

function timeBucketForHour(hour: number): 'dawn' | 'morning' | 'noon' | 'afternoon' | 'evening' | 'late-night' {
  const h = Number.isFinite(hour) ? ((Math.floor(hour) % 24) + 24) % 24 : 12
  if (h >= 5 && h < 7) return 'dawn'
  if (h >= 7 && h < 11) return 'morning'
  if (h >= 11 && h < 14) return 'noon'
  if (h >= 14 && h < 18) return 'afternoon'
  if (h >= 18 && h < 22) return 'evening'
  return 'late-night'
}

export function isInQuietHours(hour: number, quietHours: QuietHoursConfig): boolean {
  if (!quietHours.enabled || !Number.isFinite(hour)) return false
  const h = ((Math.floor(hour) % 24) + 24) % 24
  const start = ((Math.floor(quietHours.startHour) % 24) + 24) % 24
  const end = ((Math.floor(quietHours.endHour) % 24) + 24) % 24
  if (start === end) return false
  if (start < end) return h >= start && h < end
  return h >= start || h < end
}

export class InteractionEngine {
  private modeValue: ActivityProfileMode
  private quietHoursValue: QuietHoursConfig
  private readonly bubbleDurationMs: number
  private readonly proactiveCooldownMs: Readonly<Record<ActivityProfileMode, number>>
  private readonly dedupeHistorySize: number
  private readonly rng: () => number
  private bubbleSeq = 0
  private active: ActiveBubbleState | null = null
  private lastProactiveAt = Number.NEGATIVE_INFINITY
  private recentLines: string[] = []
  private recentPokeTimes: number[] = []

  constructor(config?: Partial<InteractionEngineConfig>, rng: () => number = Math.random) {
    this.modeValue = config?.mode ?? DEFAULT_INTERACTION_CONFIG.mode
    this.quietHoursValue = config?.quietHours ?? DEFAULT_INTERACTION_CONFIG.quietHours
    this.bubbleDurationMs = Math.max(1_000, config?.bubbleDurationMs ?? DEFAULT_INTERACTION_CONFIG.bubbleDurationMs)
    this.proactiveCooldownMs = config?.proactiveCooldownMs ?? DEFAULT_INTERACTION_CONFIG.proactiveCooldownMs
    this.dedupeHistorySize = Math.max(1, config?.dedupeHistorySize ?? DEFAULT_INTERACTION_CONFIG.dedupeHistorySize)
    this.rng = rng
  }

  get mode(): ActivityProfileMode {
    return this.modeValue
  }

  get quietHours(): QuietHoursConfig {
    return this.quietHoursValue
  }

  get currentBubble(): ActiveBubbleState | null {
    return this.active
  }

  setMode(mode: ActivityProfileMode): void {
    this.modeValue = mode
    if (mode === 'quiet' && this.active !== null && this.active.proactive) {
      this.active = null
    }
  }

  setQuietHours(quietHours: QuietHoursConfig): void {
    this.quietHoursValue = Object.freeze({
      enabled: quietHours.enabled === true,
      startHour: ((Math.floor(quietHours.startHour) % 24) + 24) % 24,
      endHour: ((Math.floor(quietHours.endHour) % 24) + 24) % 24,
    })
  }

  /** 推进气泡生命周期与口型包络；全屏隐藏/不可见时立即清空气泡（用户控制与安全优先）。 */
  tick(nowMs: number, allowsVisible: boolean): ActiveBubbleState | null {
    if (!allowsVisible) {
      if (this.active !== null) this.active = null
      return null
    }
    if (this.active === null) return null
    const elapsed = Math.max(0, nowMs - this.active.startedAt)
    if (elapsed >= this.active.durationMs) {
      this.active = null
      return null
    }
    const progress = Math.min(1, elapsed / this.active.durationMs)
    // 前 75% 模拟自然说话口型起伏，后 25% 闭嘴停留供阅读。
    const mouthOpen =
      progress < 0.75
        ? Math.max(0, Math.min(1, 0.25 + 0.45 * Math.abs(Math.sin(elapsed / 120))))
        : 0
    this.active = Object.freeze({ ...this.active, progress, mouthOpen })
    return this.active
  }

  /** 用户主动打断当前输出（SPEC 12.2 interrupt）。 */
  interrupt(): boolean {
    if (this.active === null) return false
    this.active = null
    return true
  }

  /** 直接回复（用户主动对话或明确点击响应），不受安静模式的主动抑制拦截。 */
  speakDirect(text: string, nowMs: number, durationMs?: number): ActiveBubbleState | null {
    const clean = text.trim().slice(0, LIMITS.bubbleChars)
    if (clean.length === 0) return null
    return this.openBubble(clean, nowMs, false, durationMs)
  }

  /** 用户直接戳角色各部位的即时气泡反馈（补全连续点击触发源，安静模式下不主动弹泡）。 */
  onPoke(area: CharacterHitArea, emotion: EmotionType, nowMs: number): ActiveBubbleState | null {
    if (this.modeValue === 'quiet') return null
    this.recentPokeTimes = this.recentPokeTimes.filter(ts => nowMs - ts <= 10_000)
    this.recentPokeTimes.push(nowMs)
    const isRapidPoke = this.recentPokeTimes.length >= 4
    const pool = isRapidPoke
      ? ['喂喂喂！连戳这么多次会被你戳晕的啦～', '哈哈哈哈好痒！停手停手求放过！', '连击达人就是你吧，我快变成河豚鼓起来啦！']
      : emotion === 'angry'
        ? ['别一直戳我啦！', '再戳就要吐泡泡抗议了！', '哼，不理你啦……除非哄哄我']
        : emotion === 'sleepy'
          ? ['唔……人家有点困嘛，轻点戳', '迷迷糊糊被你戳醒啦～']
          : emotion === 'shy'
            ? ['唔，被你一直看有点不好意思……', '脸都红啦，轻一点嘛～']
            : POKE_LINES[area]
    const line = this.pickDeduplicated(pool)
    return this.openBubble(line, nowMs, false, 3_600)
  }

  /** 轻量照料与抚摸动作的暖心气泡反馈（喂食/陪玩/哄睡/长按抚摸）。 */
  onCareAction(kind: 'feed' | 'play-care' | 'nap' | 'pet-hold', nowMs: number): ActiveBubbleState | null {
    const pools: Record<'feed' | 'play-care' | 'nap' | 'pet-hold', readonly string[]> = {
      feed: ['啊呜～香喷喷的小鱼干！精力瞬间满格啦！', '好好吃！谢谢投喂，蹭蹭你～', '嚼嚼嚼……幸福感爆棚！'],
      'play-care': ['耶！转圈圈吐泡泡，陪我玩最开心啦～', '接招！桌面冲浪大肥鱼出动！', '嘿嘿，今天一点也不无聊啦！'],
      nap: ['唔……盖好小被子，先眯一小会儿哦～', '晚安小憩模式启动，呼噜呼噜……'],
      'pet-hold': ['呼噜呼噜……被轻轻摸摸最舒服啦～', '嘿嘿，再多摸两秒嘛～'],
    }
    const line = this.pickDeduplicated(pools[kind])
    return this.openBubble(line, nowMs, false, 4_000)
  }

  /** 用户开始拖动抓起角色时的即兴反应（安静模式保持静默）。 */
  onDragStart(emotion: EmotionType, nowMs: number): ActiveBubbleState | null {
    if (this.modeValue === 'quiet') return null
    const pool = emotion === 'sleepy' ? ['唔……迷迷糊糊被抱起来了～', '轻点晃呀，我还困着呢'] : DRAG_PICKUP_LINES
    const line = this.pickDeduplicated(pool)
    return this.openBubble(line, nowMs, false, 2_800)
  }

  /** 用户放下或甩开角色时的反应（安静模式保持静默）。 */
  onDragEnd(rough: boolean, emotion: EmotionType, nowMs: number): ActiveBubbleState | null {
    if (this.modeValue === 'quiet') return null
    const pool = rough || emotion === 'angry' ? DRAG_ROUGH_LINES : DRAG_GENTLE_LINES
    const line = this.pickDeduplicated(pool)
    return this.openBubble(line, nowMs, false, 3_400)
  }

  /** 尝试触发主动互动气泡：严格遵守全屏保护、安静模式、防打扰时段与主动冷却。 */
  tryProactive(params: Readonly<{
    trigger: ProactiveTriggerKind
    nowMs: number
    hourOfDay: number
    allowsVisible: boolean
    behavior?: BehaviorState
  }>): ActiveBubbleState | null {
    if (!params.allowsVisible) return null
    if (this.modeValue === 'quiet') return null
    if (isInQuietHours(params.hourOfDay, this.quietHoursValue)) return null
    const cooldown = this.proactiveCooldownMs[this.modeValue]
    if (params.nowMs - this.lastProactiveAt < cooldown) return null

    let pool: readonly string[]
    if (params.trigger === 'behavior-event' && params.behavior !== undefined && BEHAVIOR_LINES[params.behavior]) {
      pool = BEHAVIOR_LINES[params.behavior] as readonly string[]
    } else if (params.trigger === 'time-greeting') {
      pool = TIME_GREETING_LINES[timeBucketForHour(params.hourOfDay)]
    } else {
      pool = PROACTIVE_LINES[params.trigger]
    }
    const line = this.pickDeduplicated(pool)
    this.lastProactiveAt = params.nowMs
    return this.openBubble(line, params.nowMs, true)
  }

  /** 生成给 Renderer 的只读快照，锚点始终由 Main 按最新局部角色坐标同步。 */
  toBubbleSnapshot(localAnchor: Readonly<{ x: number; y: number }>): BubbleSnapshot | null {
    if (this.active === null) return null
    return Object.freeze({
      id: this.active.id,
      text: this.active.text,
      anchor: Object.freeze({ x: Math.round(localAnchor.x), y: Math.round(localAnchor.y - 96) }),
      progress: Math.round(this.active.progress * 1000) / 1000,
      proactive: this.active.proactive,
    })
  }

  private openBubble(text: string, nowMs: number, proactive: boolean, durationMs?: number): ActiveBubbleState {
    this.bubbleSeq += 1
    this.rememberLine(text)
    const duration = Math.max(1_000, durationMs ?? this.bubbleDurationMs)
    this.active = Object.freeze({
      id: this.bubbleSeq,
      text,
      startedAt: nowMs,
      durationMs: duration,
      proactive,
      progress: 0,
      mouthOpen: 0.3,
    })
    return this.active
  }

  private pickDeduplicated(pool: readonly string[]): string {
    if (pool.length === 0) return '……'
    const fresh = pool.filter(line => !this.recentLines.includes(line))
    const candidates = fresh.length > 0 ? fresh : pool
    const raw = this.rng()
    const unit = Number.isFinite(raw) ? Math.min(0.999999, Math.max(0, raw)) : 0
    return candidates[Math.floor(unit * candidates.length)] ?? candidates[0] ?? '……'
  }

  private rememberLine(line: string): void {
    this.recentLines.push(line)
    if (this.recentLines.length > this.dedupeHistorySize) {
      this.recentLines.splice(0, this.recentLines.length - this.dedupeHistorySize)
    }
  }
}

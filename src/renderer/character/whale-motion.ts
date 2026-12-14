import type { CharacterAction, EmotionType } from '../../shared/contracts.js'
import { frames as f } from './whale-mesh.js'

export function selectPose(action: CharacterAction, t: number, expression: EmotionType, mouth: number) {
  const cycle = (period: number) => (t % period) / period
  switch (action) {
    case 'dragged': return f.dragged
    case 'sleep': return f.sleep
    case 'tumble': {
      // 新动作素材：踉跄瞬间 → 失衡侧倒 → 坐地发懵 → 努力起身 → 回神微笑。
      // 整身大幅旋转已由画师画进关键帧，app.ts 只叠加 tumbleKeyframeVisual 的轻微起伏。
      if (t < 180) return f.tumbleStagger
      if (t < 620) return f.tumbleFallen
      if (t < 1180) return f.tumbleDazed
      if (t < 1520) return f.tumbleGetup
      return f.smile
    }
    case 'tumble-stagger': return f.tumbleStagger
    case 'talk': {
      // 说话时先轻挥手打招呼，随后以柔和节奏在微笑与开心间切换，避免每 0.3s 频繁挥臂。
      if (t < 900) return f.wave
      const p = cycle(3800)
      return p < .22 ? f.wave : p < .68 ? f.smile : f.cheer
    }
    case 'cuddle': {
      // 抱鼠标贴贴：到达后先张臂，再环抱；每 3.8 秒里约 0.8 秒从环抱换成贴贴蹭蹭。
      if (t < 180) return f.cuddleReach
      const p = ((t - 180) % 3800) / 3800
      if (p < .62) return f.cuddleHug
      if (p < .84) return f.cuddleNuzzle
      return f.cuddleHug
    }
    case 'cuddle-reach': return f.cuddleReach
    case 'peek': return f.peekIn
    case 'peek-out': return f.peekOut
    case 'peek-wake': return f.peekWake
    case 'look': return cycle(9200) < .78 ? f.look : f.profile
    case 'stretch': return cycle(11000) < .32 ? f.stretch : f.blink
    case 'poke': return t < 420 ? f.surprised : f.cheer
    case 'jump': return f.jump
    case 'play': {
      // 玩耍节奏放缓至 7.6s 一轮：仅偶尔轻跳一次，其余时间保持舒展的微笑/招手/欢呼。
      const p = cycle(7600)
      if (p < .10) return f.jump
      if (p < .42) return f.wave
      if (p < .76) return f.smile
      return f.cheer
    }
    case 'walk': return [f.stride, f.stand, f.step, f.lift][Math.floor(cycle(1040) * 4)]
    case 'idle':
      if (cycle(5400) > .965) return f.blink
      if (mouth > .2) return f.cheer
      if (expression === 'sleepy') return f.blink
      if (expression === 'curious') return cycle(12000) < .55 ? f.look : f.smile
      if (expression === 'angry' || expression === 'sad') return f.surprised
      if (expression === 'shy') return cycle(6200) < .28 ? f.blink : f.smile
      if (expression === 'excited' || expression === 'happy') return cycle(9500) < .28 ? f.cheer : f.smile
      return cycle(22000) < .08 ? f.cheer : f.smile
  }
}

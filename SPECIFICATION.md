# 大肥鱼桌面生命体 V1.1.1
## Development Specification & Architecture Freeze

**版本：** V1.1.1（整合修订版）  
**日期：** 2026年12月13日  
**开发平台：** Windows 10 / Windows 11 x64  
**技术栈：** Electron + Vite + TypeScript  
**项目性质：** 独立桌面虚拟生命应用  
**开发原则：** 本地自主运行、低资源消耗、模块化、可持续扩展。

**2026-12-13 用户范围修订。** 当前开发和验收采用一块活动屏（L0）。双屏实测、跨屏移动和异构 DPI 推迟，不要求连接第二块屏来推进本轮。保留多屏合成回归。只要无法唯一确定活动路径与物理屏的对应关系，就隐藏并停止交互，重新获证后再恢复。此修订不预选窗口移动策略，也不豁免全屏保护、原生穿透、故障恢复与性能实测。

---

# 第一章：项目定义与总体目标

## 1.1 项目定位

开发一款以「大肥鱼」为角色形象的桌面虚拟宠物。

大肥鱼不是一个单纯的动画挂件，也不是一个必须等待用户输入指令才能工作的 AI 助手。

它应该拥有：

- 独立的内部时间。
- 自身的需求和情绪。
- 自主活动与生活规律。
- 自主移动和探索能力。
- 与用户的互动能力。
- 稳定的人格。
- 可选的长期记忆能力。
- 可选的智能对话能力。

即使用户没有主动操作，它也应该能够按照自己的状态开展活动。

## 1.2 核心目标

| 优先级 | 目标 | 说明 |
|---|---|---|
| P0 | 视觉生命感 | 呼吸、眨眼、鱼鳍摆动、自然形变 |
| P0 | 自主移动 | 能够在桌面范围内独立活动 |
| P0 | 自主生活 | 玩耍、探索、休息、睡觉 |
| P0 | 行为系统 | 需求驱动的行为决策 |
| P1 | 情绪人格 | 根据内部状态表现不同情绪 |
| P1 | 主动互动 | 能够主动寻找和回应用户 |
| P2 | 智能对话 | 接入 DSH 模型 |
| P2 | 长期记忆 | 接入 DSH Memory |
| P2 | 人格演化 | 根据长期互动缓慢改变性格特质 |

## 1.3 V1 非目标

暂不实现：

- 多角色系统。
- 完整 Live2D。
- Spine 动画。
- 语音识别。
- TTS 语音输出。
- 持续屏幕录制。
- 实时视觉识别。
- 自动控制鼠标和键盘。
- 多 Agent 协作。
- 自主修改系统文件。

但架构必须为未来扩展保留接口。

---

# 第二章：总体架构

## 2.1 系统架构

V1 采用分层架构。

```text
                  大肥鱼桌面生命体
                           │
       ┌───────────────────┼───────────────────┐
       │                   │                   │
    表现系统             生命系统             感知系统
       │                   │                   │
  Character            Simulation           World
  Renderer               Clock             Blackboard
       │                   │                   │
  Animation             Life Engine        Perception
  Physics                   │               Providers
       │                    │                   │
       └────────────────────┼───────────────────┘
                            │
                       Behavior Engine
                            │
                       Emotion Engine
                            │
                      Interaction Engine
                            │
                ┌───────────┴───────────┐
                │                       │
           Input Channel          Output Channel
                │                       │
                └───────────┬───────────┘
                            │
                       Pet AI Adapter
                            │
                         DSH Bridge
                            │
                   ┌────────┴────────┐
                   │                 │
                  LLM              Memory
```

## 2.2 模块职责与进程归属

| 模块 | 唯一职责 | 进程归属 |
|---|---|---|
| SimulationClock | 维护固定步长模拟时间 | Main |
| LifeEngine | 维护需求数值和生活节律 | Main |
| EmotionEngine | 维护当前情绪 | Main |
| RelationshipEngine | 维护亲密度 bond 和关系变化 | Main |
| BehaviorEngine | 唯一行为状态机和决策者 | Main |
| WorldBlackboard | 存储经过校验的环境感知事实 | Main |
| PerceptionProvider | 提供环境信息，不执行行为 | Main |
| InteractionEngine | 解释用户事件、管理交互模式并向行为系统提交事件 | Main |
| PetAIAdapter | 管理智能对话请求与结构化输出校验 | Main |
| MemoryAdapter | 管理经授权的长期记忆访问 | Main |
| Storage | 原子持久化权威状态与配置 | Main |
| WindowManager | 管理原生窗口、显示器、DPI 和窗口坐标 | Main |
| IPC / Preload API | 提供类型化、白名单化的进程通信 | Main + Preload |
| MovementEngine | 高频局部运动、插值和视觉物理；不决定生活行为 | Renderer |
| CharacterRenderer | 将语义动画指令转换为视觉表现 | Renderer |
| ICharacterPuppet | 角色挂载、姿态表现和命中区域查询 | Renderer |
| Input / Output Channel | 文本输入、气泡和输出表现 | Renderer |

### 强制架构规则

1. BehaviorEngine 是唯一能够改变当前 BehaviorState / Activity 的模块。
2. LifeEngine 只维护需求数值、需求变化速率和生活节律，不直接切换行为状态。
3. RelationshipEngine 是 bond 的唯一所有者；LifeEngine 不维护 bond。
4. EmotionEngine 是 mood / 当前情绪的唯一所有者。
5. LLM 不得直接修改需求、情绪、关系、行为状态或运动状态。
6. CharacterRenderer 不得决定角色应该做什么。
7. PerceptionProvider 只能发布经过校验的环境事实，不得直接执行角色行为。
8. Renderer 的高频动画和局部物理状态不是生命状态的权威来源；Renderer 必须能够从 Main 的最新快照恢复。
9. 禁止出现模块之间的循环依赖。

## 2.3 进程拓扑与 IPC 边界

V1 固定采用 Electron Main Process + Preload + Renderer Process 的安全边界。Phase 0 仍然负责验证窗口方案 A/B；本节冻结的是模块进程归属，不预先替窗口方案作结论。

### Main Process：生命、决策与特权能力

Main Process 负责：

- SimulationClock、LifeEngine、EmotionEngine、RelationshipEngine。
- BehaviorEngine、WorldBlackboard、PerceptionProvider。
- InteractionEngine 的权威交互状态。
- Storage、WindowManager。
- PetAIAdapter、MemoryAdapter、DSH Bridge。
- IPC 消息校验和向 Renderer 发布快照、语义事件。

Main 是生命需求、情绪、关系、行为状态和持久化数据的唯一权威来源。SimulationClock 使用 Main 进程内的单调时钟和固定步长推进，不依赖 Renderer 的 requestAnimationFrame 或后台页面定时器。

Main Process 暂不拆分 UtilityProcess。只有在实测证明某项服务造成主进程阻塞或故障隔离确有必要时，才提交 ADR 并申请批准。

### Preload：最小权限桥接

Preload 只暴露明确列出的、类型化的应用 API，例如读取快照、发送用户交互事件、请求打开聊天输入模式和订阅状态更新。

- 不向 Renderer 暴露完整 ipcRenderer。
- 不提供任意通道名、任意文件路径或任意系统命令调用能力。
- Main 必须校验 IPC sender、通道白名单和消息结构。
- 所有来自 Renderer 的数据均视为不可信输入。

### Renderer Process：视觉、局部运动与交互界面

Renderer 负责：

- CharacterRenderer、ICharacterPuppet、AnimationEngine。
- 高频局部 MovementEngine / VisualPhysics。
- Alpha Mask 命中区域查询。
- BubbleRenderer、文本输入框和视觉交互。
- 向 Main 上报离散交互事件及必要的位置检查点。

Renderer 不得直接访问文件系统、powerMonitor 等特权系统 API 或 DSH 服务；不得直接写入权威 state.json；不得自行改变 BehaviorState。

### IPC 频率与状态恢复

1. 禁止每帧通过 IPC 同步动画或位置。
2. Main → Renderer 发送状态快照、语义动作、情绪和配置变化。
3. Renderer → Main 发送点击、拖拽开始/结束、文本提交、聊天模式请求等离散事件。
4. 需要同步位置时，采用合并后的检查点或节流更新；具体频率由 Phase 0 的 A/B 实测确定。
5. 方案 A 下，角色可在覆盖窗内部进行局部移动；方案 B 下，Main 的 WindowManager 负责节流后的原生窗口移动，Renderer 负责局部运动插值。
6. WindowManager 统一处理屏幕 DIP 坐标、显示器边界和 scaleFactor；不得在不同模块重复换算坐标。
7. Renderer 崩溃重载后必须重新获取 Main 的最新快照，不得重新初始化生命需求。
8. Main 异常退出后，应用再次启动时从最后一份有效原子快照恢复，并执行幂等的离线有界结算。


---

# 第三章：桌面窗口架构

## 3.1 技术选型

使用 Electron BrowserWindow。

支持：

- 透明窗口。
- 无边框。
- 窗口置顶。
- 鼠标穿透。
- 单活动屏。多显示器适配留待后续扩展。
- DPI 适配。
- 系统托盘。

## 3.2 窗口架构技术验证

本项目不直接冻结某一种窗口移动方案。

Phase 0 必须对以下两种架构进行技术验证。

### 方案 A：单虚拟桌面透明覆盖窗

使用一个覆盖虚拟桌面范围的透明 BrowserWindow。

角色、气泡、粒子和动画全部在同一个渲染进程内完成。

优点：

- 不需要频繁移动原生窗口。
- CSS 动画连续。
- 气泡和角色天然同步。
- 适合自由移动和复杂动画。

风险：

- 覆盖区域较大。
- 需要处理虚拟桌面坐标。
- 需要处理不同显示器 DPI。
- 需要处理显示器之间的空白区域。
- 需要评估透明窗口的合成开销。

### 方案 B：紧凑窗口直接移动

使用尺寸适中的透明窗口。

角色移动时，由主进程控制窗口位置。

渲染进程只负责局部动画，不承担跨屏幕的大范围位移。

要求：

- 移动位置采用节流更新。
- 角色与气泡保持在同一窗口。
- setBounds 同时维护位置和尺寸。
- 维护统一的屏幕坐标与窗口局部坐标转换。
- 移动过程中避免窗口尺寸反复变化。

优点：

- 窗口面积较小。
- 资源开销容易控制。
- 多显示器适配相对直接。

风险：

- 原生窗口移动可能产生抖动。
- 高频移动需要实际测试。
- 需要验证移动与动画的同步。

### 不采用的方案

V1 不默认采用每个显示器创建一个独立覆盖窗口的方案。

如果未来采用，必须重新评估渲染进程和内存开销。

### Phase 0 决策标准

对 A、B 两种方案进行相同场景测试。

| 指标 | 验收要求 |
|---|---|
| 运动连续性 | 无明显跳变、撕裂 |
| 气泡同步 | 与角色位置保持一致 |
| 点击穿透 | 正常 |
| 单活动屏 | 工作区边界、显示参数变化和重建后无坐标错误 |
| DPI | 无明显位置漂移 |
| 全屏应用 | 能够正常隐藏或降级 |
| CPU | 满足性能目标 |
| 内存 | 满足性能目标 |

### Windows 特殊环境必测项

除上表外，Phase 0 必须覆盖：

- 单屏 DPI、实际内容区、工作区四角、任务栏边缘和缩放变化后的重建，检查裁切、跳变、清晰度与命中偏移。
- 无屏、活动路径与物理屏不唯一、显示配置变更时，立即隐藏、释放输入并重新校准。异构缩放、负坐标与多屏缺口保留为合成回归。
- 对方案 A、B 使用相同素材、帧率、显示器布局和运行时长进行对照。
- 测量应用进程树内存、GPU 专用/共享显存和 DWM 系统级资源；DWM 不计入桌宠应用进程树，但必须单独记录增量。
- 验证全屏应用隐藏/恢复、窗口失焦和文本输入焦点切换。
- 验证 Renderer 重新加载后能否从 Main 快照恢复。

Alpha Mask 的应用层命中判断不等于 Windows 原生逐像素窗口命中区域。Phase 0 必须实际验证透明区域能否穿透、角色区域能否接收输入，以及所选窗口策略是否能可靠实现两者。不得仅凭 64×64 Alpha Mask 查表就宣称已经实现操作系统级透明像素穿透。如果 Electron 现有窗口 API 无法满足要求，应记录降级方案（例如复合椭圆命中盒或调整窗口策略），不得未经审批引入原生扩展。

完成测试后提交 Architecture Decision Record（ADR），由用户确认最终方案。

禁止在未经验证的情况下同时混用两种窗口移动策略。

## 3.3 鼠标穿透

V1 应用层命中检测采用预生成 Alpha Mask。

Alpha Mask 只负责角色局部坐标上的命中区域查询；它本身不等于 Windows 原生窗口的逐像素鼠标穿透能力。原生穿透效果必须在 Phase 0 针对方案 A/B 实测确认。

禁止在 mousemove 中调用 Canvas `getImageData()`。

图片加载时预先生成：

```typescript
interface AlphaMask {
  width: number;
  height: number;
  data: Uint8Array;
}
```

推荐尺寸为 64×64。

命中检测：

1. 获取鼠标位置。
2. 转换为角色局部坐标。
3. 根据角色缩放、旋转和表情状态进行坐标映射。
4. 查询 Alpha Mask。
5. 判断是否命中。
6. 只有命中状态发生变化时才切换窗口穿透状态。

额外要求：

- 增加命中状态迟滞，避免边缘反复切换。
- 复合椭圆碰撞盒作为降级方案。
- 不允许透明区域长期拦截鼠标。

注意：Alpha Mask 是应用层命中判定，不代表 Windows 原生窗口自动获得逐像素命中区域。

---

# 第四章：角色表现与动画系统

## 4.1 美术素材

现有大肥鱼图库作为基础素材。

第一阶段使用现有表情图。

第二阶段建立分层 Rig。

```text
assets/
├── rig/
│   ├── body
│   ├── hair
│   ├── eye_left
│   ├── eye_right
│   ├── eyelid
│   ├── mouth
│   ├── fin_left
│   ├── fin_right
│   └── blush
│
├── emotes/
├── animations/
└── effects/
```

统一：

- 画布尺寸。
- 角色锚点。
- 图层命名。
- 坐标体系。
- 素材缩放比例。

## 4.2 占位 Rig

Phase 2 允许使用标准化 SVG 或 PNG 占位素材。

占位素材必须具有独立图层：

- 身体。
- 眼睛。
- 眼睑。
- 嘴巴。
- 鱼鳍。

先完成动画引擎验收，再替换正式大肥鱼素材。

正式素材替换不得要求修改动画引擎。

## 4.3 动画要求

必须实现：

1. 呼吸。
2. 眨眼。
3. 眼球跟随。
4. 身体浮动。
5. 鱼鳍摆动。
6. 身体倾斜。
7. 弹跳。
8. 身体挤压和拉伸。
9. 拖拽惯性。
10. 睡眠动画。
11. 情绪表情切换。

使用弹簧物理模拟自然运动。

动画系统不负责行为决策。

---

# 第五章：表现层接口

为了未来接入 Live2D 和 Spine，必须建立 ICharacterPuppet。

## 5.1 语义动画接口与统一类型

所有共享类型必须在统一的 contracts 文件中定义，不得由不同 Phase 重复声明同名枚举。

```typescript
type EmotionType =
  | 'happy'
  | 'sad'
  | 'angry'
  | 'shy'
  | 'sleepy'
  | 'curious'
  | 'excited'
  | 'neutral';

type BehaviorState =
  | 'idle'
  | 'wander'
  | 'explore'
  | 'play'
  | 'rest'
  | 'sleep'
  | 'approach';

type InteractionMode =
  | 'none'
  | 'dragged'
  | 'talking'
  | 'chat-input';

type CharacterAction =
  | 'idle'
  | 'walk'
  | 'look'
  | 'jump'
  | 'stretch'
  | 'poke'
  | 'sleep'
  | 'play'
  | 'talk'
  | 'dragged'
  | 'tumble'
  | 'tumble-stagger'   // 视觉子动作：新踉跄关键帧
  | 'cuddle'
  | 'cuddle-reach'     // 视觉子动作：张臂迎抱的接近段
  | 'peek'
  | 'peek-out'         // 视觉子动作：好奇探出更多
  | 'peek-wake';       // 视觉子动作：受惊缩回

type CharacterHitArea =
  | 'none'
  | 'head'
  | 'face'
  | 'body'
  | 'fin';

interface CharacterHitResult {
  hit: boolean;
  area: CharacterHitArea;
}

interface PuppetPose {
  expression: EmotionType;
  action?: CharacterAction;
  gaze: { x: number; y: number };
  mouthOpen: number;
  bodyLean: number;
  bounce: number;
  /** 表现层叠加的整体旋转（弧度）；表演动作使用，不改变权威位置/命中判定。 */
  rotation?: number;
  /** 表现层叠加的纵向挤压系数（缺省 1）；表演动作使用。 */
  squash?: number;
}

type DropSeverity = 'soft' | 'stagger' | 'tumble';

type PerformanceSide = 'left' | 'right';
type PeekPhase = 'approach' | 'hidden' | 'retreat';

type CharacterPerformance =
  | { id: number; kind: 'tumble'; severity: DropSeverity; direction: -1 | 1; durationMs: number }
  | { id: number; kind: 'cuddle'; cursor: { x: number; y: number }; side: PerformanceSide; durationMs: number }
  | { id: number; kind: 'peek'; phase: PeekPhase; side: PerformanceSide };
```

约束：

- EmotionType 表示当前情绪，不代表生活行为。
- BehaviorState 表示自主生活状态，是 BehaviorEngine 的唯一状态集合。
- InteractionMode 表示用户交互覆盖模式，不属于 BehaviorState。
- CharacterAction 只描述视觉动作，不拥有行为决策权。
- CharacterHitArea 由当前角色表现引擎解释。

## 5.2 ICharacterPuppet

```typescript
interface ICharacterPuppet {
  mount(root: HTMLElement): Promise<void>;

  applyPose(pose: Readonly<PuppetPose>): void;

  hitTest(localX: number, localY: number): CharacterHitResult;

  resize(width: number, height: number): void;

  dispose(): void;
}
```

V1 实现：

```text
Layered2DRenderer
```

V1 的 hitTest 使用加载时预生成的低分辨率 Alpha Mask（建议 64×64），以纯内存查表完成坐标映射；禁止在鼠标移动回调中进行 GPU→CPU 像素回读。可按头部、脸部、身体和鱼鳍划分命中区域。

未来 Live2D 可由模型 HitArea 实现同一接口，Spine 可由对应碰撞区域实现。InteractionEngine 不得依赖 PNG、SVG、Live2D 或 Spine 的具体命中实现。

未来允许实现：

```text
Live2DRenderer
SpineRenderer
```

MovementEngine 的坐标和物理状态不得直接依赖 CSS 属性。

角色位置与角色表现必须分离。

---

# 第六章：运动与物理系统

## 6.1 MotionState

```typescript
interface MotionState {
  x: number;
  y: number;

  vx: number;
  vy: number;

  angularVelocity: number;
}
```

禁止把 scaleX、scaleY 等渲染属性混入物理状态。

## 6.2 运动功能

必须支持：

- 自主移动。
- 目标点选择。
- 运动阻尼。
- 弹簧回弹。
- 边界碰撞。
- 惯性。
- 拖拽。
- 抛出。
- 速度衰减。
- 屏幕区域限制。

运动系统只计算物理状态，不决定行为目的。

---

# 第七章：模拟时间系统

## 7.1 双时钟分离

必须区分：

### Render Clock

由 requestAnimationFrame 驱动。

负责：

- 角色动画。
- 物理表现。
- 视觉更新。

目标帧率：

30～60 FPS。

### Simulation Clock

独立的固定步长模拟时钟。

负责：

- 需求变化。
- 精力恢复。
- 昼夜节律。
- 行为决策。
- 生活事件。

默认：

```text
tickInterval = 1000ms
timeScale = 1
```

### Wall Clock

用于获取真实本地时间。

不能直接将渲染帧率作为生命模拟时间。

## 7.2 时间倍速

```typescript
interface SimulationConfig {
  tickIntervalMs: number;

  timeScale: number;

  maxCatchUpSteps: number;
}
```

支持：

- 正常速度。
- 10倍速。
- 60倍速。
- 虚拟时间注入。

测试必须支持固定随机种子。

这样可以复现相同条件下的行为。

## 7.3 离线有界恢复

应用关闭时记录：

- lastShutdownAt。
- 关闭时的 energy。
- 关闭时的活动状态。

重新启动时：

1. 计算离线时间。
2. 限制最大结算时间。
3. 将离线阶段视为休息。
4. 恢复一定精力。
5. 不模拟未发生的互动。
6. 不无限累积 boredom 或 socialNeed。
7. 不补发错过的日常行为。

默认最大离线恢复时长为2小时，可配置。

---

# 第八章：自主生活系统

## 8.1 LifeEngine 职责

LifeEngine 只负责：

- 内部需求数值。
- 需求变化速率。
- 昼夜节律权重。
- 睡眠和清醒时间累计。
- 生活模拟数据。

LifeEngine 不允许：

- 决定当前 Activity。
- 直接执行角色动作。
- 切换 Behavior 状态。

## 8.2 核心需求

| 指标 | 范围 | 含义 |
|---|---|---|
| energy | 0～100 | 精力 |
| curiosity | 0～100 | 好奇心 |
| boredom | 0～100 | 无聊程度 |
| socialNeed | 0～100 | 社交需求 |

另设：

- mood：由 EmotionEngine 维护。
- bond：由 RelationshipEngine 维护。

RelationshipEngine 独立于 LifeEngine，负责亲密度变化及关系数据持久化。亲密度可以影响 BehaviorEngine 的行为权重，但不能直接切换 BehaviorState。

所有需求变化使用可配置参数。

## 8.3 自主生活活动

必须支持：

| 活动 | 表现 |
|---|---|
| 起床 | 伸懒腰、观察 |
| 闲逛 | 自主移动 |
| 玩耍 | 跳跃、转圈 |
| 发呆 | 观察周围 |
| 探索 | 前往不同位置 |
| 休息 | 降低活动强度 |
| 睡觉 | 闭眼、恢复精力 |
| 自娱自乐 | 自主寻找活动 |
| 主动社交 | 接近用户 |

活动必须具有独立动画和行为持续时间。

## 8.4 昼夜节律

使用本地时间作为活动权重。

初始建议：

| 时间 | 活动倾向 |
|---|---|
| 06:00～09:00 | 起床、活动 |
| 09:00～12:00 | 探索、观察 |
| 12:00～14:00 | 休息 |
| 14:00～18:00 | 玩耍、探索 |
| 18:00～22:00 | 活动、社交 |
| 22:00～02:00 | 活动减少 |
| 02:00～06:00 | 睡眠倾向 |

以上不是强制时间表，只影响行为权重。

支持用户调整作息。

## 8.5 独立运行

以下情况不能影响自主生活：

- DSH 关闭。
- 网络断开。
- LLM 不可用。
- Memory 不可用。

大肥鱼必须继续正常运行。

---

# 第九章：行为决策系统

## 9.1 BehaviorEngine 是唯一状态机

当前 Activity 只能由 BehaviorEngine 修改。

BehaviorState 的唯一允许值（类型定义见第 5.1 节）：

```text
idle
wander
explore
play
rest
sleep
approach
```

talk、dragged 和 chat-input 不属于 BehaviorState，分别由 InteractionMode 表示。EmotionType 中的 curious 仍然是情绪，不是行为状态。

### BehaviorState → CharacterAction 映射

| BehaviorState | 默认 CharacterAction |
|---|---|
| idle | idle |
| wander | walk |
| explore | look |
| play | play |
| rest | stretch |
| sleep | sleep |
| approach | walk |

InteractionMode 可以覆盖视觉表现：

| InteractionMode | 视觉表现 |
|---|---|
| none | 使用 BehaviorState 映射 |
| dragged | dragged |
| talking | talk |
| chat-input | talk |

用户触发的 poke 等短动作可以作为表现事件播放，不得因此创建第二套行为状态机。

## 9.2 决策输入

BehaviorEngine 消费：

- LifeSnapshot。
- EmotionSnapshot。
- WorldSnapshot。
- UserInteractionEvent。
- PersonalityProfile。
- 当前 InteractionMode 与用户操作优先级事件。

## 9.3 行为评分

```text
行为得分 =
基础权重
+ 需求影响
+ 情绪影响
+ 时间影响
+ 环境影响
+ 人格特质影响
- 冷却惩罚
```

例如：

```text
energy < 20
    → sleep 权重增加

curiosity > 70
    → explore 权重增加

boredom > 70
    → play 权重增加

socialNeed > 70
    → approach 权重增加
```

## 9.4 行为控制

必须具备：

- 行为冷却。
- 重复行为惩罚。
- 最短状态持续时间。
- 状态中断。
- 用户操作优先权。
- 优先级管理。
- 行为合法性检查。

不得出现状态无限切换。

## 9.5 优先级

从高到低：

1. 用户直接操作。
2. 安全与窗口控制。
3. 睡眠、休息等必要需求。
4. 用户互动。
5. 自主生活活动。
6. 随机装饰性动作。

## 9.6 短时表演计划（CharacterPerformance）

落地反馈、主动靠近贴贴与空闲窥边都属于**短时表现事件**，不是新的行为状态：它不得修改 `BehaviorState`、生命需求、亲密度或持久化状态。**Main 是表演计划的唯一创建者与状态表所有者**；Renderer 只执行给定的离散参数，按本地单调时钟推进逐帧曲线，并通过 `landed` / `peek-arrived` / `peek-retreated` 等离散事件回报，禁止逐帧同步位置、角度或阶段。

三类表演共享同一优先级：拖拽 > 显式交互模式/菜单/安全隐藏 > 表演引导或冻结 > 自由滑行 > 自主运动。任意时刻最多一个计划；新计划 id 由 Main 单调递增，Renderer 换代、Main 隐藏/暂停/安全门失效时计划必须立即清空。表演期间不发起主动气泡、问候或陪伴提醒，开始时中断当前气泡。

### 角色正常活动边界（2026-12-15 拖拽下边界修复）

1. **按可见画布尺寸推导，而非沿用保守布局留白。** 角色渲染画布基准为 176×176 DIP；显示缩放 `s ∈ [0.75, 1.5]` 时正常中心到工作区边缘的安全边距为 `M(s) = max(92, ceil(88 × s + 2))` DIP（1.0× 为 92，1.25× 为 112，1.5× 为 134），默认 1.0× 下画布底边与工作区底边保留 4 DIP，不压任务栏。
2. **唯一舞台推导。** 共享纯函数 `normalStageFor(layout, characterScale)` 由 `layout.workPx / scaleFactor` 与 `M(s)` 推导传给 `MovementEngine` 的舞台（引擎半径 96 DIP）；`normalMoveBounds` / `normalMoveBoundsFor` 给出最终中心范围。Main 的 `positionCheckpoint`、`dragCheckpoint`、Renderer 的 `resetMovement`、自主/拖拽/引导运动、抱抱与窥边几何必须全部使用该结果；`layout.stageDip` 保留旧值仅作兼容快照/DPI 自测，不再作为实际运动夹取边界。
3. **松手不弹回。** 拖拽中、松手后的自由滑行/表演以及之后恢复自主运动使用同一正常中心范围；角色中心最低可达 `work.y + work.height - M(s)`（当前 1280×752、1.0× 下为 660 DIP，旧实现仅 592 DIP）。原生窗口仍由 `WindowManager` 夹在工作区内；画布不越出工作区，也不再出现靠近任务栏就被提前挡住的现象。
4. **窥边例外（2026-12-15 素材接入后更新）。** 专用探头素材的切边在 400px 格内对齐 `x=386`，因此角色中心在屏幕侧边内缩 `PEEK_GEOMETRY.targetInsetDip=82` DIP 时切边正好贴合屏幕边缘（正常安全边距 92，仅比正常多靠近 10 DIP）；纵向目标保持离工作区顶 160 DIP 的旋转安全高度并夹在正常中心范围内。`MovementEngine` 的窥边 stage 仅比正常舞台水平多包住 10 DIP；Main 对 peek 检查点仍保留水平过冲余量 `[work.x-32, work.x+width+32]`，日常/抱抱/摔跤不经过这里。

### A. 落地摔跤（`kind: 'tumble'`）

1. **落地判定与分档在 Renderer 的纯函数中完成。** 拖动结束后，若松手速度仍高于自由滑行阈值，Renderer 等待滑行停稳再上报；否则直接上报。上报为离散事件 `landed(severity, direction)`，不携带逐帧轨迹。只有位移达到最小拖动阈值的非点击拖动才允许上报。
2. **`severity` 分三档：**
   - `soft`：轻放。小幅抖动/挤压，时长为表演参数（当前 420ms），不切换 `tumble` 专用选帧。
   - `stagger`：踉跄。2026-12-15 起使用专用素材 `tumbleStagger`（歪身张手、睁大眼）约 760ms；`tumbleKeyframeVisual()` 只叠加轻微按压/弹起，不再额外整体旋转或使用旧 `smile/blink` 帧。
   - `tumble`：高速甩动、明显下坠或高速+下坠组合。约 1700ms 的四关键帧时间轴：0–180ms 踉跄（`tumbleStagger`）→ 180–620ms 失衡侧倒（`tumbleFallen`）→ 620–1180ms 坐地发懵（`tumbleDazed`）→ 1180–1520ms 努力起身（`tumbleGetup`）→ 1520ms 后回神（`smile`）。大幅倒地姿态已画进关键帧，叠加曲线只保留 ±0.04rad 内的小幅发懵摇摆、轻微挤压与两段小弹跳；`soft` 仍走旧 `tumbleVisual()` 的轻抖动/挤压。
   Renderer 在 `src/renderer/movement/landing.ts` 集中定义分类阈值、旧曲线 `tumbleVisual()` 与新素材叠加曲线 `tumbleKeyframeVisual()`；具体数值属于可调表现参数，Main 仅按档位取时长。动作帧顺序由 `whale-motion.ts` 决定并与 `landing.ts` 的过渡时刻一致。
3. **Main 是表演计划的唯一创建者。** Main 校验 `landed` 的 generation、严重度、方向与当前窗口/模式状态；仅当可见、模式为 `none`、未处于 probe/frozen、没有未结束的表演时，才写入 `performance` 并立即推送快照。随机性、概率与冷却如未来引入，必须由 Main 拥有。
4. **冻结但不改变位置。** 表演期间 MovementEngine 停止自主位移与目标重选、不消耗 RNG；它仍接收拖拽优先与边界约束。旋转/挤压/抬起只影响 Renderer 的表现位置，不写回 `PositionCheckpoint` 或窗口锚点。
5. **打断与过期：**
   - Main 在表演达到 `durationMs`、进入其它 `InteractionMode`、隐藏/暂停/安全门关闭、打开右键菜单、进入聊天输入或 Renderer 换代时清除计划；tumble 不因普通鼠标移动而中断。
   - 用户按下角色（press）优先于一切表演：先清除计划并进入 `dragged`，Renderer 在下一次快照中停止表演。
   - 表演期间不发起新的主动气泡、问候或陪伴提醒；开始表演时中断当前气泡。
   - 快速点击（位移 <4 DIP 且时长 <500ms）不触发表演；位移未达到落地报告阈值的调整不报告落地。
6. **IPC 纪律：** Main → Renderer 只通过快照携带表演起始参数（id、kind、severity、direction、durationMs）；Renderer → Main 仅上报离散 `landed`。禁止逐帧同步角度、挤压或抬起位移。
7. **降级：** 旋转/挤压仅依赖会自然消失的 CSS 变换；2D-lite 与 WebGL 均使用同一 `PuppetPose.rotation/squash`。默认 probe/frozen 模式关闭新表演，以保持既有几何、穿透与 DPI 验收的可重复性；仅非打包的开发参数 `--performance-dev=fast` 可在 probe 下启用缩短时序的表演用于验收，frozen 始终关闭。

### B. 抱鼠标（`kind: 'cuddle'`）

1. **感知与所有权：** Main 的 100ms tick 在窗口可见且安全门允许时直接采样光标，使用可注入时钟/坐标的 `CursorStillTracker` 维护连续静止时段 `restEpoch`、`stillMs` 与阈值移动（默认 3 DIP）。系统空闲秒数使用实时 `powerMonitor.getSystemIdleTime()`，关闭空闲感知或处于 quiet 档时不得触发。
2. **准入：** 非 probe/frozen、窗口可见、`mode === 'none'`、右键菜单关闭、无进行中表演、无展示中的气泡、行为不是 `sleep`、主动互动设置开启；`stillMs ≥ 8000`、最近系统空闲 `≥ 1000ms` 且 `< 120000ms`、同一 `restEpoch` 尚未抱过、距上次抱抱结束已过 60s。目标由共享 `chooseCuddleTarget()` 计算：角色中心在光标左/右侧分别偏移 `(±86, +34)` DIP（默认 1.0× 缩放；角色显示缩放 >1.0× 时水平偏移按 `max(86, ceil(88×scale+4))` 增大，避免放大后的身体压住光标热点），经正常活动区夹取后距光标超过容差则本轮不触发：默认 `≤1.0×` 容差为 100 DIP（理想距离约 92.5 DIP；角落如光标 4,4/28,6 DIP 与夹取目标相距约 107–124 DIP 时自然跳过），放大角色时取 `max(100, 水平偏移+40)`；优先选择离屏幕边更远、能放下角色的一侧。Main 与 Renderer 必须传入同一 `characterScale`。决策在 Main 完成，Renderer 不再选择是否抱。
3. **生命周期：** `durationMs` 默认 9000ms。Main 启动时中断气泡并 `setIgnoreMouseEvents(true)`，抱持期间窗口强制穿透；`CursorWatcher.onHitChange` 不得在 cuddle/peek 期间恢复可点击。光标移动超过阈值、系统输入使空闲跌破静默门槛、进入其它模式、菜单、设置关闭/quiet、隐藏/安全门、Renderer 换代或超时均清除计划；清除后立即重采样命中并恢复穿透策略。若期间系统空闲达到 120s，Main 结束 cuddle 并按 C 的准入尝试启动 peek。
4. **Renderer 表现：** `MovementEngine` 的 `guide` 只接管表现层局部引导，不写 `BehaviorState`、不改 RNG。Renderer 以两段引导接近：先到 `cuddleWaypoint()` 生成的弧线路点（约 55 DIP 偏移，`speedScale ≈ 0.23`），到达 12 DIP 内后转最终目标（`speedScale ≈ 0.14`），进入 8 DIP 且低速后 `hold` 并切换 `CharacterAction = 'cuddle'`。第一段用 `walk`；第二段（`target`）用新素材 `cuddle-reach` 张臂迎抱；进入 `holding` 后 `CharacterAction = 'cuddle'`，前 180ms 张臂，随后以 3.8s 为周期：约 62% `cuddleHug` 环抱、22% `cuddleNuzzle` 贴贴、其余回到环抱。朝向光标一侧（左 +1/右 -1），叠加约 ±0.10 rad 轻倾、±0.02 rad 轻蹭与约 0.985–1.0 呼吸挤压；不弹气泡，不隐藏/替换系统光标。所有抱抱新帧镜像由同一 `direction` 控制。

### C. 屏幕边缘窥边（`kind: 'peek'`）

1. **触发与几何：** Main 在非 probe/frozen、窗口可见、`mode === 'none'`、菜单关闭、无气泡、行为不是 `sleep`、空闲感知与空闲躲藏设置开启、实时空闲达到 120s、距上次躲藏结束满 30s 时触发；选择离角色更近的一侧（与工作区中线相等时交替上次一侧）。`peekGeometry(workAreaDip, normalStageDip, side)` 是唯一坐标来源（新素材接入后）：稳态角色中心在所选侧边内缩 `targetInsetDip=82` DIP（`left: work.x+82`，`right: work.right-82`），纵向保持离工作区顶 160 DIP 的旋转安全高度（夹在当前正常范围内）；撤回目标是正常活动区同侧边界（left `work.x+92`、right `work.right-92`，默认 1.0×）。窥边 stage 仅水平比正常舞台多包住 10 DIP（默认 `x=work.x-14, width=work.width+28`），正常通道不变。素材自身切边贴合屏幕左右边缘，原生窗口仍由 `WindowManager` 夹在工作区内，禁止调用 `window.hide()` 伪装隐藏。切边在 400×400 帧内位于 `x=386`，帧总高 370px；对应 `scripts/build-action-atlas.py` 的 `PEEK_TILE_RIGHT=386` 与共享 `targetInsetDip=82` 是同一约定的两端。
2. **Main 状态迁移：** `approach → hidden → retreat` 由 Main 的 `PerformanceDirector` 驱动。Renderer 到达边缘回报 `peek-arrived(id)`，Main 校验 generation/id/phase 后切 `hidden`；approach 超时 12s 转 `retreat`。`hidden` 期间窗口强制穿透，不弹气泡、不开始新漫游。任意光标移动超过阈值、实时空闲回落到 120s 以下、显式请求输入、菜单、设置关闭、quiet 请求或托盘召回都使 Main 切到 `retreat`；Renderer 进入 retreat 后先原地展示 `peek-wake` 受惊缩回关键帧 360ms（切边仍贴边），再按 `retreatSpeedScale=0.44` 引导回正常活动区目标（默认仅 10 DIP 的短回位），并在进入 retreat 满 520ms 且到达/停稳后回报 `peek-retreated(id)`；Main 校验后清计划、记录 30s 冷却并恢复命中；retreat 超时 4s 由 Main 兜底清除。安全门不允许可见时立即清空计划（不等 retreat），恢复可见后不自动续播。
3. **位置检查点例外：** 仅当当前计划 `kind === 'peek'` 时，Main 的 `positionCheckpoint` 才允许水平范围放宽至 `[work.x - 32, work.x + width + 32]`（以 `layout.workPx / scaleFactor` 换算 DIP），用于容纳接近/撤回的少量过冲；稳态目标在 `[work.x+82, work.right-82]` 内，本身仍在工作区内。y 与拖拽/抱抱/摔跤检查点仍使用正常范围；其余所有路径严格夹取。
4. **Renderer 表现（新素材）：** `approach` 用 `walk` 引导到边缘目标（朝向移动方向，左 -1/右 +1）；到位后 `hold`、`CharacterAction = 'peek'`，使用 `peekIn`（悄悄探头，半脸/身体从边缘探出）；每 6–12s 的约 1s 小探头期间切到 `peekOut`（好奇探出更多，完整身体更靠近屏幕内）并仅偏移渲染位置约 10 DIP 再缩回，**不写位置检查点/不移动窗口**。`retreat` 前 360ms 用 `peekWake`（受惊缩回，切边仍贴屏幕边）并保持切边贴边，随后面向屏幕内走回正常边界目标并回正。新素材已经画好探头姿态，因此不再叠加旧 ±0.34rad 歪头旋转（会把切边转离屏幕边缘），只保留 0.985–1.0 的呼吸挤压；左右朝向为左边缘镜像（-1）、右边缘原图（+1）。
5. **托盘兜底：** 托盘提供“叫它出来/召回”动作，任何 peek 阶段均可触发 retreat；打开聊天输入的请求在窥边期间先唤醒并排队，待撤回完成后进入输入模式，避免角色在边缘被正常 stage 瞬间夹回。

### D. 设置、可观测性与开发验收

1. 配置新增可选布尔项 `proactivePerformanceEnabled`（主动互动/抱鼠标）与 `idleHideEnabled`（空闲躲藏），默认均为 `true`，旧配置缺失时按默认值迁移。系统空闲感知 `idlePerceptionEnabled` 关闭时，抱抱与躲藏都不触发。quiet 档跳过抱抱但允许安静窥边；`activityMode` 仍控制主动气泡与问候。
2. 调试 overlay 仅开发/探测模式显示表演的 `kind/phase/elapsed`、光标静止毫秒与系统空闲秒数等聚合读数，不记录原始光标轨迹或键盘内容。
3. 真实桌面验收可使用仅非打包开发参数 `--performance-dev=fast` 缩短静止/空闲/冷却阈值并在 probe 下启用表演；frozen 仍关闭。生产默认阈值不得被开发参数或测试时钟改变。

---

# 第十章：环境感知系统

## 10.1 World Blackboard

未来环境感知统一写入 World Blackboard。

```typescript
interface WorldFact<T> {
  source: string;

  key: string;

  value: T;

  updatedAt: number;

  expiresAt?: number;

  permission: 'allowed' | 'denied';
}
```

生产代码不得直接依赖未经验证的 unknown 数据。

每类事实必须定义对应的类型和校验规则。

## 10.2 IPerceptionProvider

```typescript
interface IPerceptionProvider {
  start(): Promise<void>;

  stop(): Promise<void>;
}
```

Provider 只能发布环境事实，不允许直接执行角色行为。

V1 接入：

- ClockProvider。
- WindowsIdleProvider。

未来可接入：

- WeatherProvider。
- GameProvider。
- DesktopContextProvider。

V1 不开发实时屏幕视觉识别。

## 10.3 用户活动识别

只获取必要的系统空闲状态。

不记录键盘内容。

不记录用户操作历史。

支持：

- active。
- idle。
- locked。
- unknown。

用户处于全屏应用时，可根据设置隐藏桌宠。

---

# 第十一章：情绪与人格系统

## 11.1 EmotionEngine

负责：

- 当前情绪。
- 情绪变化。
- 情绪持续时间。
- 情绪与行为之间的影响关系。

情绪类型：

- happy。
- sad。
- angry。
- shy。
- sleepy。
- curious。
- excited。
- neutral。

该列表必须与第 5.1 节 EmotionType 完全一致。

情绪不等于需求数值。

## 11.2 PersonalityProfile

```typescript
interface PersonalityProfile {
  coreIdentity: {
    name: string;

    identity: string;

    speakingStyle: string;
  };

  traits: {
    playfulness: number;

    affection: number;

    independence: number;

    nightOwl: number;
  };
}
```

### Core Identity

V1 固定。

不允许 LLM 修改。

### Traits

取值范围：

0～1。

V1 使用默认值，不自动演化。

所有相关行为权重允许读取 Traits。

未来增加人格演化模块时，不需要重写 BehaviorEngine。

### Current Emotion

由 EmotionEngine 独立维护。

不存储在 Core Identity 中。

---

# 第十二章：交互通道

## 12.1 IInputChannel

```typescript
interface UserUtterance {
  text: string;

  timestamp: number;

  source: 'text' | 'voice';
}
```

V1 只实现文本输入。

未来增加语音识别时实现新的 InputChannel。

### 12.1.1 焦点交互模式（Focus Interaction Mode）

桌宠默认处于被动桌面模式，不持续抢占键盘焦点，也不在后台安装全局键盘监听。

用户通过角色可交互入口或系统托盘菜单主动打开聊天时：

1. Renderer 向 Main 请求进入 chat-input 模式。
2. Main 暂时允许窗口获取焦点，并按当前窗口方案关闭鼠标穿透。
3. Renderer 显示轻量输入框并聚焦文本输入控件。
4. Enter 提交文本；Escape 取消输入。
5. 发送、取消或用户关闭输入框后，Main 恢复进入聊天前的焦点、穿透和窗口交互策略。
6. 若窗口因系统原因失焦，按已定义的交互策略退出或保持输入模式，不得遗留永久可聚焦状态。

默认模式与聊天输入模式必须分别测试。不得为实现文本输入而持续监听全局键盘。

## 12.2 IOutputChannel

负责角色输出。

V1：

- 文字气泡。
- 台词显示。
- 气泡位置同步。
- 自动消失。
- 用户打断。

未来：

- TTS。
- 音频播放。
- 口型同步。
- 音频振幅事件。

必须支持：

- onStart。
- onProgress。
- onEnd。
- interrupt。

角色表现层通过统一的 mouthOpen 参数接收口型驱动。

---

# 第十三章：主动互动

## 13.1 触发源

- 鼠标靠近。
- 点击。
- 摸头。
- 拖拽。
- 连续点击。
- 用户重新回来。
- 长时间没有互动。
- 自主生活事件。
- 特定时间。

## 13.2 三种互动模式

### 安静

- 不主动打扰。
- 不主动弹出气泡。
- 保留基础动画。

### 普通

- 偶尔主动接近。
- 偶尔自言自语。
- 正常自主活动。

### 活泼

- 更频繁探索。
- 更频繁玩耍。
- 更主动寻找用户。

## 13.3 防打扰机制

必须实现：

- 台词去重。
- 行为冷却。
- 安静模式。
- 暂停。
- 隐藏。
- 全屏隐藏选项。

用户拥有最高控制权。

---

# 第十四章：DSH 智能接入

## 14.1 Pet AI Adapter

大肥鱼与 DSH 之间必须通过独立适配器通信。

```text
Dafeiyu Pet
     │
     ▼
Pet AI Adapter
     │
     ▼
DSH Bridge
     │
     ├── Model Service
     │
     └── Memory Service
```

开发前必须实际审计 DSH 当前版本的接口。

不允许假设某个接口存在。

不允许直接修改 DSH 核心。

## 14.2 LLM 单向数据流

只向 LLM 传递不可变的 PetContextSnapshot。

内容包括：

- 当前需求摘要。
- 当前情绪。
- 当前 Activity。
- 最近生活事件。
- 用户授权的相关记忆。

LLM 返回：

```typescript
interface DialogueIntent {  text: string;

  toneHint?: string;

  expressionHint?: EmotionType;
}
```

LLM 不允许返回：

- 状态切换指令。
- 移动坐标。
- 需求修改指令。
- 系统命令。
- Memory 直接写入指令。

所有语言输出必须经过本地校验。

LLM 负责表达，不负责控制角色的生活。

## 14.3 Memory Adapter

初期只读。

必须通过 DSH 正式接口。

禁止：

- 直接操作 Memory SQLite。
- 绕过记忆权限。
- 自动记录所有桌面活动。
- 将虚构经历写入真实历史。

如果 DSH 没有稳定外部接口，Phase 6 必须先提交接口可行性报告。

不得擅自修改 DSH 核心来解决接口问题。

---

# 第十五章：本地存储

建议路径：

```text
%APPDATA%/dafeiyu-pet/

    config.json

    state.json

    logs/
```

存储：

- 角色最后确认位置及显示器标识。
- 用户配置。
- 作息偏好。
- 当前需求。
- 当前 BehaviorState。
- 当前情绪。
- 亲密度 bond。
- PersonalityProfile。
- 最近生活事件（仅本地必要数据）。
- lastSavedAt。
- lastShutdownAt。
- lastOfflineSettlementAt。
- 状态 schemaVersion。

Main Process 是唯一持久化写入者。Renderer 不得直接访问或修改 state.json。

不存储未经授权的用户私人信息。

使用原子写入（临时文件写入、刷新后原子替换）并保留上一份有效快照。重要状态转换后及时保存，并按可配置的固定间隔定期保存。

### 崩溃恢复与离线结算

- Renderer 崩溃：重建 Renderer 后从 Main 获取最新快照；不得重置需求、关系或行为状态。
- Main / 整个应用异常退出：下次启动时从最后一份有效快照恢复。
- 正常退出记录 lastShutdownAt；异常退出时以最后有效快照的 lastSavedAt 作为离线结算基准。
- 离线恢复时间有上限，默认最多按 2 小时休息结算。
- 离线结算不得累积未发生的互动、无限累积 boredom / socialNeed 或补发错过的行为。
- 离线恢复结果与 lastOfflineSettlementAt 必须在同一次原子持久化中提交，确保重复启动或恢复不会重复结算。
- 若写入失败，保留上一份有效快照并记录可诊断错误；不得以空白默认状态覆盖有效数据。

---

# 第十六章：Electron 安全规范

必须满足：

- contextIsolation = true。
- nodeIntegration = false。
- sandbox = true；如确有 Electron 版本兼容性原因需要例外，必须先提交 ADR 并获得用户批准。
- 使用受限 preload。
- IPC 白名单。
- 校验 IPC sender 身份。
- IPC 输入结构与长度校验。
- Preload 只暴露最小 allow-list API，不暴露通用 ipcRenderer。
- 内容安全策略 CSP。
- 不加载不可信远程代码。
- 不允许 LLM 执行系统命令。
- 不向渲染进程暴露完整 Node.js API。

外部通信默认关闭。

DSH Bridge 只能访问明确授权的本地接口。

---

# 第十七章：性能要求

目标环境：普通 Windows 笔记本。

| 指标 | 目标 |
|---|---|
| 普通动画 | 30 FPS |
| 快速运动 | 最高60 FPS |
| 空闲 CPU | 平均低于2% |
| 活动 CPU | 尽量低于5% |
| 常驻内存 | 目标250MB以内 |

以上均为优化目标，不是未经实测的性能保证。

250MB 是 Electron 应用进程树的优化目标，进程树统计至少包含 Main、Renderer、GPU、Utility（若未来启用）及相关应用子进程。

Windows DWM 是系统级合成进程，不计入桌宠应用进程树；但 Phase 0 / 性能报告必须单独记录 DWM 资源变化。GPU 专用显存和共享显存也必须单独报告，不得与进程工作集混为同一个数字或重复相加。

测试阶段：

1. 冷启动。
2. 普通空闲。
3. 自主活动。
4. 睡眠。
5. 连续运行30分钟。
6. 单活动屏运行及显示参数变化后的恢复。

静止状态必须降低渲染频率。

睡眠状态暂停非必要动画。

---

# 第十八章：项目结构

目录必须体现 Main、Preload、Renderer 的安全边界。共享类型放在 shared，不得将 Main 特权模块直接导入 Renderer。

```text
dafeiyu-pet/
│
├── electron/
│   ├── main/
│   │   ├── index.ts
│   │   ├── window-manager.ts
│   │   ├── tray.ts
│   │   ├── ipc/
│   │   │   ├── index.ts
│   │   │   ├── validators.ts
│   │   │   └── channels.ts
│   │   └── services/
│   │       ├── clock/
│   │       ├── life/
│   │       ├── relationship/
│   │       ├── emotion/
│   │       ├── behavior/
│   │       ├── perception/
│   │       ├── interaction/
│   │       ├── storage/
│   │       └── adapters/
│   └── preload/
│       └── index.ts
│
├── src/
│   ├── shared/
│   │   ├── contracts.ts
│   │   ├── events.ts
│   │   └── validation/
│   └── renderer/
│       ├── app.ts
│       ├── character/
│       │   ├── puppet.ts
│       │   ├── rig.ts
│       │   ├── animator.ts
│       │   └── expression.ts
│       ├── movement/
│       │   ├── physics.ts
│       │   ├── movement.ts
│       │   └── collision.ts
│       ├── interaction/
│       │   ├── input-channel.ts
│       │   └── output-channel.ts
│       ├── bubble/
│       └── ui/
│
├── assets/
│   ├── rig/
│   ├── emotes/
│   ├── animations/
│   └── effects/
│
├── tests/
│   ├── unit/
│   ├── integration/
│   └── windows/
│
├── docs/
│   └── adr/
├── config/
├── package.json
├── SPECIFICATION.md
├── AGENTS.md
└── README.md
```

Main-only 模块不得被 Renderer 导入：文件系统存储、powerMonitor、WindowManager、DSH Bridge、Memory Adapter 和任何密钥读取逻辑均属于 Main。

## contracts.ts 必须预先定义的接口

1. ICharacterPuppet（包含 hitTest）。
2. IPerceptionProvider。
3. IInputChannel。
4. IOutputChannel。
5. PersonalityProfile。
6. EmotionType、BehaviorState、InteractionMode、CharacterAction。
7. CharacterHitResult、PuppetPose、WorldFact。
8. Main / Renderer IPC 事件与快照类型。

V1 实现最简本地版本。

禁止为了预留扩展而提前开发未来功能。

---

# 第十九章：开发阶段与验收

必须严格分阶段执行。

每完成一个 Phase，提交报告，等待用户批准。

## Phase 0：技术预研与架构决策

内容：

- 创建独立 Git 仓库。
- Electron 环境检查。
- 验证窗口方案 A/B。
- 验证 Alpha Mask。
- 验证单活动屏和 DPI。
- 测量资源占用。
- 测试单屏标尺、四角及显示重建，保留异构 DPI 和负坐标合成用例。
- 分别记录应用进程树、GPU 专用/共享显存和 DWM 增量。
- 验证 Alpha Mask 应用层命中与 Windows 原生鼠标穿透是否真正兼容。
- 验证默认非抢焦点模式与聊天输入焦点切换。
- 建立 Main / Preload / Renderer 最小 IPC 原型，验证无逐帧 IPC。
- 验证 Renderer 崩溃后从 Main 快照恢复的可行性。
- 建立 Architecture Decision Record。

验收：

- 窗口架构确定。
- 关键技术风险有实测结论。
- 不修改 DSH。
- 不修改日常 profile。

## Phase 1：应用骨架

内容：

- Electron。
- Vite。
- TypeScript。
- IPC。
- 托盘。
- 配置存储。
- 透明窗口。

验收：

- 独立启动。
- 独立退出。
- 窗口行为正常。
- Main / Preload / Renderer 边界明确，IPC 白名单和 payload 校验有效。
- Renderer 可以重载并恢复最新快照。
- 最小持久化与离线结算恢复路径有自动化测试。
- 不在本阶段接入 DSH，不产生模型出站请求。

## Phase 2：角色表现系统

内容：

- ICharacterPuppet。
- 占位 Rig。
- 动画引擎。
- 表情切换。
- 呼吸。
- 眨眼。
- 鱼鳍摆动。

验收：

- 动画自然。
- 不依赖正式美术素材。
- 替换素材不修改引擎。

## Phase 3：自主运动

内容：

- 物理引擎。
- 自主移动。
- 惯性。
- 边界碰撞。
- 鼠标追踪。
- 拖拽。

验收：

连续观察5分钟：

- 至少3次自主活动。
- 无明显抖动。
- 不跑出有效屏幕区域。
- 鼠标交互正常。

## Phase 4：模拟时钟与生命系统

内容：

- SimulationClock。
- TimeScale。
- 离线有界恢复。
- LifeEngine。
- EmotionEngine。
- BehaviorEngine。
- PersonalityProfile。

验收：

- 固定时间步长正常。
- 时间倍速正常。
- 随机种子能够复现测试。
- 不存在双重状态所有权。
- 需求变化符合预期。

## Phase 5：自主生活与感知

内容：

- Daily Routine。
- 自主探索。
- 玩耍。
- 休息。
- 睡眠。
- 昼夜节律。
- World Blackboard。
- ClockProvider。
- WindowsIdleProvider。

验收：

连续观察30分钟：

1. 自主选择不同活动。
2. 不依赖用户点击。
3. 精力不足时休息。
4. 休息后恢复。
5. 不同时段具有不同活动倾向。
6. 用户离开后仍然自主活动。
7. 不频繁打扰。
8. 不出现行为死循环。

另进行60倍速模拟测试。

## Phase 6：互动与 DSH 接入

内容：

- 文本输入。
- 文字气泡。
- 主动互动。
- Pet AI Adapter。
- DSH Bridge。
- Memory Adapter。

验收：

- 能够正常对话。
- 能够使用授权记忆。
- 模型故障时正常降级。
- 断网不影响自主生活。
- LLM 无法直接控制行为状态。

## Phase 7：产品化

内容：

- 设置界面。
- 托盘完善。
- 开机启动。
- 多屏适配。
- 性能优化。
- 崩溃恢复。
- Windows 安装包。

验收：

- 正常安装。
- 正常运行。
- 正常卸载。
- 长时间运行稳定。
- 配置可以恢复。

## 增量阶段 A（2026-12-14 用户确认）：表演基础设施与落地摔跤

内容：

- 扩展 `CharacterAction`、`PuppetPose`、`AppSnapshot` 与 Renderer 交互契约，引入短时 `CharacterPerformance` 计划（仅 `tumble`）。
- Renderer 在拖拽收尾识别轻放/踉跄/摔倒三档，并在自由滑行结束时上报离散 `landed`。
- Main 启动、过期、打断表演；`MovementEngine` 在表演期间冻结自主运动；鲸鱼渲染器叠加旋转/挤压与 `tumble` 选帧。
- 补齐分类、视觉曲线、移动冻结、载荷校验等自动化测试。

验收：

- 拖拽后按档位产生可见反馈，完整 `tumble` 能从失衡过渡到倒地再回正；快速点击与微调不触发。
- 表演期间角色位置/窗口不越出活动区、不恢复自主位移；再次按下、打开菜单、聊天输入、隐藏/全屏和 Renderer 重载均能立即清除计划。
- Main 的 `BehaviorState`、生命需求与持久化不被表演改变；不增加逐帧 IPC；probe/frozen 既有几何验收不因新表演改变。
- 自动测试、类型检查与构建通过，且不把未运行的实机视觉检查写成通过。

## 增量阶段 B/C/D（2026-12-14 用户批准继续开发）

内容：

- B：独立 `CursorStillTracker`、可注入时钟的 `PerformanceDirector`（先迁移阶段 A 的 tumble 生命周期）、`cuddle` 计划准入/冷却/超时/穿透保护；`MovementEngine.guide` 两段弧线引导，`WhalePuppet` 贴贴倾斜与呼吸挤压。
- C：`peek` 计划及 `peek-arrived/retreated` 校验、共享 `peekGeometry`、Main `positionCheckpoint` 的 peek 专用水平放宽、Renderer 边缘走近/稳态探头/撤回、托盘召回与显式输入排队、安全门/拓扑/换代清空。
- D：`proactivePerformanceEnabled` / `idleHideEnabled` 设置项与旧配置默认迁移；仅开发/探测可见的表演调试读数；非打包 `--performance-dev=fast` 验收开关；真实桌面验收脚本扩展。

验收：

- 阶段 A 的 tumble 行为、401 项及以上单测、既有 `app:check`/`app:build` 与几何/穿透验收不回归；Main 生命周期迁入导演模块后行为等价。
- cuddle：光标静止 8s 且满足静默条件后可见地两段靠近，到位侧旁贴贴 ≤9s；窗口全程强制穿透且不抢下层点击；任何移动/输入/菜单/隐藏/关闭设置在一个 tick 内清除，Renderer 下一帧回正且不残留倾斜；同一静止时段不重复、冷却有效、边缘不可达不触发。
- peek：空闲 120s 后可见走近左/右工作区边缘并探出约半身，窗口 bounds 仍被夹在工作区内；稳态仅局部渲染偏移，不移动窗口/不写检查点；任意输入、设置关闭、召回在下一 tick 转 retreat，约 0.4–0.6s 回到正常活动区后可正常命中；approach 12s / retreat 4s 超时兜底；全屏/暂停/拓扑/换代不残留窥边，恢复可见不自动续播。
- 只有 `performance.kind === 'peek'` 时才放宽 Main 检查点范围；拖拽、tumble、cuddle 与日常运动仍严格在工作区内。
- 单元测试、类型检查、构建、既有验收与新增真实桌面验收记录分别给出证据，不把单测当作实机验收。

---

# 第二十章：测试规范

所有核心逻辑必须具有自动化测试。

重点测试：

| 测试对象 | 测试内容 |
|---|---|
| SimulationClock | 时间推进、倍速、暂停、单调时钟与追赶上限 |
| Main / Renderer IPC | 通道白名单、sender 校验、payload 校验、无逐帧同步 |
| RelationshipEngine | bond 更新、边界和持久化 |
| WindowManager | 单屏 DPI、布局重建、焦点和穿透模式，多屏和负坐标仅合成回归 |
| Process Recovery | Renderer 重载、Main 重启、原子快照和幂等离线结算 |
| LifeEngine | 需求变化、边界 |
| BehaviorEngine | 状态切换、优先级 |
| EmotionEngine | 情绪变化 |
| MovementEngine | 物理运动、碰撞 |
| AlphaMask | 坐标映射、命中 |
| PersonalityProfile | 特质权重 |
| Offline Recovery | 离线恢复 |
| AI Adapter | 超时、异常、降级 |
| Memory Adapter | 权限与错误处理 |

必须使用固定随机种子保证核心行为测试可复现。

不得仅以人工观察替代自动化测试。

---

# 第二十一章：开发纪律

## 1. 分阶段审批

未经用户批准不得进入下一阶段。

## 2. 独立开发

不得修改 DSH 核心、日常 profile 和现有记忆数据库。

## 2.1 进程与状态所有权

- Main 是需求、情绪、关系、行为状态和持久化数据的唯一权威来源。
- Renderer 只管理视觉表现和高频局部运动，不得另建一套生活状态机。
- 所有跨进程消息必须经过 Preload allow-list 和 Main 校验。
- 不允许每帧 IPC，不允许 Renderer 直接写 state.json。
- 所有状态枚举与接口以第 5.1 节和 shared/contracts.ts 为唯一来源。

## 3. Git 管理

每个 Phase：

- 建立明确提交记录。
- 保留可回退版本。
- 提交前运行测试。
- 检查完整 Diff。

## 4. 不得虚假验收

未运行的测试不能标记通过。

未实测的性能不能标记达标。

没有真实接口依据，不能声称 DSH 接入完成。

## 5. 不得擅自扩张范围

V1 不增加语音、Live2D、游戏联动等功能。

只预留接口。

## 6. 不得牺牲自主生活

自主生活必须是本地独立系统。

不能将定时随机播放动画冒充生命模拟。

---

# 第二十二章：最终交付物

必须交付：

1. 完整 TypeScript 源码。
2. Electron 工程。
3. 角色 Rig。
4. 动画系统。
5. 物理系统。
6. 自主生活系统。
7. 情绪与人格系统。
8. 环境感知系统。
9. DSH AI Adapter。
10. Memory Adapter。
11. 自动化测试。
12. 性能测试报告。
13. 构建说明。
14. Windows 安装包。
15. README。
16. 架构决策记录。

---

# 第二十三章：最终产品验收定义

当用户打开电脑时，大肥鱼能够自然地出现在桌面上。

它会呼吸、眨眼、观察周围。

有时候会自己移动，有时候会玩耍，有时候会找个地方休息。

它具有自己的精力、好奇心、无聊程度和社交需求。

这些内部状态会影响它的生活行为。

当用户接近它时，它可能看向用户。

当用户摸它时，它会表现出不同的情绪。

当用户离开时，它不会停止生活。

当用户重新回来时，它可以根据自己的状态决定是否主动打招呼。

当用户与它对话时，它可以通过 DSH 模型回应。

在获得授权后，它能够使用历史记忆理解过去的互动。

即使 DSH 关闭、网络断开，它仍然能够独立活动。

**最终设计原则：**

大肥鱼不是一张会移动的图片，也不是一个被 LLM 驱动的聊天窗口。

它是一个拥有独立模拟时间、内部需求、行为决策、情绪反馈、稳定人格和可扩展感知能力的桌面虚拟生命。

V1 只实现必要的本地能力，但架构必须允许未来更换角色渲染引擎、增加感知通道、接入语音和实现人格演化。

---

## V1.1.1 规格冻结说明

本文件已将原 V1.1.0 规格与 V1.1.1 架构修订合并为单一正文。若旧版讨论记录、早期提示词或历史规格与本文件冲突，以本文件为准。窗口方案 A/B 仍须通过 Phase 0 实测后由用户批准；本版本不预先宣称任何方案已经通过实测。

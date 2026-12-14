# ADR-003：增量阶段 A——短时表演计划与落地摔跤

- **状态**：已采纳（增量阶段 A；2026-12-14 用户确认）
- **日期**：2026-12-14
- **依据**：`SPECIFICATION.md` 第 5.1 / 9.1 / 9.6 / 19 章；“落地摔一跤再爬起”的口径由用户于 2026-12-14 明确确认；用户要求完成第一阶段后停下，后续阶段另行批准。

## 背景

用户希望桌宠动作更灵活，首批要求包括：拖动放下后出现“摔一跤再爬起”的效果；后续还计划“鼠标静止后靠近抱鼠标”和“长时间无操作后躲到屏幕边缘只露头”。本 ADR 只覆盖已获批准的第一阶段（落地摔跤）。

当前工程已有：

- Main 的 `BehaviorEngine` 是唯一生活行为状态机，Renderer 只做表现和局部物理；
- Renderer 的 `MovementEngine` 已有拖拽、抛出速度估算、自由滑行与边界反弹；
- `WhalePuppet` 已能用 4×4 图集与顶点关节驱动角色，但没有旋转倒地/表演时间轴；
- IPC 只允许离散事件与快照，禁止逐帧同步姿势和位置。

因此问题不是“缺一个物理引擎”，而是缺一层短的、由 Main 拥有的表现编排，以及 Renderer 侧的确定性落地时间轴。

## 候选方案

1. **引入 Matter.js 做多刚体布娃娃。**
   - 优点：四肢可自由受力和碰撞。
   - 不采用：当前角色是单图集网格，没有独立肢体刚体；拆层与蒙皮成本高，结果不如可调姿势可控，还会新增运行时依赖。
2. **Renderer 自己决定并在本地切换动作。**
   - 优点：改动最少。
   - 不采用：会让表现层拥有新的“何时开始/结束动作”状态机，违反 Main 权威和 SPEC 9.1。
3. **Main 下发短时 `CharacterPerformance` 计划，Renderer 执行本地时间轴。**（采用）
   - Main 只决定 `id / kind / severity / direction / durationMs` 与开始、过期、打断；Renderer 用纯函数分类落地、逐帧计算旋转/挤压/抬起并渲染。
   - 不增加依赖、不写生命/行为状态、不新增逐帧 IPC；可把曲线和载荷校验完整单测。

## 决策

- **契约扩展**：`CharacterAction` 增加 `tumble`；`PuppetPose` 增加可选 `rotation`（弧度）与 `squash`（纵向缩放，1 为原始）；`AppSnapshot` 增加可选 `performance: CharacterPerformance | null`；`RendererInteraction` 增加 `landed(severity, direction)`。第一阶段 `CharacterPerformance` 仅允许 `kind: 'tumble'`。
- **落地分档**：Renderer 在松手时用 `classifyDrop()` 计算 `soft / stagger / tumble`：
  - `tumble`：松手速度 ≥420 DIP/s，或向下位移 ≥90 DIP，或（速度 ≥200 DIP/s 且向下位移 ≥36 DIP）；
  - 否则 `stagger`：速度 ≥110 DIP/s，或向下位移 ≥28 DIP，或拖动累计位移 ≥60 DIP；
  - 否则 `soft`。
  点击（位移 <4 DIP 且时长 <500ms）以及位移 <14 DIP 的微调不报告落地。阈值集中在 `src/renderer/movement/landing.ts`，属于可调表现参数。
- **落地时机**：松手后若 `MovementEngine.isFreeFlight` 为真，Renderer 等到自由滑行停稳才上报 `landed`；否则立即上报。上报后 Renderer 最多冻结自主运动 450ms 等待 Main 快照，超时自动交还移动，避免 Main 拒绝时卡死。
- **三档时长与曲线**：共享常量 `TUMBLE_DURATION_MS = { soft: 420, stagger: 760, tumble: 1700 }`。`tumbleVisual()` 输出旋转、挤压、视觉抬升；起点/终点严格回到 `(0, 1, 0)`。完整 `tumble` 的旋转峰值约 0.92–0.94 rad，约在 46% 处压到 0.87；方向只镜像旋转。
- **姿势**：仅完整 `tumble` 使用 `tumble` 选帧（`surprised → jump → sleep → blink → smile`）；`soft`/`stagger` 保持基础姿势，仅叠加旋转/挤压，避免每次普通放下都切到夸张表情。
- **冻结**：`MovementInput.hold` 为真时 `MovementEngine` 清速度、目标与自由滑行标志，保持位置且不消耗 RNG；拖拽优先级仍高于 hold。抬起/挤压/旋转只改变 `WhalePuppet` 的 CSS 变换与渲染位置，不回写 `MovementState`、`PositionCheckpoint` 或窗口锚点。
- **Main 生命周期**：`landed` 仅在非 probe/frozen、当前可见、`mode === 'none'` 且没有未结束表演时被接受；否则拒绝。`startTumblePerformance()` 是唯一创建入口，创建时中断现有气泡并立即推送快照。`clearPerformance()` 是统一结束入口：到期、按下角色、聊天输入、右键菜单、隐藏/安全门、Renderer 换代都会清除；表演期间不发起新的主动气泡、问候或陪伴提醒。
- **范围控制**：本阶段不实现抱鼠标和躲角落；`probe`/`frozen` 下关闭新表演，以免影响既有几何、穿透与 DPI 验收。

## 验证证据（实际执行，2026-12-14）

在 `<repo>` 执行：

1. `node --run app:validate` → exit 0；**tests 401 / pass 401 / fail 0**（包含新增 `landing.test.ts` 25 项与 `performance-foundation.test.ts` 7 项）。
2. `node --run app:check` → exit 0（app / test / renderer 三份 TypeScript 配置均无错误）。
3. `node --run app:build` → exit 0（native、tsc、Vite 与图标构建完成）。
4. 启动烟雾（开发用无沙箱参数）：`node node_modules/electron/cli.js --no-sandbox . --strategy=B --probe --duration-ms=6000 --allow-unsandboxed` → exit 0；日志显示 `whale-model=volume`、`mask-uploaded:64:atlas=16`、`show:shown:3`，随后 `shutdown:duration-elapsed`。默认沙箱参数在这台机器上因 GPU 进程启动失败（error 18）未能渲染；探针模式会关闭新表演，因此该烟雾不验证摔跤行为。

**未执行 / 未证明：**

- 未在真实桌面上用鼠标验证观感、手感、拖拽中断与连续拖拽；`--probe` 下新表演被关闭，烟雾只覆盖启动/快照/窗口/Mask 链路。未修改或新增动画图片。
- 旋转/挤压只作用于渲染变换，Main 的 Alpha Mask 命中判定没有随旋转更新；完整 `tumble` 期间视觉轮廓与可点击区域可能略有偏差（角色中心仍重合）。是否补旋转感知的命中有待后续阶段评估。
- 未运行旧的全屏/穿透自动化验收脚本；其既有测试基线不在本次改动范围。

## 后果

- 正向：落地反馈是确定性、可单测、可打断的；Main 仍是表演与生活状态的唯一决策者；无需新增依赖；为后续 `cuddle` / `peek` 预留了 `CharacterPerformance` 扩展位（届时只需扩展联合类型、Renderer 动作与对应测试）。
- 负向 / 待办：
  - 当前仅在 app-main 内实现最小编排；第二阶段引入光标静止触发与“抱鼠标”前，应先把表演编排抽成可注入时钟的 `PerformanceDirector` 以便完整状态迁移单测。
- 现有 16 帧素材可用但不算专用美术；如果要更清晰的“抱”“探头”“摔”，后续应评估补图或独立手臂/鳍层。
- 第二阶段（抱鼠标）与第三阶段（屏幕边缘探头）必须另行获得用户批准，不在本 ADR 的生效范围内。

## 2026-12-15 增补：专用摔跤关键帧已接入

- 用户后续提供的 `action-images-20261215` 中 01–04 已接入为 `tumbleStagger/tumbleFallen/tumbleDazed/tumbleGetup`（帧 16–19）；旧 16 帧保留，图集扩展为 4×7（26 帧）。
- 完整 `tumble` 的选帧改为四关键帧时间轴（180/620/1180/1520ms），整身大幅旋转不再叠加（画师已画入姿势），改由 `tumbleKeyframeVisual()` 提供 ±0.04rad 内的小摇摆、轻微挤压与小弹跳；`stagger` 使用专用 `tumbleStagger` 帧，`soft` 保留旧抖动曲线。原 ADR 中“surprised→jump→sleep→blink→smile”“整体旋转峰值约 0.92rad”仅为历史方案记录，现已被新素材时间轴取代。
- 验证：`app:validate` 548/548；真机 `performance all` 50/50（含落地 9/9、完整 tumble 1795ms 到期）；打包版 hit/menu/DPI/fullscreen/crash 全部通过。详见 ADR-004 末节与 `outputs/performance-acceptance/验收报告.md`。

## 验收修订（2026-12-14，阶段 A 验收后）

阶段 A 真机前审查发现以下实现问题，已在继续 B/C 开发时一并修正；ADR 主体中的分档阈值保持不变，但分档输入语义以本条为准：

1. **`dropDip` 改为松手→停稳的实际向下位移。** 原先误用拖动起止点的净 Y 差，慢拖向下 90 DIP 也会完整摔倒，而向上提起后轻放不计高度。修订后 Renderer 在松手时记录 `releaseY` 与松手速度，甩出后停稳时用 `resolveDrop()` 计算 `max(0, stopY - releaseY)` 再分类；原地松手 `dropDip = 0`，慢速搬运向下只按累计位移进入 `stagger`，完整 `tumble` 来自高速抛出/松手后真正下坠或速度+下坠组合。
2. **松手速度陈旧阈值。** `MovementEngine.endDrag(nowMs)` 若最后拖拽采样距松手超过 150ms，视为已停稳，抛出速度为 0；避免停住 150–300ms 后松手仍被旧采样带动自由滑行/误判摔倒。纯阈值逻辑移到 `src/renderer/movement/physics.ts` 或 `movement.ts` 并单测。
3. **姿势轴与旋转轴对齐。** 正在进行的表演动作优先于残留的 `pokeUntil`；Main 的 `poke`/照料/滚轮抚摸/AI 回复到达时若仍在表演，先清除表演再展示新反馈，Renderer 也禁止 `talk` 覆盖正在进行的表演，并在拖拽时关闭表演叠加。
4. **菜单互斥。** Main 创建 `tumble` 的准入增加 `!contextMenuOpen`；Renderer 打开菜单时丢弃未上报的落地意图，且菜单打开期间不把 `hold()` 导致的自由滑行停止当作落地。Main 在菜单打开时清除旧表演。
5. **清除即同步。** 所有 `clearPerformance` 路径（包括隐藏、暂停、菜单、换代）都必须让 Renderer 收到新版本快照；隐藏/菜单打断不能依赖后续无关的版本递增自愈。

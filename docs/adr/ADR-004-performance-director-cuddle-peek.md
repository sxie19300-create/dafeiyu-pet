# ADR-004：阶段 B/C/D——统一表演导演、抱鼠标与边缘窥边

- **状态**：已采纳（2026-12-14 用户明确要求完成阶段 A 验收后继续后续开发）
- **日期**：2026-12-14
- **依据**：`SPECIFICATION.md` 第 5.1 / 9.6 章、`outputs/dafeiyu-pet-后续阶段详细方案-2026-12-14.md`、`outputs/dafeiyu-pet-动作系统优化调研报告-2026-12-14.md`、ADR-003。
- **产品取舍**：采用详细方案第六节的推荐默认值——抱鼠标要求光标静止 ≥8s 且最近 ≥1s 无系统输入；抱持期间窗口整体鼠标穿透；窥边阈值为 120s 系统空闲，关闭空闲感知不做降级；不新增美术素材，先交付程序化动作版本。

## 背景

阶段 A 把 `tumble` 生命周期直接写在 `app-main.ts`，并用临时 CSS 变换+图集复用实现了落地反馈。继续添加“光标静止后靠近贴贴”和“空闲后躲到屏幕边缘”时，若继续堆叠条件分支，Main 会出现多份表演状态，并与位置检查点、穿透轮询、Renderer 重载相互竞争。素材不是本次阻塞项，正确性风险集中在：计划生命周期是否由 Main 唯一拥有、窗口是否始终可召回、强制穿透期间是否会被命中轮询误恢复、以及不在 Main/Renderer 各算一套几何。

## 候选方案

1. **Main 新增强制捕获 window.hide()/移出屏幕来实现窥边。**
   - 不采用：破坏窗口始终在工作区内的安全不变量，且无法自然恢复点击命中；`hide()` 不是可见的藏入动作。
2. **在 Renderer 里自行计时空闲/光标静止并决定动作。**
   - 不采用：违反 BehaviorEngine 唯一行为状态机与 Main 权威；Renderer 隐藏或阻塞时感知会中断；重载后状态不可恢复。
3. **抽取 `PerformanceDirector` 为唯一表演状态表，Renderer 只执行离散计划；窥边只放宽角色中心的 Renderer 舞台，原生窗口仍夹在工作区。**（采用）
   - Main 接收光标静止样本、实时系统空闲、可见性/模式/气泡/设置等输入，输出 `start` / `phase` / `clear` 事件并处理 Main 副作用（穿透、命中重采样、快照、气泡）。
   - 抱鼠标与窥边几何写入 `src/shared/performance.ts` 的纯函数，由 Main 检查可行性与方向，Renderer 只拿离散目标/参数做本地引导与曲线。

## 决策

### 1. 共享契约与几何

- `CharacterAction` 增加 `cuddle`、`peek`；`CharacterPerformance` 变为 `tumble | cuddle | peek` 判别联合；`RendererInteraction` 增加 `peek-arrived` / `peek-retreated`（均带 generation 与 plan id，严格校验）。`PuppetPose.rotation/squash` 继续作为唯一程序化姿态通道。
- `chooseCuddleTarget()`：理想目标为光标侧旁 `(±86, +34)` DIP（默认 ≤1.0× 缩放时水平偏移 86、容差 110 DIP；理想距离约 92 DIP，活动区放宽后角落夹取距离约 124 DIP，会在 110 容差下跳过而不是“隔空贴贴”；角色显示缩放 >1.0× 时水平偏移按 `max(86, ceil(88×scale+4))` 增大，容差放宽到 `max(110, 水平偏移+40)`，避免放大后压住光标热点或误拒正常贴贴），夹进按可见画布尺寸推导的正常活动区；夹取后超过容差距离视为不可行；优先离屏幕边更远的一侧。Main 与 Renderer 使用同一 `characterScale` 与 `normalStageFor()`。`cuddleWaypoint()`：起点到目标中点向空侧垂直偏移 55 DIP，作为两段弧线的第一目标。
- `peekGeometry()`：工作区 DIP 由 `layout.workPx / scaleFactor` 唯一换算；稳态中心在左/右边缘水平越出工作区 32 DIP、y 保持离工作区顶 160 DIP 的旋转安全高度并夹在当前正常范围内；窥边阶段舞台仅水平向外扩 128 DIP（纵向沿用新正常舞台）；撤回目标为正常活动区同侧边界。
- `checkpointBoundsFor()`：仅 `performance.kind === 'peek'` 时放宽水平 x 到 `[work.x - 32, work.x + width + 32]`，y 不变；其余路径包括拖拽、tumble、cuddle 均保持正常范围。

### 2. 感知与导演

- `CursorStillTracker` 为纯类：3 DIP 基准阈值，移动超过阈值才开启新 `restEpoch`；微抖不重置；重置后下一次有效样本获得单调递增的新 epoch；坏输入/时间回退不产生 NaN，也不伪造新静止时段。
- `PerformanceDirector` 不依赖 Electron/DOM/墙钟/随机数，接收完整 tick 输入，内部维护唯一 `current`、id 序列、各表演冷却与窥边阶段起始时刻。阶段 A 的 `tumble` 从 app-main 迁移为 `beginTumble` + tick 过期/清除，时长使用共享 `tumbleDurationMs`，保持原行为。
- Main tick 在窗口可见且安全门允许时采样光标（优先有效缓存，过旧直接 `screen.getCursorScreenPoint()`），并实时读取 `powerMonitor.getSystemIdleTime()`（仅在空闲感知开启时）；隐藏/不安全时重置追踪。Renderer 不感知系统空闲或键盘内容。
- 冷却从表演**结束/被清除**时刻起算：cuddle 60s、peek 30s。cuddle 启动时即记录 `lastCuddledEpoch`，避免同一次连续静止时段重复触发。cuddle 期间达到窥边空闲阈值时，导演先清除 cuddle（记冷却）再按准入启动 peek。
- 默认时间参数：cuddle `stillMs 8000 / inputQuiet 1000 / cooldown 60000 / duration 9000`；peek `idle 120000 / cooldown 30000 / approachTimeout 12000 / retreatTimeout 4000`。quiet 档与 `proactivePerformanceEnabled=false` 阻止 cuddle；`idlePerceptionEnabled=false` 阻止 cuddle/peek；`idleHideEnabled=false` 阻止/唤醒 peek。sleep 行为不打断为抱抱或窥边。

### 3. Main 副作用与安全

- 启动 cuddle/peek 时中断气泡、强制 `setIgnoreMouseEvents(true)`，立即推快照；`CursorWatcher.onHitChange` 在强制穿透表演期间直接返回，避免命中轮询把窗口恢复成可点击。
- 清除 cuddle/peek 后（且 mode==='none' 且菜单关闭）立即 `watcher.sampleOnce(true)` 恢复正确命中策略并推快照。`tumble` 不改变普通穿透策略，但保留原按下/模式/隐藏清除逻辑。
- peek 期间显式 `request-input` 不直接切换 mode（否则 MovementEngine 的模式冻结会先于 guide，导致角色停在边缘）；Main 令导演把计划切到 retreat 并排队，待 `peek-retreated` 清计划后进入 chat-input 并通知 Renderer。托盘增加“叫它出来/召回”，任何 peek 阶段触发 retreat；隐藏/暂停/安全门仍立即清空，不用撤回动画。
- 主进程不再直接比对/解释 `peek-arrived/retreated` 的细节，`PerformanceDirector.handlePeekArrived/handlePeekRetreated` 校验 id/phase；过期回报返回 false。Renderer 对每个阶段只上报一次，避免重复 IPC。

### 4. Renderer 执行

- `MovementEngine` 增加可选 `guide`，优先级：拖拽 > interactionMode 冻结 > guide > hold > 自由滑行 > 自主运动。guide 直接朝（已按注入 stage 夹取的）目标 `integrateToward`，不读写 RNG、不改 behavior/action；到点吸附并 `settled=true`。hold 分支也夹进当前 stage，修补阶段 A 的边界小缺口。
- cuddle：按 `cuddleWaypoint` → `chooseCuddleTarget` 两段引导，随后 hold 并切换 `cuddle` 选帧（smile 为主偶尔 blink），叠加向光标侧的轻倾/轻蹭与呼吸挤压；计划清空后本帧即不再叠加变换。接近时视觉动作用 `walk`。
- peek：approach/hidden/retreat 使用放宽舞台；approach 用 `walk` 引导，到位或持续靠近后回报 `peek-arrived`；hidden 用 `hold`+`peek` 选帧（look 为主，3–7s 眨眼），每 6–12s 做约 1s 的局部渲染偏移 ±10 DIP，不写 MovementEngine/检查点；retreat 用 guide 回正常目标（起始建议 0.28，经真实桌面验收实测 826ms 后调为 0.44，以落入 0.4–0.6s 的醒来窗口），到达回报 `peek-retreated`。rotation 左边缘 +0.34、右边缘 -0.34，撤回时归零。
- 2D-lite 与 WebGL 共用 `PuppetPose.rotation/squash`；拖拽始终优先于表演覆盖。peek 期间窗口允许越过工作区的只是 Renderer 的绘制中心与 MovementEngine 舞台，原生窗口位置仍由 `WindowManager` 夹在工作区。

### 5. 设置、可观测性与开发验收

- `PersistedConfigV1` 新增可选布尔：`proactivePerformanceEnabled`、`idleHideEnabled`，默认 true，缺失按 true 迁移；设置页提供两个复选框并立即生效。不改变现有配置 schemaVersion。
- `AppSnapshot.performanceDebug` 仅在探测或开发参数下输出聚合读数（光标静止毫秒、系统空闲秒），overlay 追加显示表演/本地阶段/调试数值；不含原始光标轨迹或键盘内容。
- 非打包开发参数 `--performance-dev=fast` 缩短阈值（cuddle still 1500ms/input 600ms/cooldown 3000ms；peek idle 5000ms/cooldown 3000ms/approach 4000ms/retreat 2000ms），并允许在 `--probe` 下启用表演供真实桌面验收；`--frozen` 与打包版本不接受/不启用它。生产默认阈值不因开发参数改变。
- 阶段 A 验收发现的小问题（若审查确认）与 B/C 一并修复，例如松手气泡与立即落地表演的闪切、hold 时 stage 夹取、进入表演前的短暂姿态抖动。

## 后果

- 正向：三类表演共用一份 Main 状态表与可注入时钟测试；Renderer 与 Main 不再各算一套几何；窥边不破坏“窗口始终在工作区内”的不变量，也能自然借屏幕边缘裁剪；未新增依赖或素材。
- 负向 / 风险：
  - 程序化“抱”仍更像贴近撒娇，窥边只露约半身，专用姿势需后续美术评估。
  - 窥边期间命中强制穿透，用户点击露出的头会落到下层应用，这是本阶段明确的取舍。
  - 系统空闲来自整数秒，cuddle 的 1s 静默门槛存在一个采样粒度的余量；真实触发阈值仍需多 DPI/任务栏方向实机调参。
  - 旋转/挤压仍未更新 Alpha Mask；窥边时可见头部的命中不参与交互，拖拽仍按现有 Mask 规则。

## 验证证据（2026-12-14 实际执行）

1. **单测/类型**：`pnpm run app:validate` → exit 0，533 tests / 152 suites / 533 pass / 0 fail。新增覆盖：CursorStillTracker、PerformanceDirector（默认与快速时序、迁移、唤醒、冷却、超时）、Movement guide、performance visuals、landing `resolveDrop`/陈旧速度、Main 契约/配置/参数、共享几何与缩放偏移；原有 401 项基线全部保持通过。
2. **构建/打包**：`pnpm run app:build` exit 0；`pnpm run app:package` → packaged 137 files；`pnpm run app:verify-release` 全部 PASS（校验和、生产观察器不含标题/输入 API、无开发机绝对路径、打包沙箱启动、安装/升级失败回滚/回滚/安全卸载）。
3. **既有打包版验收回归**：`app-acceptance hit` 13/13、`menu` 14/14、DPI 1×/1.25×/1.5×/2× 6/6、`fullscreen` 8/8、`crash` 6/6，均 exit 0。
4. **真实桌面验收（开发快速时钟 `--performance-dev=fast`，隔离 probe-profile）**：`node scripts/app-acceptance.mjs performance all` → **40/40 通过**，日志/截图/汇总保存在 `outputs/performance-acceptance/`。实测：
   - 慢拖向下 100 DIP 并停 250ms → `stagger`，松手→landed 约 8ms；快拖 80 DIP 后停 250ms → `stagger` 且 landed 6–8ms，无陈旧滑行；快甩 → 完整 `tumble` 约 1.71–1.80s 自动到期清除。
   - 光标静止后自动触发 `cuddle(side=left,cursor=850,400)`，窗口中心从 (640,376) 走到 (764,434) 与目标完全一致；光标处 WindowFromPoint 命中下层而非桌宠；真实 SendInput 点击穿透到下层并触发 `cuddle:cleared:user-input`；结束后移动光标到角色中心 `hit=1` 恢复。
   - 窥边：角色 x=1075 选右边缘、x=384 选左边缘；右/左 approach 到达并切 `hidden` 分别约 1.22s / 1.79s；稳态原生窗口分别 `win=960,0,320,336` 与 `win=0,0,320,336`，仍在 1280×752 DIP 工作区内；hidden 期间首个局部探头周期内 11 次 probe 采样窗口坐标集合均只有一个值；光标移动后 61–106ms 转入 `retreat`，Renderer 撤回完成 602–617ms 后清除并恢复命中。
5. **发布安全门**：额外真机确认默认 `--probe` 与 `--probe --performance-dev=fast --frozen` 在系统长空闲状态下均 `show:shown:3` 但 `performance:` 日志为 0，既有探针/冻结验收不被新表演污染。

**未执行/限制**：

- 真实桌面验收使用 200% 系统缩放与底部任务栏；125%/150% 缩放、上/左/右任务栏、锁定屏与多显示器未逐项做真实触发录屏，由共享几何合成单测及既有 DPI 1×/1.25×/1.5×/2× 自测覆盖布局部分。
- 真机验收使用快速开发阈值（cuddle still 1500ms、peek idle 5000ms）；生产默认 8000ms / 120000ms / 冷却 60000ms、30000ms 由导演单测与固定参数断言覆盖，未等待生产阈值做真机录屏。
- cuddle 的自动到期 9s 仅有单测；真机抱抱用例用真实点击触发 user-input 退出，peek 用例验证了隐藏态移动唤醒、命中恢复与冷却。
- 2D-lite 模式共用同一 `PuppetPose` 通道并有既有模式测试，但未单独录制 2D-lite 实机表演截图。

## 2026-12-15 拖拽下边界修复

- 问题：`layout.stageDip` 为工作区内缩 64 DIP，MovementEngine/Main 又叠加 96 DIP 中心半径，实际把中心限制在离工作区边缘 160 DIP；1280×752 工作区下中心最低只能到 592，真机复现约 589，画布底部离任务栏约 72 DIP。拖拽、松手、普通移动共用该保守边界。
- 修复：新增 `characterMoveMarginDip(s)=max(92,ceil(88s+2))`、用于 MovementEngine 的 `normalStageFor(layout,s)` 与 `normalMoveBoundsFor(layout,s)`；默认 1.0× 边距 92 DIP，1.5× 为 134 DIP。Main 的 `positionCheckpoint`/`dragCheckpoint`、Renderer `resetMovement`/移动舞台、抱抱目标/路点与窥边几何全部改用新舞台；`layout.stageDip` 保留旧语义仅用于兼容快照与 DPI 自测。窥边纵向目标固定保持离工作区顶 160 DIP 的旋转安全高度。
- 单测：`app:validate` 543/543 通过，新增边界/缩放/窥边/检查点/拖拽收尾/取消不变量用例。
- 真机：`node scripts/performance-dev-acceptance.mjs drag-bottom` 10/10 通过。底部中央中心 `(640,657)`（目标≈660，旧 589）、左下 `(92,657)`、右下 `(1188,657)`；三个位置原生窗口均在 1280×752 工作区内且松手/踉跄结束后位置差 0 DIP。

## 2026-12-15 第二轮全量复审修复

- **拖拽松手最终坐标同步**：`onMouseUp` 先调用 `MovementEngine.syncDragPosition(finalChar)` 同步 mouseup 坐标（不追加采样，不绕过 150ms 新鲜度规则），再 `endDrag`；Main checkpoint、Renderer 位置与 `releaseY` 同源，消除快速甩出/合帧松手时的跳位回弹。新增 3 项引擎单测。
- **失焦/pointercancel 取消不继承惯性**：`abortDrag` 与 Main 拒绝按下/桥接异常路径在 `endDrag` 后立即 `hold()` 清速度、目标与自由滑行；取消不再悄悄滑出且无落地反馈。
- **窥边输入排队标志不泄漏**：`applyPerformanceEvents` 在 peek 因非 `retreated` 原因（hidden、安全门、AI 回复等）清除时同时清 `pendingChatInput`，不会在下一次无关窥边结束后意外进入聊天输入。
- **Mask 图集拒收退避与上传代次**：`uploadMaskAtlas` 被拒后 10s 内不再每帧重传 64KB；每次上传持单调 token，旧请求的 `finally` 不会清掉新代次/新上传的在途标志。
- **死代码与注释**：删除 `electron/main/window/layout.ts` 中未使用且语义过期的 `clampToStage`；修正 `layout.stageDip` 仅兼容诊断的说明与 Renderer/Movement 注释；overlay `layout` 行改为显示实际移动舞台。
- **验收脚本**：从 probe 的角色 Mask 宽度推导当前角色缩放与安全边距，移除验收脚本里对固定 1.0×/旧 592 边界的假设；新增 `drag-bottom` 模式。
- **贴贴角落**：新边界下屏幕角落目标被夹到距光标约 107–124 DIP；默认容差由 140 收紧到 110（新素材接入后进一步收紧到 **100**，理想距离约 92.5，角落 4,4/28,6 DIP 与目标相距 124/107 DIP 时跳过），避免隔空贴贴；放大角色时按偏移自适应。

## 2026-12-15 新动作素材接入（action-images-20261215）

### 背景与决策

- 用户提供了 10 张透明 RGBA 高清图（来源目录 `outputs/action-images-20261215/01..10_*.png`，另有一张动作参考板 `11_*.png`）。经检查：前 4 张为落地摔跤（踉跄/侧倒/发懵/起身），3 张为抱鼠标（张臂/环抱/贴贴），3 张为探头（悄悄探头/好奇探头/受惊缩回）；尺寸与长宽比各不相同，但已自带透明背景，无需抠图。
- **不替换/重画旧 16 帧**：旧帧继续作为日常、睡眠、玩耍、点击、行走与回退帧，保留原有节奏与测试。新 10 帧追加到 `frames` 的 16–25，图集从 4×4（1600×1600）扩展为 **4×7（1600×2800）**，每格仍 400×400。WebGL 的 tile UV 行数从 `/4` 改为动态 `/atlasRows`；`cacheMasks`/2D/WebGL 按 `frameCount=26` 提取；AlphaMask 上传从 `atlas=16` 变为 `atlas=26`、约 104KB（Main 允许 1..32 帧）。
- **归一规则**：新图裁到 alpha 包围盒（阈值 >12），保持比例缩放到最长边 370px（与旧帧角色高 366px 基本一致），居中放到 400×400 透明格；探头三张（08/09/10）则将角色包围盒的右边界对齐到格子 `x=386`（垂直居中），保留约 14px 右侧透明边。重建脚本 `scripts/build-action-atlas.py` 读取旧图集前 4 行并追加新帧，输出无损 WebP（约 3.3MB）；首次运行前原 16 帧图集备份在 `outputs/art-processing/motion-16-before.webp`。脚本只用于资产重建（Python+Pillow+numpy），运行时不依赖 Python。
- **探头几何变更**：新探头图自带“从屏幕侧边探出”的切边（08/10 的右边界、09 的右边界）。若沿用旧几何（中心越过工作区 32 DIP、窗口裁切），切边会落在屏幕内部而不是边缘。统一约定：隐藏中心在侧边内缩 `targetInsetDip=82` DIP，滚动到 400 格中 `x=386` 的切边正好对齐屏幕边（默认 1280×752 时左 `x=82`、右 `x=1198`）；撤回目标仍为正常边界（92/1188）。窥边 stage 由 `stageInset = 82 - 96 = -14` 推导（默认 `x=-14,width=1308`），仅比正常舞台多宽 20 DIP（总宽 +20，实际多包住边缘 10 DIP）；Main 位置检查点仍保留旧 `[work.x-32, work.right+32]` 过冲余量，但稳态目标已全在工作区内。`checkpointBoundsFor` 未改宽，正常/tumble/cuddle 仍严格使用正常范围。
- **朝向**：`peek` 的探头素材 canonical 为朝右（切边在右）；右边缘原图 `facing=+1`、左边缘镜像 `-1`。撤回走回时反转（左 +1/右 -1）。修复了旧代码 approach 可能朝反方向走的问题。抱抱素材朝右：左边缘贴纸 +1、右边缘镜像 -1。摔跤新帧按 `direction` 镜像（左甩/右甩）。
- **时间轴**：
  - `tumble`：0–180ms `tumbleStagger` → 180–620ms `tumbleFallen` → 620–1180ms `tumbleDazed` → 1180–1520ms `tumbleGetup` → 1520ms 后 `smile`。动作曲线 `tumbleKeyframeVisual()` 只叠 ±0.04rad 发懵轻摇、轻微挤压与两段 1.8–2.4 DIP 小弹跳；`soft` 仍走原 `tumbleVisual()`。`stagger` 使用 `tumble-stagger` 动作与 `tumbleStagger` 帧，叠加轻微呼吸下沉/2 DIP 弹起、无整身旋转。WebGL 体积层对关键帧动作把 `motion/joints` 置零，避免旧关节变形把侧躺/探头图扭歪。
  - `cuddle`：第一段 `waypoint` 用 `walk`；第二段 `target` 用 `cuddle-reach`；`holding` 前 180ms 张臂，之后 3.8s 周期 62%（2356ms）`cuddleHug`、22%（836ms）`cuddleNuzzle`、其余回 `cuddleHug`。仍叠加原 ±0.10rad 倾斜、±0.02 轻蹭与 0.985–1.0 呼吸。
  - `peek`：approach 用 `walk`；hidden 平时 `peekIn`，局部探头包络 >0.05 时切 `peekOut` 并偏移渲染 ±10 DIP；retreat 前 360ms 原地 `peekWake`，然后走回正常边界（10 DIP），满 520ms 且到达/停稳后上报 `peek-retreated`。不再叠旧 0.34rad 歪头旋转，避免切边旋转离开屏幕边缘。新增 `CharacterAction` 视觉子动作 `tumble-stagger`、`cuddle-reach`、`peek-out`、`peek-wake`；Main 快照动作集合不变（仍 tumble/cuddle/peek）。
- **贴贴容差**：默认由 110 再收紧到 **100**（理想距离约 92.5）；放大角色仍取 `max(100, 水平偏移+40)`。目的：新边界下 `cursor=(28,6)` 与夹取目标 `(92,92)` 相距约 107 DIP，会在光标靠近屏幕角落时误触发抱抱并把角色带到同侧；100 可跳过极角落且保留所有正常贴边位置。

### 证据（2026-12-15）

- `pnpm run app:validate`：**548/548 通过**（156 suites；新增 `action-atlas.test.ts` 2 项、`tumbleKeyframeVisual` 3 项，并更新旧选帧断言）。
- `pnpm run app:build`：通过；产物 `motion-BfuhaeZA.webp` 3,321,490 字节；`pnpm run app:package` 137 files；`pnpm run app:verify-release` 全部 PASS。
- 真机表演验收（200% 缩放、1280×752 工作区、新图集最终构建）：
  - `node scripts/app-acceptance.mjs performance all`：**50/50 通过，0 失败**（落地 9、抱抱 7、右窥边 12、左窥边 12、拖拽边界 10）。
  - 右窥边截图：`peek-out` 时完整好奇姿态，稳态 `peekIn` 半脸探头，切边贴合右屏幕边缘；撤回→清除 525–537ms；窗口坐标始终 (960,0) 或 (0,0) 不动。
- 打包版既有回归（新发布包）：hit 13/13、menu 14/14、DPI 6/6（1×/1.25×/1.5×/2×）、fullscreen 8/8、crash 6/6。
- 安装：`%LOCALAPPDATA%\DafeiyuPet\current` 的 `renderer/assets/motion-BfuhaeZA.webp` SHA-256 与发布包一致；启动日志 `mask-uploaded:64:atlas=26`、`show:shown:3`；主进程已脱离。旧版保留在 `previous` 槽。
- 已知限制/未覆盖：新素材为 2D 关键帧，未为每个新姿势单独制作 3D 体积网格（WebGL 沿用按 alpha 生成的体积壳，但关键帧动作关闭了旧关节形变）；整身旋转/命中仍只按静态 Mask，新探头因素材自带切边、角色中心在屏幕内，命中/穿透由 Main 的强制穿透与恢复流程保障，不再依靠把大半身体藏到窗口外。125%/150% 缩放与多屏的真实截图未逐项录制，由几何单测/DPI 自测覆盖；`outputs/action-images-20261215/11_*.png` 为 RGB 参考板，不参与运行时图集。

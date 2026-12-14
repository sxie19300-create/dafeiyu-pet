# 大肥鱼桌面生命体 V1.0（0.1.1）发布说明与已知限制

- **发布基线**：2026-12-13 · Windows 10 / Windows 11 x64
- **技术栈**：Electron 44.2.0 · Vite 7.3.1 · TypeScript 5.9.3 · Node 24.20.0 · pnpm 12.3.4

## 1. V1 核心交付能力（Phase 0 — Phase 9 全量完成）

1. **桌面安全宿主与全屏保护**：`contextIsolation=true` / `sandbox=true` / `nodeIntegration=false` / 限制性 CSP；四层 fail-closed 全屏保护（`SHQueryUserNotificationState` + 前台/DWM 判定 + 连续 3 次安全样本恢复 + 托盘/热键最高优先级兜底）；64×64 Alpha Mask 缓存穿透与滞回防抖。
2. **表现与动画系统**：`ICharacterPuppet` 抽象边界、默认 WhalePuppet 体积网格与 Canvas 回退、`RenderClock` 三档降帧（静止 18 / 运动 30 / 交互 60 FPS）、弹簧/缓动/振荡/眨眼动作原语，替换素材不改核心逻辑。
3. **自主生命与行为系统**：固定步长 `SimulationClock`、`StateManager` 单一权威状态、`LifeEngine`（四项需求 + 昼夜节律 + 活动结算 + 离线有界结算）、`MovementEngine`（物理阻尼/碰撞/停靠/拖拽惯性）、`BehaviorEngine` 唯一状态机（多活动均衡轮换、最短持续、冷却、重复惩罚、每分钟限流）。
4. **情绪、人格与关系系统**：`EmotionEngine`（8 种情绪 + 强度 + 半衰期衰减回归 `neutral`、无循环自激）、`RelationshipEngine`（`bond` 0–100 + 五档分层 + 冷却与每小时上限）、`PersonalityService`（固定 `coreIdentity` 双层不可篡改守卫 + V1 演化预留）、显式情绪-动画与人格/情绪/亲密度-行为映射表。
5. **交互与环境感知**：强类型 `WorldBlackboard`、`ClockProvider`、最小权限 `WindowsIdleProvider`、`InteractionEngine`（安静/普通/活泼三档 + 防打扰时段 + 台词去重 + 用户打断）、`IInputChannel` / `IOutputChannel`。
6. **本地持久化与离线连续性**：原子 JSON 写盘（`.tmp` + `fsync` + 校验 + `.bak` 备份 + 损坏隔离）、v1↔v2 可回滚迁移、基于 `lastShutdownAt ?? lastSavedAt` 的幂等有界离线精力恢复（默认上限 2 小时）。
7. **可选 DSH 对话与长期记忆**：默认关闭；`PetAIAdapter` / `DSHBridge` 环回限制 + Prompt Injection 围栏清洗 + 严格 `DialogueIntent` 校验 + 超时/取消/限流/离线降级；`LocalMemoryAdapter` 敏感信息拦截 + 审批规则 + `tombstone` 防复活删除。
8. **产品化交付**：独立安全设置窗口、完整托盘控制、脱敏诊断导出器、Windows 发布打包与安装/升级/回滚/卸载脚本及自动化验证门禁。

## 2. 已知限制与未测项（诚实披露）

1. **多显示器实机未测（重要）**：V1 按 L0 单活动屏基线研发与验收，**尚未完成真实双屏/异构 DPI/跨屏拖拽实机测试**（仅保留多屏与负坐标合成单元测试回归）；检测到单屏拓扑异常时安全门自动 fail-closed 隐藏。
2. **沙箱和签名**。本机 D 盘开发路径遇到过渲染进程启动失败。C 盘临时安装与打包测试已在沙箱开启时通过。建议使用默认安装位置。应用未做发行商签名。
3. **资源占用**。最新一轮默认沙箱实测（`ab-B-1797173547147.json`）下，策略 B Electron 进程树工作集均值为 **442.8 MiB**（峰值 450.7 MiB；4 进程私有内存合计约 **255 MiB**，工作集差额主要为共享二进制只读页重复计账），DWM 单独记录约 276.6 MiB，均高于 250 MB 优化目标；此外独立运行的 `.NET 4.8` 原生观察器进程（`desktop-observer.exe`）未计入 `app.getAppMetrics()` 进程树口径，后续优化将纳入统一双口径并专项降耗。
4. **DSH 与长期记忆**。当前仅交付本地环回 OpenAI-Compatible 适配与离线关键词降级，尚未与外部真实 DSH 服务联调；当前长期记忆为本地 `memory.json` 手工管理实现，非 DSH Memory 远程接口。
5. **升级范围**。版本切换使用相同安装格式的模拟旧版验证。未经验证的旧安装无法直接覆盖。升级前请备份存档。
6. **旧探针**。Phase 0 的 Integration 检查仍缺少 J0:button 及 A、B 两组共 12 项现场证据，未通过证据清单检查。`electron/main/{ipc,state,single-display}.ts` 仅保留用于 `probe:*` / `test:offline` 历史回归，V1 按当前应用验收脚本单独报告。

## 3. 本次修复

- 记忆修改在持久化成功后提交，清空失败向设置页反馈，删除残留备份。配置写盘失败时保持原配置。
- 区分系统休眠和手动暂停。全屏保护始终开启。鼠标快速靠近时短时提高采样率并在释放后刷新命中。
- 修正独立程序启动参数、观察器进程识别及安装目录校验。输入测试工具与生产观察器分离。
- 引入鲸鱼娘三视图和 16 格动作图集，动作与命中轮廓同步切换。
- 渲染进程异常重载后重新等待连续安全样本并恢复角色显示，保留用户已有的暂停和手动隐藏状态。

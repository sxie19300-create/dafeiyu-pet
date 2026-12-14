# ADR-002：V1 本地持久化存储选型（原子 JSON vs SQLite）

- **状态**：已采纳（Phase 6）
- **日期**：2026-12-13
- **依据**：`SPECIFICATION.md` 第 15 章、`v1_1.md` 第 3/4 节 Phase 6

## 背景

大肥鱼桌面生命体需要本地持久化权威状态（需求、行为、情绪、亲密度、固定人格、位置、时间锚点）与用户配置，并要求原子写入、崩溃损坏恢复、版本化 schema 迁移/回滚、以及幂等有界离线结算。

## 候选方案

1. **方案 A：版本化原子 JSON（`state.json` + `config.json` + `.bak`）**
   - 优点：与 `SPECIFICATION.md` 第 15 章路径约定完全一致；零新增 npm / 原生 C++ 依赖（不引入 Electron 44 ABI 重编译与打包风险）；文件体积极小（< 10 KB），人类可审计；通过「写 `.tmp` → `fsync` → 回读解析校验 → 备份 `.bak` → 原子 `rename`」实现完整原子性与损坏回退。
   - 缺点：不适合百万行级复杂关系查询（V1 仅存状态快照与最多 20 条脱敏生活事件，无此类需求）。
2. **方案 B：原生 SQLite（`better-sqlite3` / `node:sqlite`）**
   - 优点：支持事务与复杂查询。
   - 缺点：引入原生插件或实验性模块边界；对 < 10 KB 的配置与状态快照属于过度设计；V1 记忆库由 Phase 8 独立适配器管理且禁止直接碰 DSH SQLite。

## 决策

**采用方案 A（版本化原子 JSON）**：
- 仅由 Main Process 的 `StorageService` 写入 `state.json` 与 `config.json`（开发期位于 `local-data/app-profile/userData`，生产期位于 `%APPDATA%/dafeiyu-pet/`），Renderer 绝不直接访问文件系统。
- 实现 `schemaVersion` 向前迁移（`v1 → v2`）与可回滚降级（`v2 → v1`），关键节点保存 + 30 秒定期快照（严禁每帧写盘）。
- 离线结算结果与 `lastOfflineSettlementAt` 在同一次原子写盘中提交，保证重复启动幂等。

## 后果

- 零新增第三方依赖，安装包体积与启动耗时不受影响；未来如需大规模结构化历史检索，可在不改上层契约前提下替换 `StorageService` 底层实现。

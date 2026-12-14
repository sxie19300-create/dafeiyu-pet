# 大肥鱼桌面生命体（dafeiyu-pet）

Windows desktop virtual pet with expressive WebGL2 character animation, autonomous life simulation, optional local AI dialogue/memory, and physics-driven drop, cuddle and edge-peek performances.

[![CI](https://github.com/sxie19300-create/dafeiyu-pet/actions/workflows/ci.yml/badge.svg)](https://github.com/sxie19300-create/dafeiyu-pet/actions/workflows/ci.yml) ![platform](https://img.shields.io/badge/platform-Windows%20x64-0078D4) ![version](https://img.shields.io/badge/version-0.1.1-2F80ED) ![code license](https://img.shields.io/badge/code%20license-MIT-3DA639) ![art license](https://img.shields.io/badge/art%20license-CC%20BY--NC--SA%204.0-9C6ADE)

## Windows x64 · 0.1.1

![鲸鱼娘三视图](assets/whale/turnaround.webp)

大肥鱼是运行在 Windows 桌面的蓝发鲸鱼女仆桌宠：待在桌面边缘与任务栏上方自主生活、表达情绪、响应拖拽与点击，并可选用本地对话/记忆能力。角色采用 WebGL2 带厚度的图集网格渲染，无 WebGL2 时自动回退到同一图集的 2D 渲染。

### 动作与表演

- **26 帧透明图集（4×7 / 1600×2800）**：待机、眨眼、惊讶、开心、观察、跳跃、伸展、睡眠、拖拽、挥手、走/跑/站立/侧背等 16 帧基础动作，加上 10 张高清动作关键帧。
- **落地摔跤**：松手后按真实下坠与速度分档；`stagger` 使用专用踉跄帧，`tumble` 使用「踉跄 → 失衡侧倒 → 坐地发懵 → 努力起身 → 回神」关键帧时间轴。
- **抱鼠标**：光标静止后绕弧线靠近，张臂迎抱，到位后环抱与贴贴切换；全程强制穿透，不抢下层点击。
- **屏幕边缘窥边**：空闲后走到屏幕左/右边缘，使用带切边的专用探头素材；平时悄悄探头，偶尔探出更多，被鼠标/输入唤醒后受惊缩回并回到正常活动区。
- **正常活动边界**：按可见画布尺寸与显示缩放推导，角色能被拖到工作区底部与左右下角，松手和表演结束不回弹。

详见[规格说明](SPECIFICATION.md)、[架构决策 ADR-003（摔跤）](docs/adr/ADR-003-character-performance-tumble.md)、[ADR-004（抱鼠标与窥边）](docs/adr/ADR-004-performance-director-cuddle-peek.md)、[用户手册](docs/USER-MANUAL.md)和[已知限制](docs/RELEASE-NOTES-V1.md)。

## 安装

发行包为 Windows x64（Electron）。解压后退出旧版，在解压目录运行 `install.ps1`（或双击 `安装大肥鱼.cmd`），然后启动 `%LOCALAPPDATA%\DafeiyuPet\current\dafeiyu-pet.exe`。请保留默认 Electron 沙箱，不要使用 `--no-sandbox` 日常运行。

## 隐私与安全边界

- 默认不发起网络请求；可选对话默认关闭，开启后只允许连接本机环回 OpenAI-compatible 端点；LLM 只能生成台词，不能控制移动、活动或状态迁移。
- 全屏安全门 fail-closed：启动默认隐藏，任何未知/过期/拓扑变化立即隐藏，仅在稳定布局连续 3 次安全采样后显示。
- 命中测试使用 Preload 预载 AlphaMask 图集；IPC 白名单、sender 校验与运行时 payload 校验；Main 拥有权威状态与持久化。
- 可选长期记忆会拦截密码/API Key/令牌/私钥/手机号/身份证等敏感信息；诊断导出默认脱敏。

## 开发与验证

需要 Node 24、pnpm 12、Electron 运行时与 Windows 原生编译工具（构建桌面观察器/截屏夹具）。Linux/macOS 不是支持目标。

```powershell
pnpm install --frozen-lockfile
node --run app:check
node --run app:validate
node --run app:build
node scripts/package-windows.mjs
node scripts/verify-release-bundle.mjs
node scripts/app-acceptance.mjs all
```

- `app:validate`：类型检查 + 548 项左右单元测试（含 26 帧图集/关键帧/几何回归）。
- `app:acceptance`：真实桌面验收（落地、抱鼠标、左右窥边、拖拽边界、贴合/DPI/全屏/崩溃等），会操作真实鼠标，请避免同时使用鼠标。
- 发布前脱敏扫描：`node scripts/scan-repo.mjs`（CI 也会执行）。
- 图集重建（可选、仅资产工具）：`python scripts/build-action-atlas.py`，需要 Python + Pillow + numpy；默认读取 `artwork/action-images-20261215/`，缺失时回退到开发工作区的 `../outputs/action-images-20261215/`，也可用 `--source` 指定。运行时与常规构建不依赖 Python/sharp。
- 可选 GLB 导出：`node scripts/export-whale.mjs output.glb`，需要单独提供 `sharp`。

## 架构约束

- Main Process owns authoritative simulation state, life/behavior decisions, persistence, system perception, and native window management.
- Renderer Process owns character rendering, animation, local visual physics, hit testing through `ICharacterPuppet`, and user-facing input/output.
- `BehaviorEngine` is the only behavior state machine. `LifeEngine` maintains time and needs; `RelationshipEngine` maintains the bond value.
- LLMs may produce dialogue intents from read-only context snapshots; they must not issue movement, activity, or state-transition commands.
- IPC must be typed, allow-listed, validated, and must not synchronize every animation frame.
- Fullscreen safety is fail-closed: startup hidden, any unknown/stale/topology change hides immediately, only Main may allow showing, and only after 3 consecutive safe samples on a stable layout.

`main` 为公开发布基线；历史阶段的内部开发记录与本地验收证据不随公开仓库发布。历史与验收摘要在本仓库 `docs/adr/`、[验收说明](docs/RELEASE-NOTES-V1.md)中给出。

## 许可

- **程序代码**：以 [MIT](LICENSE) 许可发布，版权归 dafeiyu-pet contributors。Copyright (c) 2026 dafeiyu-pet contributors。
- **角色立绘、动作素材与相关图片**（`assets/whale/`、`docs/images/`、`artwork/`）：源自社区角色「大肥鱼」，按 [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/) 署名—非商业性使用—相同方式共享，版权归原作者与社区。详见[素材与署名](assets/whale/README.md)与[artwork/README.md](artwork/README.md)。**注意：素材许可为非商业性使用；商用或公开再分发前请自行核实授权链。** 代码的 MIT 许可不适用于这些角色素材。
- 第三方依赖（Electron、Vite、TypeScript、@types/node）均为 MIT/Apache-2.0 兼容许可；Electron 自带 Chromium 的许可证随发行包提供。

## 免责声明

本项目为个人/社区爱好者作品，与 DeepSeek、OpenAI、DSH 或任何模型/服务提供商没有官方关联，也未获得其背书。角色原型与生成素材的署名及授权链说明见素材许可；如权利人认为有不妥，请通过 Issue 联系处理。

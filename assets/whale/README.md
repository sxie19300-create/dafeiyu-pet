# 鲸鱼娘素材说明

依据用户上传的蓝发鲸鱼女仆截图，用 OpenAI 内置图像生成工具绘制三视图及动作素材。仓库不包含原始截图或其界面。角色参考[社区署名说明](https://sbzyc.com/static/fish-pet/NOTICE.html)及[三视图资料](https://aigengtu.com/dafeiyu-views)。原型「溟月」出自上善无形，DeepSeek 女仆鲸鱼娘设计出自 ZipZipPipe。按社区说明保留 [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/) 署名、非商业使用和相同方式共享条件。截图具体绘师及授权链未经独立确认，公开再分发前请核实。素材与程序代码分开说明。

turnaround.webp 为正侧背参考图。motion.webp 是 **4×7 透明图集（1600×2800），每列 400×400，共 26 帧**：帧 0–15 为原基础动作（待机、眨眼、惊讶、开心、观察、跳跃、伸展、睡眠、拖动、挥手、走/跑/站立/侧背等）；帧 16–25 为 2026-12-15 接入的新动作素材——`tumbleStagger/tumbleFallen/tumbleDazed/tumbleGetup`（落地摔跤四关键帧）、`cuddleReach/cuddleHug/cuddleNuzzle`（张臂迎抱/环抱/贴贴）、`peekIn/peekOut/peekWake`（悄悄探头/好奇探出/受惊缩回）。帧序见 `src/renderer/character/whale-mesh.ts`。运行时以轮廓生成前后曲面，按姿势改变顶点与贴图；新关键帧已画入姿态，WebGL 体积层对这些动作不再施加旧关节形变。支持待机、走路、观察、说话、睡眠、玩耍、点击、跳跃、伸展、拖动以及落地摔跤、抱鼠标、屏幕边缘窥边。单独导出的 GLB 是静态带厚度的浮雕模型，适合正面小角度观看。动画由应用驱动。导出时需 Node 24 并单独提供 sharp，执行 `node scripts/export-whale.mjs output.glb`。应用运行和常规构建均无需 sharp。

新帧来源：角色动作图 `artwork/action-images-20261215/01..10_*.png`（10 张透明 RGBA 高清图，11 为参考板不参与图集；开发工作区的原始来源为 `outputs/action-images-20261215/`）；规范化/打图集脚本为 `scripts/build-action-atlas.py`（离线资产工具，需要 Python + Pillow + numpy，不参与应用构建；默认读取仓库内 `artwork/action-images-20261215`，缺失时回退到 `../outputs/action-images-20261215`，也可用 `--source` 指定）。探头三帧的右边界切边对齐格内 `x=386`，与运行时 `PEEK_GEOMETRY.targetInsetDip=82` 配套使切边落在屏幕边缘。

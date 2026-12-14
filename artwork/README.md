# 角色美术源素材

本目录保存生成大肥鱼角色图集所用的原始素材与提示词，便于追溯与重建；**运行时只加载 `assets/whale/motion.webp` 与 `assets/whale/turnaround.webp`**。

| 路径 | 内容 |
|---|---|
| `views.png`、`poses.png`、`extras.png` | 早期三视图、九宫格姿势与表情/行走参考图；对应基础 16 帧的生成提示词见 `PROMPTS.md`。 |
| `action-images-20261215/01..10_*.png` | 2026-12-15 转入的 10 张透明 RGBA 高清动作图，对应落地摔跤（01–04）、抱鼠标（05–07）、屏幕边缘窥边（08–10）。 |
| `action-images-20261215/11_*.png` | 动作参考板（RGB 背景），仅作参考，不参与图集。 |

## 重建图集

- 新 26 帧图集：`python scripts/build-action-atlas.py`（可选 `--source <目录>`、`--atlas <输出webp>`、`--preview <输出png>`）。需要 Python + Pillow + numpy；脚本会保留图集前 4 行的旧 16 帧并追加 10 帧新素材。
- 探头三帧（08/09/10）的右边界切边对齐 400px 格内 `x=386`，与运行时 `PEEK_GEOMETRY.targetInsetDip=82` 配套让切边贴屏幕边；修改素材或格位时需同步更新这两处。
- 旧 16 帧的原始拼图脚本为早期版本的 `build-atlas.cjs`（依赖 sharp），当前仓库以 `scripts/build-action-atlas.py` 为准，不再保留会覆盖 26 帧图集的旧脚本。

## 许可与署名

角色立绘、动作素材与相关图片来自社区角色「大肥鱼」，按 [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/)（署名—非商业性使用—相同方式共享）发布；版权归原作者与社区，具体署名链与 AI 生成说明见 [`assets/whale/README.md`](../assets/whale/README.md)。**这些素材不属于代码的 MIT 许可；商用或公开再分发前请自行核实授权。** 本仓库不包含用户最初上传的界面截图。

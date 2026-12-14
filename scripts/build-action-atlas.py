#!/usr/bin/env python3
"""把 outputs/action-images-20261215 的十张高分辨率动作图打包进 4x7 图集。

原 16 帧（4x4）保留在 0..15；新增帧按 `src/renderer/character/whale-mesh.ts` 的
frames 顺序追加到 16..25。每格固定 400x400 RGBA；旧帧是从当前 motion.webp 原样
解码后无损写回的，因此脚本可重复运行。运行环境需要 Python + Pillow + numpy。

用法:
    python scripts/build-action-atlas.py [--source <目录>] [--atlas <输出webp>] [--preview <png>]
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

try:
    from PIL import Image
    import numpy as np
except Exception as error:  # pragma: no cover - 运行环境缺库时给出明确提示
    sys.stderr.write(f"需要 Python + Pillow + numpy: {error}\n")
    raise SystemExit(2)

ROOT = Path(__file__).resolve().parent.parent
# 发布仓库把原始动作图放在 artwork/action-images-20261215；开发工作区在 ../outputs。
PUBLIC_SOURCE = ROOT / "artwork" / "action-images-20261215"
DEV_SOURCE = ROOT.parent / "outputs" / "action-images-20261215"
DEFAULT_SOURCE = PUBLIC_SOURCE if PUBLIC_SOURCE.exists() else DEV_SOURCE
DEFAULT_ATLAS = ROOT / "assets" / "whale" / "motion.webp"
DEFAULT_PREVIEW = ROOT.parent / "outputs" / "art-processing" / "atlas-preview.png"

CELL = 400
COLUMNS = 4
BASE_FRAMES = 16
FINAL_FRAMES = 26
ROWS = (FINAL_FRAMES + COLUMNS - 1) // COLUMNS  # 7
TARGET_MAX_DIM = 370
# 探头素材为从屏幕边缘探出的姿势，右边界就是“被遮住的切边”。放到格子 x=386，
# 配合 PEEK_GEOMETRY.targetInsetDip=82，切边正好贴合右/左屏幕边缘。
PEEK_TILE_RIGHT = 386

# (frame_index, 源文件名前缀, 布局, 名称)
NEW_FRAMES = [
    (16, "01_", "center", "tumbleStagger"),
    (17, "02_", "center", "tumbleFallen"),
    (18, "03_", "center", "tumbleDazed"),
    (19, "04_", "center", "tumbleGetup"),
    (20, "05_", "center", "cuddleReach"),
    (21, "06_", "center", "cuddleHug"),
    (22, "07_", "center", "cuddleNuzzle"),
    (23, "08_", "peek", "peekIn"),
    (24, "09_", "peek", "peekOut"),
    (25, "10_", "peek", "peekWake"),
]


def find_source(source_dir: Path, prefix: str) -> Path:
    matches = sorted(source_dir.glob(prefix + "*.png"))
    if len(matches) != 1:
        raise SystemExit(f"源目录 {source_dir} 中，前缀 {prefix} 期望 1 张 PNG，实际 {len(matches)} 张")
    return matches[0]


def normalize_frame(path: Path, mode: str) -> Image.Image:
    image = Image.open(path).convert("RGBA")
    alpha = np.asarray(image.getchannel("A"))
    ys, xs = np.where(alpha > 12)
    if len(xs) == 0:
        raise SystemExit(f"{path.name}: 全透明，无法作为动作帧")
    bbox = (int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1)
    cropped = image.crop(bbox)
    scale = min(TARGET_MAX_DIM / cropped.width, TARGET_MAX_DIM / cropped.height)
    target = (max(1, round(cropped.width * scale)), max(1, round(cropped.height * scale)))
    resized = cropped.resize(target, Image.Resampling.LANCZOS)

    tile = Image.new("RGBA", (CELL, CELL), (0, 0, 0, 0))
    if mode == "peek":
        x = PEEK_TILE_RIGHT - resized.width
    else:
        x = round((CELL - resized.width) / 2)
    y = round((CELL - resized.height) / 2)
    if x < 0 or y < 0 or x + resized.width > CELL or y + resized.height > CELL:
        raise SystemExit(f"{path.name}: 缩放后超出 {CELL}x{CELL}: x={x} y={y} size={resized.size}")
    tile.alpha_composite(resized, (x, y))
    return tile


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, default=DEFAULT_SOURCE)
    parser.add_argument("--atlas", type=Path, default=DEFAULT_ATLAS)
    parser.add_argument("--preview", type=Path, default=DEFAULT_PREVIEW)
    args = parser.parse_args()

    if not args.atlas.exists():
        raise SystemExit(f"缺少基础图集: {args.atlas}")
    base = Image.open(args.atlas).convert("RGBA")
    if base.width != COLUMNS * CELL or base.height < 4 * CELL:
        raise SystemExit(f"基础图集尺寸不符合预期: {base.size}（需要至少 {COLUMNS * CELL}x{4 * CELL}）")

    atlas = Image.new("RGBA", (COLUMNS * CELL, ROWS * CELL), (0, 0, 0, 0))
    # 只保留旧 16 帧所在的前 4 行；即使对已扩展图集重跑也不会叠加新帧旧数据。
    atlas.paste(base.crop((0, 0, COLUMNS * CELL, 4 * CELL)), (0, 0))

    for index, prefix, mode, name in NEW_FRAMES:
        source = find_source(args.source, prefix)
        tile = normalize_frame(source, mode)
        col, row = index % COLUMNS, index // COLUMNS
        atlas.alpha_composite(tile, (col * CELL, row * CELL))
        print(f"{index:2d} {name:12s} <- {source.name} ({tile.getbbox()})")

    args.atlas.parent.mkdir(parents=True, exist_ok=True)
    atlas.save(args.atlas, format="WEBP", lossless=True, method=6, quality=100)
    args.preview.parent.mkdir(parents=True, exist_ok=True)
    atlas.save(args.preview, format="PNG")
    print(f"atlas {args.atlas} size={args.atlas.stat().st_size} bytes frames={FINAL_FRAMES} grid={COLUMNS}x{ROWS}")
    print(f"preview {args.preview}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

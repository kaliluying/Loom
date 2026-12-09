#!/usr/bin/env python3
"""Derive PI-Desktop platform icon resources from the canonical logo.

The tracked ``apps/desktop/build/icon_1024.png`` file is the brand source of
truth. This script preserves that file and emits:

  apps/desktop/build/icon.iconset/  - all macOS iconset sizes
  apps/desktop/build/icon.icns      - via `iconutil` (macOS only)
  apps/desktop/build/icon.ico       - multi-size Windows application icon
  apps/desktop/build/icon.png       - 512px Windows/Linux package icon
  apps/desktop/build/tray-icon-mac.png - transparent macOS template icon
  docs/public/readme/logo.png       - 512px README brand mark

Run: python3 scripts/make-icon.py
"""

from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

from PIL import Image, ImageChops, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
BUILD = ROOT / "apps" / "desktop" / "build"
SOURCE = BUILD / "icon_1024.png"
README_LOGO = ROOT / "docs" / "public" / "readme" / "logo.png"

BASE = 1024


def main() -> None:
    if not SOURCE.is_file():
        raise FileNotFoundError(f"canonical logo is missing: {SOURCE}")

    with Image.open(SOURCE) as source:
        master = source.convert("RGBA")
    if master.size != (BASE, BASE):
        raise ValueError(
            f"canonical logo must be {BASE}x{BASE}, got {master.width}x{master.height}"
        )

    BUILD.mkdir(parents=True, exist_ok=True)
    windows_icon = BUILD / "icon.ico"
    master.save(
        windows_icon,
        format="ICO",
        sizes=[
            (16, 16),
            (32, 32),
            (48, 48),
            (64, 64),
            (128, 128),
            (256, 256),
        ],
    )
    package_icon = BUILD / "icon.png"
    icon_512 = master.resize((512, 512), Image.LANCZOS)
    icon_512.save(package_icon, optimize=True)
    README_LOGO.parent.mkdir(parents=True, exist_ok=True)
    icon_512.save(README_LOGO, optimize=True)

    # macOS menu bar icons are template images: the opaque pixels are tinted
    # by the system. The application icon has an opaque rounded tile, so using
    # it directly would turn that tile into the tray silhouette. Detect whether
    # the tile is dark or light and derive the foreground Loom mark as a
    # transparent, monochrome template image instead.
    tray_luma = master.convert("L")
    tile_sample = sum(
        tray_luma.getpixel(pt)
        for pt in ((180, 180), (844, 180), (180, 844), (844, 844))
    ) / 4
    if tile_sample < 128:
        # Dark tile + light foreground mark
        tray_alpha = ImageChops.multiply(
            tray_luma.point(
                lambda luminance: max(0, min(255, (luminance - 80) * 255 // 70))
            ),
            master.getchannel("A"),
        )
    else:
        # Light tile + dark foreground mark
        tray_alpha = ImageChops.multiply(
            tray_luma.point(
                lambda luminance: max(0, min(255, (160 - luminance) * 255 // 80))
            ),
            master.getchannel("A"),
        )
    # Clip to the inner mark safe zone so subtle tile rim highlights/outlines
    # never leak into the menu bar template silhouette.
    mark_clip = Image.new("L", master.size, 0)
    mark_draw = ImageDraw.Draw(mark_clip)
    mark_draw.rectangle((210, 210, 814, 814), fill=255)
    tray_alpha = ImageChops.multiply(tray_alpha, mark_clip)
    tray_icon_mac = Image.new("RGBA", master.size, (0, 0, 0, 0))
    tray_icon_mac.putalpha(tray_alpha)
    mark_bounds = tray_alpha.getbbox()
    if mark_bounds is None:
        raise ValueError("canonical logo does not contain a foreground mark")
    crop = tray_icon_mac.crop(mark_bounds)
    # Preserve aspect ratio cleanly inside a 768x768 box centered in 1024x1024.
    scale = 768 / max(crop.width, crop.height)
    target_w = max(1, round(crop.width * scale))
    target_h = max(1, round(crop.height * scale))
    mark = crop.resize((target_w, target_h), Image.LANCZOS)
    tray_icon_mac = Image.new("RGBA", master.size, (0, 0, 0, 0))
    tray_icon_mac.paste(mark, ((BASE - target_w) // 2, (BASE - target_h) // 2), mark)
    tray_icon_mac_path = BUILD / "tray-icon-mac.png"
    tray_icon_mac.save(tray_icon_mac_path)

    iconset = BUILD / "icon.iconset"
    if iconset.exists():
        shutil.rmtree(iconset)
    iconset.mkdir()
    sizes = [16, 32, 128, 256, 512]
    for sz in sizes:
        master.resize((sz, sz), Image.LANCZOS).save(iconset / f"icon_{sz}x{sz}.png")
        master.resize((sz * 2, sz * 2), Image.LANCZOS).save(
            iconset / f"icon_{sz}x{sz}@2x.png"
        )

    iconutil = shutil.which("iconutil")
    if iconutil is None:
        print(f"used {SOURCE}")
        print(f"wrote {windows_icon}")
        print(f"wrote {package_icon}")
        print(f"wrote {README_LOGO}")
        print(f"wrote {tray_icon_mac_path}")
        print("skipped icon.icns (iconutil is unavailable)")
        return

    icns = BUILD / "icon.icns"
    subprocess.run(
        [iconutil, "-c", "icns", str(iconset), "-o", str(icns)], check=True
    )
    shutil.rmtree(iconset, ignore_errors=True)
    print(f"used {SOURCE}")
    print(f"wrote {windows_icon}")
    print(f"wrote {package_icon}")
    print(f"wrote {README_LOGO}")
    print(f"wrote {tray_icon_mac_path}")
    print(f"wrote {icns}")


if __name__ == "__main__":
    main()

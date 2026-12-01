#!/usr/bin/env python3
"""Publish capture-rig PNGs as the README screenshots.

The rig in ``apps/desktop/electron/main/bootstrap/dev-capture.ts`` writes PNGs
when the app runs with ``PI_DESKTOP_CAPTURE=1``. Those frames are the source of
truth for every screenshot in ``README.md`` and ``README.zh-CN.md``.

Run the rig once per locale (append ``--lang=zh-CN`` to the electron command for
the Chinese pass), then publish each pass:

    python3 scripts/publish-screenshots.py --source /tmp/shots-en --locale en
    python3 scripts/publish-screenshots.py --source /tmp/shots-zh --locale zh

The README subset lands in ``docs/public/readme/``.
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
README_ROOT = ROOT / "docs" / "public" / "readme"

# Rendered at 2x the ~800px README content column; webp keeps each frame small.
TARGET_WIDTH = 1600
QUALITY = 82

LOCALES = ("en", "zh")

# Capture scene -> (English README filename, Chinese README filename).
README_SHOTS = {
    "review-rows-dark": ("home.webp", "home_zh.webp"),
    "delegation-cards-dark": ("delegation_dark_en.webp", "delegation_dark_zh.webp"),
    "delegation-cards": ("delegation_light_en.webp", "delegation_light_zh.webp"),
    "minimap": ("chat_en.webp", "chat_zh.webp"),
    "model-menu": ("model_en.webp", "model_zh.webp"),
    "plugins-market": ("plugins_en.webp", "plugins_zh.webp"),
    "settings-provider-dialog": ("addmodel_en.webp", "addmodel_zh.webp"),
}


def resize_webp(source_path: Path, target_path: Path) -> None:
    frame = Image.open(source_path).convert("RGB")
    height = round(frame.height * TARGET_WIDTH / frame.width)
    frame = frame.resize((TARGET_WIDTH, height), Image.LANCZOS)
    frame.save(target_path, "WEBP", quality=QUALITY, method=6)


def publish(source: Path, locale: str) -> int:
    README_ROOT.mkdir(parents=True, exist_ok=True)

    missing = [scene for scene in README_SHOTS if not (source / f"pi-{scene}.png").exists()]
    if missing:
        print(f"missing {len(missing)} scene(s) in {source}: {', '.join(missing)}")
        return 1

    locale_index = 0 if locale == "en" else 1
    for scene, names in README_SHOTS.items():
        resize_webp(source / f"pi-{scene}.png", README_ROOT / names[locale_index])

    print(f"{locale}: {len(README_SHOTS)} README frames in {README_ROOT.relative_to(ROOT)}")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", required=True, type=Path, help="capture PNG directory")
    parser.add_argument("--locale", required=True, choices=LOCALES, help="UI language of the pass")
    arguments = parser.parse_args()
    return publish(arguments.source, arguments.locale)


if __name__ == "__main__":
    sys.exit(main())

#!/usr/bin/env python3
"""Publish capture-rig PNGs as the documentation and README screenshots.

The rig in ``apps/desktop/electron/main/index.ts`` writes 2400x1600 PNGs to
``/tmp/codex-screens`` when the app runs with ``PI_DESKTOP_CAPTURE=1``. Those
frames are the source of truth for every screenshot the project ships, so the
docs never drift from the shell the e2e UI scenarios describe.

Run the rig once per locale (append ``--lang=zh-CN`` to the electron command for
the Chinese pass), then publish each pass:

    python3 scripts/publish-screenshots.py --source /tmp/shots-en --locale en
    python3 scripts/publish-screenshots.py --source /tmp/shots-zh --locale zh

Scenes land in ``docs/public/screenshots/app/<locale>/`` for the gallery page and
the README/landing subset lands in ``docs/public/readme/``. Scenes the rig produces but
this list omits are duplicates of another frame, not surfaces we hide.
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
GALLERY_ROOT = ROOT / "docs" / "public" / "screenshots" / "app"
README_ROOT = ROOT / "docs" / "public" / "readme"

# Rendered at 2x the ~800px docs content column; webp keeps each frame around
# 35 KB, so the whole bilingual gallery costs a few megabytes.
TARGET_WIDTH = 1600
QUALITY = 82

LOCALES = ("en", "zh")

# Scene id (the rig's shot() name without the "pi-" prefix) in gallery order.
SCENES = (
    # Home and conversation
    "home-light",
    "home-dark",
    "minimap",
    "minimap-hover",
    "model-menu",
    "composer-slash",
    "composer-at",
    # Work panels
    "panel-review",
    "panel-browser",
    "panel-files",
    # Destinations
    "project-archive-live",
    "dark-project-archive",
    "scheduled-live",
    # Toasts
    "toasts-light",
    "toasts-dark",
    # Global search
    "search",
    "search-query",
    "search-settings",
    "search-pages",
    "search-anchor",
    "search-dark",
    # Plugins
    "plugins-live",
    "plugins-market",
    "plugins-menu",
    "plugins-row-menu",
    "plugins-template",
    # Extensions
    "extensions-mcp",
    "extensions-scope",
    "extensions-mcp-editor",
    "extensions-skills",
    "extensions-subagents",
    "extensions-subagents-provided",
    "extensions-subagent-editor",
    "extensions-subagents-dark",
    "extensions-mcp-dark",
    # Settings
    "settings-live",
    "dark-settings",
    "settings-models",
    "settings-extensions",
    # Dark home is grouped with the home scenes on the page.
    "dark-home",
)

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
    gallery = GALLERY_ROOT / locale
    gallery.mkdir(parents=True, exist_ok=True)
    README_ROOT.mkdir(parents=True, exist_ok=True)

    required = tuple(dict.fromkeys((*SCENES, *README_SHOTS.keys())))
    missing = [scene for scene in required if not (source / f"pi-{scene}.png").exists()]
    if missing:
        print(f"missing {len(missing)} scene(s) in {source}: {', '.join(missing)}")
        return 1

    for scene in SCENES:
        resize_webp(source / f"pi-{scene}.png", gallery / f"{scene}.webp")

    locale_index = 0 if locale == "en" else 1
    for scene, names in README_SHOTS.items():
        resize_webp(source / f"pi-{scene}.png", README_ROOT / names[locale_index])

    published = sorted(gallery.glob("*.webp"))
    total = sum(path.stat().st_size for path in published)
    print(f"{locale}: {len(SCENES)} refreshed gallery frames ({len(published)} total, {total / 1e6:.2f} MB)")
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

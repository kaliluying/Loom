# Architecture budgets

The scripts/check-architecture.mjs checker reports the source-file count, total
physical line count, largest source files, and the >500, >1000, and >2000 LOC
threshold counts for tracked source under apps/, packages/, and scripts/.
Generated output, dependency trees, and build directories are
excluded.

The checker enforces these limits:

- `apps/desktop/electron/main/index.ts` is at most 1500 LOC.
- `apps/desktop/src/stores/app-store.ts` is at most 1000 LOC.
- Tracked hotspots in `docs/architecture/hotspots.json` cannot grow past their
  recorded LOC limit. Shrinking a hotspot lowers its recorded limit
  automatically, and dropping to or below the graduation threshold (800 LOC for
  TypeScript/TSX, 700 LOC for Python) removes it from the list.
- A newly added ordinary TypeScript or TSX source file is at most 800 LOC,
  unless it has a reasoned entry under `typescript` in `allowlist.json`.
- A newly added ordinary Python source file is at most 1000 LOC, unless it has
  a reasoned entry under `python` in `allowlist.json`. Generated protobuf
  artifacts under `apps/python-host/agent_host/` are excluded.

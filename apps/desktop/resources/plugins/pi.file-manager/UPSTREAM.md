# Vendored File Manager

This directory contains the plugin loaded and packaged by Desktop. It is
vendored from the MIT-licensed upstream project and includes Desktop's local
manifest and editor-search styling changes.

## Source and distribution provenance

| Field | Value |
| --- | --- |
| Upstream repository | https://github.com/Tioit-Wang/pi-desktop-plugin-file-manager |
| Released reference tag | `v0.9.0` |
| Released reference commit | `92ccff9b7c1102d1664915c44ae1e5f3bb5c56a6` |
| Integration source commit | `f47ce21fab3c59f3f4b94d30f3e3a0c8124447e1` |
| Bundled version | `0.9.1-pi.1` |
| License | MIT; preserve the bundled `LICENSE` and PDF.js notices |
| Marketplace publication | Not published; no marketplace artifact or accepted upstream tag is claimed |

The bundled copy is a local Desktop integration, not a marketplace release.
Its runtime contains only the local file manager, manifest, view, and license
files listed below. The plugin operates on local project roots through the
Desktop Host.

## Build inputs

The recorded build used Node 24.13.0, Vite 5.4.21, TypeScript 5.9.3,
React 18.3.1 and PDF.js 6.4.299, reusing the existing plugin dependency tree.
QA dependencies, tests and `views-src/` are not included in the shipped plugin.

## Shipped checksums (SHA-256)

`UPSTREAM.md` is the provenance record, not a runtime input.

| File | Bytes | SHA-256 |
| --- | ---: | --- |
| `CHANGELOG.md` | 33912 | `37b5451ec974ba190deff600558655e39afd2a89559da22b4acb551e11b6357c` |
| `LICENSE` | 1067 | `ebaec3ae096498a39f6b86e3ac8017e39818fb5aaff80b452349f94bc275ec0d` |
| `README.md` | 36108 | `b9a63d40a1286bd6c08336a71ac35d2b54feddc01b416ee1ef56ca9fc5a89118` |
| `main.js` | 124689 | `68cc57e114c211d688fa6dad6acb25b9abdf39cd589efcfa1bacc19d2f8b39e9` |
| `manifest.json` | 39189 | `aefa5beb07473ad5e621602e010baf4dda077082722da1bc9aceb19475684de2` |
| `package.json` | 25 | `8005a3491db7d92f36ac66369861589f9c47123d3a7c71e643fc2c06168cd45a` |
| `views/assets/index.js` | 6616929 | `0e415df8a14b4414a53ce3e2add8bb2cc155c67de21a43582a4dc217ae1a85e0` |
| `views/assets/pdfjs-LICENSES.txt` | 61789 | `a8b04e2e9022721482079ee5c85b9f05ae129e6a2cfd59ea67f2629a3fc23640` |
| `views/index.html` | 345 | `771fd3d8afdea7fca75ed1f1918c1ce93ad1c87babdb321cfb85e910465cd2c1` |

## Reproducing or updating this integration

1. Export the pinned source commit and reuse the plugin's compatible build
   dependencies; do not copy QA dependencies into the runtime.
2. Apply the checked-in theme patch, build `views-src`, and apply the local
   manifest edits.
3. Run the source checks, `vite build`, and `bundled-plugins.test.mjs`.
4. Compare the unpacked artifact files to the installed resource files byte
   for byte, then refresh this record and all runtime checksums.

# PI-Desktop Docs

The repository's English technical source of truth is organized under
`spec/` and `adr/`, with user-facing guides under `guide/` and Chinese mirrors under `zh-CN/`.

## Local commands

```bash
pnpm docs:check
```

## Layout notes

- `spec/` and `adr/` are the English source of truth; `zh-CN/` mirrors
  `spec/` and `guide/` path for path and is checked by `pnpm docs:check`.
- `public/` holds static assets embedded by the repository READMEs (`readme/` shots).

## Entry points

- [Quick guide](guide/index.md)
- [中文指南](zh-CN/guide/index.md)
- [Specification index](spec/README.md)
- [ADR index](adr/README.md)
- [Plugin development](plugin-development.md)
- [Upstream portability matrix](upstream-portability-matrix.md)

The Chinese entry point mirrors the English reading paths and includes a
path-for-path companion for every specification. Each translated page links to
the canonical English source and preserves code, protocol fields, and
identifiers. The generated sidebar keeps both locale trees complete as the
specification set grows.

`check:locales` also checks the standalone plugin development guide's Chinese
mirror and canonical source notice. Its theme section must preserve the English
JSON/CSS examples and table structure. Other standalone guide sections are not
covered by that theme-contract comparison.

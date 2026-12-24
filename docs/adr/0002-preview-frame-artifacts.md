# ADR-0002 — Exact Preview frames as on-disk artifacts

- Status: accepted and implemented (2026-12-24).

## Context

Today `preview.py` returns the PNG (≤ 12 MB) as base64 inside an NDJSON line (≤ 17 MB), `preview-frame.js` accepts 17 MB lines, `preview-frame-cache.js` caches strings up to 32 MB, and the renderer receives another copy. The editor already uses files plus `beru://` (`useExactFrame` → `userData/editor-frames`).

## Decision

- Only Exact Preview and source frames become on-disk artifacts (`preview-frame-cache`, `preview-frame.js`, `preview.py`). Filmstrips, thumbnails and the Delogo cover keep their data URLs.
- Persistent bounded cache in `userData/preview-frames`, existing sha256 key (payload plus media stat), 64 MB and 500 entries, LRU by `utimes`, sweep on first use (`readdir` + `stat`), no index file; old `.tmp` files removed.
- The preview worker writes the PNG to the temporary path main provides and returns `{ok, path, stat, width, height, timestamp}`; main validates and moves it into the cache.
- `renderPreviewFrame`/`renderSourceFrame` return `{ok, path, version, width, height, timestamp}` where main computes `version` from the file stat: byte size, a hyphen and the truncated mtime (for example `12345-1700000000000`). `exact-preview.js` and `useCompositionPreview.js` build `beruLocalUrl(path, version)`. Direct cut, no compatibility `data_url`.
- `beru://` serves `userData` paths, already a trusted root in `location-policy`.

## Consequences

- No base64 in NDJSON, IPC, main cache or React state; the 17 MB line limit is no longer needed for frames.
- Cache and preview tests move to the `{ok, path, version, …}` contract.
- The cache survives restarts; the sweep bounds disk use and entry count.
- The protocol keeps validating the path; the renderer never builds arbitrary file paths.

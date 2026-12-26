# ADR-0003 — Batch Export ↔ Excel link module

- Status: accepted and implemented (2026-12-24).

## Context

`queueSlice`, `batchSlice` and `projectSlice` write Excel-derived data into the store (`excelMatchStatus`, `excelRowIndexByFilename`) plus hidden fields (`_excelRowIndexSource`, `_excelRowIndexIdColumn`). `reconcileBatchExport` rescans 500 QueueItems and 5,000 rows on every call (measured: 11.4 ms; 57 ms with `applyExcel`).

## Decision

- One module concentrates the link: `deriveBatchLink(state)`, `reconcileBatchExport`, `syncBatchTextToExcel`, `syncBatchOperationsToExcel`; slices only dispatch its patches.
- Derivation is memoized by immutable reference identity in WeakMaps: `(excelRows, idColumn)` for the row index and `(queue, excelRows, idColumn)` for matches; only the affected branch is recomputed.
- The store keeps `excelMatchStatus` and `excelRowIndexByFilename`; hidden `_excelRowIndex*` fields are removed.

## Consequences

- One place owns the index and memoization; slices stop rescanning.
- `batchExcelRowIndex` uses the module's memoized index instead of `state._excelRowIndexSource`.
- Batch export tests exercise the interface without mounting the store.

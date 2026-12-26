# ADR-0006 — Memoized editing identity without volatile noise

- Status: accepted and implemented (2026-12-24).

## Context

`previewJobInputSnapshot` includes the whole QueueItem with `status`, `progress`, `error`, `thumbnail`, `exportSignature` and similar fields. A Processing Run progress update creates a new QueueItem and invalidates the Exact Preview signature, which subscribes to the whole store. The persisted `exportSignature` is `JSON.stringify(job)` and must remain so.

## Decision

- One module exposes `editingSnapshot(item, context)` and `signatureOf(item, context)`.
- The snapshot excludes volatile fields by an exclude-list: `status`, `progress`, `error`, `thumbnail`, `exportSignature`, `exportedOutputPath`, `exportedOutputStat`. A new editing field invalidates on its own.
- `signatureOf` always returns exactly `JSON.stringify(job)` and is memoized.
- Exact Preview and composition preview consume the editing snapshot. `prepareRun` uses `signedExportJob` to build each Job and populate the signature cache in one pass. `hasUnexportedWork` reads through `signatureOf`.

## Consequences

- Progress/status updates do not rebuild Jobs or invalidate Exact Preview.
- Existing stored signatures stay valid; no migration is needed.
- A new editing field enters the snapshot automatically; at worst it rebuilds more often.

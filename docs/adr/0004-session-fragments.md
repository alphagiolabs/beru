# ADR-0004 — Session persistence as fragments

- Status: accepted and implemented (2026-12-24).

## Context

`session-persist.js` serializes the whole document on every edit (measured with 500 QueueItems with 10 Operations plus 5,000 rows: snapshot 7.98 MB, 17–26 ms per edit) and retains the last full string in `_lastSessionJson`. `useEditorStore.js` owns the subscriber and timer.

## Decision

- One module owns snapshot, dirty tracking, incremental serialization and flush.
- The v2 manifest at `beru-queue-session` records order and fragment digests. With `versioned: true`, immutable keys under that prefix end in `:excel:<digest>` for workbook rows and `:i:<short path hash>:<digest>` for each QueueItem. Restore also accepts the original v2 keys without digest suffixes and verifies each fragment against the manifest before returning the session.
- A fragment is dirty when its immutable reference changed and its serialized text differs from the stored short digest; no full JSON strings are retained.
- Restore also reads the legacy single-key v1 snapshot and removes it after the first v2 write.
- Write changed fragments first and publish the manifest last. Keep the previous revision until publication succeeds. A quota error at either stage triggers a purge of unreferenced fragments and one retry. A second failure leaves the last published revision readable, warns once and retries on the next flush.
- Reordering or removing QueueItems only rewrites the manifest.

## Consequences

- Each edit writes only the dirty fragment (one QueueItem or `excelRows`).
- The main key keeps its name and the legacy format remains readable.
- The cost is more keys; non-persisted fields such as progress, status and error stay out of the snapshot.

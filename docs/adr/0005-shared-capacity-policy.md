# ADR-0005 — Shared capacity policy and patch memory budget

- Status: accepted and implemented (2026-12-24).

## Context

Worker and RAM rules exist three times (`main/workerPolicy.js`, `python/capacity.py`, `src/utils/batch-capacity.js`) and `Header.jsx` runs `capacityJobsSignature` (11.9 ms/call with 500 QueueItems, 73 % of it `JSON.stringify`) on every store change. Python's formula (`_patch_peak_mb`) adds memory for delogo temporal/inpaint/ai Operations that the JS view never receives: with one Inpaint Operation, 1324 MB (1562 MB with ai) versus 1152 MB for the flat view.

## Decision

- One capacity interface per runtime (`planCapacity(jobs, context)` → workers, RAM, reason) backed by pure data:
  - `resources/worker-policy.json` gains a `patchMemory` block with limits and coefficients.
  - `resources/capacity-fixtures.json` is the input→output corpus validated by both JS and Python tests.
- Each runtime keeps its formula, validated against the same corpus.
- `queueCapacityInput` filters operations exactly as export does, then sends capacity fields for delogo temporal/inpaint/ai and a marker for every other exported operation. Empty placeholders do not split adjacent patch groups. Changing nonempty text or blur strength keeps the same signature.
- `capacityFingerprint` memoizes per `queue`, `templateRegions` and `watermark` reference and per QueueItem in a WeakMap; the Header selector no longer serializes the queue.

## Consequences

- The Header worker hint and Python admission start from the same rules and fixtures.
- Patch memory enters the JS recommendation.
- Editing text or blur does not invalidate the capacity signature.
- Changing a rule updates JSON plus fixtures; the parity test becomes a shared corpus.

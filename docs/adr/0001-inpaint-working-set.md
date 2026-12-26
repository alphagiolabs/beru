# ADR-0001 — Inpaint working set module

- Status: accepted and implemented (2026-12-24).

## Context

The Inpaint memory budget is computed in `capacity.py` (`patch_buffer_mb`, `texture_worker_mb`, `_patch_peak_mb`), spread by `temporal_pipeline.py` and materialized in `temporal_motion.py` and `spatial_inpaint.py`. The 64 MiB frame window has two formulas, one in `temporal_motion.compensated_frames` and one in `capacity.py`. Measured on synthetic fixtures: `_gray` at 1280×720 RGB48 takes 57.2 ms per frame; `reconstruct_texture` takes 0.87–3.66 s per frame; `compensated_frames` takes 0.16 s for 15 frames at 564×364 radius 3.

## Decision

- A new Python module owns the working set of the `delogo` temporal, inpaint and ai methods: budget, frame window, texture worker slots and frame pipeline.
- Interface: pure plan functions (`plan_patch(...) → plan`) plus `render_patch(plan, *, decode=ffmpeg_decoder, encode=ffmpeg_encoder)`. `decode` returns the atlas frame stream; `encode` is a sink factory with `write`/`close`; tests inject in-memory stand-ins.
- `capacity.py` calls only the plan functions; patch memory constants live in `resources/worker-policy.json` (ADR-0005).
- `temporal_pipeline.py` keeps the callable and batch interfaces of `TemporalPatchResolver`. Preview and export use this adapter for temporal, inpaint and local AI. Filters group up to four independent temporal or inpaint regions.
- `temporal_motion.py` and `spatial_inpaint.py` stay as internal modules (their implementation is imported by the new module) and their algorithm tests are kept.
- `ai` (`local_ai.py`) shares the working set and budget.
- Scheduling the same independent patches in a batch or serially must produce identical pixels. Reconstruction can differ from earlier releases. Temporal matching refines motion to quarter pixels and checks local color. Inpaint can extend its texture search by 32 pixels for exact matches and reconstruct clipped edges from visible pixels.

## Consequences

- New tests cross the interface (pure plan + render with in-memory decode/encode); tests that patch internals of `temporal_pipeline.py` are rewritten or deleted when the interface covers them.
- One place defines window, budget and slots; `capacity.py` stops duplicating them.
- Quality fixtures (`inpaint_quality_benchmark`, `test_spatial_inpaint`, `test_temporal_motion`, `test_local_ai`) check reconstruction accuracy. `test_temporal_batch` verifies pixel parity between scheduling modes.
- Patch memory reaches the JS capacity hint when ADR-0005 consumes the plan functions.

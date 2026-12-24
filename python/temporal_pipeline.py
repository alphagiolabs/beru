"""Thin adapter from filter graphs to the Inpaint working set.

The working set (budget, frame window, texture slots and frame pipeline) lives
in `inpaint_workspace`; this module keeps `TemporalPatchResolver`, the callable
and `resolve_batch` entry points that `filters.py` consumes.
"""

import logging
import math
import os
import subprocess  # noqa: F401  (kept as a substitution point for tests)

from batch_context import check_cancelled
from ffmpeg_runner import _emit_job_progress, _emit_warning
from inpaint_workspace import (
    MAX_ATLAS_PIXELS,
    MAX_PARALLEL_PATCHES,
    RenderPlan,
    _PATCH_SKIP_MESSAGES,
    estimate_patch_frames,
    extra_media_input_args,
    patch_budget_mb,
    plan_patch,
    render_patch,
    resolve_texture_workers,
    texture_worker_mb,
)

logger = logging.getLogger("beru")


class TemporalPatchResolver:
    def __init__(
        self,
        input_path,
        directory,
        ffmpeg,
        fps,
        *,
        source_format=None,
        seek=0,
        frame_limit=None,
        preview_time=None,
        ctx=None,
        timeout=7200,
        job_id=None,
        progress_range=None,
        total_frames=None,
    ):
        self.input_path = input_path
        self.directory = directory
        self.ffmpeg = ffmpeg
        self.fps = fps
        self.source_format = source_format
        self.seek = seek
        self.frame_limit = frame_limit
        self.preview_time = preview_time
        self.ctx = ctx
        self.timeout = timeout
        self.job_id = job_id
        self.progress_range = progress_range if progress_range is not None else (0, 100)
        self.total_frames = total_frames
        self._patch_total = None
        self._frames_seen = 0
        self._defer_reason = None

    def _report_patch_frames(self, count):
        self._frames_seen = max(self._frames_seen, count)
        if self.job_id is None or self.ctx is None:
            return
        lo, hi = self.progress_range
        total = self._patch_total
        percent = lo + (hi - lo) * min(count, total) / total if total else lo
        _emit_job_progress(self.job_id, percent, None, ctx=self.ctx, fields={"phase": "patch"})

    def _estimate_patch_frames(self, start, end, frame_limit):
        return estimate_patch_frames(self.total_frames, self.fps, start, end, frame_limit)

    def _warn_patch_skipped(self):
        if self.job_id is None:
            return
        code = self._defer_reason
        if code:
            _emit_warning(self.job_id, code, _PATCH_SKIP_MESSAGES.get(code, code))

    def _prepare_patch(self, index, op, width, height):
        self._frames_seen = 0
        self._defer_reason = None
        self._patch_total = None
        prepared = plan_patch(
            index,
            op,
            width,
            height,
            fps=self.fps,
            source_format=self.source_format,
            frame_limit=self.frame_limit,
            directory=self.directory,
            total_frames=self.total_frames,
        )
        if prepared is None:
            return None
        self._patch_total = prepared.patch_total
        if prepared.skipped:
            self._defer_reason = prepared.defer_reason
            if prepared.defer_reason == "patch_skipped_too_large":
                logger.info("Temporal: spatial fallback for a patch larger than 1280x720")
            return None
        return prepared

    def __call__(self, index, op, width, height, prefix, label, media):
        prepared = self._prepare_patch(index, op, width, height)
        if prepared is None:
            return None
        bx, by, bw, bh = prepared.context
        start, end, frame_limit = prepared.window
        trim = ""
        if start > 0 or end is not None:
            trim = f"trim=start={start:.8f}"
            if end is not None:
                trim += f":end={end:.8f}"
            trim += ","
        graph = (prefix + ";" if prefix else "") + f'{label or "[0:v]"}{trim}crop={bw}:{bh}:{bx}:{by},'
        if prepared.ai:
            graph += "format=rgb48le,showinfo[mt_decode]"
        else:
            graph += "split[mt_original][mt_fallback];"
            graph += f"[mt_original]format=rgb48le[mt_rgb];[mt_fallback]{prepared.fallback},format=rgb48le[mt_fill];"
            graph += "[mt_rgb][mt_fill]hstack,showinfo[mt_decode]"
        timing = self._render(
            self._decoder(graph, frame_limit, media),
            [prepared],
        )
        if timing is None:
            if os.path.exists(prepared.patch.path):
                os.unlink(prepared.patch.path)
            if self._defer_reason and not check_cancelled(self.ctx):
                if prepared.ai:
                    if self._defer_reason == "patch_skipped_budget":
                        raise RuntimeError(
                            "IA local superó el límite de tiempo o espacio temporal. "
                            "Acorta el intervalo o usa Inpaint."
                        )
                    raise RuntimeError(
                        "IA local no pudo sincronizar los fotogramas. "
                        "Prueba con una frecuencia de video constante."
                    )
                self._warn_patch_skipped()
            return None
        prepared.patch.start, prepared.patch.steps = timing
        return prepared.patch

    def resolve_batch(self, indexes, ops, width, height, prefix, label, media):
        """Return None for serial preparation when patches depend on earlier output."""
        if not 2 <= len(ops) <= MAX_PARALLEL_PATCHES or self.seek or self.source_format not in {
            "yuv420p", "yuv422p", "yuv444p",
            "yuv420p10le", "yuv422p10le", "yuv444p10le",
        }:
            return None
        prepared = [self._prepare_patch(index, op, width, height)
                    for index, op in zip(indexes, ops)]
        if any(item is None or item.ai for item in prepared):
            return None
        window = prepared[0].window
        if any(item.window != window for item in prepared):
            return None
        for i, item in enumerate(prepared):
            x, y, w, h = item.context
            for previous in prepared[:i]:
                patch = previous.patch
                if (x < patch.x + patch.width and patch.x < x + w
                        and y < patch.y + patch.height and patch.y < y + h):
                    return None
        atlas_height = max(item.context[3] for item in prepared)
        atlas_width = sum(2 * item.context[2] for item in prepared)
        if atlas_width * atlas_height > MAX_ATLAS_PIXELS:
            return None
        budget = patch_budget_mb(self.ctx.scheduling.max_workers if self.ctx else 1)
        minimum = max((texture_worker_mb(p.pixels) for p in prepared if p.spatial), default=0)
        if budget is not None and sum(p.buffer_mb for p in prepared) + minimum > budget:
            return None
        start, end, frame_limit = window
        trim = ""
        if start > 0 or end is not None:
            trim = f"trim=start={start:.8f}"
            if end is not None:
                trim += f":end={end:.8f}"
            trim += ","
        labels = "".join(f"[mt_source{i}]" for i in range(len(prepared)))
        graph = (prefix + ";" if prefix else "") + (
            f'{label or "[0:v]"}{trim}split={len(prepared)}{labels};'
        )
        atlas = []
        for i, item in enumerate(prepared):
            x, y, w, h = item.context
            graph += (f"[mt_source{i}]crop={w}:{h}:{x}:{y},split[mt_original{i}][mt_fallback{i}];"
                      f"[mt_original{i}]format=rgb48le,pad={w}:{atlas_height}[mt_rgb{i}];"
                      f"[mt_fallback{i}]{item.fallback},format=rgb48le,"
                      f"pad={w}:{atlas_height}[mt_fill{i}];")
            atlas += [f"[mt_rgb{i}]", f"[mt_fill{i}]"]
        graph += "".join(atlas) + f"hstack=inputs={len(atlas)},showinfo[mt_decode]"
        self._frames_seen = 0
        self._defer_reason = None
        self._patch_total = self._estimate_patch_frames(*window)
        try:
            timing = self._render(self._decoder(graph, frame_limit, media), prepared)
        except Exception:
            for item in prepared:
                if os.path.exists(item.patch.path):
                    os.unlink(item.patch.path)
            raise
        patches = {}
        for index, item in zip(indexes, prepared):
            if timing is None:
                if os.path.exists(item.patch.path):
                    os.unlink(item.patch.path)
                if self._defer_reason and not check_cancelled(self.ctx):
                    self._warn_patch_skipped()
                patches[index] = None
            else:
                item.patch.start, item.patch.steps = timing
                patches[index] = item.patch
        return patches

    def _decoder(self, graph, frame_limit, media):
        decoder = [self.ffmpeg, "-nostdin", "-xerror", "-hide_banner", "-loglevel", "info", "-threads", "1"]
        if self.seek:
            decoder += ["-ss", f"{self.seek:.3f}"]
        decoder += ["-i", self.input_path]
        for path in media:
            decoder += extra_media_input_args(path)
        decoder += [
            "-filter_complex_threads",
            "1",
            "-filter_complex",
            graph,
            "-map",
            "[mt_decode]",
        ]
        if frame_limit:
            decoder += ["-frames:v", str(frame_limit)]
        decoder += [
            "-fps_mode",
            "passthrough",
            "-pix_fmt",
            "rgb48le",
            "-f",
            "rawvideo",
            "pipe:1",
        ]
        return decoder

    def _render(self, decoder, prepared):
        plan = RenderPlan(
            patches=tuple(prepared),
            decoder_command=tuple(decoder),
            ffmpeg=self.ffmpeg,
            fps=self.fps,
            timeout=self.timeout,
            source_format=self.source_format,
            preview_time=self.preview_time,
            ctx=self.ctx,
            env=dict(self.ctx.env) if self.ctx else None,
            directory=self.directory,
            on_progress=self._report_patch_frames,
        )
        result = render_patch(plan)
        if result.defer_reason:
            self._defer_reason = result.defer_reason
        return result.timing

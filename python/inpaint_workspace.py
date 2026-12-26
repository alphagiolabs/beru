"""Working set for delogo temporal, inpaint and ai patches.

Owns the frame window, motion and texture buffers, texture worker slots and
memory budget, and the frame pipeline that turns decoded atlas frames into
reconstructed patch files. `capacity.py` and `temporal_pipeline.py` consult its
pure plan functions instead of keeping their own copy of the formulas.
"""

import json
import logging
import math
import os
import queue
import re
import subprocess
import sys
import threading
import time
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path

from delogo_chains import (
    _build_boxblur_filter,
    _build_padded_region,
    _delogo_reconstruction_filter,
)
from encode_args import _ANIMATED_IMAGE_EXTS
from op_shared import (
    _coerce_int,
    _is_op_time_disabled,
    _normalize_operation,
    _region_to_pixels,
)

logger = logging.getLogger("beru")


def _load_policy():
    root = (
        Path(sys._MEIPASS)
        if getattr(sys, "frozen", False)
        else Path(__file__).resolve().parent.parent
    )
    with (root / "resources" / "worker-policy.json").open(encoding="utf-8") as handle:
        return json.load(handle)


_POLICY = _load_policy()
_PATCH = _POLICY["patchMemory"]
_MIB = 1024 * 1024

MAX_PARALLEL_PATCHES = _PATCH["maxParallelPatches"]
MAX_PATCH_PIXELS = _PATCH["maxPatchPixels"]
MAX_TEXTURE_WORKERS = _PATCH["maxTextureWorkers"]
MAX_ATLAS_PIXELS = 1920 * 1080 * 4
AI_CONTEXT = _PATCH["aiContext"]
AI_INFERENCE_MB = _PATCH["aiInferenceMb"]
FRAME_WINDOW_BUDGET_BYTES = _PATCH["frameWindowBudgetMb"] * _MIB

_PTS = re.compile(r"\bn:\s*\d+.*?pts_time:([-+\d.eE]+)")
_PATCH_SKIP_MESSAGES = {
    "patch_skipped_timing": (
        "Reconstrucción temporal omitida: el video tiene timestamps irregulares; "
        "se aplicó reparación espacial."
    ),
    "patch_skipped_budget": (
        "Reconstrucción temporal omitida: excedió el presupuesto de tiempo; "
        "se aplicó reparación espacial."
    ),
    "patch_skipped_too_large": (
        "Reconstrucción temporal omitida: el área a reconstruir es demasiado grande; "
        "se aplicó reparación espacial."
    ),
}


def texture_worker_mb(pixels):
    # RGB48 input pair, float32 working image, repaired image and FFT scratch.
    return _PATCH["textureWorkerBaseMb"] + (
        pixels * _PATCH["textureWorkerBytesPerPixel"] + _MIB - 1
    ) // _MIB


def patch_buffer_mb(pixels, motion_pixels, radius):
    # Decoder, handoff and queued RGB48 pairs; two gray float planes per neighbor.
    window = min(
        FRAME_WINDOW_BUDGET_BYTES,
        (2 * radius + 1) * motion_pixels * _PATCH["motionBytesPerPixel"],
    )
    return (pixels * _PATCH["patchBytesPerPixel"] + window + _MIB - 1) // _MIB


def patch_budget_mb(parallel_jobs, available_mb=None):
    # Leave half the per-job allowance for FFmpeg and the rest of the processor.
    if available_mb is None:
        import capacity

        available_mb = capacity.get_available_ram_mb()
    if available_mb <= 0:
        return None
    return int(available_mb * _POLICY["memoryBudgetFraction"] / (2 * max(1, parallel_jobs)))


def resolve_texture_workers(pixels, parallel_jobs, free_mb):
    cores = (os.cpu_count() or 1) // max(1, parallel_jobs)
    limit = min(MAX_TEXTURE_WORKERS, cores)
    if free_mb is not None:
        limit = min(limit, free_mb // texture_worker_mb(pixels))
    return max(1, limit)


def _patch_area(width, height, w, h, border, pad):
    dx, dy = w + 2 * (border + pad), h + 2 * (border + pad)
    return min(MAX_PATCH_PIXELS, min(width or dx, dx) * min(height or dy, dy))


def peak_patch_memory_mb(operations, width, height):
    """Pure plan of the patch memory a Job needs; mirrors the render plan."""
    peak = largest_worker = 0
    buffers = []
    for raw in operations or ():
        if not isinstance(raw, dict) or raw.get("mode") != "delogo":
            buffers.clear()
            largest_worker = 0
            continue
        op = _normalize_operation(raw)
        method = op["delogo_method"]
        if method not in ("inpaint", "temporal", "ai") or _is_op_time_disabled(op):
            buffers.clear()
            largest_worker = 0
            continue
        try:
            box = _region_to_pixels(op.get("region"), width, height)
        except (AttributeError, ValueError, TypeError, OverflowError):
            continue  # Invalid geometry is reported by the renderer.
        if not box:
            continue
        w, h = box["w"], box["h"]
        # Include even alignment on both edges. Clipping can only reduce this bound.
        border = (
            max(
                _PATCH["minEdgeFeather"],
                _coerce_int(
                    op.get("edge_feather"),
                    _PATCH["defaultEdgeFeather"],
                    _PATCH["minEdgeFeather"],
                    _PATCH["maxEdgeFeather"],
                ),
            )
            + 1
        )
        if method == "ai":
            # AI regions run sequentially. Allow room for the three RGB48 frames,
            # their RGB8 copies, decoder handoff, flow maps and the output patch.
            area = _patch_area(width, height, w, h, border, AI_CONTEXT)
            peak = max(
                peak,
                AI_INFERENCE_MB + (area * _PATCH["aiBytesPerPixel"] + _MIB - 1) // _MIB,
            )
            buffers.clear()
            largest_worker = 0
            continue
        motion = _patch_area(width, height, w, h, border, _PATCH["motionPad"])
        pixels = motion
        radius = _coerce_int(
            op.get("temporal_radius"),
            _PATCH["defaultTemporalRadius"],
            _PATCH["minTemporalRadius"],
            _PATCH["maxTemporalRadius"],
        )
        if method == "inpaint":
            pixels = _patch_area(
                width, height, w, h, border, _PATCH["inpaintPadBase"] + min(w, h) // 2
            )
            largest_worker = max(largest_worker, texture_worker_mb(pixels))
            radius = _PATCH["inpaintRadius"]
        buffers.append(patch_buffer_mb(pixels, motion, radius))
        if len(buffers) > MAX_PARALLEL_PATCHES:
            buffers.remove(min(buffers))
        peak = max(peak, sum(buffers) + MAX_TEXTURE_WORKERS * largest_worker)
    return peak


@dataclass
class MotionPatch:
    path: str
    x: int
    y: int
    width: int
    height: int
    start: float = 0
    # (patch frame index, seconds) jumps of a variable-rate source.
    steps: tuple = ()


@dataclass(frozen=True)
class PatchPlan:
    patch: object
    context: tuple = ()
    box: tuple = ()
    radius: int = 0
    spatial: bool = False
    ai: bool = False
    window: tuple = (0, None, None)
    fallback: str = ""
    defer_reason: object = None
    patch_total: object = None

    @property
    def skipped(self):
        return self.patch is None

    @property
    def crop(self):
        bx, by, _, _ = self.context
        patch = self.patch
        return patch.x - bx, patch.y - by, patch.width, patch.height

    @property
    def pixels(self):
        return self.context[2] * self.context[3]

    @property
    def buffer_mb(self):
        motion = self.pixels
        if self.spatial:
            _, _, w, h = _build_padded_region(
                *self.crop, *self.context[2:], _PATCH["motionPad"], aligned=True
            )
            motion = w * h
        return patch_buffer_mb(self.pixels, motion, self.radius)


def estimate_patch_frames(total_frames, fps, start, end, frame_limit):
    if total_frames is None or not (0 < fps <= 240):
        return None
    total = total_frames
    if end is not None:
        total = min(total, math.ceil(end * fps))
    if start > 0:
        total = max(1, total - math.floor(start * fps + 1e-6))
    if frame_limit is not None:
        total = min(total, frame_limit)
    return total or None


def plan_patch(
    index,
    op,
    width,
    height,
    *,
    fps,
    source_format=None,
    frame_limit=None,
    directory="",
    total_frames=None,
):
    """Plan one temporal, inpaint or ai patch without touching the filesystem.

    Returns a PatchPlan, or None when the operation has no patch window. A
    skipped PatchPlan (`skipped` true) carries the defer reason so callers can
    warn or fall back without duplicating the planning rules.
    """
    if not (0 < fps <= 240):
        if op.get("delogo_method") == "ai":
            raise ValueError("IA local requiere una frecuencia de video válida de hasta 240 fps.")
        return None
    region = op["region"]
    x, y, w, h = (region[k] for k in ("x", "y", "w", "h"))
    feather = _coerce_int(
        op.get("edge_feather"),
        _PATCH["defaultEdgeFeather"],
        _PATCH["minEdgeFeather"],
        _PATCH["maxEdgeFeather"],
    )
    radius = _coerce_int(
        op.get("temporal_radius"),
        _PATCH["defaultTemporalRadius"],
        _PATCH["minTemporalRadius"],
        _PATCH["maxTemporalRadius"],
    )
    method = (op.get("delogo_method") or "").lower()
    spatial = method == "inpaint"
    ai = method == "ai"
    if ai:
        radius = _PATCH["aiRadius"]
    if spatial:
        radius = _PATCH["inpaintRadius"]
    bounds = {}
    for snake, camel in (("start_time", "startTime"), ("end_time", "endTime")):
        try:
            value = float(op.get(snake, op.get(camel)))
        except (TypeError, ValueError):
            continue
        if math.isfinite(value):
            bounds[snake] = value
    start = max(0, math.floor(bounds.get("start_time", 0) * fps + 1e-6) - radius) / fps
    end = None
    if "end_time" in bounds:
        end = (math.ceil(bounds["end_time"] * fps - 1e-6) + radius + 1) / fps
        if end <= start:
            return None
    if frame_limit is not None:
        frame_limit -= math.floor(start * fps + 1e-6)
        if frame_limit <= 0:
            return None
    patch_total = estimate_patch_frames(total_frames, fps, start, end, frame_limit)
    effect = _build_padded_region(x, y, w, h, width, height, max(2, feather), aligned=True)
    if effect is None:
        return None
    ex, ey, ew, eh = effect
    pad = (
        _PATCH["inpaintPadBase"] + min(w, h) // 2
        if spatial
        else _PATCH["motionPad"]
    )
    if ai:
        pad = AI_CONTEXT
    bx, by, bw, bh = _build_padded_region(ex, ey, ew, eh, width, height, pad, aligned=True)
    if bw * bh > MAX_PATCH_PIXELS:
        if ai:
            raise ValueError(
                "El área es demasiado grande para IA local. Reduce la selección o usa Inpaint."
            )
        return PatchPlan(
            None,
            defer_reason="patch_skipped_too_large",
            patch_total=patch_total,
        )
    box = (x - bx, y - by, w, h)
    spatial_format = (source_format or "yuv420p").replace("10le", "")
    if spatial_format not in (
        "yuv420p",
        "yuv422p",
        "yuv444p",
        "yuvj420p",
        "yuvj422p",
        "yuvj444p",
    ):
        spatial_format = "yuv420p"
    if box[0] > 0 and box[1] > 0 and box[0] + w < bw and box[1] + h < bh:
        fallback = f"format={spatial_format}," + _delogo_reconstruction_filter(
            *box, bw, bh, guard=0 if spatial else 2
        )
        if feather:
            fallback += "," + _build_boxblur_filter(2, 1)
    else:
        strength = _coerce_int(op.get("blur_strength"), 20, 1, 100)
        r = max(1, strength // 3)
        fallback = f"format={spatial_format}," + _build_boxblur_filter(r, max(1, r // 2), 3)
    return PatchPlan(
        MotionPatch(os.path.join(directory, f"temporal-{index}.mkv"), ex, ey, ew, eh),
        (bx, by, bw, bh),
        box,
        radius,
        spatial,
        ai,
        (start, end, frame_limit),
        fallback,
        None,
        patch_total,
    )


def extra_media_input_args(path, *, duration=0, image_fps=None):
    if os.path.splitext(path)[1].lower() == ".mkv":
        return ["-i", path]
    args = ["-loop", "1"]
    if duration > 0:
        args += ["-t", f"{duration:.3f}"]
    if image_fps and os.path.splitext(path)[1].lower() not in _ANIMATED_IMAGE_EXTS:
        args += ["-framerate", str(image_fps)]
    return args + ["-i", path]


@dataclass(frozen=True)
class RenderPlan:
    patches: tuple
    decoder_command: tuple
    ffmpeg: str
    fps: float
    timeout: float = 7200
    source_format: object = None
    preview_time: object = None
    ctx: object = None
    env: object = None
    directory: str = ""
    on_progress: object = None


@dataclass(frozen=True)
class RenderResult:
    timing: object = None
    defer_reason: object = None


class FfmpegFrameStream:
    """Default decode seam: reads raw atlas frames from an FFmpeg process."""

    def __init__(self, proc):
        from ffmpeg_runner import StderrBuffer

        self.proc = proc
        self._timestamps = queue.Queue(maxsize=128)
        self._errors = StderrBuffer()
        self._error_lock = threading.Lock()
        self._background = []
        self._stopped = threading.Event()
        self._reader = threading.Thread(target=self._read_stderr, daemon=True)
        self._reader.start()

    def _read_stderr(self):
        from ffmpeg_runner import _kill_ffmpeg_process

        try:
            for line in iter(lambda: self.proc.stderr.readline(4096), b""):
                text = line.decode("utf-8", errors="replace")
                match = _PTS.search(text)
                if match:
                    while not self._stopped.is_set():
                        try:
                            self._timestamps.put(float(match.group(1)), timeout=0.1)
                            break
                        except queue.Full:
                            pass
                else:
                    with self._error_lock:
                        self._errors.append(text)
        except Exception as exc:
            self._background.append(str(exc))
            self._stopped.set()
            try:
                _kill_ffmpeg_process(self.proc)
            except Exception:
                pass

    def next_frame(self, size):
        data = self.proc.stdout.read(size)
        if not data:
            return None
        if len(data) != size:
            raise RuntimeError("Incomplete temporal frame")
        timestamp = self._timestamps.get(timeout=10)
        return data, timestamp

    def wait(self, timeout=30):
        return self.proc.wait(timeout=timeout)

    def kill(self):
        from ffmpeg_runner import _kill_ffmpeg_process

        self._stopped.set()
        _kill_ffmpeg_process(self.proc)

    def close_streams(self):
        self._stopped.set()
        for stream in (self.proc.stdin, self.proc.stdout, self.proc.stderr):
            if stream and not stream.closed:
                try:
                    stream.close()
                except OSError:
                    if stream is not self.proc.stdin:
                        raise

    def error_text(self):
        return self._errors.join()

    def background_error(self):
        return self._background[0] if self._background else None


class FfmpegEncoderSink:
    """Default encode seam: writes raw patch frames to an FFmpeg process."""

    def __init__(self, proc):
        from ffmpeg_runner import StderrBuffer

        self.proc = proc
        self._errors = StderrBuffer()
        self._error_lock = threading.Lock()
        self._reader = threading.Thread(target=self._read_stderr, daemon=True)
        self._reader.start()

    def _read_stderr(self):
        try:
            for line in iter(lambda: self.proc.stderr.readline(4096), b""):
                with self._error_lock:
                    self._errors.append(line.decode("utf-8", errors="replace"))
        except Exception:
            pass

    def write(self, data):
        self.proc.stdin.write(data)

    def close(self):
        self.proc.stdin.close()

    def wait(self, timeout=30):
        return self.proc.wait(timeout=timeout)

    def kill(self):
        from ffmpeg_runner import _kill_ffmpeg_process

        _kill_ffmpeg_process(self.proc)

    def close_streams(self):
        for stream in (self.proc.stdin, self.proc.stdout, self.proc.stderr):
            if stream and not stream.closed:
                try:
                    stream.close()
                except OSError:
                    if stream is not self.proc.stdin:
                        raise

    def error_text(self):
        return self._errors.join()


def encoder_command(ffmpeg, fps, patch):
    return [
        ffmpeg,
        "-nostdin",
        "-xerror",
        "-v",
        "error",
        "-y",
        "-threads",
        "1",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "rgb48le",
        "-s",
        f"{patch.width}x{patch.height}",
        "-r",
        f"{fps:.8f}",
        "-i",
        "pipe:0",
        "-an",
        "-c:v",
        "ffv1",
        "-level",
        "3",
        "-pix_fmt",
        "gbrp16le",
        "-threads",
        "1",
        patch.path,
    ]


def ffmpeg_decoder(plan):
    proc = subprocess.Popen(
        list(plan.decoder_command),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=plan.env,
        stdin=subprocess.DEVNULL,
        creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
    )
    return FfmpegFrameStream(proc)


def ffmpeg_encoder(patch, plan):
    proc = subprocess.Popen(
        encoder_command(plan.ffmpeg, plan.fps, patch.patch),
        stdin=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=plan.env,
        creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
    )
    return FfmpegEncoderSink(proc)


def render_patch(plan, *, decode=ffmpeg_decoder, encode=ffmpeg_encoder):
    """Render the patch group described by RenderPlan through decode/encode seams.

    `decode(plan)` returns an object with `next_frame(size)`, `wait`, `kill`,
    `close` and `error_text`. `encode(patch, plan)` returns a sink with
    `write`, `close`, `wait`, `kill`, `close_streams` and `error_text`.
    """
    import numpy as np
    from batch_context import check_cancelled
    from batch_errors import ProcessingCancelled
    from temporal_motion import compensated_frames
    from spatial_inpaint import EXACT_SCORE, reconstruct_edge, reconstruct_texture

    prepared = list(plan.patches)
    streams = []
    threads = []
    stop = threading.Event()
    error_lock = threading.Lock()
    background_error = []
    variable = False
    count = 0
    preview_index = None
    first_timestamp = None
    steps = []
    jitter = False
    tolerance = 0.1 / plan.fps
    timed_out = threading.Event()
    width = sum((1 if item.ai else 2) * item.context[2] for item in prepared)
    height = max(item.context[3] for item in prepared)
    inputs = [queue.Queue(maxsize=1) for _ in prepared]
    spatial = [p for p in prepared if p.spatial]
    texture_pool = None
    pending_limit = 1
    if spatial:
        parallel_jobs = plan.ctx.scheduling.max_workers if plan.ctx else 1
        budget = patch_budget_mb(parallel_jobs)
        free_mb = None if budget is None else budget - sum(p.buffer_mb for p in prepared)
        slots = resolve_texture_workers(max(p.pixels for p in spatial), parallel_jobs, free_mb)
        texture_pool = ThreadPoolExecutor(slots)
        pending_limit = math.ceil(slots / len(spatial))

    def report(count_value):
        if plan.on_progress is not None:
            plan.on_progress(count_value)

    def stop_streams():
        for stream in streams:
            try:
                stream.kill()
            except Exception:
                pass

    def fail_background(exc):
        with error_lock:
            background_error.append(str(exc))
        stop.set()
        stop_streams()

    def watch():
        deadline = time.monotonic() + plan.timeout
        next_beat = time.monotonic() + 15
        try:
            while not stop.wait(0.1):
                with os.scandir(plan.directory) as entries:
                    disk_bytes = sum(
                        item.stat().st_size for item in entries if item.name.endswith(".mkv")
                    )
                if count and time.monotonic() >= next_beat:
                    next_beat = time.monotonic() + 15
                    report(count)
                if (
                    check_cancelled(plan.ctx)
                    or time.monotonic() > deadline
                    or disk_bytes > 512 * 1024 * 1024
                ):
                    if not check_cancelled(plan.ctx):
                        timed_out.set()
                    stop.set()
                    stop_streams()
                    return
        except Exception as exc:
            fail_background(exc)

    def put(inbox, value):
        while not stop.is_set():
            try:
                inbox.put(value, timeout=0.1)
                return
            except queue.Full:
                pass

    def encode_patch(item, inbox, sink):
        def patch_frames():
            while not stop.is_set():
                try:
                    value = inbox.get(timeout=0.1)
                except queue.Empty:
                    continue
                if value is None:
                    return
                if item.ai:
                    yield value
                    continue
                original, filled = value
                if at_edge and not item.spatial:
                    edge = reconstruct_edge(original, box, donor_guard)
                    if edge is not None:
                        filled = edge
                yield original, filled

        try:
            _, _, pw, ph = item.context
            box, radius = item.box, item.radius
            cx, cy, cw, ch = item.crop
            donor_guard = 0 if "444" in (plan.source_format or "") else 2
            x, y, w, h = box
            at_edge = min(x, y, pw - x - w, ph - y - h) <= donor_guard
            if item.ai:
                from local_ai import restore_frames

                output_frames = restore_frames(
                    patch_frames(),
                    box,
                    donor_guard,
                    stop.is_set,
                    should_restore=lambda i: plan.preview_time is None or i == preview_index,
                )
                output_x, output_y = cx, cy
            elif item.spatial:
                mx, my, mw, mh = _build_padded_region(
                    cx, cy, cw, ch, pw, ph, _PATCH["motionPad"], aligned=True
                )

                def texture_frame(original, filled):
                    repaired, score = reconstruct_texture(original, box, guard=donor_guard)
                    exact = repaired is not None and score <= EXACT_SCORE
                    if repaired is None and at_edge:
                        repaired = reconstruct_edge(original, box, donor_guard)
                    region = np.s_[my : my + mh, mx : mx + mw]
                    result = filled if repaired is None else repaired
                    source = None if exact else original[region].copy()
                    return source, result[region].copy(), exact

                def texture_frames():
                    pending = deque()
                    for original, filled in patch_frames():
                        pending.append(texture_pool.submit(texture_frame, original, filled))
                        if len(pending) >= pending_limit:
                            yield pending.popleft().result()
                    while pending and not stop.is_set():
                        yield pending.popleft().result()

                motion_box = (box[0] - mx, box[1] - my, box[2], box[3])
                output_frames = compensated_frames(
                    texture_frames(), motion_box, radius, guard=donor_guard
                )
                output_x, output_y = cx - mx, cy - my
            else:
                output_frames = compensated_frames(
                    patch_frames(), box, radius, guard=donor_guard
                )
                output_x, output_y = cx, cy
            for image in output_frames:
                if stop.is_set():
                    return
                patch = image[output_y : output_y + ch, output_x : output_x + cw]
                sink.write(patch.tobytes())
            sink.close()
        except Exception as exc:
            if not stop.is_set():
                fail_background(exc)

    def read_detail(streams_list):
        details = []
        for stream in streams_list:
            try:
                text = stream.error_text()
            except Exception:
                text = ""
            if text:
                details.append(text)
        return details

    try:
        decoder = decode(plan)
        streams.append(decoder)
        for item in prepared:
            sink = encode(item, plan)
            streams.append(sink)
        monitor = threading.Thread(target=watch, daemon=True)
        monitor.start()
        threads.append(monitor)
        report(0)
        workers = []
        for item, inbox, sink in zip(prepared, inputs, streams[1:]):
            thread = threading.Thread(
                target=encode_patch, args=(item, inbox, sink), daemon=True
            )
            thread.start()
            workers.append(thread)
            threads.append(thread)
        frame_size = width * height * 6
        previous = None
        offset = 0.0
        while True:
            if check_cancelled(plan.ctx):
                raise ProcessingCancelled()
            frame = decoder.next_frame(frame_size)
            if frame is None:
                break
            data, timestamp = frame
            if stop.is_set():
                break
            if first_timestamp is None:
                first_timestamp = timestamp
            # Patch frames are written at a constant rate; record where a
            # variable-rate source drifts so the overlay can follow it.
            drift = timestamp - first_timestamp - count / plan.fps
            if abs(drift - offset) > tolerance:
                steps.append((count, drift - offset))
                offset = drift
            jitter = jitter or abs(drift - offset) > 0.001
            if len(steps) > 64 or (
                previous is not None and timestamp - previous <= 3 * tolerance
            ):
                variable = True
                break
            previous = timestamp
            # Publish before enqueuing the frame. The worker still receives both
            # neighbors, but only the frame selected by FFmpeg needs inference.
            if (
                plan.preview_time is not None
                and preview_index is None
                and timestamp >= plan.preview_time
            ):
                preview_index = count
            count += 1
            report(count)
            image = np.frombuffer(data, np.uint16).reshape(height, width, 3)
            if prepared[0].ai:
                put(inputs[0], image)
                continue
            offset_px = 0
            for item, inbox in zip(prepared, inputs):
                _, _, pw, ph = item.context
                original = image[:ph, offset_px : offset_px + pw]
                filled = image[:ph, offset_px + pw : offset_px + 2 * pw]
                # A view keeps every patch in the atlas alive until the slowest
                # consumer releases it. Single patches can use the input directly.
                if len(prepared) > 1:
                    original, filled = original.copy(), filled.copy()
                put(inbox, (original, filled))
                offset_px += 2 * pw
        if variable:
            logger.info("Temporal: variable frame timing")
            return RenderResult(None, "patch_skipped_timing")
        if stop.is_set():
            # Watchdog, cancellation or a background failure interrupted the loop.
            pass
        for inbox in inputs:
            put(inbox, None)
        for thread in workers:
            while thread.is_alive() and not stop.is_set():
                thread.join(timeout=0.1)
        if check_cancelled(plan.ctx):
            raise ProcessingCancelled()
        if timed_out.is_set():
            raise RuntimeError("Temporal preparation exceeded its budget")
        if background_error:
            raise RuntimeError(background_error[0])
        for stream in streams:
            code = stream.wait(timeout=30)
            if code != 0:
                if check_cancelled(plan.ctx):
                    raise ProcessingCancelled()
                detail = "\n".join(read_detail(streams))[-2000:]
                raise RuntimeError(f"Temporal FFmpeg exited with code {code}: {detail}")
        decoder_error = ""
        if hasattr(decoder, "background_error"):
            decoder_error = decoder.background_error() or ""
        if decoder_error:
            raise RuntimeError(decoder_error)
        if not count:
            raise RuntimeError("Temporal source produced no frames")
        # Lead each frame slightly so rounding never shows its predecessor.
        margin = 2 * tolerance if steps or jitter else 0
        return RenderResult((first_timestamp - margin, tuple(steps)), None)
    except Exception as exc:
        if background_error:
            raise RuntimeError(background_error[0]) from exc
        if timed_out.is_set() and not check_cancelled(plan.ctx):
            logger.info("Temporal: preparation exceeded its time/disk budget")
            return RenderResult(None, "patch_skipped_budget")
        raise
    finally:
        stop.set()
        stop_streams()
        if texture_pool is not None:
            texture_pool.shutdown(wait=True, cancel_futures=True)
        for thread in threads:
            thread.join(timeout=1)
        for stream in streams:
            close = getattr(stream, "close_streams", None)
            if close is not None:
                try:
                    close()
                except OSError:
                    pass

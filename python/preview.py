"""Single-frame previews with injectable binary paths, probes and filter builders."""

import json
import math
import os
import subprocess
import tempfile
import time
import threading

import media_probe
from datetime_stamp import shift_clock_epoch
from filters import build_filter_complex
from frame_geometry import is_identity_transform, normalize_transform
from media_paths import _validated_job_media
from temporal_pipeline import TemporalPatchResolver, extra_media_input_args
from op_shared import (
    _coerce_int,
    _normalize_operation,
)

PREVIEW_MAX_DIMENSION = 1280
PREVIEW_MAX_IMAGE_BYTES = 12 * 1024 * 1024
PREVIEW_MAX_STDERR_BYTES = 64 * 1024
PREVIEW_MAX_REQUEST_BYTES = 1024 * 1024

_PREVIEW_FALLBACK_FPS = 25.0


def _preview_scale_filter():
    return (
        f"scale=w='min({PREVIEW_MAX_DIMENSION},iw)'"
        f":h='min({PREVIEW_MAX_DIMENSION},ih)'"
        ":force_original_aspect_ratio=decrease"
    )


def _preview_temporal_radius(operations):
    """Context needed across sequential temporal operations."""
    radius = 0
    for op in operations or []:
        if not isinstance(op, dict):
            continue
        if (op.get("mode") or "").lower() != "delogo":
            continue
        method = (op.get("delogo_method") or "").lower()
        if method == "temporal":
            radius += _coerce_int(op.get("temporal_radius"), 3, 1, 15)
        elif method == "inpaint":
            radius += 3
        elif method == "ai":
            radius += 1
    return radius


def _preview_seek_seconds(timestamp, operations, frame_rate):
    """Seek point so `radius` lead-in frames still reach temporal filters."""
    radius = _preview_temporal_radius(operations)
    if radius <= 0:
        return timestamp
    fps = frame_rate if frame_rate and frame_rate > 0 else _PREVIEW_FALLBACK_FPS
    lead = (radius + 2) / fps
    return max(0.0, timestamp - lead)


def _shift_op_time_bounds(op, offset):
    """Rebase op start/end onto the seek-shifted timeline.

    `-ss S` makes filter `t` start at 0 for source time S, so each op's
    [start_time, end_time] window shifts by -S to keep enable=between(t,...)
    evaluating the same source-time semantics as an unseeked export.
    """
    if offset <= 0 or not isinstance(op, dict):
        return op
    start = op.get("start_time", op.get("startTime"))
    end = op.get("end_time", op.get("endTime"))
    if start is None and end is None:
        return op
    out = dict(op)
    for key in ("start_time", "startTime", "end_time", "endTime"):
        out.pop(key, None)
    for key, value in (("start_time", start), ("end_time", end)):
        if value is None:
            continue
        try:
            out[key] = float(value) - offset
        except (TypeError, ValueError):
            out[key] = value
    return out


def _remove_preview_file(path):
    try:
        os.unlink(path)
    except OSError:
        pass


def _run_preview_image_cmd(cmd, timestamp, output_path):
    """Run a single-frame PNG command that writes output_path; return the payload dict."""
    _remove_preview_file(output_path)
    proc = None
    stderr = {}

    def read_limited(stream, key, limit):
        try:
            data = stream.read(limit + 1)
            stderr[key] = data
            if len(data) > limit:
                try:
                    proc.kill()
                except OSError:
                    pass
        except Exception as exc:
            stderr[f"{key}_error"] = str(exc)

    try:
        proc = subprocess.Popen(
            cmd, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
        )
        reader = threading.Thread(
            target=read_limited, args=(proc.stderr, "stderr", PREVIEW_MAX_STDERR_BYTES), daemon=True,
        )
        reader.start()
        try:
            code = proc.wait(timeout=45)
        except subprocess.TimeoutExpired:
            proc.kill()
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                pass
            _remove_preview_file(output_path)
            return {"ok": False, "error": "Timeout al renderizar el frame"}
        finally:
            reader.join(timeout=2)
    except Exception as exc:
        if proc is not None and proc.poll() is None:
            proc.kill()
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                pass
        _remove_preview_file(output_path)
        return {"ok": False, "error": str(exc)}
    finally:
        if proc is not None:
            proc.stderr.close()

    if len(stderr.get("stderr", b"")) > PREVIEW_MAX_STDERR_BYTES:
        _remove_preview_file(output_path)
        return {"ok": False, "error": "La salida de FFmpeg supera el límite de tamaño"}
    if "stderr_error" in stderr:
        _remove_preview_file(output_path)
        return {"ok": False, "error": "No se pudo leer la salida de FFmpeg"}
    if code != 0:
        err = stderr.get("stderr", b"").decode("utf-8", errors="replace").strip()
        _remove_preview_file(output_path)
        return {"ok": False, "error": err or f"FFmpeg exited with code {code}"}

    try:
        stat = os.stat(output_path)
    except OSError:
        return {"ok": False, "error": "FFmpeg no produjo imagen"}
    if stat.st_size < 64:
        _remove_preview_file(output_path)
        return {"ok": False, "error": "FFmpeg no produjo imagen"}
    if stat.st_size > PREVIEW_MAX_IMAGE_BYTES:
        _remove_preview_file(output_path)
        return {"ok": False, "error": "El frame de preview supera el límite de tamaño"}

    try:
        with open(output_path, "rb") as handle:
            header = handle.read(24)
    except OSError:
        _remove_preview_file(output_path)
        return {"ok": False, "error": "FFmpeg no produjo un PNG válido"}
    if len(header) < 24 or not header.startswith(b"\x89PNG\r\n\x1a\n") or header[12:16] != b"IHDR":
        _remove_preview_file(output_path)
        return {"ok": False, "error": "FFmpeg no produjo un PNG válido"}
    output_w = int.from_bytes(header[16:20], "big")
    output_h = int.from_bytes(header[20:24], "big")
    if not (0 < output_w <= PREVIEW_MAX_DIMENSION and 0 < output_h <= PREVIEW_MAX_DIMENSION):
        _remove_preview_file(output_path)
        return {"ok": False, "error": "El frame de preview tiene dimensiones inválidas"}

    return {
        "ok": True,
        "path": output_path,
        "stat": {
            "size": stat.st_size,
            "mtimeMs": stat.st_mtime * 1000.0,
            "ctimeMs": stat.st_ctime * 1000.0,
        },
        "width": output_w,
        "height": output_h,
        "timestamp": timestamp,
    }


def _run_preview_with_end_fallback(make_command, info, input_path, timestamp, output_path, *,
                                   probe_fn=None):
    probe = probe_fn or media_probe.ffprobe
    result = _run_preview_image_cmd(make_command(timestamp), timestamp, output_path)
    if result.get("error") != "FFmpeg no produjo imagen" or timestamp <= 0:
        return result

    probed = probe(input_path)
    frame_rate = float(probed.get("frame_rate") or info.get("frame_rate") or 0)
    duration = float(probed.get("video_end") or info.get("duration") or probed.get("duration") or 0)
    if frame_rate <= 0 or duration <= 0:
        return result

    retry_from = min(duration, timestamp + 1 / frame_rate)
    attempted = {round(timestamp, 6)}

    for frames_back in (1, 2, 4, 8):
        sample_timestamp = max(0.0, retry_from - frames_back / frame_rate)
        rounded = round(sample_timestamp, 6)
        if rounded in attempted:
            continue
        attempted.add(rounded)
        result = _run_preview_image_cmd(
            make_command(sample_timestamp), timestamp, output_path
        )
        if result.get("error") != "FFmpeg no produjo imagen" or sample_timestamp == 0:
            return result

    return result


def _stamp_scratch_owner(directory):
    """Mark scratch ownership with the parent pid so an instance's temp sweep
    skips the live preview scratch of another instance."""
    try:
        pid = int(os.environ.get("BERU_PARENT_PID") or os.getpid())
    except ValueError:
        pid = os.getpid()
    try:
        with open(os.path.join(directory, "owner.json"), "w", encoding="utf-8") as handle:
            json.dump({"pid": pid}, handle)
    except OSError:
        pass


def render_frame(payload, *, source_only, ffmpeg_path=None, probe_fn=None,
                 info_fn=None, filter_fn=None):
    try:
        with tempfile.TemporaryDirectory(prefix="beru-preview-") as directory:
            _stamp_scratch_owner(directory)
            return _render_frame(
                payload, source_only=source_only, ffmpeg_path=ffmpeg_path,
                probe_fn=probe_fn, info_fn=info_fn, filter_fn=filter_fn,
                temporal_directory=directory,
            )
    except Exception as exc:
        return {"ok": False, "error": str(exc)}


def _render_frame(payload, *, source_only, ffmpeg_path=None, probe_fn=None,
                  info_fn=None, filter_fn=None, temporal_directory=None):
    """Render one frame: filtered preview or raw source decode.

    Returns a dict: {ok, path?, stat?, error?, width?, height?, timestamp?}
    """
    ffmpeg_path = ffmpeg_path or media_probe.FFMPEG
    probe_fn = probe_fn or media_probe.ffprobe
    info_fn = info_fn or media_probe.job_video_info
    filter_fn = filter_fn or build_filter_complex
    try:
        payload = _validated_job_media(payload, require_output=False)
    except ValueError as exc:
        return {"ok": False, "error": str(exc)}

    input_path = payload.get("input_path")
    if not input_path or not os.path.exists(input_path):
        return {"ok": False, "error": f"Input not found: {input_path}"}

    try:
        timestamp = max(0.0, float(payload.get("timestamp", 0)))
    except (TypeError, ValueError):
        timestamp = 0.0

    info = info_fn(payload, input_path)
    vw = int(payload.get("source_width") or payload.get("width") or info.get("width") or 0)
    vh = int(payload.get("source_height") or payload.get("height") or info.get("height") or 0)
    if vw <= 0 or vh <= 0:
        return {"ok": False, "error": "No se pudo leer la resolución del video"}
    output_path = payload.get("frame_output_path")
    if not isinstance(output_path, str) or not output_path.strip():
        return {"ok": False, "error": "Falta la ruta de salida del frame"}

    if source_only:
        def make_source_command(sample_timestamp):
            return [
                ffmpeg_path, "-nostdin", "-xerror", "-hide_banner", "-loglevel", "error", "-y",
                "-ss", f"{sample_timestamp:.3f}",
                "-i", input_path,
                "-map", "0:v:0",
                "-vf", _preview_scale_filter(),
                "-frames:v", "1", "-pix_fmt", "rgb48be", "-compression_level", "3",
                "-vcodec", "png", output_path,
            ]

        return _run_preview_with_end_fallback(
            make_source_command, info, input_path, timestamp, output_path,
            probe_fn=probe_fn,
        )

    raw_operations = payload.get("operations") or []
    operations = [_normalize_operation(op) for op in raw_operations]
    watermark = payload.get("watermark")

    frame_rate = float(info.get("frame_rate") or 0)
    if frame_rate <= 0 and _preview_temporal_radius(operations):
        frame_rate = float(probe_fn(input_path).get("frame_rate") or 0)
    # The Electron worker allows 60s in total. Leave time for the final PNG.
    has_ai = any(op.get("mode") == "delogo" and op.get("delogo_method") == "ai"
                 for op in operations)
    preparation_deadline = time.monotonic() + (40 if has_ai else 25)

    def make_command(sample_timestamp):
        seek = _preview_seek_seconds(sample_timestamp, operations, frame_rate)
        radius = _preview_temporal_radius(operations)
        if radius and frame_rate > 0:
            seek = math.floor(seek * frame_rate + 1e-6) / frame_rate
        target_rel = sample_timestamp - seek
        if radius and frame_rate > 0:
            # A frame at 4/12 s can be stamped 0.333 s in a millisecond time base.
            # Match the rounded input seek and tolerate half a tick at frame boundaries.
            frame = sample_timestamp * frame_rate
            if abs(frame - round(frame)) < 1e-5:
                target_rel = max(0.0, sample_timestamp - round(seek, 3) - 0.0005)
        graph_ops = [shift_clock_epoch(_shift_op_time_bounds(op, seek), seek) for op in operations]
        temporal_kwargs = {}
        if radius:
            temporal_kwargs["temporal_resolver"] = TemporalPatchResolver(
                input_path, temporal_directory, ffmpeg_path, frame_rate,
                source_format=info.get("pix_fmt"), seek=seek,
                # Chained temporal effects need the reconstructed neighbors too.
                preview_time=round(target_rel, 6) if radius == 1 else None,
                frame_limit=math.ceil(target_rel * (frame_rate or 25)) + radius + 3,
                timeout=max(0.1, preparation_deadline - time.monotonic()),
            )
        transform = normalize_transform(payload)
        transform_kwargs = {} if is_identity_transform(transform) else {"transform": transform}
        filter_complex, output_label, image_paths = filter_fn(
            graph_ops, vw, vh, watermark=watermark,
            source_pix_fmt=info.get("pix_fmt"), **temporal_kwargs, **transform_kwargs,
        )

        cmd = [
            ffmpeg_path, "-nostdin", "-xerror", "-hide_banner", "-loglevel", "error", "-y",
            "-ss", f"{seek:.3f}",
            "-i", input_path,
        ]
        for img_path in image_paths:
            cmd += extra_media_input_args(img_path)
        preview_scale = _preview_scale_filter()
        pick_target = f"select='gte(t\\,{target_rel:.6f})'"
        if filter_complex:
            cmd += [
                "-filter_complex",
                f"{filter_complex};{output_label}{pick_target},{preview_scale}[preview]",
                "-map", "[preview]",
            ]
        else:
            cmd += ["-map", "0:v:0", "-vf", f"{pick_target},{preview_scale}"]
        cmd += ["-frames:v", "1", "-pix_fmt", "rgb48be", "-compression_level", "3",
                "-vcodec", "png", output_path]
        return cmd

    return _run_preview_with_end_fallback(
        make_command, info, input_path, timestamp, output_path, probe_fn=probe_fn,
    )

"""Offline MI-GAN reconstruction of cropped RGB48 patches."""
import hashlib
import os
from pathlib import Path
import sys
import threading

import cv2
import numpy as np

_MODEL = Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parents[1])) / "resources/models/migan.onnx"
_DIGEST = "593eba0b7e04730f1b61c0a3cbca68d97d8d6a7ff5c6a44a7b9d7fcd880fc5ae"
_inference = threading.Lock()
_session = None
cv2.setNumThreads(1)


def _load_model():
    import onnxruntime as ort

    digest = hashlib.sha256()
    with _MODEL.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    if digest.hexdigest() != _DIGEST:
        raise ValueError("El modelo MI-GAN no coincide con la versión incluida en Beru")
    options = ort.SessionOptions()
    options.intra_op_num_threads = min(4, os.cpu_count() or 1)
    options.add_session_config_entry("session.intra_op.allow_spinning", "0")
    options.enable_cpu_mem_arena = False
    options.enable_mem_pattern = False
    return ort.InferenceSession(str(_MODEL), options, providers=["CPUExecutionProvider"])


def _generate(image, mask, stopped):
    global _session
    while not _inference.acquire(timeout=0.1):
        if stopped():
            return None
    try:
        if stopped():
            return None
        if _session is None:
            _session = _load_model()
        # The published graph pads smaller inputs internally. Resize explicitly
        # to keep artificial padding out of the generator's field of view.
        height, width = mask.shape
        rgb = cv2.resize(image, (512, 512), interpolation=cv2.INTER_LINEAR)
        hidden = cv2.resize(mask, (512, 512), interpolation=cv2.INTER_LINEAR) > 0
        inputs = {
            "image": np.ascontiguousarray(rgb.transpose(2, 0, 1)[None]),
            "mask": np.where(hidden, np.uint8(0), np.uint8(255))[None, None],
        }
        output = _session.run(["result"], inputs)[0][0].transpose(1, 2, 0)
        return cv2.resize(output, (width, height), interpolation=cv2.INTER_AREA)
    finally:
        _inference.release()


def _track(current, neighbor, mask):
    """Pyramidal Lucas-Kanade with round-trip validation and robust affine fitting."""
    if np.array_equal(current, neighbor) or min(mask.shape) < 32:
        return None
    gray = cv2.cvtColor(current, cv2.COLOR_RGB2GRAY)
    other = cv2.cvtColor(neighbor, cv2.COLOR_RGB2GRAY)
    visible = cv2.bitwise_not(cv2.dilate(mask, np.ones((17, 17), np.uint8)))
    points = cv2.goodFeaturesToTrack(gray, 240, 0.015, 5, mask=visible)
    if points is None or len(points) < 8:
        return None
    options = dict(winSize=(15, 15), maxLevel=3)
    moved, ok, error = cv2.calcOpticalFlowPyrLK(gray, other, points, None, **options)
    back, valid, _ = cv2.calcOpticalFlowPyrLK(other, gray, moved, None, **options)
    keep = (ok & valid).ravel().astype(bool) & (error.ravel() < 14)
    keep &= np.linalg.norm((back - points).reshape(-1, 2), axis=1) < 0.7
    a, b = points[keep, 0], moved[keep, 0]
    if len(a) < 8:
        return None
    # A change in color can be invisible to luminance tracking.
    ax, ay = a.astype(int).T
    bx, by = np.rint(b).astype(int).T
    height, width = mask.shape
    bx, by = np.clip(bx, 0, width - 1), np.clip(by, 0, height - 1)
    delta = cv2.absdiff(cv2.blur(current, (5, 5))[ay, ax], cv2.blur(neighbor, (5, 5))[by, bx])
    good = (visible[by, bx] != 0) & (delta.max(axis=1) < 24)
    if good.sum() < max(8, len(points) // 5):
        return None
    warp, inliers = cv2.estimateAffinePartial2D(
        a[good], b[good], method=cv2.RANSAC, ransacReprojThreshold=0.8
    )
    if warp is None or inliers.mean() < 0.65 or not np.isfinite(warp).all():
        return None
    if not 0.85 < np.linalg.det(warp[:, :2]) < 1.18:
        return None
    return warp


def _borrow(target, neighbor, mask, area, patch, missing):
    original, rgb = neighbor
    warp = _track(target, rgb, mask)
    if warp is None:
        return
    # Sample at native precision. A fractional source needs four unmasked pixels.
    rows, cols = area
    yy, xx = np.ogrid[rows, cols]
    xx, yy = xx.astype(np.float32), yy.astype(np.float32)
    sx, sy = [a * xx + b * yy + c for a, b, c in warp.astype(np.float32)]
    # Even a 1/1024 contribution from a masked pixel invalidates the sample.
    clear = cv2.remap(mask.astype(np.float32), sx, sy, cv2.INTER_LINEAR, borderValue=255) == 0
    use = missing & clear
    if use.any():
        sample = cv2.remap(original, sx, sy, cv2.INTER_LINEAR)
        patch[use] = sample[use]
        missing[use] = False


def _neighbors(frames, area):
    previous = current = None
    for original in frames:
        image = cv2.convertScaleAbs(original, alpha=1 / 257)
        image[area] = 0
        following = (original, image)
        if current is not None:
            yield current, (previous, following)
        previous, current = current, following
    if current is not None:
        yield current, (previous, None)


def restore_frames(frames, box, guard, stopped=lambda: False, *, should_restore=lambda i: True):
    """Use visible donor pixels before generating any missing parts of the patch."""
    x, y, w, h = box
    area = np.s_[max(0, y - guard):y + h + guard, max(0, x - guard):x + w + guard]
    last_input = last_patch = last_missing = mask = None
    for i, ((original, image), neighbors) in enumerate(_neighbors(frames, area)):
        if stopped():
            return
        if not should_restore(i):
            yield original
            continue
        if mask is None:
            mask = np.zeros(image.shape[:2], np.uint8)
            mask[area] = 255
            area = tuple(slice(*axis.indices(size)[:2]) for axis, size in zip(area, mask.shape))
        repaired = original.copy()
        missing = np.ones(mask[area].shape, bool)
        for neighbor in neighbors:
            if neighbor is not None and missing.any():
                _borrow(image, neighbor, mask, area, repaired[area], missing)
        if missing.any():
            # Keep the tracking images immutable. Give MI-GAN the pixels recovered
            # by flow, so lines and colors can continue through the remaining gap.
            model_image = image
            if not missing.all():
                model_image = image.copy()
                known = ~missing
                model_image[area][known] = cv2.convertScaleAbs(repaired[area], alpha=1 / 257)[known]
            if (last_input is None or not np.array_equal(missing, last_missing)
                    or not np.array_equal(model_image, last_input)):
                mask[area] = missing * np.uint8(255)
                result = _generate(model_image, mask, stopped)
                mask[area] = 255
                if result is None or stopped():
                    return
                last_input, last_missing = model_image, missing
                last_patch = result[area].astype(np.uint16) * 257
                del result
            repaired[area][missing] = last_patch[missing]
        yield repaired

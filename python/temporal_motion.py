from collections import deque
import math
import numpy as np

from inpaint_workspace import FRAME_WINDOW_BUDGET_BYTES


def _gray(frame):
    values = frame.astype(np.float32)
    scale = 257.0 if frame.dtype == np.uint16 else 1.0
    gray = (
        values[..., 0] * 0.299 + values[..., 1] * 0.587 + values[..., 2] * 0.114
    ) / scale
    padded = np.pad(gray, ((2, 2), (2, 2)), mode="edge")
    height, width = gray.shape
    coarse = (
        sum(
            padded[dy : dy + height, dx : dx + width]
            for dy in range(5)
            for dx in range(5)
        )
        / 25
    )
    return gray, coarse


def _refine_shift(current, donor, box, xx, yy, dx, dy, residual):
    """Compare quarter-pixel translations on the same clean neighborhood."""
    x, y, w, h = box
    height, width = donor.shape
    sx, sy = xx + dx, yy + dy
    valid = (
        (sx >= 1) & (sx < width - 1) & (sy >= 1) & (sy < height - 1)
        & ((sx < x - 3) | (sx >= x + w + 3) | (sy < y - 3) | (sy >= y + h + 3))
    )
    if valid.sum() < max(32, len(xx) // 2):
        return dx, dy, residual
    sx, sy = sx[valid], sy[valid]
    target = current[yy[valid], xx[valid]]
    # Separable linear interpolation over a 3x3 neighborhood, scored in one pass.
    taps = np.arange(-1, 2)
    offsets = np.arange(-2, 3, dtype=np.float32) / 4
    weights = np.maximum(0, 1 - np.abs(offsets[:, None] - taps)).astype(np.float32)
    neighbors = donor[sy[:, None, None] + taps[:, None], sx[:, None, None] + taps]
    predictions = weights @ neighbors @ weights.T
    errors = np.minimum(np.abs(target[:, None, None] - predictions), 60).mean(axis=0)
    iy, ix = np.unravel_index(np.argmin(errors), errors.shape)
    if errors[iy, ix] < 0.85 * min(errors[2, 2], residual):
        return dx + float(offsets[ix]), dy + float(offsets[iy]), float(errors[iy, ix])
    return dx, dy, residual


def _motion(current, donor, box, search=24):
    current, low_current = current
    donor, low_donor = donor
    height, width = current.shape
    x, y, w, h = box
    step = max(1, int(np.sqrt(width * height / 900)))
    yy, xx = np.mgrid[2 : height - 2 : step, 2 : width - 2 : step]
    outside = (xx < x - 2) | (xx >= x + w + 2) | (yy < y - 2) | (yy >= y + h + 2)
    xx = xx[outside]
    yy = yy[outside]
    if len(xx) < 32:
        return None

    def best(offsets, coarse=False):
        """Lowest mean clipped difference, ties to the smaller shift (scored at once)."""
        offsets = np.asarray(offsets)
        sx = xx + offsets[:, :1]
        sy = yy + offsets[:, 1:]
        valid = (
            (sx >= 0)
            & (sx < width)
            & (sy >= 0)
            & (sy < height)
            & ((sx < x - 2) | (sx >= x + w + 2) | (sy < y - 2) | (sy >= y + h + 2))
        )
        first, second = (low_current, low_donor) if coarse else (current, donor)
        difference = np.minimum(
            np.abs(
                first[yy, xx]
                - second[np.clip(sy, 0, height - 1), np.clip(sx, 0, width - 1)]
            ),
            60,
        )
        counts = valid.sum(axis=1)
        scores = np.where(valid, difference, 0).sum(axis=1) / np.maximum(counts, 1)
        scores[counts < max(32, len(xx) // 2)] = np.inf
        index = np.lexsort((np.abs(offsets).sum(axis=1), scores))[0]
        return float(scores[index]), int(offsets[index, 0]), int(offsets[index, 1])

    stationary = best([(0, 0)])[0]
    if stationary <= 0.25:
        return 0, 0, stationary
    _, cx, cy = best(
        [
            (dx, dy)
            for dy in range(-search, search + 1, 4)
            for dx in range(-search, search + 1, 4)
        ],
        coarse=True,
    )
    residual, dx, dy = best(
        [
            (dx, dy)
            for dy in range(max(-search, cy - 3), min(search, cy + 3) + 1)
            for dx in range(max(-search, cx - 3), min(search, cx + 3) + 1)
        ]
    )
    if (dx or dy) and 0.5 < residual <= 20:
        dx, dy, residual = _refine_shift(current, donor, box, xx, yy, dx, dy, residual)
    if residual > 8:
        return None
    return dx, dy, residual


def _sample_motion(frame, xx, yy, dx, dy, box, guard, sample):
    height, width = frame.shape[:2]
    x, y, w, h = box
    ix, iy = math.floor(dx), math.floor(dy)
    fx, fy = dx - ix, dy - iy
    sx, sy = xx + ix, yy + iy
    # Every tap of the bilinear sample must clear the logo and its guard.
    right, bottom_tap = sx + int(fx > 0), sy + int(fy > 0)
    valid = (
        (sx >= 0)
        & (right < width)
        & (sy >= 0)
        & (bottom_tap < height)
        & (
            (right < x - guard)
            | (sx >= x + w + guard)
            | (bottom_tap < y - guard)
            | (sy >= y + h + guard)
        )
    )
    sx = np.clip(sx, 0, width - 1)
    sy = np.clip(sy, 0, height - 1)
    sample[:] = frame[sy, sx]
    if fx:
        right = np.clip(right, 0, width - 1)
        sample += fx * (frame[sy, right] - sample)
    if fy:
        bottom_tap = np.clip(bottom_tap, 0, height - 1)
        below = frame[bottom_tap, sx].astype(np.float32)
        if fx:
            below += fx * (frame[bottom_tap, right] - below)
        sample += fy * (below - sample)
    return valid


def _compensate(target, neighbors, box, guard):
    original, filled, gray, scene, protected = target
    if protected:
        return filled
    height, width = gray[0].shape
    x, y, w, h = box
    motions = []
    # Check colors close to the repair. A global luminance match alone can
    # import a different object or scene with similar brightness.
    step = max(1, (w + h) // 64)
    ry, rx = np.mgrid[
        max(0, y - 10):min(height, y + h + 10):step,
        max(0, x - 10):min(width, x + w + 10):step,
    ]
    outside = (rx < x - 2) | (rx >= x + w + 2) | (ry < y - 2) | (ry >= y + h + 2)
    rx, ry = rx[outside], ry[outside]
    context = original[ry, rx].astype(np.float32)
    aligned = np.empty_like(context)
    scale = 257 if original.dtype == np.uint16 else 1
    for donor in neighbors:
        if donor is target or donor[3] != scene:
            continue
        motion = _motion(gray, donor[2], box)
        if motion is not None and (motion[0] or motion[1]):
            valid = _sample_motion(donor[0], rx, ry, *motion[:2], box, max(guard, 2), aligned)
            if valid.sum() < 8:
                continue
            error = np.abs(context[valid] - aligned[valid]).mean(axis=0)
            if error.max() <= 16 * scale:
                motions.append((donor[0], motion))
    if not motions:
        return filled
    motions.sort(key=lambda item: item[1][2])
    result = filled.copy()
    for top in range(y, y + h, 64):
        bottom = min(y + h, top + 64)
        yy, xx = np.mgrid[top:bottom, x : x + w]
        stack = np.empty((len(motions), *xx.shape, 3), dtype=np.float32)
        trusted = np.zeros(xx.shape, dtype=bool)
        for sample, (frame, (dx, dy, residual)) in zip(stack, motions):
            valid = _sample_motion(frame, xx, yy, dx, dy, box, guard, sample)
            if residual <= 1:
                trusted |= valid
            else:
                # Use approximate matches only where no precise donor can see the pixel.
                valid &= ~trusted
            sample[~valid] = np.nan
        count = np.sum(~np.isnan(stack[..., 0]), axis=0)
        missing = count == 0
        stack[0, missing] = filled[top:bottom, x : x + w][missing]
        median = np.nanmedian(stack, axis=0)
        valid = (count >= 2) | trusted
        tile = result[top:bottom, x : x + w]
        tile[valid] = np.rint(median[valid]).astype(original.dtype)
    return result


def compensated_frames(frames, box, radius, *, guard=2):
    """Yield centered windows, never importing samples from another detected scene.

    Frames contain (original, spatial fallback) RGB arrays at native precision,
    optionally followed by a flag protecting a verified spatial reconstruction.
    Protected frames can omit the original since they never donate pixels.
    A 64 MiB window budget reduces radius for large patches instead of resizing them.
    """
    window = deque()
    scene = 0
    previous = None
    produced = -1
    last = -1
    effective = None
    for index, frame in enumerate(frames):
        original, filled = frame[:2]
        protected = len(frame) > 2 and frame[2]
        if effective is None:
            frame_bytes = (
                filled.nbytes * 2 + filled.shape[0] * filled.shape[1] * 8
            )
            effective = max(
                1,
                min(
                    int(radius),
                    15,
                    (FRAME_WINDOW_BUDGET_BYTES // max(1, frame_bytes) - 1) // 2
                ),
            )
        if protected:
            # A verified spatial frame neither borrows nor lends, so it skips motion work.
            original = None
            gray = None
            scene += 1
        else:
            gray = _gray(original)
            if previous is None or _motion(previous, gray, box) is None:
                scene += 1
        previous = gray
        window.append((index, (original, filled, gray, scene, protected)))
        last = index
        if index >= effective:
            target_index = index - effective
            target = next(frame for number, frame in window if number == target_index)
            yield _compensate(target, [frame for _, frame in window], box, guard)
            produced = target_index
            while window and window[0][0] <= target_index - effective:
                window.popleft()
    if effective is None:
        return
    for target_index in range(produced + 1, last + 1):
        target = next(frame for number, frame in window if number == target_index)
        neighbors = [
            frame for number, frame in window if abs(number - target_index) <= effective
        ]
        yield _compensate(target, neighbors, box, guard)
        while window and window[0][0] <= target_index - effective:
            window.popleft()

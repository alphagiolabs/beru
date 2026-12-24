"""Interface tests for the Inpaint working set module (pure plan + in-memory render)."""

import tempfile
from pathlib import Path

import numpy as np

from inpaint_workspace import (
    PatchPlan,
    RenderPlan,
    peak_patch_memory_mb,
    plan_patch,
    render_patch,
)

FPS = 10
WIDTH, HEIGHT = 96, 64
OP = {
    "mode": "delogo",
    "delogo_method": "temporal",
    "temporal_radius": 2,
    "edge_feather": 0,
    "region": {"x": 24, "y": 16, "w": 16, "h": 16},
}


def _atlas_frames(plan, count):
    _, _, width, height = plan.context
    frames = []
    for index in range(count):
        original = np.full((height, width, 3), 120, np.uint16)
        original[: min(4, height), : min(4, width)] = 200
        fallback = original[::-1].copy()
        atlas = np.concatenate([original, fallback], axis=1)
        frames.append((atlas.tobytes(), index / FPS))
    return frames


class FakeDecoder:
    def __init__(self, frames):
        self.frames = list(frames)
        self.killed = False
        self.closed = False

    def next_frame(self, size):
        if not self.frames or self.killed:
            return None
        data, timestamp = self.frames.pop(0)
        assert len(data) == size
        return data, timestamp

    def wait(self, timeout=30):
        return 0

    def kill(self):
        self.killed = True

    def close_streams(self):
        self.closed = True

    def error_text(self):
        return ""


class FakeSink:
    def __init__(self):
        self.writes = []
        self.closed = False
        self.killed = False

    def write(self, data):
        self.writes.append(bytes(data))

    def close(self):
        self.closed = True

    def wait(self, timeout=30):
        return 0

    def kill(self):
        self.killed = True

    def close_streams(self):
        pass

    def error_text(self):
        return ""


def test_plan_patch_is_pure_and_reports_window_and_skip_reason():
    with tempfile.TemporaryDirectory() as directory:
        plan = plan_patch(0, OP, WIDTH, HEIGHT, fps=FPS, source_format="yuv444p",
                          directory=directory, total_frames=100)
        assert isinstance(plan, PatchPlan) and not plan.skipped
        assert plan.window == (0.0, None, None)
        assert plan.patch_total == 100
        assert plan.patch.path.endswith("temporal-0.mkv")
        xywh = plan.context
        assert xywh[2] * xywh[3] <= 1280 * 720
        # The directory is never created or touched by planning.
        assert not list(Path(directory).iterdir())
        bounded = {**OP, "start_time": 1.0, "end_time": 2.0}
        plan = plan_patch(0, bounded, WIDTH, HEIGHT, fps=FPS, source_format="yuv444p",
                          directory=directory, total_frames=100)
        assert plan.window[0] == 0.8 and plan.window[1] == 2.3
        assert plan.patch_total == 15
        too_large = plan_patch(
            0, {**OP, "region": {"x": 100, "y": 100, "w": 1400, "h": 900}},
            1920, 1080, fps=FPS, directory=directory,
        )
        assert too_large.skipped and too_large.defer_reason == "patch_skipped_too_large"
        try:
            plan_patch(0, {**OP, "delogo_method": "ai"}, WIDTH, HEIGHT, fps=0,
                       directory=directory)
        except ValueError as error:
            assert "IA local" in str(error)
        else:
            raise AssertionError("AI patch accepted an invalid fps")


def test_peak_memory_is_planned_from_the_same_policy():
    ai = {"mode": "delogo", "delogo_method": "ai",
          "region": {"x": 12, "y": 28, "w": 160, "h": 80}}
    assert peak_patch_memory_mb([], 1280, 720) == 0
    one_ai = peak_patch_memory_mb([ai], 1280, 720)
    assert one_ai >= 384
    assert one_ai == peak_patch_memory_mb([ai, ai], 1280, 720)
    inpaint = {"mode": "delogo", "delogo_method": "inpaint",
               "region": {"x": 80, "y": 60, "w": 24, "h": 16}}
    blur = {"mode": "blur", "region": {"x": 0, "y": 0, "w": 10, "h": 10}}
    assert peak_patch_memory_mb([inpaint], 1920, 1080) > 0
    assert peak_patch_memory_mb([inpaint, blur], 1920, 1080) == peak_patch_memory_mb(
        [inpaint], 1920, 1080
    )


def test_render_patch_crosses_injected_decode_and_encode_seams():
    with tempfile.TemporaryDirectory() as directory:
        plan = plan_patch(0, OP, WIDTH, HEIGHT, fps=FPS, source_format="yuv444p",
                          directory=directory)
        assert plan is not None and not plan.skipped
        frames = _atlas_frames(plan, 6)
        decoder = FakeDecoder(frames)
        sinks = []

        def encode(item, render_plan):
            sink = FakeSink()
            sinks.append(sink)
            return sink

        progress = []
        render_plan = RenderPlan(
            patches=(plan,),
            decoder_command=("unused",),
            ffmpeg="unused",
            fps=FPS,
            timeout=30,
            source_format="yuv444p",
            directory=directory,
            on_progress=progress.append,
        )
        result = render_patch(render_plan, decode=lambda _plan: decoder, encode=encode)
        assert result.defer_reason is None, result
        start, steps = result.timing
        assert start == 0.0 and steps == ()
        assert len(sinks) == 1 and sinks[0].closed
        # Every source frame yields one compensated patch frame, including the tail.
        assert len(sinks[0].writes) == 6
        assert all(len(chunk) == plan.patch.width * plan.patch.height * 6
                   for chunk in sinks[0].writes)
        assert progress[0] == 0 and progress[-1] == 6
        assert decoder.killed and decoder.closed


def test_render_patch_defers_variable_timing():
    with tempfile.TemporaryDirectory() as directory:
        plan = plan_patch(0, OP, WIDTH, HEIGHT, fps=FPS, source_format="yuv444p",
                          directory=directory)
        frames = _atlas_frames(plan, 3)
        first = frames[0][0]
        # Duplicate timestamps trip the variable-rate detector.
        frames[1] = (frames[1][0], 0.0)
        frames[2] = (frames[2][0], 0.0)
        render_plan = RenderPlan(
            patches=(plan,), decoder_command=("unused",), ffmpeg="unused", fps=FPS,
            timeout=30, source_format="yuv444p", directory=directory,
        )
        result = render_patch(
            render_plan,
            decode=lambda _plan: FakeDecoder([(first, 0.0), frames[1], frames[2]]),
            encode=lambda _item, _plan: FakeSink(),
        )
        assert result.timing is None
        assert result.defer_reason == "patch_skipped_timing"


if __name__ == "__main__":
    test_plan_patch_is_pure_and_reports_window_and_skip_reason()
    test_peak_memory_is_planned_from_the_same_policy()
    test_render_patch_crosses_injected_decode_and_encode_seams()
    test_render_patch_defers_variable_timing()
    print("Inpaint working set interface tests passed")

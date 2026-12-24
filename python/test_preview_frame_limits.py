#!/usr/bin/env python3
import io
import base64
import ctypes
import sys
import tempfile
from contextlib import redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import processor
import capacity
import filters
import fonts
import os
PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")


class FakeProcess:
    def __init__(self, image):
        self.stdout = io.BytesIO(b"")
        self.stderr = io.BytesIO(b"")
        self.returncode = 0
        self.killed = False

    def wait(self, timeout=None):
        return self.returncode

    def kill(self):
        self.killed = True
        self.returncode = -9


def fake_popen(image):
    def launch(cmd, *args, **kwargs):
        output = cmd[-1]
        if isinstance(output, (str, os.PathLike)):
            Path(output).write_bytes(image)
        return FakeProcess(image)

    return launch


def test_preview_downscales_after_full_resolution_filters():
    with tempfile.TemporaryDirectory() as tmp:
        video = Path(tmp) / "source.mp4"
        video.write_bytes(b"fake")
        frame_path = Path(tmp) / "frame.png"
        payload = {"input_path": str(video), "source_width": 8000, "source_height": 4000,
                   "video_duration": 1, "operations": [],
                   "frame_output_path": str(frame_path)}
        with patch.object(processor.subprocess, "Popen", side_effect=fake_popen(PNG)) as popen:
            result = processor.render_preview_frame(payload)
        assert result["ok"] is True, result
        assert result["path"] == str(frame_path)
        assert frame_path.is_file()
        assert result["width"] <= 1280 and result["height"] <= 1280
        cmd = popen.call_args.args[0]
        assert any("scale=" in arg and "1280" in arg for arg in cmd)


def test_preview_rejects_excessive_image_file():
    with tempfile.TemporaryDirectory() as tmp:
        video = Path(tmp) / "source.mp4"
        video.write_bytes(b"fake")
        frame_path = Path(tmp) / "frame.png"
        payload = {"input_path": str(video), "source_width": 640, "source_height": 480,
                   "video_duration": 1, "operations": [],
                   "frame_output_path": str(frame_path)}
        with patch.object(
            processor.subprocess, "Popen",
            side_effect=fake_popen(b"x" * (13 * 1024 * 1024)),
        ):
            result = processor.render_preview_frame(payload)
        assert result["ok"] is False
        assert "límite" in result["error"].lower(), result
        assert not frame_path.exists()


def test_preview_scales_after_operation_filter_graph():
    with tempfile.TemporaryDirectory() as tmp:
        video = Path(tmp) / "source.mp4"
        video.write_bytes(b"fake")
        frame_path = Path(tmp) / "frame.png"
        payload = {"input_path": str(video), "source_width": 1920, "source_height": 1080,
                   "video_duration": 1, "operations": [{"mode": "blur"}],
                   "frame_output_path": str(frame_path)}
        with patch.object(filters, "build_filter_complex", return_value=(
            "[0:v]null[tmp0]", "[tmp0]", []
        )), patch.object(
            processor.subprocess, "Popen", side_effect=fake_popen(PNG)
        ) as popen:
            result = processor.render_preview_frame(payload)
        assert result["ok"] is True, result
        assert frame_path.is_file()
        cmd = popen.call_args.args[0]
        assert cmd[cmd.index("-filter_complex") + 1].index("scale=") > len("[0:v]null[tmp0]")
        assert cmd[cmd.index("-map") + 1] == "[preview]"


def test_windows_commit_budget_caps_automatic_workers_but_not_override():
    def global_memory_status(pointer):
        pointer._obj.ullAvailPhys = 8 * 1024 * 1024 * 1024
        pointer._obj.ullAvailPageFile = 96 * 1024 * 1024
        return True

    kernel32 = SimpleNamespace(GlobalMemoryStatusEx=global_memory_status)
    with patch.object(ctypes, "windll", SimpleNamespace(kernel32=kernel32), create=True), \
         patch.dict(os.environ, {"BERU_WORKERS": "0"}):
        assert capacity.get_available_ram_mb() == 96
        assert capacity.resolve_max_workers(None, 5) == 1
        with patch.dict(os.environ, {"BERU_WORKERS": "4"}):
            assert capacity.resolve_max_workers(None, 5) == 4


def test_worker_rejects_oversized_stdin_before_parsing():
    stdin = SimpleNamespace(buffer=io.BytesIO(b"x" * (1024 * 1024 + 1) + b"\n"))
    with patch.object(processor.sys, "stdin", stdin), \
         patch.object(processor, "_init_ffmpeg_globals", return_value=True), \
         patch.object(fonts, "get_system_fonts"), \
         patch.object(processor, "render_preview_frame") as render, \
         redirect_stdout(io.StringIO()) as stdout:
        processor.preview_frame_worker_main()
    assert stdout.getvalue().count("\n") == 1
    render.assert_not_called()


if __name__ == "__main__":
    test_preview_downscales_after_full_resolution_filters()
    test_preview_rejects_excessive_image_file()
    test_preview_scales_after_operation_filter_graph()
    test_windows_commit_budget_caps_automatic_workers_but_not_override()
    test_worker_rejects_oversized_stdin_before_parsing()
    print("ALL PASSED")

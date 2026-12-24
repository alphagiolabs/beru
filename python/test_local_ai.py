"""Exercise the actual CPU model, optical flow and FFmpeg pipeline offline."""
import base64
import tempfile
from pathlib import Path

import numpy as np

from local_ai import restore_frames
from test_spatial_inpaint import OP, FPS, decode, encode, export, processor
from temporal_pipeline import TemporalPatchResolver


def test_large_ai_selection_never_silently_changes_method():
    resolver = TemporalPatchResolver("", "", "", FPS)
    op = {**OP, "delogo_method": "ai", "region": dict(x=0, y=0, w=1440, h=980)}
    try:
        resolver(0, op, 1920, 1080, "", "", [])
    except ValueError as error:
        assert "IA local" in str(error)
    else:
        raise AssertionError("Oversized AI patch silently fell back to spatial repair")


def test_scene_cut_and_preview_lookahead():
    first = np.random.default_rng(15).integers(0, 65536, (112, 192, 3), dtype=np.uint16)
    second = np.full_like(first, 48 * 257)
    second[40:64, 76:94] = 65535
    stream = iter([first, second, second, first])
    result = restore_frames(stream, (76, 40, 18, 24), 0, should_restore=lambda i: i == 1)
    assert np.array_equal(next(result), first)
    frame = next(result)
    assert abs(frame[40:64, 76:94].mean() / 257 - 48) < 8
    assert next(stream) is first  # Only one future frame is buffered.


def test_mask_is_private_and_native_exterior_is_exact():
    yy, xx = np.mgrid[:112, :192]
    truth = np.repeat((36 + xx // 2 + yy)[..., None], 3, axis=2).astype(np.uint16) * 257
    core = np.s_[40:64, 76:94]
    results = []
    for color in (0, 65535):
        marked = truth.copy()
        marked[core] = color
        out, = restore_frames(iter([marked]), (76, 40, 18, 24), 0)
        assert np.array_equal(out[:40], truth[:40])
        assert np.abs(out[core].astype(float) - truth[core]).mean() / 257 < 15
        results.append(out)
    assert np.array_equal(*results)


def test_bidirectional_flow_preserves_visible_texture():
    rng = np.random.default_rng(21)
    texture = rng.integers(0, 65536, (144, 244, 3), dtype=np.uint16)
    clean = [texture[:, n:n + 192] for n in (0, 10, 20)]
    core = np.s_[50:80, 80:96]
    marked = [frame.copy() for frame in clean]
    for frame in marked:
        frame[core] = 65535
    output = list(restore_frames(iter(marked), (80, 50, 16, 30), 0))
    assert len(output) == len(clean)
    error = np.abs(output[1][core].astype(float) - clean[1][core]) / 257
    assert error.mean() < 1, error.mean()


def test_partial_flow_guides_the_hidden_center():
    texture = np.random.default_rng(21).integers(0, 65536, (144, 244, 3), dtype=np.uint16)
    # The bright stripe is entirely under the logo in the middle frame.
    # Moving six pixels exposes its two ends in the adjacent frames.
    texture[36:96, 55:145] = 100 * 257
    texture[53:77, 86:116] = 220 * 257
    frames = [texture[:, n:n + 192].copy() for n in (0, 6, 12)]
    for frame in frames:
        frame[50:80, 80:110] = 65535
    _, center, _ = restore_frames(iter(frames), (80, 50, 30, 30), 0,
                                  should_restore=lambda i: i == 1)
    assert np.all(center[53:77, 80:86] == 220 * 257)
    assert np.abs(center[53:77, 86:104].astype(float) / 257 - 220).mean() < 15


def test_ai_export_matches_preview():
    clean = np.full((7, 112, 192, 3), 120, np.uint8)
    clean[4] = 60
    clean[:, 40:64, 76:94] = 255
    op = {**OP, "delogo_method": "ai"}
    with tempfile.TemporaryDirectory() as tmp:
        folder = Path(tmp)
        src = folder / "marked.mkv"
        encode(src, clean)
        rendered = decode(export(src, folder, "repaired", op=op))
        assert (folder / "temporal-0.mkv").is_file()
        assert len(rendered) == 7 and np.array_equal(rendered[0], rendered[-1])
        assert abs(rendered[4, 40:64, 76:94].mean() - 60) < 8
        preview_path = folder / "preview.png"
        preview = processor.render_preview_frame(
            {"input_path": str(src), "timestamp": 4 / FPS, "operations": [op],
             "frame_output_path": str(preview_path)}
        )
        assert preview["ok"], preview
        assert Path(preview["path"]) == preview_path
        frame = decode(data=preview_path.read_bytes())[0]
        assert np.abs(frame.astype(float) - rendered[4]).mean() < 1
        assert np.abs(frame[40:64, 76:94].astype(float) - rendered[4, 40:64, 76:94]).mean() < 1


if __name__ == "__main__":
    test_large_ai_selection_never_silently_changes_method()
    test_scene_cut_and_preview_lookahead()
    test_partial_flow_guides_the_hidden_center()
    test_ai_export_matches_preview()
    test_bidirectional_flow_preserves_visible_texture()
    test_mask_is_private_and_native_exterior_is_exact()

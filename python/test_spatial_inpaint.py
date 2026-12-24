import base64
import os
import subprocess
import tempfile
from pathlib import Path

import numpy as np

import processor
import media_probe
from filters import build_filter_complex
from temporal_pipeline import TemporalPatchResolver, extra_media_input_args
from spatial_inpaint import reconstruct_texture
from temporal_quality_benchmark import encode

FFMPEG = media_probe.find_ffmpeg()
media_probe.FFMPEG = FFMPEG
media_probe.FFPROBE = media_probe.find_ffprobe(FFMPEG)
WIDTH, HEIGHT, FPS = 192, 112, 12
BOX = {"x": 76, "y": 40, "w": 18, "h": 24}
OP = {"mode": "delogo", "delogo_method": "inpaint", "region": BOX, "edge_feather": 0}


def _preview_image(render, payload):
    fd, path = tempfile.mkstemp(suffix=".png")
    os.close(fd)
    result = render({**payload, "frame_output_path": path})
    assert result["ok"], result
    with open(result["path"], "rb") as handle:
        data = handle.read()
    os.unlink(result["path"])
    return data


def run(args, data=None):
    result = subprocess.run(
        [str(a) for a in [FFMPEG, "-v", "error", *args]],
        input=data,
        capture_output=True,
        timeout=60,
    )
    assert result.returncode == 0, result.stderr.decode(errors="replace")[-2000:]
    return result.stdout


def decode(path=None, data=None, depth="rgb24", dimensions=(WIDTH, HEIGHT)):
    args = ["-i", path] if path else ["-f", "image2pipe", "-i", "pipe:0"]
    raw = run(
        [
            *args,
            "-fps_mode",
            "passthrough",
            "-pix_fmt",
            depth,
            "-f",
            "rawvideo",
            "pipe:1",
        ],
        data,
    )
    return np.frombuffer(raw, np.uint16 if depth == "rgb48le" else np.uint8).reshape(
        -1, dimensions[1], dimensions[0], 3
    )


def export(src, directory, name, *, depth="yuv444p", resolver=True, op=OP, dimensions=(WIDTH, HEIGHT)):
    patch = (
        TemporalPatchResolver(
            str(src), str(directory), FFMPEG, FPS, source_format=depth
        )
        if resolver
        else None
    )
    graph, label, media = build_filter_complex(
        [op], *dimensions, source_pix_fmt=depth, temporal_resolver=patch
    )
    args = ["-y", "-i", src]
    for path in media:
        args += extra_media_input_args(path)
    output = directory / f"{name}.mkv"
    run(
        [
            *args,
            "-filter_complex_threads",
            "1",
            "-filter_complex",
            graph,
            "-map",
            label,
            "-c:v",
            "ffv1",
            "-pix_fmt",
            depth,
            output,
        ]
    )
    return output


def test_texture_at_frame_edges():
    yy, xx = np.mgrid[:HEIGHT, :WIDTH]
    pattern = 45 + ((xx + yy // 2) % 12 < 3) * 95 + (yy % 8 < 2) * 35
    clean = np.repeat(pattern[..., None], 3, axis=2).astype(np.uint16) * 257
    for x, y in ((0, 0), (173, 0), (0, 87), (173, 87), (2, 3), (80, 87)):
        core = np.s_[y:y + 25, x:x + 19]
        for color in (0, 65535):
            marked = clean.copy()
            marked[core] = color
            repaired, _ = reconstruct_texture(marked, (x, y, 19, 25))
            assert repaired is not None, (x, y)
            error = np.abs(repaired[core].astype(float) - clean[core]) / 257
            assert error.max() < 1, (x, y, error.mean(), error.max())


def test_corner_gradient_and_logo_independence():
    yy, xx = np.mgrid[:HEIGHT, :WIDTH]
    base = (32 + xx // 2 + yy).clip(0, 245).astype(np.uint8)
    clean = np.repeat(base[..., None], 3, axis=2)
    core = np.s_[:, :42, :60]
    marked = np.stack([clean] * 4)
    marked[core] = np.array([0, 255, 0, 255], np.uint8)[:, None, None, None]
    with tempfile.TemporaryDirectory() as tmp:
        folder = Path(tmp)
        src = folder / "corner.mkv"
        encode(src, marked)
        for method in ("temporal", "inpaint"):
            op = {**OP, "delogo_method": method, "region": {"x": 0, "y": 0, "w": 60, "h": 42}}
            actual = decode(export(src, folder, method, op=op))
            error = np.abs(actual[core].astype(float) - clean[:42, :60])
            assert error.mean() < 1, (method, error.mean())
            assert np.array_equal(actual[0], actual[1]), "The hidden logo contaminated the repair"
            assert np.array_equal(actual[:, 42:], decode(src)[:, 42:])


def test_compressed_corner_gradient():
    yy, xx = np.mgrid[:HEIGHT, :WIDTH]
    clean = np.stack([np.clip(36 + xx // 2 + yy + i, 0, 250) for i in range(12)])
    clean = np.repeat(clean[..., None], 3, axis=3).astype(np.uint8)
    marked = clean.copy()
    marked[:, 71:, 133:] = 242
    marked[:, 74:-3, 136:-3] = 55
    marked[:, 76:-5:4, 138:-5] = 235
    with tempfile.TemporaryDirectory() as tmp:
        folder = Path(tmp)
        src = folder / "compressed.mkv"
        run(["-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{WIDTH}x{HEIGHT}",
             "-r", FPS, "-i", "pipe:0", "-threads", 2, "-an", "-c:v", "libx264",
             "-crf", 20, "-pix_fmt", "yuv420p", src], marked.tobytes())
        op = {**OP, "delogo_method": "temporal", "edge_feather": 6,
              "region": {"x": 133, "y": 71, "w": 59, "h": 41}}
        actual = decode(export(src, folder, "restored", depth="yuv420p", op=op))
        error = np.abs(actual[:, 71:, 133:].astype(float) - clean[:, 71:, 133:])
        assert error.mean() < 4, error.mean()


def test_large_texture():
    yy, xx = np.mgrid[:480, :640]
    pattern = 45 + ((xx + yy // 2) % 12 < 3) * 95 + (yy % 8 < 2) * 35
    clean = np.repeat(pattern[..., None], 3, axis=2).astype(np.uint16) * 257
    box = (200, 180, 240, 120)
    core = np.s_[180:300, 200:440]
    marked = clean.copy()
    marked[core] = 65535
    repaired, _ = reconstruct_texture(marked, box)
    assert repaired is not None, "Large tiles must reach an unobstructed copy"
    assert np.abs(repaired[core].astype(float) - clean[core]).mean() < 257
    with tempfile.TemporaryDirectory() as tmp:
        folder = Path(tmp)
        src = folder / "large.mkv"
        dims = (640, 480)
        op = {**OP, "region": dict(zip(("x", "y", "w", "h"), box)), "edge_feather": 6}
        reference = (clean // 257).astype(np.uint8)
        frames = np.stack([np.roll(reference, i - 4, axis=1) for i in range(9)])
        frames[:, 180:300, 200:440] = 255
        encode(src, frames)
        output = export(src, folder, "large-export", op=op, dimensions=dims)
        result = decode(output, dimensions=dims)[4]
        assert np.abs(result[core].astype(float) - clean[core] / 257).mean() < 1
        image = _preview_image(
            processor.render_preview_frame,
            {"input_path": str(src), "timestamp": 4 / FPS, "operations": [op]},
        )
        actual = decode(data=image, dimensions=dims)[0]
        assert np.abs(actual[core].astype(float) - result[core]).mean() < 1


def test_large_noise_keeps_fallback():
    noise = np.random.default_rng(53).integers(0, 65536, (480, 640, 3), dtype=np.uint16)
    noise[180:300, 200:440] = 65535
    repaired, _ = reconstruct_texture(noise, (200, 180, 240, 120))
    assert repaired is None, "A distant unrelated texture must not replace the fallback"


def main():
    test_texture_at_frame_edges()
    test_corner_gradient_and_logo_independence()
    test_compressed_corner_gradient()
    test_large_texture()
    test_large_noise_keeps_fallback()
    yy, xx = np.mgrid[:HEIGHT, :WIDTH]
    pattern = (((xx + yy // 2) % 12 < 3) * 95 + (yy % 8 < 2) * 35 + 45).astype(np.uint8)
    cloth = np.stack([pattern, pattern, pattern], axis=-1)
    edge = np.where(
        (yy - xx // 3 > 25)[..., None],
        np.array([35, 65, 120]),
        np.array([175, 200, 210]),
    ).astype(np.uint8)
    truth = np.stack([np.roll(cloth, n, axis=1) for n in range(4)] + [edge] * 3)
    marked = truth.copy()
    marked[:, 40:64, 76:94] = 255
    with tempfile.TemporaryDirectory(prefix="beru-inpaint-test-") as tmp:
        directory = Path(tmp)
        src = directory / "marked.mkv"
        run(
            [
                "-y",
                "-f",
                "rawvideo",
                "-pix_fmt",
                "rgb24",
                "-s",
                f"{WIDTH}x{HEIGHT}",
                "-r",
                FPS,
                "-i",
                "pipe:0",
                "-c:v",
                "ffv1",
                "-pix_fmt",
                "yuv444p",
                src,
            ],
            marked.tobytes(),
        )
        result = decode(export(src, directory, "repaired"))
        assert len(result) == len(truth)
        error = np.abs(result[:, 40:64, 76:94].astype(float) - truth[:, 40:64, 76:94])
        print(f"Complex Inpaint: texture/edge MAE {error.mean():.3f}", flush=True)
        assert error[:4].mean() < 8, "Texture replaced by an interpolated smear"
        assert (
            error[4:].mean() < 8
        ), "Visible slanted edge fails to continue through the logo"
        exterior = np.ones((HEIGHT, WIDTH), bool)
        exterior[40:64, 76:94] = False
        original = decode(src)
        assert np.array_equal(
            result[:, exterior], original[:, exterior]
        ), "Inpaint degraded unrelated pixels"
        for frame in (0, 3, 4, 6):
            pixels = decode(
                data=_preview_image(
                    processor.render_preview_frame,
                    {"input_path": str(src), "timestamp": frame / FPS, "operations": [OP]},
                )
            )[0]
            assert (
                np.abs(pixels.astype(float) - result[frame]).mean() < 1
            ), "Exact preview differs from export"
        rng = np.random.default_rng(83)
        noise = rng.integers(20, 230, (HEIGHT, WIDTH + 90, 3), dtype=np.uint8)
        moving = np.stack([noise[:, n * 5 : n * 5 + WIDTH] for n in range(12)])
        occluded = moving.copy()
        occluded[:, 40:64, 76:94] = 255
        motion_src = directory / "moving.mkv"
        run(
            [
                "-y",
                "-f",
                "rawvideo",
                "-pix_fmt",
                "rgb24",
                "-s",
                f"{WIDTH}x{HEIGHT}",
                "-r",
                FPS,
                "-i",
                "pipe:0",
                "-c:v",
                "ffv1",
                "-pix_fmt",
                "yuv444p",
                motion_src,
            ],
            occluded.tobytes(),
        )
        restored = decode(export(motion_src, directory, "moving-repaired"))
        motion_error = np.abs(
            restored[:, 40:64, 76:94].astype(float) - moving[:, 40:64, 76:94]
        ).mean()
        assert motion_error < 12, (
            "Clean temporal references unused by Inpaint",
            motion_error,
        )
        stationary = directory / "stationary.mkv"
        run(
            [
                "-y",
                "-f",
                "rawvideo",
                "-pix_fmt",
                "rgb24",
                "-s",
                f"{WIDTH}x{HEIGHT}",
                "-r",
                FPS,
                "-i",
                "pipe:0",
                "-c:v",
                "ffv1",
                "-pix_fmt",
                "yuv444p10le",
                stationary,
            ],
            np.stack([occluded[0]] * 3).tobytes(),
        )
        repaired_path = export(
            stationary, directory, "stationary-repaired", depth="yuv444p10le"
        )
        repaired = decode(repaired_path)[:, 40:64, 76:94].astype(float)
        surroundings = occluded[0][exterior].astype(float)
        assert repaired.std() > 0.7 * surroundings.std(), (
            "Without temporal references the grain must continue, not blur",
            repaired.std(),
            surroundings.std(),
        )
        assert abs(repaired.mean() - surroundings.mean()) < 15, "The logo leaked into the repair"
        assert np.array_equal(repaired[0], repaired[-1]), "A still source must give a still repair"
        native_before = np.frombuffer(
            run(
                [
                    "-i",
                    stationary,
                    "-pix_fmt",
                    "yuv444p10le",
                    "-f",
                    "rawvideo",
                    "pipe:1",
                ]
            ),
            np.uint16,
        ).reshape(-1, 3, HEIGHT, WIDTH)
        native_after = np.frombuffer(
            run(
                [
                    "-i",
                    repaired_path,
                    "-pix_fmt",
                    "yuv444p10le",
                    "-f",
                    "rawvideo",
                    "pipe:1",
                ]
            ),
            np.uint16,
        ).reshape(-1, 3, HEIGHT, WIDTH)
        assert np.array_equal(
            native_before[:, :, exterior], native_after[:, :, exterior]
        ), "Inpaint reduced exterior 10-bit precision"
    print("Spatial Inpaint: OK")


if __name__ == "__main__":
    main()

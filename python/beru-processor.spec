from pathlib import Path

block_cipher = None
script_dir = Path(SPECPATH)
project_root = script_dir.parent
profiles_json = project_root / "resources" / "encode-profiles.json"

if not profiles_json.is_file():
    raise SystemExit(f"encode-profiles.json not found: {profiles_json}")

worker_policy_json = project_root / "resources" / "worker-policy.json"
if not worker_policy_json.is_file():
    raise SystemExit(f"worker-policy.json not found: {worker_policy_json}")

datas = [(str(project_root / "resources" / name), "resources") for name in (
    "encode-profiles.json", "composition-limits.json", "processing-limits.json", "worker-policy.json",
)]
datas += [(str(project_root / "resources" / "models" / name), "resources/models")
          for name in ("migan.onnx", "MI-GAN-LICENSE.txt")]

a = Analysis(
    ["processor.py"],
    pathex=[str(script_dir)],
    binaries=[],
    datas=datas,
    hiddenimports=[
        "numpy",
        "audio_settings",
        "external_audio",
        "clip_timing",
        "clip_render",
        "composition",
        "composition_graph",
        "composition_limits",
        "composition_overlays",
        "stabilization",
        "encode_profiles",
        "batch_errors",
        "batch_context",
        "capacity",
        "encoders",
        "encode_args",
        "ffmpeg_runner",
        "filters",
        "fonts",
        "frame_geometry",
        "job_classify",
        "media_paths",
        "media_probe",
        "op_shared",
        "preview",
        "process_lifetime",
        "temporal_motion",
        "temporal_pipeline",
        "inpaint_workspace",
        "spatial_inpaint",
        "local_ai",
        "onnxruntime",
        "cv2",
        "color_validation",
        "datetime_stamp",
        "delogo_chains",
        "text_layout_helpers",
    ],
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=[],
    win_no_prefer_redirects=False,
    win_private_assemblies=False,
    cipher=block_cipher,
    noarchive=False,
)

pyz = PYZ(a.pure, a.zipped_data, cipher=block_cipher)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="beru-processor",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    upx_exclude=[],
    runtime_tmpdir=None,
    console=True,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)

coll = COLLECT(
    exe,
    a.binaries,
    a.zipfiles,
    a.datas,
    strip=False,
    upx=False,
    upx_exclude=[],
    name="beru-processor",
)

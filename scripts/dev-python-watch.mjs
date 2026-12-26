const RUNTIME_PROCESSOR_MODULES = new Set([
  "processor.py",
  "audio_settings.py",
  "external_audio.py",
  "clip_timing.py",
  "clip_render.py",
  "composition.py",
  "composition_graph.py",
  "composition_limits.py",
  "composition_overlays.py",
  "stabilization.py",
  "batch_context.py",
  "batch_errors.py",
  "capacity.py",
  "color_validation.py",
  "datetime_stamp.py",
  "delogo_chains.py",
  "encode_args.py",
  "encode_profiles.py",
  "encoders.py",
  "ffmpeg_runner.py",
  "filters.py",
  "frame_geometry.py",
  "fonts.py",
  "job_classify.py",
  "media_paths.py",
  "media_probe.py",
  "op_shared.py",
  "preview.py",
  "process_lifetime.py",
  "temporal_motion.py",
  "temporal_pipeline.py",
  "inpaint_workspace.py",
  "spatial_inpaint.py",
  "local_ai.py",
  "text_layout_helpers.py",
]);

export function shouldRestartElectronForPythonChange(filename) {
  if (!filename || typeof filename !== "string") return false;
  const base = filename.split(/[/\\]/).pop();
  return RUNTIME_PROCESSOR_MODULES.has(base);
}

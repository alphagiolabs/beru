import useEditorStore from "../../stores/useEditorStore";
import { buildLogoPreviewJob } from "../../utils/delogo-ops";
import { isRegionUsable } from "../../utils/video-utils";
import { clipTimeline } from "../../../shared/clip-timeline.js";
import { createPreviewRequests } from "../../utils/preview-requests.js";
import { beruLocalUrl } from "../../utils/beru-url.js";
import { storeErrorText } from "../../utils/store-errors.js";
import {
  createJobSignatureCache,
  jobInputEntriesEqual,
  previewJobInputSnapshot,
} from "../../utils/job-signature";

const prefersLive = (editor) =>
  editor.sidebarMode === "logo" && editor.editorWorkspace !== "datetime";

function logoDraft(state) {
  if (state.sidebarMode !== "logo" || !isRegionUsable(state.currentRegion)) return null;
  if (!["blur", "delogo", "crop"].includes(state.activeTool)) return null;
  return {
    mode: state.activeTool,
    region: state.currentRegion,
    delogoMethod: state.delogoMethod,
    blurStrength: state.blurStrength,
    edgeFeather: state.edgeFeather,
    temporalRadius: state.temporalRadius,
    mosaicSize: state.mosaicSize,
    mirrorSide: state.mirrorSide,
    delogoFillColor: state.delogoFillColor,
    delogoFillOpacity: state.delogoFillOpacity,
    delogoImagePath: state.delogoImagePath,
    startTime: state.tempStart,
    endTime: state.tempEnd,
  };
}

function withPreviewCycle(job, state, item) {
  if (!job) return job;
  const { repeatCount } = clipTimeline(item);
  return repeatCount > 1
    ? {
        ...job,
        preview_cycle: Math.min(state.previewCycle ?? 0, repeatCount - 1),
      }
    : job;
}

export function createExactPreview({ videoRef, onChange, t }) {
  let state = {
    url: null,
    loading: false,
    error: null,
    artifact: false,
    stale: false,
    compareMode: "live",
  };
  const requests = createPreviewRequests();
  let renderedSignature = null;
  let lastSignature = null;
  let dismissedSignature = null;
  let context = [];
  let editingInputs = [];
  let timer = null;
  let gestureActive = false;
  let pendingGesture = false;
  let enabled = false;
  let disposed = false;
  const jobSignature = createJobSignatureCache();

  function publish(patch) {
    if (disposed || Object.entries(patch).every(([key, value]) => Object.is(state[key], value)))
      return;
    state = { ...state, ...patch };
    onChange(state);
  }

  function clearTimer() {
    clearTimeout(timer);
    timer = null;
    pendingGesture = false;
  }

  function invalidate() {
    requests.invalidate();
    publish({ loading: false });
  }

  function reset() {
    clearTimer();
    invalidate();
    gestureActive = false;
    enabled = false;
    renderedSignature = null;
    lastSignature = null;
    dismissedSignature = null;
    publish({
      url: null,
      error: null,
      artifact: false,
      stale: false,
      compareMode: prefersLive(useEditorStore.getState()) ? "live" : "ffmpeg",
    });
  }

  function signature() {
    const editor = useEditorStore.getState();
    const draft = logoDraft(editor);
    const timestamp = videoRef.current?.currentTime ?? 0;
    return jobSignature(previewJobInputSnapshot(editor, editor.selectedIdx, draft), timestamp, () =>
      withPreviewCycle(
        buildLogoPreviewJob(editor.buildPreviewFrameJob(editor.selectedIdx, timestamp), draft),
        editor,
        editor.queue[editor.selectedIdx],
      ),
    );
  }

  function schedule(delay = 450) {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (gestureActive) {
        pendingGesture = true;
        return;
      }
      if (videoRef.current && !videoRef.current.paused) return;
      void render(true);
    }, delay);
  }

  function synchronize(event) {
    if (disposed) return;
    const editor = useEditorStore.getState();
    const item = editor.queue[editor.selectedIdx];
    const nextContext = [editor.selectedIdx, item?.path, editor.sidebarMode];
    if (!jobInputEntriesEqual(context, nextContext)) {
      context = nextContext;
      reset();
    }
    const nextEditing = [
      editor.activeTool,
      editor.currentRegion,
      item?.operations,
      editor.blurStrength,
      editor.delogoMethod,
    ];
    if (!jobInputEntriesEqual(editingInputs, nextEditing)) {
      editingInputs = nextEditing;
      if (prefersLive(editor)) publish({ compareMode: "live" });
    }
    if (!item?.path) return;
    if (!enabled && editor.sidebarMode !== "logo") return;
    if (
      editor.sidebarMode === "logo" &&
      (event?.type === "play" || (videoRef.current && !videoRef.current.paused))
    ) {
      reset();
      return;
    }
    const next = signature();
    const changed = next !== lastSignature;
    lastSignature = next;
    if (changed) dismissedSignature = null;
    const obsoleteRequest = requests.pending?.signature && requests.pending.signature !== next;
    if (obsoleteRequest) invalidate();
    if (renderedSignature && next === renderedSignature) {
      clearTimer();
      publish({ stale: false });
      return;
    }
    if (renderedSignature) publish({ stale: true });
    if (!changed && !event) return;
    if (
      !next ||
      next === dismissedSignature ||
      requests.pending ||
      (videoRef.current && !videoRef.current.paused)
    )
      return;
    const autoLogo =
      editor.sidebarMode === "logo" &&
      (logoDraft(editor) ||
        item.operations?.some((op) => ["blur", "delogo", "crop"].includes(op.mode)));
    if (enabled || autoLogo) schedule();
  }

  function fail(message) {
    publish({ error: message });
    useEditorStore.getState().showToast?.({ kind: "err", text: message });
  }

  async function render(keepFrame = false) {
    if (disposed) return;
    clearTimer();
    const api = window.api;
    const editor = useEditorStore.getState();
    const idx = editor.selectedIdx;
    const item = editor.queue[idx];
    if (!api?.renderPreviewFrame) {
      fail(t("preview.ffmpegUnavailable"));
      return;
    }
    if (!item?.path) {
      fail(t("preview.selectVideoFirst"));
      return;
    }
    enabled = true;
    const request = requests.begin(
      { signature: null },
      (owner) => owner.signature !== null && signature() !== owner.signature,
    );
    dismissedSignature = null;
    publish({ loading: true, error: null });
    if (!keepFrame) {
      renderedSignature = null;
      publish({ url: null, stale: false, artifact: false });
    }
    try {
      const video = videoRef.current;
      if (video && !video.paused) video.pause();
      clearTimer();
      if (!(item.width > 0 && item.height > 0) && api.getVideoInfo) {
        try {
          await editor.refreshMissingVideoInfo?.(api);
        } catch {}
        if (!request.isCurrent()) return;
      }
      const live = useEditorStore.getState();
      const draft = logoDraft(live);
      const baseJob = live.buildPreviewFrameJob(idx, video?.currentTime ?? 0);
      const job = withPreviewCycle(buildLogoPreviewJob(baseJob, draft), live, live.queue[idx]);
      if (!job) {
        fail(t("logo.jobError"));
        return;
      }
      const sig = JSON.stringify(job);
      request.owner.signature = sig;
      lastSignature = sig;
      const { timestamp: _timestamp, ...exportShape } = baseJob;
      const liveItem = live.queue[idx];
      const timeline = clipTimeline(liveItem);
      const artifactPath =
        !draft &&
        (timeline.sourceToOutput(job.timestamp) != null ||
          (timeline.rate === 1 && timeline.repeatCount === 1)) &&
        liveItem?.exportSignature === JSON.stringify(exportShape) &&
        liveItem.exportedOutputStat
          ? liveItem.exportedOutputPath
          : null;
      let result;
      let artifact = false;
      if (artifactPath && api.renderSourceFrame) {
        const cycle = Math.min(live.previewCycle ?? 0, timeline.repeatCount - 1);
        const lastFrame = Math.max(
          0,
          (cycle + 1) * timeline.cycleDuration - 1 / (Number(job.frame_rate) || 30),
        );
        result = await api.renderSourceFrame({
          input_path: artifactPath,
          timestamp: Math.min(
            lastFrame,
            timeline.sourceToOutput(job.timestamp, cycle) ??
              Math.max(0, job.timestamp - timeline.start),
          ),
          expected_stat: liveItem.exportedOutputStat,
        });
        if (!request.isCurrent()) return;
        artifact = !!result?.ok;
      }
      if (!result?.ok) {
        result = await api.renderPreviewFrame(job);
        if (!request.isCurrent()) return;
        artifact = false;
      }
      if (result?.ok && result.path) {
        renderedSignature = sig;
        publish({
          url: beruLocalUrl(result.path, result.version),
          artifact,
          stale: false,
          compareMode: prefersLive(live) ? state.compareMode : "ffmpeg",
        });
      } else if (!result?.cancelled) fail(storeErrorText(t, result, "logo.renderError"));
    } catch (error) {
      if (request.isCurrent()) fail(error.message || t("logo.renderError"));
    } finally {
      if (request.finish()) publish({ loading: false });
    }
  }

  function dismiss() {
    reset();
    dismissedSignature = signature();
    lastSignature = dismissedSignature;
  }
  function selectComparison(mode) {
    publish({ compareMode: mode });
  }
  function beginGesture() {
    const editor = useEditorStore.getState();
    if (editor.sidebarMode !== "logo" || editor.activeTool === "pan") return;
    gestureActive = true;
    selectComparison("live");
  }
  function finishGesture() {
    if (!gestureActive) return;
    gestureActive = false;
    if (pendingGesture) {
      pendingGesture = false;
      schedule(150);
    }
  }

  const unsubscribe = useEditorStore.subscribe(() => synchronize());
  const video = videoRef.current;
  const mediaEvents = ["timeupdate", "seeked", "pause", "ended", "play"];
  for (const event of mediaEvents) video?.addEventListener(event, synchronize);
  const onRender = () => void render();
  window.addEventListener("beru:preview:renderFrame", onRender);
  window.addEventListener("mouseup", finishGesture);
  window.addEventListener("blur", finishGesture);
  onChange(state);
  synchronize();
  return {
    toggle() {
      if (state.url && !state.loading) dismiss();
      else void render();
    },
    dismiss,
    selectComparison,
    beginGesture,
    dispose() {
      disposed = true;
      clearTimer();
      requests.invalidate();
      unsubscribe();
      for (const event of mediaEvents) video?.removeEventListener(event, synchronize);
      window.removeEventListener("beru:preview:renderFrame", onRender);
      window.removeEventListener("mouseup", finishGesture);
      window.removeEventListener("blur", finishGesture);
    },
  };
}

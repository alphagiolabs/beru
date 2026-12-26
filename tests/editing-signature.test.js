import { describe, expect, it } from "vitest";
import { buildExportJob } from "../src/utils/export-pipeline.js";
import { editingSnapshot, signatureOf } from "../src/utils/editing-signature.js";
import {
  createJobSignatureCache,
  jobInputEntriesEqual,
  previewJobInputSnapshot,
} from "../src/utils/job-signature.js";

const ITEM = {
  path: "C:/videos/clip.mp4",
  filename: "clip.mp4",
  width: 1920,
  height: 1080,
  sourceWidth: 1920,
  sourceHeight: 1080,
  duration: 10,
  operations: [{ mode: "blur", region: { x: 0.1, y: 0.1, w: 0.2, h: 0.2 }, blurStrength: 20 }],
  transform: { rotation: 0 },
  audio: { gain: 1, muted: false },
  timing: { rate: 1, repeatCount: 1 },
  status: "done",
  progress: 100,
  error: null,
  thumbnail: "data:image/jpeg;base64,AAAA",
  exportSignature: "old",
  exportedOutputPath: "C:/out/clip.mp4",
  exportedOutputStat: { size: 4, mtimeMs: 1, ctimeMs: 2 },
};

describe("editingSnapshot", () => {
  it("drops volatile QueueItem fields and keeps editing fields", () => {
    const snapshot = editingSnapshot(ITEM);
    for (const key of [
      "status",
      "progress",
      "error",
      "thumbnail",
      "exportSignature",
      "exportedOutputPath",
      "exportedOutputStat",
    ]) {
      expect(snapshot).not.toHaveProperty(key);
    }
    expect(snapshot.operations).toBe(ITEM.operations);
    expect(snapshot.duration).toBe(10);
    expect(editingSnapshot(ITEM)).toBe(snapshot);
  });

  it("keeps preview inputs equal across progress updates", () => {
    const state = {
      queue: [ITEM],
      outputPathsForAll: () => ["C:/out/clip.mp4"],
      encodeProfile: "balanced",
      watermark: null,
      templateRegions: [],
      excelRows: [],
      excelMapping: {},
      excelRowIndexByFilename: {},
    };
    const progressed = {
      ...ITEM,
      status: "processing",
      progress: 40,
      error: null,
    };
    const draft = { mode: "blur", region: ITEM.operations[0].region };
    const before = previewJobInputSnapshot(state, 0, draft);
    const after = previewJobInputSnapshot({ ...state, queue: [progressed] }, 0, {
      ...draft,
    });
    expect(jobInputEntriesEqual(before, after)).toBe(true);
  });
});

describe("signatureOf", () => {
  it("returns exactly JSON.stringify(buildExportJob(item, index, context))", () => {
    const context = {
      index: 3,
      outputPath: "C:/out/clip_beru.mp4",
      encodeProfile: "quality",
      watermark: { enabled: true, type: "text", text: "wm" },
    };
    const expected = JSON.stringify(buildExportJob(ITEM, context.index, context));
    expect(signatureOf(ITEM, context)).toBe(expected);
    expect(signatureOf(ITEM, context)).toBe(expected);
  });

  it("matches buildExportJob when the caller does not pass watermark", () => {
    const context = { index: 0, outputPath: null, encodeProfile: "fast" };
    const expected = JSON.stringify(buildExportJob(ITEM, 0, context));
    expect(signatureOf(ITEM, context)).toBe(expected);
  });

  it("changes when the editing state or context changes", () => {
    const base = {
      index: 0,
      outputPath: "C:/out/a.mp4",
      encodeProfile: "balanced",
      watermark: null,
    };
    const restored = { ...ITEM, status: "idle", progress: 0, error: null, exportSignature: null };
    expect(signatureOf(restored, base)).toBe(signatureOf(ITEM, base));
    expect(signatureOf({ ...ITEM, duration: 11 }, base)).not.toBe(signatureOf(ITEM, base));
    expect(signatureOf(ITEM, { ...base, outputPath: "C:/out/b.mp4" })).not.toBe(
      signatureOf(ITEM, base),
    );
    expect(signatureOf(ITEM, { ...base, encodeProfile: "quality" })).not.toBe(
      signatureOf(ITEM, base),
    );
    expect(
      signatureOf(ITEM, { ...base, watermark: { enabled: true, type: "text", text: "x" } }),
    ).not.toBe(signatureOf(ITEM, base));
  });

  it("feeds createJobSignatureCache without rebuilding on volatile changes", () => {
    const cache = createJobSignatureCache();
    const state = {
      queue: [ITEM],
      outputPathsForAll: () => ["C:/out/clip.mp4"],
      encodeProfile: "balanced",
      watermark: null,
      templateRegions: [],
      excelRows: [],
      excelMapping: {},
      excelRowIndexByFilename: {},
    };
    let calls = 0;
    const build = () => {
      calls++;
      return { id: 0, timestamp: 0 };
    };
    const first = cache(previewJobInputSnapshot(state, 0, {}), 0, build);
    const second = cache(
      previewJobInputSnapshot({ ...state, queue: [{ ...ITEM, progress: 55 }] }, 0, {}),
      0,
      build,
    );
    expect(first).toBe(second);
    expect(calls).toBe(1);
  });
});

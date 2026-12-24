import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { buildExportJob } from "../src/utils/export-pipeline.js";
import {
  SESSION_PERSIST_KEY,
  SESSION_PERSIST_KEYS,
  buildSessionSnapshot,
  createSessionPersistence,
  hasPersistedFieldChanged,
  hasUnexportedWork,
  parseSessionSnapshot,
  readSessionSnapshotFromStorage,
  writeSessionSnapshotToStorage,
  resetSessionWriteCache,
} from "../src/utils/session-persist.js";

describe("session-persist", () => {
  beforeEach(() => {
    sessionStorage.clear();
    resetSessionWriteCache();
  });

  afterEach(() => {
    sessionStorage.clear();
    resetSessionWriteCache();
  });

  it("builds a snapshot with queue, outputDir, and batch/excel context", () => {
    const snapshot = buildSessionSnapshot({
      queue: [
        {
          path: "C:\\v\\a.mp4",
          src: "beru://local/a",
          filename: "a.mp4",
          width: 1920,
          height: 1080,
          duration: 12,
          operations: [{ mode: "text", text: "hi" }],
          customOutputName: "out",
          status: "processing",
          thumbnail: "data:huge",
        },
      ],
      outputDir: "C:\\out",
      templateRegions: [{ id: 1, label: "TEXT_1", region: { x: 0, y: 0, w: 1, h: 1 } }],
      selectedTemplateRegionId: 1,
      nextRegionLabel: 2,
      excelPath: "C:\\data.xlsx",
      excelHeaders: ["id", "text"],
      excelRows: [{ id: "a", text: "hola" }],
      excelMapping: { idColumn: "id", columns: { 1: "text" } },
      excelMatchStatus: { 0: "matched" },
      excelRowIndexByFilename: { a: 0 },
    });

    expect(snapshot.version).toBe(1);
    expect(snapshot.outputDir).toBe("C:\\out");
    expect(snapshot.queue[0]).toMatchObject({
      path: "C:\\v\\a.mp4",
      operations: [{ mode: "text", text: "hi" }],
    });
    expect(snapshot.queue[0].thumbnail).toBeUndefined();
    expect(snapshot.queue[0].status).toBeUndefined();
    expect(snapshot.templateRegions).toHaveLength(1);
    expect(snapshot.excelPath).toBe("C:\\data.xlsx");
    expect(snapshot.excelRows).toHaveLength(1);
  });

  it("parses legacy queue-only arrays", () => {
    const restored = parseSessionSnapshot([
      { path: "C:\\v\\a.mp4", filename: "a.mp4", width: 100, height: 50 },
    ]);
    expect(restored.queue).toHaveLength(1);
    expect(restored.queue[0].status).toBe("idle");
    expect(restored.outputDir).toBeNull();
    expect(restored.templateRegions).toEqual([]);
  });

  it("preserves source media metadata in an export after session restoration", () => {
    const snapshot = buildSessionSnapshot({
      queue: [
        {
          path: "C:\\v\\hdr.mp4",
          filename: "hdr.mp4",
          width: 1920,
          height: 1080,
          sourceWidth: 1920,
          sourceHeight: 1080,
          duration: 10,
          trimStart: 1,
          trimEnd: 9,
          operations: [],
          pixFmt: "yuv420p10le",
          frameRate: 60,
          videoCodec: "hevc",
          audioCodec: "aac",
          audioChannels: 6,
        },
      ],
    });
    const restored = parseSessionSnapshot(JSON.parse(JSON.stringify(snapshot)));
    const job = buildExportJob(restored.queue[0], 0, { outputPath: "C:\\out\\hdr.mp4" });
    expect(job).toMatchObject({
      source_width: 1920,
      source_height: 1080,
      video_duration: 10,
      trim_start: 1,
      trim_end: 9,
      pix_fmt: "yuv420p10le",
      frame_rate: 60,
      video_codec: "hevc",
      audio_codec: "aac",
      audio_channels: 6,
      video_info_probed: true,
    });
  });

  it("parses v1 snapshots and resets runtime queue fields", () => {
    const restored = parseSessionSnapshot({
      version: 1,
      queue: [{ path: "C:\\v\\a.mp4", filename: "a.mp4", width: 10, height: 10 }],
      outputDir: "C:\\out",
      templateRegions: [{ id: 9, label: "TEXT_1" }],
      selectedTemplateRegionId: 9,
      nextRegionLabel: 3,
      excelPath: "C:\\x.xlsx",
      excelHeaders: ["a"],
      excelRows: [{ a: 1 }],
      excelMapping: { idColumn: "a", columns: {} },
      excelMatchStatus: {},
      excelRowIndexByFilename: {},
    });
    expect(restored.outputDir).toBe("C:\\out");
    expect(restored.templateRegions[0].id).toBe(9);
    expect(restored.queue[0]).toMatchObject({
      status: "idle",
      progress: 0,
      error: null,
      thumbnail: null,
    });
  });

  it("writes a v2 manifest with fragments and skips unchanged snapshots", () => {
    const state = {
      queue: [{ path: "C:\\v\\a.mp4", filename: "a.mp4" }],
      outputDir: "C:\\out",
      excelRows: [{ id: "a", text: "hola" }],
    };
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    writeSessionSnapshotToStorage(state);
    writeSessionSnapshotToStorage(state);
    writeSessionSnapshotToStorage(state);
    expect(setItem).toHaveBeenCalledTimes(3);
    const keys = setItem.mock.calls.map(([key]) => key);
    expect(keys.filter((key) => key === SESSION_PERSIST_KEY)).toHaveLength(1);
    expect(keys.filter((key) => key.startsWith(`${SESSION_PERSIST_KEY}:excel:`))).toHaveLength(1);
    expect(keys.filter((key) => key.startsWith(`${SESSION_PERSIST_KEY}:i:`))).toHaveLength(1);
    const manifest = JSON.parse(setItem.mock.calls.at(-1)[1]);
    expect(manifest).toMatchObject({
      version: 2,
      fields: { outputDir: "C:\\out" },
      digests: { excel: expect.any(String) },
    });
    expect(manifest.order).toHaveLength(1);
    expect(JSON.parse(setItem.mock.calls[0][1]).path).toBe("C:\\v\\a.mp4");
    const restored = readSessionSnapshotFromStorage();
    expect(restored.outputDir).toBe("C:\\out");
    expect(restored.queue[0].path).toBe("C:\\v\\a.mp4");
    expect(restored.excelRows).toEqual([{ id: "a", text: "hola" }]);
    setItem.mockRestore();
  });

  it("skips serialization of untouched items and Excel rows during edits and reordering", () => {
    const op = vi.fn(() => ({ mode: "text", text: "unchanged" }));
    const row = vi.fn(() => ({ id: "a" }));
    const first = { path: "a.mp4", operations: [{ toJSON: op }] };
    const second = { path: "b.mp4" };
    const excelRows = [{ toJSON: row }];
    const writer = createSessionPersistence();
    writer.write({ queue: [first, second], excelRows });
    writer.write({ queue: [second, first], excelRows });
    writer.write({ queue: [{ ...second, duration: 4 }, first], excelRows });
    expect(op).toHaveBeenCalledTimes(1);
    expect(row).toHaveBeenCalledTimes(1);
    expect(writer.restore().queue.map((item) => item.path)).toEqual(["b.mp4", "a.mp4"]);
  });

  it("writes only the changed QueueItem fragment and ignores volatile updates", () => {
    const queue = [
      { path: "C:\\v\\a.mp4", filename: "a.mp4" },
      { path: "C:\\v\\b.mp4", filename: "b.mp4" },
    ];
    const state = { queue, outputDir: "C:\\out" };
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    writeSessionSnapshotToStorage(state);
    setItem.mockClear();
    const edited = [{ ...queue[0], duration: 12 }, queue[1]];
    writeSessionSnapshotToStorage({ ...state, queue: edited });
    const fragmentWrites = setItem.mock.calls.filter(([key]) =>
      key.startsWith(`${SESSION_PERSIST_KEY}:i:`),
    );
    expect(fragmentWrites).toHaveLength(1);
    expect(JSON.parse(fragmentWrites[0][1]).path).toBe("C:\\v\\a.mp4");
    expect(setItem.mock.calls.at(-1)[0]).toBe(SESSION_PERSIST_KEY);
    setItem.mockClear();
    writeSessionSnapshotToStorage({
      ...state,
      queue: [{ ...edited[0], status: "processing", progress: 40 }, queue[1]],
    });
    expect(setItem).not.toHaveBeenCalled();
    setItem.mockRestore();
  });

  it("reads a legacy v1 snapshot and replaces it with the v2 manifest on first write", () => {
    sessionStorage.setItem(
      SESSION_PERSIST_KEY,
      JSON.stringify({
        version: 1,
        queue: [{ path: "C:\\v\\a.mp4", filename: "a.mp4" }],
        outputDir: "C:\\old",
      }),
    );
    const restored = readSessionSnapshotFromStorage();
    expect(restored.outputDir).toBe("C:\\old");
    writeSessionSnapshotToStorage({ ...restored, outputDir: "C:\\new" });
    const manifest = JSON.parse(sessionStorage.getItem(SESSION_PERSIST_KEY));
    expect(manifest.version).toBe(2);
    expect(manifest.fields.outputDir).toBe("C:\\new");
    expect(readSessionSnapshotFromStorage().outputDir).toBe("C:\\new");
  });

  it.each(["excel", "manifest"])(
    "restores one complete revision after quota fails on %s",
    (stage) => {
      const revision = (text) => ({
        queue: [{ path: "a.mp4", operations: [{ mode: "text", text }] }],
        excelRows: [{ text }],
        outputDir: text,
      });
      const warn = vi.fn();
      const writer = createSessionPersistence({ warn });
      writer.write(revision("old"));
      const original = Storage.prototype.setItem;
      const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (key, value) {
        if (stage === "manifest" ? key === SESSION_PERSIST_KEY : key.includes(":excel"))
          throw new DOMException("quota", "QuotaExceededError");
        return original.call(this, key, value);
      });
      try {
        writer.flush(revision("new"));
        expect(createSessionPersistence().restore()).toMatchObject(revision("old"));
        expect(warn).toHaveBeenCalledTimes(1);
      } finally {
        spy.mockRestore();
      }
      writer.flush(revision("new"));
      expect(createSessionPersistence().restore()).toMatchObject(revision("new"));
    },
  );

  it("retries a manifest quota failure and never restores a mismatched fragment", () => {
    const writer = createSessionPersistence();
    const original = Storage.prototype.setItem;
    let fail = true;
    const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (key, value) {
      if (fail && key === SESSION_PERSIST_KEY) {
        fail = false;
        throw new DOMException("quota", "QuotaExceededError");
      }
      return original.call(this, key, value);
    });
    try {
      writer.write({ queue: [{ path: "a.mp4" }] });
    } finally {
      spy.mockRestore();
    }
    expect(createSessionPersistence().restore().queue[0].path).toBe("a.mp4");
    const key = Object.keys(sessionStorage).find((k) => k.includes(":i:"));
    sessionStorage.setItem(key, JSON.stringify({ path: "other.mp4" }));
    expect(createSessionPersistence().restore()).toBeNull();
  });

  it("purges orphan fragments on quota failure and retries the fragment once", () => {
    sessionStorage.setItem(`${SESSION_PERSIST_KEY}:i:orphan000000`, "{}");
    const state = { queue: [{ path: "C:\\v\\a.mp4", filename: "a.mp4" }] };
    const original = Storage.prototype.setItem;
    let failures = 1;
    const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (key, value) {
      if (key.includes(":i:") && failures > 0) {
        failures--;
        throw new DOMException("quota", "QuotaExceededError");
      }
      return original.call(this, key, value);
    });
    writeSessionSnapshotToStorage(state);
    expect(sessionStorage.getItem(`${SESSION_PERSIST_KEY}:i:orphan000000`)).toBeNull();
    expect(readSessionSnapshotFromStorage().queue[0].path).toBe("C:\\v\\a.mp4");
    spy.mockRestore();
  });

  it("keeps the previous manifest when quota keeps failing and retries later", () => {
    const state = { queue: [{ path: "C:\\v\\a.mp4", filename: "a.mp4" }] };
    writeSessionSnapshotToStorage(state);
    const before = sessionStorage.getItem(SESSION_PERSIST_KEY);
    let fail = true;
    const original = Storage.prototype.setItem;
    const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (key, value) {
      if (key.includes(":i:") && fail) throw new DOMException("quota", "QuotaExceededError");
      return original.call(this, key, value);
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const edited = { ...state, queue: [{ ...state.queue[0], duration: 9 }] };
    writeSessionSnapshotToStorage(edited);
    expect(sessionStorage.getItem(SESSION_PERSIST_KEY)).toBe(before);
    expect(warn).toHaveBeenCalledTimes(1);
    writeSessionSnapshotToStorage(edited);
    expect(warn).toHaveBeenCalledTimes(1);
    fail = false;
    writeSessionSnapshotToStorage(edited);
    expect(readSessionSnapshotFromStorage().queue[0].duration).toBe(9);
    spy.mockRestore();
    warn.mockRestore();
  });

  it("logs once when sessionStorage setItem throws", () => {
    const state = { queue: [{ path: "C:\\v\\a.mp4", filename: "a.mp4" }] };
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("quota exceeded", "QuotaExceededError");
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    writeSessionSnapshotToStorage(state);
    writeSessionSnapshotToStorage({ ...state, outputDir: "C:\\out2" });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("Session persist");
    warn.mockRestore();
    setItem.mockRestore();
  });

  it("removes a restored queue cleared before the first write", () => {
    sessionStorage.setItem(
      SESSION_PERSIST_KEY,
      JSON.stringify({
        queue: [{ path: "C:\\v\\a.mp4", operations: [{ mode: "text", text: "Old" }] }],
      }),
    );
    const restored = readSessionSnapshotFromStorage();
    expect(restored.queue).toHaveLength(1);
    writeSessionSnapshotToStorage({ ...restored, queue: [] });
    expect(readSessionSnapshotFromStorage()).toBeNull();
    expect(sessionStorage.getItem(SESSION_PERSIST_KEY)).toBeNull();
  });

  it("persists watermark settings without imageV", () => {
    const snap = buildSessionSnapshot({
      queue: [{ path: "C:\\v\\a.mp4", filename: "a.mp4" }],
      outputDir: "C:\\out",
      watermark: {
        enabled: true,
        type: "image",
        text: "",
        imagePath: "C:\\wm\\logo.png",
        imageV: "1700000000000-4",
        opacity: 0.4,
        scale: 1.2,
        position: "top-left",
        fontSize: 20,
        fontColor: "#fff",
        fontFamily: "Arial",
      },
    });
    expect(snap.watermark).toMatchObject({
      enabled: true,
      type: "image",
      imagePath: "C:\\wm\\logo.png",
      opacity: 0.4,
    });
    expect(snap.watermark.imageV).toBeUndefined();
    const restored = parseSessionSnapshot(snap);
    expect(restored.watermark).toMatchObject({
      enabled: true,
      imagePath: "C:\\wm\\logo.png",
      imageV: "",
    });
  });

  it("debounces writes with the latest state at flush time", async () => {
    vi.useFakeTimers();
    try {
      const persistence = createSessionPersistence({ delayMs: 400 });
      persistence.schedule(() => ({
        queue: [{ path: "C:\\v\\a.mp4", filename: "a.mp4", duration: 1 }],
      }));
      persistence.schedule(() => ({
        queue: [{ path: "C:\\v\\a.mp4", filename: "a.mp4", duration: 2 }],
      }));
      expect(sessionStorage.getItem(SESSION_PERSIST_KEY)).toBeNull();
      await vi.advanceTimersByTimeAsync(400);
      expect(readSessionSnapshotFromStorage().queue[0].duration).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not treat sidebarMode as a persisted session field", () => {
    expect(SESSION_PERSIST_KEYS).not.toContain("sidebarMode");
    expect(hasPersistedFieldChanged({ sidebarMode: "a" }, { sidebarMode: "b" })).toBe(false);
  });
});

describe("hasUnexportedWork", () => {
  it("flags a queue until every video has been exported", () => {
    expect(hasUnexportedWork({ queue: [] })).toBe(false);
    expect(hasUnexportedWork({ queue: [{ status: "done" }, { status: "idle" }] })).toBe(true);
    expect(hasUnexportedWork({ queue: [{ status: "done" }, { status: "done" }] })).toBe(false);
  });
});

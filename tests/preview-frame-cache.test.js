import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  render: vi.fn(),
  dispose: vi.fn(),
  run: vi.fn(),
  handlers: new Map(),
  userData: "",
}));
vi.mock("electron", () => ({
  app: { isPackaged: false, getPath: () => mocks.userData },
  ipcMain: { handle: (channel, handler) => mocks.handlers.set(channel, handler) },
}));
vi.mock("../main/utils/preview-frame.js", () => ({
  renderPreviewFrame: mocks.render,
  disposePreviewFrameWorker: mocks.dispose,
}));
vi.mock("../main/utils/media-task-pool.js", async (importOriginal) => ({
  ...(await importOriginal()),
  runMediaTask: mocks.run,
}));
const trustedSenderEvent = {
  senderFrame: { url: pathToFileURL(path.join(process.cwd(), "build", "index.html")).href },
};

import {
  renderPreviewFrame,
  renderSourceFrame,
  disposePreviewFrameWorker,
} from "../main/utils/preview-frame-cache.js";
import { registerVideoHandlers } from "../main/handlers/video.js";

function pngBytes(width = 16, height = 16, fill = 0) {
  const header = Buffer.alloc(24);
  Buffer.from("89504e470d0a1a0a", "hex").copy(header, 0);
  header.writeUInt32BE(13, 8);
  header.write("IHDR", 12, "ascii");
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  return Buffer.concat([header, Buffer.alloc(64, fill)]);
}

function renderedFrame(width = 16, height = 16, fill = 0) {
  return (payload) => {
    const target = payload.frame_output_path;
    fs.writeFileSync(target, pngBytes(width, height, fill));
    return Promise.resolve({
      ok: true,
      path: target,
      stat: { size: 88, mtimeMs: 1, ctimeMs: 1 },
      width,
      height,
      timestamp: payload.timestamp ?? 0,
    });
  };
}

let directory;
let input;
let image;
let job;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.handlers.clear();
  mocks.run.mockImplementation((task) => Promise.resolve().then(task));
  mocks.render.mockReset().mockImplementation(renderedFrame(16, 16));
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "beru-preview-cache-"));
  mocks.userData = directory;
  input = path.join(directory, "source.mp4");
  image = path.join(directory, "logo.png");
  fs.writeFileSync(input, "source");
  fs.writeFileSync(image, "image");
  job = { input_path: input, timestamp: 1.5, operations: [] };
});

afterEach(() => {
  disposePreviewFrameWorker();
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("exact preview frame artifact cache", () => {
  it("reports a translated error code when the cache directory is unavailable", async () => {
    fs.writeFileSync(path.join(directory, "preview-frames"), "blocked");
    expect(await renderPreviewFrame(job)).toEqual({ ok: false, code: "preview_save_failed" });
  });

  it("only accepts the temporary output allocated by main", async () => {
    mocks.render.mockResolvedValueOnce({ ok: true, path: image });
    expect(await renderPreviewFrame(job)).toEqual({ ok: false, code: "preview_image_missing" });
    expect(fs.readFileSync(image, "utf8")).toBe("image");
  });

  it("stores the rendered frame as a PNG artifact and reuses it without another media task", async () => {
    const first = await renderPreviewFrame(job);
    expect(first).toMatchObject({ ok: true, width: 16, height: 16, timestamp: 1.5 });
    expect(first.path.startsWith(path.join(directory, "preview-frames"))).toBe(true);
    expect(first.version).toMatch(/^\d+-\d+$/);
    expect(fs.existsSync(first.path)).toBe(true);
    const again = await renderPreviewFrame(JSON.parse(JSON.stringify(job)));
    expect(again).toEqual(first);
    expect(mocks.render).toHaveBeenCalledTimes(1);
    expect(mocks.run).toHaveBeenCalledTimes(1);
    expect(mocks.render.mock.calls[0][0].frame_output_path).toBeTypeOf("string");
    expect(mocks.render.mock.calls[0][0].frame_output_path.startsWith(directory)).toBe(false);
  });

  it("shares concurrent identical renders instead of replacing one of them", async () => {
    const [first, second] = await Promise.all([
      renderPreviewFrame(job),
      renderPreviewFrame({ ...job }),
    ]);
    expect(first).toEqual(second);
    expect(mocks.render).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["timestamp", { timestamp: 1.500001 }],
    ["operations", { operations: [{ mode: "text", text: "Changed" }] }],
    ["dimensions", { source_width: 3840, source_height: 2160 }],
    ["watermark", { watermark: { enabled: true, type: "text", text: "Changed" } }],
  ])("renders a new frame when %s changes", async (_name, change) => {
    const first = await renderPreviewFrame(job);
    mocks.render.mockImplementationOnce(renderedFrame(32, 16, 1));
    const changed = await renderPreviewFrame({ ...job, ...change });
    expect(changed).toMatchObject({ ok: true, width: 32 });
    expect(changed.path).not.toBe(first.path);
    const cached = await renderPreviewFrame(job);
    expect(cached).toEqual(first);
    expect(mocks.render).toHaveBeenCalledTimes(2);
  });

  it.each(["source", "overlay", "delogo image", "watermark image", "external audio"])(
    "invalidates the frame when the %s file changes",
    async (kind) => {
      const payload = {
        ...job,
        operations: [{ mode: "image", image_path: image, delogo_image_path: image }],
        watermark: { enabled: true, type: "image", imagePath: image },
        ...(kind === "external audio" ? { external_audio: { path: image } } : {}),
      };
      if (kind !== "overlay") delete payload.operations[0].image_path;
      if (kind !== "delogo image") delete payload.operations[0].delogo_image_path;
      if (kind !== "watermark image") delete payload.watermark;
      const first = await renderPreviewFrame(payload);
      const changed = kind === "source" ? input : image;
      const info = fs.statSync(changed);
      fs.utimesSync(changed, info.atime, new Date(info.mtimeMs + 5000));
      mocks.render.mockImplementationOnce(renderedFrame(20, 20, 2));
      const second = await renderPreviewFrame(payload);
      expect(second.width).toBe(20);
      expect(second.path).not.toBe(first.path);
      expect(mocks.render).toHaveBeenCalledTimes(2);
    },
  );

  it("does not return a cached frame after its source is deleted", async () => {
    await renderPreviewFrame(job);
    fs.unlinkSync(input);
    mocks.render.mockResolvedValueOnce({ ok: false, error: "Input not found" });
    expect(await renderPreviewFrame(job)).toEqual({ ok: false, error: "Input not found" });
    expect(mocks.render).toHaveBeenCalledTimes(2);
  });

  it("keeps source-only frames separate from filtered previews", async () => {
    const preview = await renderPreviewFrame(job);
    mocks.render.mockImplementationOnce(renderedFrame(24, 24, 3));
    const source = await renderSourceFrame(job);
    expect(source.width).toBe(24);
    expect(source.path).not.toBe(preview.path);
    expect(await renderSourceFrame(job)).toEqual(source);
    expect(await renderPreviewFrame(job)).toEqual(preview);
    expect(mocks.render).toHaveBeenCalledTimes(2);
  });

  it.each([{ ok: false, error: "FFmpeg failed" }, { ok: false, cancelled: true }, { ok: true }])(
    "retries instead of caching an unsuccessful response: %j",
    async (failed) => {
      mocks.render.mockResolvedValueOnce(failed);
      const first = await renderPreviewFrame(job);
      if (failed.ok) expect(first).toMatchObject({ ok: false });
      else expect(first).toEqual(failed);
      const retried = await renderPreviewFrame(job);
      expect(retried).toMatchObject({ ok: true, width: 16 });
      expect(mocks.render).toHaveBeenCalledTimes(2);
    },
  );

  it("keeps cached artifacts across worker disposal but drops a completion after disposal", async () => {
    const first = await renderPreviewFrame(job);
    let complete;
    mocks.render.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    const pending = renderPreviewFrame({ ...job, timestamp: 2 });
    await vi.waitFor(() => expect(complete).toBeTypeOf("function"));
    const latePayload = mocks.render.mock.calls[1][0];
    disposePreviewFrameWorker();
    complete(await renderedFrame(18, 18, 4)(latePayload));
    expect(await pending).toMatchObject({ ok: false, cancelled: true });
    expect(fs.existsSync(latePayload.frame_output_path)).toBe(false);
    expect(await renderPreviewFrame(job)).toEqual(first);
    mocks.render.mockImplementationOnce(renderedFrame(30, 30, 5));
    const retried = await renderPreviewFrame({ ...job, timestamp: 2 });
    expect(retried.width).toBe(30);
    expect(mocks.render).toHaveBeenCalledTimes(3);
  });

  it("validates IPC access even when the requested frame is cached", async () => {
    let allowed = true;
    registerVideoHandlers({
      validateReadableFile: () =>
        allowed ? { ok: true, resolvedPath: input } : { ok: false, error: "Access revoked" },
    });
    const handle = mocks.handlers.get("video:renderPreviewFrame");
    const first = await handle(trustedSenderEvent, job);
    expect(first).toMatchObject({ ok: true, width: 16 });
    expect(await handle(trustedSenderEvent, job)).toEqual(first);
    expect(mocks.render).toHaveBeenCalledTimes(1);
    allowed = false;
    expect(await handle(trustedSenderEvent, job)).toMatchObject({
      ok: false,
      error: expect.stringContaining("Access revoked"),
    });
    expect(mocks.render).toHaveBeenCalledTimes(1);
  });

  it("rejects a source frame when the artifact stat no longer matches", async () => {
    registerVideoHandlers({
      validateReadableFile: (filePath) => ({ ok: true, resolvedPath: filePath }),
    });
    const handle = mocks.handlers.get("video:renderSourceFrame");
    const info = fs.statSync(input);
    const expected = { size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs };
    const first = await handle(trustedSenderEvent, {
      input_path: input,
      timestamp: 0,
      expected_stat: expected,
    });
    expect(first).toMatchObject({ ok: true });
    fs.utimesSync(input, info.atime, new Date(info.mtimeMs + 5000));
    expect(
      await handle(trustedSenderEvent, { input_path: input, expected_stat: expected }),
    ).toMatchObject({
      ok: false,
    });
    expect(mocks.render).toHaveBeenCalledTimes(1);
  });

  it("does not start a worker for a request still waiting for admission when disposed", async () => {
    let admit;
    mocks.run.mockImplementationOnce(
      (task) =>
        new Promise((resolve) => {
          admit = () => resolve(task());
        }),
    );
    const request = renderPreviewFrame(job);
    await vi.waitFor(() => expect(admit).toBeTypeOf("function"));
    disposePreviewFrameWorker();
    admit();
    expect(await request).toMatchObject({ ok: false, cancelled: true });
    expect(mocks.render).not.toHaveBeenCalled();
  });
});

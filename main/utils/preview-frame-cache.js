import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { jobMediaSources } from "../../shared/job-manifest.js";
import {
  renderPreviewFrame as renderWorkerFrame,
  disposePreviewFrameWorker as disposeWorker,
} from "./preview-frame.js";
import { runMediaTask } from "./media-task-pool.js";
import { getPreviewFrameCacheDirectory } from "./paths.js";
import { createPreviewFrameDiskCache } from "./preview-frame-disk-cache.js";

const MAX_REQUEST_BYTES = 1024 * 1024;
const inFlight = new Map();
let diskCache = null;
let diskCacheDirectory = null;
let generation = 0;

function getDiskCache() {
  const directory = getPreviewFrameCacheDirectory();
  if (!diskCache || diskCacheDirectory !== directory) {
    diskCache = createPreviewFrameDiskCache({ directory });
    diskCacheDirectory = directory;
  }
  return diskCache;
}

async function frameKey(payload) {
  if (!payload?.input_path) return null;
  try {
    const signature = JSON.stringify(payload);
    if (Buffer.byteLength(signature) > MAX_REQUEST_BYTES) return null;
    const paths = new Set(
      jobMediaSources(payload)
        .map((source) => source.path)
        .filter(Boolean),
    );
    const files = await Promise.all(
      [...paths].map(async (filePath) => {
        const info = await fs.stat(filePath);
        if (!info.isFile()) throw new Error("Preview media is not a file");
        return [filePath, info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs];
      }),
    );
    return createHash("sha256").update(signature).update(JSON.stringify(files)).digest("hex");
  } catch {
    return null;
  }
}

function normalizeTimestamp(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function frameVersion(stat) {
  return `${stat.size}-${Math.trunc(stat.mtimeMs)}`;
}

async function pngSize(filePath) {
  try {
    const handle = await fs.open(filePath, "r");
    try {
      const header = Buffer.alloc(24);
      const { bytesRead } = await handle.read(header, 0, 24, 0);
      if (
        bytesRead < 24 ||
        header.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a" ||
        header.subarray(12, 16).toString("ascii") !== "IHDR"
      )
        return { width: 0, height: 0 };
      return { width: header.readUInt32BE(16), height: header.readUInt32BE(20) };
    } finally {
      await handle.close();
    }
  } catch {
    return { width: 0, height: 0 };
  }
}

async function renderFrame(payload, render) {
  const epoch = generation;
  const key = await frameKey(payload);
  if (epoch !== generation) return { ok: false, cancelled: true };
  if (key) {
    const hit = await getDiskCache().get(key);
    if (epoch !== generation) return { ok: false, cancelled: true };
    if (hit) {
      const { width, height } = await pngSize(hit.path);
      return {
        ok: true,
        path: hit.path,
        version: frameVersion(hit.stat),
        width,
        height,
        timestamp: normalizeTimestamp(payload.timestamp),
      };
    }
    const pending = inFlight.get(key);
    if (pending) return pending;
  }
  const request = runMediaTask(
    async () => {
      if (epoch !== generation) return { ok: false, cancelled: true };
      const tempPath = path.join(os.tmpdir(), `beru-preview-${process.pid}-${randomUUID()}.png`);
      try {
        const result = await render({ ...payload, frame_output_path: tempPath });
        if (epoch !== generation) return { ok: false, cancelled: true };
        if (!result?.ok) return result;
        if (result.path !== tempPath) return { ok: false, code: "preview_image_missing" };
        const { width, height } = await pngSize(tempPath);
        if (!width || !height) return { ok: false, code: "preview_image_missing" };
        const stored = key && (await getDiskCache().put(key, tempPath));
        if (!stored) return { ok: false, code: "preview_save_failed" };
        return {
          ok: true,
          path: stored.path,
          version: frameVersion(stored.stat),
          width,
          height,
          timestamp: result.timestamp ?? normalizeTimestamp(payload.timestamp),
        };
      } finally {
        await fs.rm(tempPath, { force: true }).catch(() => {});
      }
    },
    { interactive: true },
  ).finally(() => {
    if (key && inFlight.get(key) === request) inFlight.delete(key);
  });
  if (key) inFlight.set(key, request);
  return request;
}

export function renderPreviewFrame(payload) {
  return renderFrame(payload, renderWorkerFrame);
}

export function renderSourceFrame(payload) {
  return renderFrame({ ...payload, source_only: true }, renderWorkerFrame);
}

export function disposePreviewFrameWorker() {
  generation += 1;
  inFlight.clear();
  disposeWorker();
}

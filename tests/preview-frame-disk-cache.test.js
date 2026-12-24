import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPreviewFrameDiskCache } from "../main/utils/preview-frame-disk-cache.js";

const KEY_A = "a".repeat(64);
const KEY_B = "b".repeat(64);
const KEY_C = "c".repeat(64);

describe("persistent preview frame disk cache", () => {
  let directory;
  let source;
  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), "beru-frame-disk-"));
    source = path.join(directory, "source.png");
  });
  afterEach(async () => {
    await fs.rm(directory, { recursive: true, force: true });
  });
  const cache = (options = {}) =>
    createPreviewFrameDiskCache({ directory: path.join(directory, "cache"), ...options });
  const writeSource = async (content) => {
    await fs.writeFile(source, content);
    return source;
  };

  it("stores PNG entries by key and reuses them from a fresh cache instance", async () => {
    const png = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(80, 1)]);
    const file = await writeSource(png);
    const stored = await cache().put(KEY_A, file);
    expect(stored.path.endsWith(`${KEY_A}.png`)).toBe(true);
    expect(await fs.stat(source).catch(() => null)).toBeNull();
    const hit = await cache().get(KEY_A);
    expect(hit.path).toBe(stored.path);
    expect(hit.stat.size).toBe(png.length);
    expect(await cache().get(KEY_B)).toBeNull();
  });

  it("keeps mtime stable across hits so URL versions do not change", async () => {
    const file = await writeSource(Buffer.alloc(100, 2));
    const stored = await cache().put(KEY_A, file);
    const first = await cache().get(KEY_A);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = await cache().get(KEY_A);
    expect(Math.trunc(second.stat.mtimeMs)).toBe(Math.trunc(first.stat.mtimeMs));
    expect(Math.trunc(stored.stat.mtimeMs)).toBe(Math.trunc(first.stat.mtimeMs));
  });

  it("evicts the least recently used entry when the entry limit is reached", async () => {
    const cacheA = cache({ maxEntries: 2 });
    await cacheA.put(KEY_A, await writeSource(Buffer.alloc(100, 1)));
    await cacheA.put(KEY_B, await writeSource(Buffer.alloc(100, 2)));
    await cacheA.get(KEY_A);
    await cacheA.put(KEY_C, await writeSource(Buffer.alloc(100, 3)));
    expect(await cacheA.get(KEY_B)).toBeNull();
    expect(await cacheA.get(KEY_A)).not.toBeNull();
    expect(await cacheA.get(KEY_C)).not.toBeNull();
  });

  it("keeps total bytes within budget and skips entries that cannot fit", async () => {
    const cacheA = cache({ maxBytes: 250 });
    await cacheA.put(KEY_A, await writeSource(Buffer.alloc(100, 1)));
    await cacheA.put(KEY_B, await writeSource(Buffer.alloc(100, 2)));
    expect(await cacheA.get(KEY_A)).not.toBeNull();
    await cacheA.put(KEY_C, await writeSource(Buffer.alloc(100, 3)));
    expect(await cacheA.get(KEY_B)).toBeNull();
    expect(await cacheA.get(KEY_C)).not.toBeNull();
    expect(await cacheA.put("d".repeat(64), await writeSource(Buffer.alloc(400, 4)))).toBeNull();
  });

  it("sweeps unknown files and stale temp files on first use and expires old entries", async () => {
    const cacheDir = path.join(directory, "cache");
    await fs.mkdir(cacheDir, { recursive: true });
    await fs.writeFile(path.join(cacheDir, "keep.txt"), "unknown");
    const oldTemp = path.join(cacheDir, `${KEY_A}.11111111-1111-1111-1111-111111111111.tmp`);
    await fs.writeFile(oldTemp, "partial");
    const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    await fs.utimes(oldTemp, old, old);
    const cacheA = cache({ maxAgeMs: 1000 });
    expect(await cacheA.get(KEY_A)).toBeNull();
    const names = await fs.readdir(cacheDir);
    expect(names).toEqual([]);
  });

  it("fails open when the cache directory cannot be created", async () => {
    const blocked = path.join(directory, "blocked");
    await fs.writeFile(blocked, "file");
    const unavailable = createPreviewFrameDiskCache({ directory: blocked });
    expect(await unavailable.get(KEY_A)).toBeNull();
    expect(await unavailable.put(KEY_A, await writeSource(Buffer.alloc(100, 1)))).toBeNull();
  });
});

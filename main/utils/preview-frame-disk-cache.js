import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

const MAX_ENTRY_BYTES = 16 * 1024 * 1024;
const ENTRY_NAME = /^[a-f0-9]{64}\.png$/;
const TEMP_NAME = /^[a-f0-9]{64}\.[a-f0-9-]{36}\.tmp$/;

/**
 * Persistent, bounded cache for exact preview PNG files. Keyed by the sha256
 * frame key; the in-memory index is rebuilt with readdir + stat on first use
 * (no index file) and evicts LRU by atime while keeping mtime stable.
 */
export function createPreviewFrameDiskCache({
  directory,
  maxBytes = 64 * 1024 * 1024,
  maxEntries = 500,
  maxAgeMs = 30 * 24 * 60 * 60 * 1000,
}) {
  const entries = new Map();
  let initialized;
  let queue = Promise.resolve();

  async function remove(name) {
    await fs.unlink(path.join(directory, name)).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
    entries.delete(name);
  }

  async function prune(reserveBytes = 0, reserveName = null) {
    const ordered = [...entries]
      .filter(([name]) => name !== reserveName)
      .sort((a, b) => (b[1].atimeMs ?? b[1].mtimeMs) - (a[1].atimeMs ?? a[1].mtimeMs));
    let bytes = reserveBytes;
    let count = reserveName ? 1 : 0;
    const cutoff = Date.now() - maxAgeMs;
    for (const [name, entry] of ordered) {
      if (
        entry.mtimeMs < cutoff ||
        entry.size > MAX_ENTRY_BYTES ||
        count >= maxEntries ||
        bytes + entry.size > maxBytes
      ) {
        await remove(name);
      } else {
        bytes += entry.size;
        count++;
      }
    }
  }

  async function initialize() {
    await fs.mkdir(directory, { recursive: true });
    const files = await fs.readdir(directory, { withFileTypes: true });
    for (const file of files) {
      if (!file.isFile()) continue;
      const known = ENTRY_NAME.test(file.name);
      if (!known && !TEMP_NAME.test(file.name)) {
        await fs.unlink(path.join(directory, file.name)).catch(() => {});
        continue;
      }
      const stat = await fs.stat(path.join(directory, file.name)).catch(() => null);
      if (!stat) continue;
      if (known) {
        entries.set(file.name, {
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          atimeMs: stat.atimeMs ?? stat.mtimeMs,
        });
      } else if (stat.mtimeMs < Date.now() - 24 * 60 * 60 * 1000) {
        await fs.unlink(path.join(directory, file.name)).catch(() => {});
      }
    }
    await prune();
  }

  function run(task) {
    const result = queue.then(async () => {
      initialized ||= initialize();
      await initialized;
      return task();
    });
    queue = result.catch(() => {});
    return result.catch(() => null);
  }

  return {
    get(key) {
      return run(async () => {
        const name = `${key}.png`;
        if (!entries.has(name)) return null;
        const filePath = path.join(directory, name);
        try {
          const stat = await fs.stat(filePath);
          if (
            !stat.isFile() ||
            stat.size <= 0 ||
            stat.size > MAX_ENTRY_BYTES ||
            Date.now() - stat.mtimeMs > maxAgeMs
          ) {
            await remove(name);
            return null;
          }
          const now = new Date();
          const mtime = new Date(Math.floor(stat.mtimeMs));
          await fs.utimes(filePath, now, mtime);
          entries.set(name, {
            size: stat.size,
            mtimeMs: mtime.getTime(),
            atimeMs: now.getTime(),
          });
          return {
            path: filePath,
            stat: { size: stat.size, mtimeMs: mtime.getTime(), ctimeMs: stat.ctimeMs },
          };
        } catch {
          await remove(name);
          return null;
        }
      });
    },

    put(key, sourcePath) {
      return run(async () => {
        const name = `${key}.png`;
        const target = path.join(directory, name);
        let source;
        try {
          source = await fs.stat(sourcePath);
        } catch {
          return null;
        }
        if (
          !source.isFile() ||
          source.size <= 0 ||
          source.size > MAX_ENTRY_BYTES ||
          source.size > maxBytes
        )
          return null;
        if (entries.has(name)) {
          const existing = await fs.stat(target).catch(() => null);
          if (existing?.isFile()) {
            await fs.unlink(sourcePath).catch(() => {});
            const now = new Date();
            const mtime = new Date(Math.floor(existing.mtimeMs));
            await fs.utimes(target, now, mtime).catch(() => {});
            entries.set(name, {
              size: existing.size,
              mtimeMs: mtime.getTime(),
              atimeMs: now.getTime(),
            });
            return {
              path: target,
              stat: { size: existing.size, mtimeMs: mtime.getTime(), ctimeMs: existing.ctimeMs },
            };
          }
        }
        await prune(source.size, name);
        const temporary = path.join(directory, `${key}.${randomUUID()}.tmp`);
        try {
          await fs.copyFile(sourcePath, temporary);
          await fs.rename(temporary, target).catch(async () => {
            await fs.rm(target, { force: true });
            await fs.rename(temporary, target);
          });
          const initial = await fs.stat(target);
          const mtime = new Date(Math.floor(initial.mtimeMs));
          await fs.utimes(target, new Date(), mtime).catch(() => {});
          const stat = { size: initial.size, mtimeMs: mtime.getTime(), ctimeMs: initial.ctimeMs };
          entries.set(name, {
            size: stat.size,
            mtimeMs: stat.mtimeMs,
            atimeMs: Date.now(),
          });
          await fs.unlink(sourcePath).catch(() => {});
          await prune();
          return { path: target, stat };
        } catch {
          return null;
        } finally {
          await fs.unlink(temporary).catch(() => {});
        }
      });
    },
  };
}

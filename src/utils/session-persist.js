import { reconcileBatchExport } from "./batch-export.js";
import { persistWatermark, restoreWatermark } from "./sanitize-preset.js";
import { swallow } from "./swallow.js";
import { normalizeVideoSettings } from "../../shared/video-settings.js";
import { parseCompositionDocument } from "../../shared/composition-document.js";
import { signatureOf } from "./editing-signature.js";

export const SESSION_PERSIST_KEY = "beru-queue-session";
const SESSION_PERSIST_VERSION = 2;
const FRAGMENT_PREFIX = `${SESSION_PERSIST_KEY}:`;
const EXCEL_FRAGMENT = "excel";
const PERSIST_DELAY_MS = 400;

function sanitizeQueueItem(item) {
  if (!item?.path) return null;
  return {
    path: item.path,
    src: item.src,
    filename: item.filename,
    width: item.width || 0,
    height: item.height || 0,
    sourceWidth: item.sourceWidth || 0,
    sourceHeight: item.sourceHeight || 0,
    duration: item.duration || 0,
    pixFmt: item.pixFmt || "",
    frameRate: item.frameRate || 0,
    videoCodec: item.videoCodec || "",
    audioCodec: item.audioCodec || "",
    audioChannels: item.audioChannels || 0,
    trimStart: item.trimStart ?? null,
    trimEnd: item.trimEnd ?? null,
    operations: item.operations || [],
    customOutputName: item.customOutputName || "",
    ...normalizeVideoSettings(item),
  };
}

function restoreQueueItem(item) {
  return {
    ...item,
    ...normalizeVideoSettings(item),
    status: "idle",
    progress: 0,
    error: null,
    thumbnail: null,
  };
}

const asArray = (value) => (Array.isArray(value) ? value : []);
const symmetric = (normalize) => ({ save: normalize, restore: normalize });

const SESSION_PERSIST_FIELDS = {
  composition: symmetric(parseCompositionDocument),
  queue: {
    save: (items) => (Array.isArray(items) ? items : []).map(sanitizeQueueItem).filter(Boolean),
    restore: (items) =>
      (Array.isArray(items) ? items : []).filter((item) => item?.path).map(restoreQueueItem),
  },
  outputDir: symmetric((v) => v || null),
  templateRegions: symmetric(asArray),
  selectedTemplateRegionId: symmetric((v) => v ?? null),
  nextRegionLabel: symmetric((v) => v ?? 1),
  excelPath: symmetric((v) => v || null),
  excelHeaders: symmetric(asArray),
  excelRows: symmetric(asArray),
  excelMapping: symmetric((v) => v || { idColumn: null, columns: {} }),
  watermark: { save: persistWatermark, restore: restoreWatermark, optional: true },
};

export const SESSION_PERSIST_KEYS = Object.keys(SESSION_PERSIST_FIELDS);

function digestPart(value, seed) {
  let hash = seed >>> 0;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function digestText(value) {
  const text = String(value ?? "");
  return digestPart(text, 2166136261) + digestPart(text, 2166136261 ^ 0x9e3779b9);
}

function shortPathHash(filePath) {
  return digestText(String(filePath ?? "")).slice(0, 12);
}

function fragmentKey(id, digest) {
  return `${FRAGMENT_PREFIX}${id}${digest ? `:${digest}` : ""}`;
}

function storageKeys(storage) {
  if (!storage || typeof storage.key !== "function" || typeof storage.length !== "number")
    return [];
  const keys = [];
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index);
    if (typeof key === "string") keys.push(key);
  }
  return keys;
}

function isQuotaError(error) {
  return (
    error?.name === "QuotaExceededError" ||
    error?.name === "NS_ERROR_DOM_QUOTA_REACHED" ||
    error?.code === 22 ||
    error?.code === 1014
  );
}

export function hasUnexportedWork(state) {
  let outputPaths;
  return (state?.queue || []).some((item, index) => {
    if (item.status !== "done") return true;
    if (!item.exportSignature) return false;
    outputPaths ??= state.outputPathsForAll?.() || [];
    const signature = signatureOf(item, {
      index,
      outputPath: outputPaths[index] ?? item.exportedOutputPath,
      encodeProfile: state.encodeProfile,
      watermark: state.watermark?.enabled ? state.watermark : null,
    });
    return signature !== item.exportSignature;
  });
}

export function hasPersistedFieldChanged(state, prev) {
  return SESSION_PERSIST_KEYS.some((key) => state[key] !== prev[key]);
}

function savedField(state, key, cache) {
  const source = state?.[key];
  if (cache && cache.has(key)) {
    const cached = cache.get(key);
    if (Object.is(cached.source, source)) return cached.saved;
  }
  const saved = SESSION_PERSIST_FIELDS[key].save(source);
  cache?.set(key, { source, saved });
  return saved;
}

export function buildSessionSnapshot(state, fieldCache = null) {
  const snapshot = { version: 1 };
  for (const key of SESSION_PERSIST_KEYS) {
    snapshot[key] = savedField(state, key, fieldCache);
  }
  return snapshot.queue.length === 0 && !snapshot.composition?.entries.length ? null : snapshot;
}

export function parseSessionSnapshot(raw) {
  const legacy = Array.isArray(raw);
  const source = legacy ? {} : raw;
  const queue = SESSION_PERSIST_FIELDS.queue.restore(legacy ? raw : source?.queue);
  if (queue.length === 0 && !parseCompositionDocument(source?.composition)?.entries.length)
    return null;

  const restored = { queue, selectedIdx: queue.length ? 0 : -1 };
  for (const key of SESSION_PERSIST_KEYS) {
    if (key === "queue") continue;
    const field = SESSION_PERSIST_FIELDS[key];
    const value = field.restore(source?.[key]);
    if (field.optional && !value) continue;
    restored[key] = value;
  }

  return { ...restored, ...reconcileBatchExport(restored).patch };
}

function defaultSessionStorage() {
  try {
    return typeof sessionStorage !== "undefined" ? sessionStorage : null;
  } catch {
    return null;
  }
}

/**
 * Session persistence module: owns the snapshot, dirty detection, incremental
 * fragment writes and flush scheduling. `beru-queue-session` is the v2 manifest;
 * fragments live under its prefix (one per QueueItem plus excelRows).
 */
export function createSessionPersistence({
  storage = defaultSessionStorage(),
  delayMs = PERSIST_DELAY_MS,
  warn = swallow,
} = {}) {
  const fieldCache = new Map();
  let lastManifestDigest = null;
  let lastDigests = new Map();
  let writtenItemRefs = new Map();
  let lastExcelRef = null;
  let timer = null;
  let failureLogged = false;

  function clearTimer() {
    if (timer != null) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function reset() {
    clearTimer();
    fieldCache.clear();
    lastManifestDigest = null;
    lastDigests = new Map();
    writtenItemRefs = new Map();
    lastExcelRef = null;
    failureLogged = false;
  }

  function purgeOrphans(current = JSON.parse(storage.getItem(SESSION_PERSIST_KEY) || "null")) {
    const keep = new Set(
      Object.entries(current?.digests || {}).map(([id, digest]) =>
        fragmentKey(id, current.versioned ? digest : null),
      ),
    );
    for (const key of storageKeys(storage)) {
      if (!key.startsWith(FRAGMENT_PREFIX) || keep.has(key)) continue;
      try {
        storage.removeItem(key);
      } catch {}
    }
  }

  function publish(pending, manifestText) {
    for (const { id, text, digest } of pending) {
      storage.setItem(fragmentKey(id, digest), text);
    }
    storage.setItem(SESSION_PERSIST_KEY, manifestText);
  }

  function writeState(state) {
    if (!storage) return;
    try {
      const queue = Array.isArray(state?.queue) ? state.queue : [];
      const composition = savedField(state, "composition", fieldCache);
      if (queue.length === 0 && !composition?.entries?.length) {
        storage.removeItem(SESSION_PERSIST_KEY);
        for (const key of storageKeys(storage)) {
          if (key.startsWith(FRAGMENT_PREFIX)) storage.removeItem(key);
        }
        lastManifestDigest = null;
        lastDigests = new Map();
        writtenItemRefs = new Map();
        lastExcelRef = null;
        return;
      }

      const order = [];
      const digests = {};
      const pending = [];
      const nextItemRefs = new Map();
      function collect(id, unchanged, serialize) {
        const previous = lastDigests.get(id);
        if (unchanged && previous) {
          digests[id] = previous;
          return;
        }
        const text = serialize();
        const digest = digestText(text);
        digests[id] = digest;
        if (digest !== previous) pending.push({ id, text, digest });
      }

      for (const item of queue) {
        if (!item?.path) continue;
        const id = `i:${shortPathHash(item.path)}`;
        order.push(id);
        nextItemRefs.set(id, item);
        collect(id, writtenItemRefs.get(id) === item, () =>
          JSON.stringify(sanitizeQueueItem(item)),
        );
      }
      const rows = savedField(state, "excelRows", fieldCache);
      if (rows.length) {
        collect(EXCEL_FRAGMENT, lastExcelRef === rows, () => JSON.stringify(rows));
      }

      const fields = {};
      for (const key of SESSION_PERSIST_KEYS) {
        if (key === "queue" || key === "excelRows") continue;
        fields[key] = savedField(state, key, fieldCache);
      }
      const manifest = {
        version: SESSION_PERSIST_VERSION,
        versioned: true,
        order,
        digests,
        fields,
      };
      const manifestText = JSON.stringify(manifest);
      const manifestDigest = digestText(manifestText);

      if (pending.length === 0 && manifestDigest === lastManifestDigest) {
        writtenItemRefs = nextItemRefs;
        if (state?.excelRows !== lastExcelRef) lastExcelRef = state?.excelRows;
        return;
      }

      // The old manifest must keep pointing to immutable fragments until publication succeeds.
      try {
        publish(pending, manifestText);
      } catch (error) {
        if (!isQuotaError(error)) throw error;
        purgeOrphans();
        publish(pending, manifestText);
      }
      lastManifestDigest = manifestDigest;
      lastDigests = new Map(Object.entries(digests));
      writtenItemRefs = nextItemRefs;
      lastExcelRef = state?.excelRows;
      purgeOrphans(manifest);
      failureLogged = false;
    } catch (error) {
      if (!failureLogged) {
        failureLogged = true;
        warn("Session persist", error);
      }
    }
  }

  function restore() {
    try {
      if (!storage) return null;
      const raw = storage.getItem(SESSION_PERSIST_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parseSessionSnapshot(parsed);
      if (parsed?.version === 2 && Array.isArray(parsed.order)) {
        const read = (id) => {
          const digest = parsed.digests?.[id];
          if (!digest) throw new Error("Missing session fragment digest");
          const text = storage.getItem(fragmentKey(id, parsed.versioned ? digest : null));
          if (!text || digestText(text) !== digest) throw new Error("Invalid session fragment");
          return JSON.parse(text);
        };
        const restored = parseSessionSnapshot({
          ...parsed.fields,
          queue: parsed.order.map(read),
          excelRows: parsed.digests?.[EXCEL_FRAGMENT] ? read(EXCEL_FRAGMENT) : [],
        });
        if (restored && parsed.versioned) {
          lastManifestDigest = digestText(raw);
          lastDigests = new Map(Object.entries(parsed.digests));
          writtenItemRefs = new Map(
            restored.queue.map((item, index) => [parsed.order[index], item]),
          );
          lastExcelRef = restored.excelRows;
        }
        return restored;
      }
      return parseSessionSnapshot(parsed);
    } catch {
      return null;
    }
  }

  function resolveState(state) {
    return typeof state === "function" ? state() : state;
  }

  function write(state) {
    writeState(resolveState(state));
  }

  function flush(state) {
    clearTimer();
    if (!storage) return;
    writeState(resolveState(state));
  }

  function schedule(state) {
    clearTimer();
    timer = setTimeout(() => {
      timer = null;
      writeState(resolveState(state));
    }, delayMs);
  }

  function connect(store) {
    const unsubscribe = store.subscribe((state, prev) => {
      if (hasPersistedFieldChanged(state, prev)) schedule(() => store.getState());
    });
    const flushNow = () => flush(() => store.getState());
    const onVisibility = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") flushNow();
    };
    const hasWindow = typeof window !== "undefined";
    if (hasWindow && typeof window.addEventListener === "function") {
      window.addEventListener("beforeunload", flushNow);
    }
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener("visibilitychange", onVisibility);
    }
    return () => {
      unsubscribe();
      clearTimer();
      if (hasWindow && typeof window.removeEventListener === "function") {
        window.removeEventListener("beforeunload", flushNow);
      }
      if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
    };
  }

  return { restore, write, schedule, flush, connect, reset };
}

let defaultPersistence = null;

function getDefaultPersistence() {
  defaultPersistence ||= createSessionPersistence();
  return defaultPersistence;
}

export function readSessionSnapshotFromStorage(storage = defaultSessionStorage()) {
  if (storage === defaultSessionStorage()) return getDefaultPersistence().restore();
  return createSessionPersistence({ storage }).restore();
}

export function writeSessionSnapshotToStorage(state, storage = defaultSessionStorage()) {
  if (storage === defaultSessionStorage()) {
    getDefaultPersistence().write(state);
    return;
  }
  createSessionPersistence({ storage }).write(state);
}

export function resetSessionWriteCache() {
  defaultPersistence?.reset();
  defaultPersistence = null;
}

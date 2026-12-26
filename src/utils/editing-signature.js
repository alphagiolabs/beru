import { buildExportJob } from "./export-pipeline.js";

const VOLATILE_FIELDS = new Set([
  "status",
  "progress",
  "error",
  "thumbnail",
  "exportSignature",
  "exportedOutputPath",
  "exportedOutputStat",
]);

const snapshotCache = new WeakMap();
const signatureCache = new WeakMap();

/** Editing fields of a QueueItem without volatile run state or outputs. */
export function editingSnapshot(item) {
  if (!item || typeof item !== "object") return item;
  const cached = snapshotCache.get(item);
  if (cached) return cached;
  const snapshot = {};
  for (const key of Object.keys(item)) {
    if (!VOLATILE_FIELDS.has(key)) snapshot[key] = item[key];
  }
  snapshotCache.set(item, snapshot);
  return snapshot;
}

/**
 * Editing signature of a QueueItem in context. Always exactly JSON.stringify of
 * the Job buildExportJob produces, memoized per item reference and context.
 */
export function signatureOf(item, context = {}) {
  if (!item) return null;
  const index = context.index ?? 0;
  const entry = signatureCache.get(item);
  if (
    entry &&
    entry.index === index &&
    entry.outputPath === context.outputPath &&
    entry.encodeProfile === context.encodeProfile &&
    Object.is(entry.watermark, context.watermark)
  ) {
    return entry.signature;
  }
  return signedExportJob(item, context).signature;
}

export function signedExportJob(item, context) {
  const index = context.index ?? 0;
  const job = buildExportJob(item, index, context);
  if (!job) return null;
  const signature = JSON.stringify(job);
  signatureCache.set(item, {
    index,
    outputPath: context.outputPath,
    encodeProfile: context.encodeProfile,
    watermark: context.watermark,
    signature,
  });
  return { job, signature };
}

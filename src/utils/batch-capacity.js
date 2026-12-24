import { normalizeTransform } from "../../shared/video-transform.js";
import { clipTimeline } from "../../shared/clip-timeline.js";
import { filterOperationsForExport } from "./operation.js";

const CAPACITY_DELOGO_METHODS = new Set(["temporal", "inpaint", "ai"]);
const itemCapacityCache = new WeakMap();
const queueCapacityCache = new WeakMap();
const EMPTY_QUEUE = [];

export function capacityOperationSummary(operations = []) {
  const summary = [];
  for (const op of Array.isArray(operations) ? operations : []) {
    if (!op || op.mode !== "delogo") {
      summary.push(0);
      continue;
    }
    const method = String(op.delogoMethod ?? op.delogo_method ?? "blur").toLowerCase();
    if (!CAPACITY_DELOGO_METHODS.has(method)) {
      summary.push(0);
      continue;
    }
    const start = op.startTime ?? op.start_time;
    const end = op.endTime ?? op.end_time;
    if (start != null && end != null) {
      const from = Number(start);
      const to = Number(end);
      if (Number.isFinite(from) && Number.isFinite(to) && to <= from) {
        summary.push(0);
        continue;
      }
    }
    const region = op.region || {};
    summary.push({
      m: method,
      r: [
        Number(region.x) || 0,
        Number(region.y) || 0,
        Number(region.w) || 0,
        Number(region.h) || 0,
      ],
      f: op.edgeFeather ?? op.edge_feather ?? null,
      q: op.temporalRadius ?? op.temporal_radius ?? null,
    });
  }
  return summary;
}

function requiresEncode(item, sourceHeight) {
  const transform = normalizeTransform(item.transform);
  const timing = clipTimeline(item);
  const duration = Number(item.duration) || 0;
  const trimmed =
    duration > 0 && timing.end > timing.start && (timing.start > 0 || timing.end < duration);
  return (
    transform.rotation !== 0 ||
    transform.flipH ||
    transform.flipV ||
    transform.outputWidth != null ||
    (transform.outputHeight != null &&
      (sourceHeight <= 0 || transform.outputHeight < sourceHeight)) ||
    timing.rate !== 1 ||
    timing.repeatCount !== 1 ||
    trimmed
  );
}

function itemCapacity(item) {
  if (item && typeof item === "object") {
    const cached = itemCapacityCache.get(item);
    if (cached) return cached;
  }
  const w = Number(item?.sourceWidth || item?.width || 0) || 0;
  const h = Number(item?.sourceHeight || item?.height || 0) || 0;
  const entry = {
    videoCodec: item?.videoCodec || "",
    pixFmt: item?.pixFmt || "",
    sourceWidth: w,
    sourceHeight: h,
  };
  const operations = filterOperationsForExport(item?.operations);
  if (operations.length) {
    entry.operations = capacityOperationSummary(operations);
  }
  const result = {
    entry,
    sourcePixels: w > 0 && h > 0 ? w * h : 0,
    filters: operations.length > 0 || requiresEncode(item || {}, h),
    json: JSON.stringify(entry),
  };
  if (item && typeof item === "object") itemCapacityCache.set(item, result);
  return result;
}

function capacityFor(queue, templateRegions, watermark) {
  const list = Array.isArray(queue) ? queue : EMPTY_QUEUE;
  const cached = queueCapacityCache.get(list);
  if (cached && cached.templateRegions === templateRegions && cached.watermark === watermark) {
    return cached;
  }

  let maxSourcePixels = 0;
  let hasVideoFilters =
    (Array.isArray(templateRegions) && templateRegions.length > 0) || watermark?.enabled === true;
  const jobs = [];
  const parts = [];
  for (const item of list) {
    const info = itemCapacity(item);
    maxSourcePixels = Math.max(maxSourcePixels, info.sourcePixels);
    hasVideoFilters ||= info.filters;
    jobs.push(info.entry);
    parts.push(info.json);
  }
  const result = {
    templateRegions,
    watermark,
    input: { queueLength: list.length, maxSourcePixels, hasVideoFilters, jobs },
    fingerprint: `${list.length}|${maxSourcePixels}|${hasVideoFilters ? 1 : 0}|${parts.join("\u001f")}`,
  };
  queueCapacityCache.set(list, result);
  return result;
}

export function queueCapacityInput(queue, templateRegions, watermark) {
  return capacityFor(queue, templateRegions, watermark).input;
}

export function capacityFingerprint(queue, templateRegions, watermark) {
  return capacityFor(queue, templateRegions, watermark).fingerprint;
}

export const capacityJobsSignature = capacityFingerprint;

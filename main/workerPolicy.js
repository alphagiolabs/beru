import policy from "../resources/worker-policy.json" with { type: "json" };
import os from "os";
import {
  ENCODE_PROFILES,
  normalizeEncodeProfile,
  profileAllowsHardware,
  getEffectiveHwEncoder,
} from "./encodeProfiles.js";

const MAX_BATCH_WORKERS = policy.maxWorkers;
const RAM_PER_JOB_MB = policy.ramPerJobMb;
const X264_PRESET_RAM_MULT = policy.x264PresetRamMultipliers;
const HEAVY_DECODE_CODECS = new Set(policy.heavyDecodeCodecs);
const HIGH_BIT_DEPTH_TOKENS = policy.highBitDepthTokens;
const ENCODER_CAPS = policy.encoderCaps;
const PATCH = policy.patchMemory;
const MIB = 1024 * 1024;
const PATCH_METHODS = new Set(["temporal", "inpaint", "ai"]);

function roundHalfEven(value) {
  const floor = Math.floor(value);
  const diff = value - floor;
  if (diff > 0.5) return floor + 1;
  if (diff < 0.5) return floor;
  return floor % 2 === 0 ? floor : floor + 1;
}

function regionToPixels(region, videoW, videoH) {
  if (!Array.isArray(region) || region.length < 4) return null;
  const [x, y, w, h] = region.map(Number);
  if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) return null;
  const normalized =
    videoW > 0 &&
    videoH > 0 &&
    x >= 0 &&
    x <= 1 &&
    y >= 0 &&
    y <= 1 &&
    w <= 1 &&
    h <= 1 &&
    (w < 1 || h < 1);
  if (normalized) {
    const px = Math.max(0, roundHalfEven(x * videoW));
    const py = Math.max(0, roundHalfEven(y * videoH));
    return {
      x: px,
      y: py,
      w: Math.max(1, Math.min(videoW - px, roundHalfEven(w * videoW))),
      h: Math.max(1, Math.min(videoH - py, roundHalfEven(h * videoH))),
    };
  }
  const px = Math.max(0, roundHalfEven(x));
  const py = Math.max(0, roundHalfEven(y));
  return {
    x: px,
    y: py,
    w:
      videoW > 0
        ? Math.max(1, Math.min(videoW - px, roundHalfEven(w)))
        : Math.max(1, roundHalfEven(w)),
    h:
      videoH > 0
        ? Math.max(1, Math.min(videoH - py, roundHalfEven(h)))
        : Math.max(1, roundHalfEven(h)),
  };
}

function coerceInt(value, fallback, lo, hi) {
  let parsed;
  if (value == null) parsed = fallback;
  else {
    const number = Number(value);
    parsed = Number.isFinite(number) ? Math.trunc(number) : fallback;
  }
  return Math.max(lo, Math.min(hi, parsed));
}

function textureWorkerMb(pixels) {
  return (
    PATCH.textureWorkerBaseMb +
    Math.floor((pixels * PATCH.textureWorkerBytesPerPixel + MIB - 1) / MIB)
  );
}

function patchBufferMb(pixels, motionPixels, radius) {
  const window = Math.min(
    PATCH.frameWindowBudgetMb * MIB,
    (2 * radius + 1) * motionPixels * PATCH.motionBytesPerPixel,
  );
  return Math.floor((pixels * PATCH.patchBytesPerPixel + window + MIB - 1) / MIB);
}

export function estimatePatchMemoryMb(operations = [], width = 0, height = 0) {
  let peak = 0;
  let largestWorker = 0;
  const buffers = [];
  for (const raw of Array.isArray(operations) ? operations : []) {
    if (!raw || typeof raw !== "object") {
      buffers.length = 0;
      largestWorker = 0;
      continue;
    }
    const method = String(raw.m ?? raw.method ?? "").toLowerCase();
    if (!PATCH_METHODS.has(method)) {
      buffers.length = 0;
      largestWorker = 0;
      continue;
    }
    const box = regionToPixels(raw.r ?? raw.region, width, height);
    if (!box) continue;
    const { w, h } = box;
    const border =
      Math.max(
        PATCH.minEdgeFeather,
        coerceInt(
          raw.f ?? raw.feather,
          PATCH.defaultEdgeFeather,
          PATCH.minEdgeFeather,
          PATCH.maxEdgeFeather,
        ),
      ) + 1;
    const area = (pad) => {
      const dx = w + 2 * (border + pad);
      const dy = h + 2 * (border + pad);
      return Math.min(PATCH.maxPatchPixels, Math.min(width || dx, dx) * Math.min(height || dy, dy));
    };
    if (method === "ai") {
      peak = Math.max(
        peak,
        PATCH.aiInferenceMb +
          Math.floor((area(PATCH.aiContext) * PATCH.aiBytesPerPixel + MIB - 1) / MIB),
      );
      buffers.length = 0;
      largestWorker = 0;
      continue;
    }
    const motion = area(PATCH.motionPad);
    let pixels = motion;
    let radius = coerceInt(
      raw.q ?? raw.radius,
      PATCH.defaultTemporalRadius,
      PATCH.minTemporalRadius,
      PATCH.maxTemporalRadius,
    );
    if (method === "inpaint") {
      pixels = area(PATCH.inpaintPadBase + Math.floor(Math.min(w, h) / 2));
      largestWorker = Math.max(largestWorker, textureWorkerMb(pixels));
      radius = PATCH.inpaintRadius;
    }
    buffers.push(patchBufferMb(pixels, motion, radius));
    if (buffers.length > PATCH.maxParallelPatches) {
      const smallest = Math.min(...buffers);
      buffers.splice(buffers.indexOf(smallest), 1);
    }
    peak = Math.max(
      peak,
      buffers.reduce((sum, value) => sum + value, 0) + PATCH.maxTextureWorkers * largestWorker,
    );
  }
  return peak;
}

function getAvailableRamMb() {
  try {
    return Math.max(0, Math.floor(os.freemem() / (1024 * 1024)));
  } catch {
    return 0;
  }
}

export function estimateJobRamMb({
  hwEncoder = null,
  hasVideoFilters = false,
  encodeProfile = "balanced",
  sourcePixels = 0,
  speedPreset = null,
  videoCodec = "",
  pixFmt = "",
  sourceWidth = 0,
  sourceHeight = 0,
  operations = [],
} = {}) {
  const profile = normalizeEncodeProfile(encodeProfile);
  const hardwareAllowed = profileAllowsHardware(profile);
  let key;
  if (hasVideoFilters && !hardwareAllowed) key = "software";
  else if (hwEncoder === "h264_nvenc") key = "nvenc";
  else if (hwEncoder === "h264_qsv") key = "qsv";
  else if (hwEncoder === "h264_amf") key = "amf";
  else if (hwEncoder === "h264_mf") key = "mf";
  else key = "software";

  let perJob = RAM_PER_JOB_MB[key];
  if (key === "software") {
    const preset = String(speedPreset || ENCODE_PROFILES[profile]?.preset || "fast")
      .trim()
      .toLowerCase();
    perJob = Math.floor(perJob * (X264_PRESET_RAM_MULT[preset] ?? 1.0));
  }
  const codec = String(videoCodec || "").toLowerCase();
  if (HEAVY_DECODE_CODECS.has(codec))
    perJob = Math.floor(perJob * policy.ramMultipliers.heavyDecode);
  const pix = String(pixFmt || "").toLowerCase();
  if (HIGH_BIT_DEPTH_TOKENS.some((t) => pix.includes(t)))
    perJob = Math.floor(perJob * policy.ramMultipliers.highBitDepth);
  if (hasVideoFilters) perJob = Math.floor(perJob * policy.ramMultipliers.filters);
  if (!hardwareAllowed || (profile === "quality" && !hwEncoder))
    perJob = Math.floor(perJob * policy.ramMultipliers.softwareQuality);

  let pixels = Number(sourcePixels) || 0;
  const w = Number(sourceWidth) || 0;
  const h = Number(sourceHeight) || 0;
  if (w > 0 && h > 0) pixels = w * h;
  if (pixels >= 3840 * 2160) perJob = Math.floor(perJob * policy.ramMultipliers.ultraHd);
  else if (pixels >= 1920 * 1080) perJob = Math.floor(perJob * policy.ramMultipliers.fullHd);
  return Math.max(policy.minimumJobRamMb, perJob) + estimatePatchMemoryMb(operations, w, h);
}

function perJobRamFor({ hwEncoder, hasVideoFilters, encodeProfile, maxSourcePixels, jobs }) {
  const entries = Array.isArray(jobs) ? jobs.filter((j) => j && typeof j === "object") : [];
  if (entries.length > 0) {
    return Math.max(
      ...entries.map((j) => estimateJobRamMb({ hwEncoder, hasVideoFilters, encodeProfile, ...j })),
    );
  }
  return estimateJobRamMb({
    hwEncoder,
    hasVideoFilters,
    encodeProfile,
    sourcePixels: maxSourcePixels,
  });
}

function memoryCapWorkers({
  hwEncoder = null,
  maxSourcePixels = 0,
  desiredWorkers,
  hasVideoFilters = false,
  encodeProfile = "balanced",
  jobs = [],
  availableRamMb = null,
  perJobRamMb = null,
} = {}) {
  const avail = availableRamMb != null ? availableRamMb : getAvailableRamMb();
  if (avail <= 0) return desiredWorkers;
  const perJob =
    perJobRamMb != null
      ? perJobRamMb
      : perJobRamFor({ hwEncoder, hasVideoFilters, encodeProfile, maxSourcePixels, jobs });
  const cap = Math.max(1, Math.floor((avail * policy.memoryBudgetFraction) / perJob));
  return Math.max(1, Math.min(cap, desiredWorkers, MAX_BATCH_WORKERS));
}

export function planCapacity({
  hwEncoder = null,
  jobCount = 1,
  maxSourcePixels = 0,
  mode = "balanced",
  explicitWorkers = 0,
  hasVideoFilters = false,
  encodeProfile = "balanced",
  jobEntries = [],
  availableRamMb = null,
} = {}) {
  const jobs = Math.max(1, Math.floor(Number(jobCount) || 1));
  const explicit = Math.floor(Number(explicitWorkers) || 0);
  const m = ENCODER_CAPS[mode] ? mode : "balanced";
  const caps = ENCODER_CAPS[m];
  const cpus = os.cpus()?.length || 4;
  const profile = normalizeEncodeProfile(encodeProfile);
  const effectiveHwEncoder = getEffectiveHwEncoder(profile, hwEncoder);
  const perJobRamMb = perJobRamFor({
    hwEncoder: effectiveHwEncoder,
    hasVideoFilters,
    encodeProfile: profile,
    maxSourcePixels,
    jobs: jobEntries,
  });
  if (explicit > 0) {
    return {
      workers: Math.max(1, Math.min(explicit, jobs, MAX_BATCH_WORKERS)),
      perJobRamMb,
      encoder: effectiveHwEncoder,
      mode: m,
      reason: "explicit",
    };
  }
  let workers;
  if (effectiveHwEncoder) {
    const cap = caps[effectiveHwEncoder] ?? caps.h264_nvenc;
    workers = Math.max(1, Math.min(cap, jobs));
  } else if (m === "conservative") {
    workers = Math.max(1, Math.min(Math.max(2, cpus - 1), 6, jobs));
  } else {
    const cpuCap = Math.min(Math.max(2, cpus - 2), 8);
    workers = Math.max(1, Math.min(cpuCap, jobs));
  }

  if (maxSourcePixels >= 3840 * 2160) {
    workers = Math.min(workers, 2);
  }

  const qualitySoftwareFilters = profile === "quality" && !effectiveHwEncoder;
  if (hasVideoFilters && (!profileAllowsHardware(profile) || qualitySoftwareFilters)) {
    workers = Math.min(workers, 2);
  } else if (hasVideoFilters && maxSourcePixels >= 1920 * 1080) {
    workers = Math.min(workers, Math.max(3, Math.min(6, cpus - 4)));
  }

  workers = memoryCapWorkers({
    hwEncoder: effectiveHwEncoder,
    maxSourcePixels,
    desiredWorkers: workers,
    hasVideoFilters,
    encodeProfile: profile,
    jobs: jobEntries,
    availableRamMb,
    perJobRamMb,
  });

  let reason;
  if (effectiveHwEncoder === "h264_mf") reason = "mf_single";
  else if (effectiveHwEncoder) reason = m === "balanced" ? "gpu_balanced" : "gpu_conservative";
  else if (m === "balanced") reason = "cpu_balanced";
  else reason = "cpu";
  return { workers, perJobRamMb, encoder: effectiveHwEncoder, mode: m, reason };
}

export function resolveBatchWorkers(options = {}) {
  return planCapacity(options).workers;
}

export function recommendBatchWorkers(opts = {}) {
  const profile = normalizeEncodeProfile(opts.encodeProfile);
  const encoder = getEffectiveHwEncoder(profile, opts.hwEncoder || null);
  const mode = opts.mode === "conservative" ? "conservative" : "balanced";
  const plan = planCapacity({ ...opts, hwEncoder: encoder, encodeProfile: profile });
  let reason = "cpu";
  if (encoder === "h264_mf") {
    reason = "mf_single";
  } else if (encoder) {
    reason = mode === "balanced" ? "gpu_balanced" : "gpu_conservative";
  } else if (mode === "balanced") {
    reason = "cpu_balanced";
  }
  return { recommended: plan.workers, encoder: plan.encoder, mode, reason };
}

const WIN_ENCODER_PRIORITY = ["h264_nvenc", "h264_qsv", "h264_mf", "h264_amf"];

export function pickHwEncoderFromEncodersText(text) {
  if (!text || typeof text !== "string") return null;
  for (const enc of WIN_ENCODER_PRIORITY) {
    if (text.includes(enc)) return enc;
  }
  return null;
}

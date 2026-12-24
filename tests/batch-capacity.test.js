import { describe, it, expect } from "vitest";
import {
  queueCapacityInput,
  capacityJobsSignature,
  capacityFingerprint,
} from "../src/utils/batch-capacity.js";

describe("queueCapacityInput", () => {
  it("uses queue length and source pixels", () => {
    const input = queueCapacityInput(
      [
        { sourceWidth: 1920, sourceHeight: 1080, operations: [], videoCodec: "h264" },
        { width: 1280, height: 720, operations: [], videoCodec: "hevc", pixFmt: "yuv420p10le" },
      ],
      [],
    );
    expect(input.queueLength).toBe(2);
    expect(input.maxSourcePixels).toBe(1920 * 1080);
    expect(input.hasVideoFilters).toBe(false);
    expect(input.jobs).toEqual([
      { videoCodec: "h264", pixFmt: "", sourceWidth: 1920, sourceHeight: 1080 },
      { videoCodec: "hevc", pixFmt: "yuv420p10le", sourceWidth: 1280, sourceHeight: 720 },
    ]);
  });

  it("flags filters when an existing item gains operations", () => {
    const before = queueCapacityInput([{ width: 1920, height: 1080, operations: [] }], []);
    const after = queueCapacityInput(
      [{ width: 1920, height: 1080, operations: [{ mode: "blur" }] }],
      [],
    );
    expect(before.hasVideoFilters).toBe(false);
    expect(after.hasVideoFilters).toBe(true);
    expect(after.queueLength).toBe(before.queueLength);
    expect(after.maxSourcePixels).toBe(before.maxSourcePixels);
  });

  it("flags filters from template regions even with an empty queue", () => {
    const input = queueCapacityInput([], [{ id: "r1" }]);
    expect(input.queueLength).toBe(0);
    expect(input.hasVideoFilters).toBe(true);
  });

  it("changes the capacity signature for an encode edit without Operations", () => {
    const base = { width: 1920, height: 1080, duration: 10, operations: [] };
    const edited = {
      ...base,
      transform: { outputWidth: 1080, outputHeight: 1920, fitMode: "crop" },
    };
    expect(queueCapacityInput([edited]).hasVideoFilters).toBe(true);
    expect(capacityJobsSignature([edited])).not.toBe(capacityJobsSignature([base]));
  });

  it("includes codec and pixel format in the signature but ignores volatile file fields", () => {
    const base = { width: 1920, height: 1080, duration: 10, operations: [], videoCodec: "h264" };
    const same = { ...base, path: "C:/other.mp4", filename: "other.mp4", status: "done" };
    const otherCodec = { ...base, videoCodec: "hevc" };
    const otherPixFmt = { ...base, pixFmt: "yuv420p10le" };
    expect(capacityJobsSignature([same])).toBe(capacityJobsSignature([base]));
    expect(capacityJobsSignature([otherCodec])).not.toBe(capacityJobsSignature([base]));
    expect(capacityJobsSignature([otherPixFmt])).not.toBe(capacityJobsSignature([base]));
  });

  it("tracks an enabled watermark and preserves identity for a resize that cannot enlarge", () => {
    const queue = [
      { width: 1920, height: 1080, operations: [], transform: { outputHeight: 2160 } },
    ];
    expect(queueCapacityInput(queue).hasVideoFilters).toBe(false);
    expect(queueCapacityInput(queue, [], { enabled: true }).hasVideoFilters).toBe(true);
    expect(capacityJobsSignature(queue, [], { enabled: true })).not.toBe(
      capacityJobsSignature(queue),
    );
  });
});

describe("capacity summary and fingerprint", () => {
  it("keeps adjacent Inpaint operations together across omitted export placeholders", () => {
    const patch = {
      mode: "delogo",
      delogoMethod: "inpaint",
      region: { x: 0.1, y: 0.2, w: 0.2, h: 0.1 },
    };
    const next = { ...patch, region: { ...patch.region, x: 0.7 } };
    const video = { width: 1920, height: 1080, operations: [patch, next] };
    const placeholders = [{ mode: "text", text: " " }, { mode: "image" }, { mode: "datetime" }];
    const withEmpty = { ...video, operations: [patch, ...placeholders, next] };
    expect(queueCapacityInput([withEmpty])).toEqual(queueCapacityInput([video]));
    expect(capacityFingerprint([withEmpty])).toBe(capacityFingerprint([video]));
  });

  it("sends a compact ordered operation summary that preserves adjacency groups", () => {
    const item = {
      width: 1920,
      height: 1080,
      operations: [
        { mode: "text", text: "hola", region: { x: 0.1, y: 0.1, w: 0.2, h: 0.1 } },
        {
          mode: "delogo",
          delogoMethod: "temporal",
          temporalRadius: 4,
          edgeFeather: 6,
          region: { x: 0.1, y: 0.1, w: 0.2, h: 0.1 },
        },
        { mode: "delogo", delogoMethod: "blur", region: { x: 0, y: 0, w: 0.1, h: 0.1 } },
        {
          mode: "delogo",
          delogoMethod: "inpaint",
          region: { x: 0, y: 0, w: 0.1, h: 0.1 },
        },
      ],
    };
    const input = queueCapacityInput([item]);
    expect(input.jobs[0].operations).toEqual([
      0,
      { m: "temporal", r: [0.1, 0.1, 0.2, 0.1], f: 6, q: 4 },
      0,
      { m: "inpaint", r: [0, 0, 0.1, 0.1], f: null, q: null },
    ]);
    const editedText = {
      ...item,
      operations: [{ ...item.operations[0], text: "otro" }, ...item.operations.slice(1)],
    };
    expect(capacityJobsSignature([editedText])).toBe(capacityJobsSignature([item]));
  });

  it("does not revisit the same immutable queue for unrelated store updates", () => {
    const item = { width: 640, height: 480 };
    let reads = 0;
    const queue = [item];
    Object.defineProperty(queue, 0, {
      get() {
        reads++;
        return item;
      },
    });
    const regions = [];
    const watermark = { enabled: false };
    const first = capacityFingerprint(queue, regions, watermark);
    const initialReads = reads;
    expect(capacityFingerprint(queue, regions, watermark)).toBe(first);
    expect(queueCapacityInput(queue, regions, watermark).jobs).toHaveLength(1);
    expect(reads).toBe(initialReads);
    expect(capacityFingerprint(queue, regions, { enabled: true })).not.toBe(first);
  });

  it("derives the signature from cached per-item entries without rescanning", () => {
    const base = {
      path: "C:/videos/a.mp4",
      width: 1920,
      height: 1080,
      operations: [
        { mode: "delogo", delogoMethod: "inpaint", region: { x: 0.1, y: 0.1, w: 0.2, h: 0.1 } },
      ],
    };
    const first = capacityFingerprint([base]);
    const progressed = capacityFingerprint([{ ...base, status: "processing", progress: 40 }]);
    expect(progressed).toBe(first);
    const moved = capacityFingerprint([
      {
        ...base,
        operations: [{ ...base.operations[0], region: { x: 0.2, y: 0.1, w: 0.2, h: 0.1 } }],
      },
    ]);
    expect(moved).not.toBe(first);
  });
});

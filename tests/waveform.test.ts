import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { WaveformService } from "../src/analytics/WaveformService.js";
import { analyzeChannel, statistics } from "../src/analytics/WaveformMath.js";
import { decimateWaveform } from "../src/analytics/WaveformReport.js";
import { analyzeWaveformSchema, compareWaveformsSchema, MAX_WAVEFORM_BYTES, stepResponseSchema } from "../src/analytics/WaveformSchemas.js";
import { AtomicArtifactWriter } from "../src/artifacts/AtomicArtifactWriter.js";
import { DebugSessionManager } from "../src/debug/DebugSessionManager.js";
import { LoadedProgramRegistry } from "../src/debug/LoadedProgramRegistry.js";
import { MockDebugAdapter } from "../src/adapters/MockDebugAdapter.js";
import { createC2000ToolInvoker, definitionsForDynamicExposure, definitionsForSafetyProfile } from "../src/mcp/tools.js";

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true }))); });
async function fixture(writer?: AtomicArtifactWriter) {
  const root = await mkdtemp(path.join(os.tmpdir(), "c2000-waveform-")); directories.push(root);
  const service = new WaveformService({ filesystem: { allowedReadRoots: [root], allowedWriteRoots: [root] }, writer });
  const write = async (name: string, data: unknown) => { const file = path.join(root, name); await writeFile(file, JSON.stringify(data)); return file; };
  return { root, service, write };
}
function waveform(values: number[], options: { time?: number[]; unit?: string; name?: string; trigger?: number } = {}) {
  return { format: "c2000-waveform", schemaVersion: 1, timeSeconds: options.time ?? values.map((_, index) => index),
    ...(options.trigger === undefined ? {} : { triggerTimeSeconds: options.trigger }),
    channels: [{ name: options.name ?? "voltage", unit: options.unit ?? "V", values }] };
}
function dlog(values: number[], changes: Record<string, unknown> = {}) {
  const status = { state: "READY", writeIndex: 0, triggerIndex: 0, generation: null, sampleRateHz: 1,
    timestamp: "2026-11-29T00:00:00.000Z", monotonicTimestampNs: "1" };
  return { schemaVersion: 1, captureId: "dlog-1", boardId: "board-a", sessionId: "session-a", adapterSessionId: "adapter-a",
    workerInstanceId: "worker-a", workerGeneration: 1, coreId: 0, coreName: "C28xx_CPU1", layout: "structure-of-arrays",
    sampleCount: values.length, exportedSampleCount: values.length, sampleRateHz: 1, sampleRateSource: "user-config", sampleTimeBasis: "configured-relative-time",
    channelMetadata: [{ name: "voltage", symbol: "buffer", type: "float32", unit: "V", resolvedAddress: "0x1000", elementWidthBits: 32,
      elementWidthOctets: 4, addressUnitsPerElement: 2, addressUnitBits: 16, totalAddressUnits: values.length * 2, totalOctets: values.length * 4 }],
    rawIndices: { writeIndex: 0, triggerIndex: 0, writeIndexMeaning: "next-write", triggerIndexMeaning: "trigger-sample" },
    normalizedOrder: values.map((_, index) => index), consistency: { status: "CONSISTENT", attempts: 1, before: status, after: status, changedFields: [] },
    readDurationMs: 1, firmwareHashes: { outSha256: "a".repeat(64), mapSha256: null, source: "session-snapshot" },
    evidenceClassification: "MOCK", captureCompleteness: "COMPLETE", incompleteReason: null,
    sampleIndex: values.map((_, index) => index), relativeTimeSeconds: values.map((_, index) => index), channels: [{ name: "voltage", unit: "V", type: "float32", values }], ...changes };
}

describe("waveform measurements", () => {
  test("computes full-sample RMS, AC RMS, extrema and peak-to-peak", () => {
    expect(statistics([3, 3, 3])).toMatchObject({ sampleCount: 3, mean: 3, rms: 3, acRms: 0, peakToPeak: 0 });
    const measured = statistics([1, 2, 3, 4]);
    expect(measured).toMatchObject({ min: 1, max: 4, mean: 2.5, peakAbsolute: 4, peakToPeak: 3, weighting: "per-sample" });
    expect(measured.rms).toBeCloseTo(Math.sqrt(7.5)); expect(measured.acRms).toBeCloseTo(Math.sqrt(1.25));
    expect(statistics([-1, 1, -1, 1])).toMatchObject({ mean: 0, rms: 1, acRms: 1, peakToPeak: 2 });
    expect(statistics([-1e200, 1e200]).rms).toBe(1e200);
    expect(() => statistics([-1e308, 1e308])).toThrow(/finite numeric range/);
  });

  test.each([
    { initial: 0, target: 10, values: [0, 0, 8, 12, 10.1, 9.9, 10, 10, 10] },
    { initial: 10, target: 0, values: [10, 10, 2, -2, 0.1, -0.1, 0, 0, 0] }
  ])("measures rising/falling step with target $target and a stable observed tail", ({ initial, target, values }) => {
    const step = stepResponseSchema.parse({ initialValue: initial, targetValue: target, stepTimeSeconds: 1 });
    const result = analyzeChannel(values.map((_, index) => index), values, "v", "V", step).step!;
    expect(result.overshootPercent).toBeCloseTo(20); expect(result.overshoot).toBeCloseTo(2);
    expect(result).toMatchObject({ settlingStatus: "OBSERVED", settlingTimeSeconds: 3, observedUntilSeconds: 8 });
  });

  test.each([
    { values: [0, 8, 12, 10], status: "INSUFFICIENT_HOLD" },
    { values: [0, 8, 12, 9], status: "NOT_SETTLED" }
  ])("does not invent settling for $status", ({ values, status }) => {
    const result = analyzeChannel([0, 1, 2, 3], values, "v", "V", stepResponseSchema.parse({ initialValue: 0, targetValue: 10, stepTimeSeconds: 0 })).step!;
    expect(result).toMatchObject({ settlingStatus: status, settlingTimeSeconds: null });
  });

  test("does not infer target or extrapolate a step outside the selected window", () => {
    expect(analyzeChannel([5, 6], [10, 10], "v", "V").step).toBeNull();
    const result = analyzeChannel([5, 6], [10, 10], "v", "V", stepResponseSchema.parse({ initialValue: 0, targetValue: 10, stepTimeSeconds: 1 }));
    expect(result.step).toMatchObject({ settlingStatus: "STEP_NOT_OBSERVED", overshootPercent: null, settlingTimeSeconds: null });
    expect(stepResponseSchema.safeParse({ initialValue: 0, targetValue: 0, stepTimeSeconds: 0 }).success).toBe(false);
  });
});

describe("offline waveform import and comparison", () => {
  test("reads DLOG exports with exact byte hashes and declared time/evidence provenance", async () => {
    const f = await fixture(); const capturePath = await f.write("dlog.json", dlog([0, 1, 2, 3]));
    const { analysis } = await f.service.analyze({ capturePath });
    expect(analysis.source).toMatchObject({ format: "dlog", evidenceClassification: "MOCK", timeBasis: "configured-relative-time", boardId: "board-a", coreId: 0 });
    expect(analysis.source.sha256).toBe(createHash("sha256").update(await readFile(capturePath)).digest("hex"));
    expect(analysis.channels[0]!.statistics.sampleCount).toBe(4);
    expect(await readdir(f.root)).toEqual(["dlog.json"]);
  });

  test.each([
    { captureCompleteness: "INCOMPLETE" }, { consistency: { status: "INCONSISTENT" } },
    { exportedSampleCount: 100 }, { relativeTimeSeconds: [0, 2, 4] }, { normalizedOrder: [0, 0, 0] }
  ])("rejects malformed/incomplete DLOG: %j", async changes => {
    const f = await fixture(); const capturePath = await f.write("bad.json", dlog([1, 2, 3], changes));
    await expect(f.service.analyze({ capturePath })).rejects.toMatchObject({ code: "WaveformInvalid" });
  });

  test.each([
    waveform([1, 2], { time: [0, 0] }), waveform([1, 2], { time: [1, 0] }), waveform([1, 2], { time: [0] }),
    { ...waveform([1, 2]), channels: [{ name: "v", unit: "V", values: [1, null] }] },
    { ...waveform([1, 2]), channels: [...waveform([1, 2]).channels, ...waveform([1, 2]).channels] },
    waveform([1, 2], { trigger: 10 })
  ])("rejects invalid time/channel arrays", async data => {
    const f = await fixture(); const capturePath = await f.write("bad.json", data);
    await expect(f.service.analyze({ capturePath })).rejects.toMatchObject({ code: "WaveformInvalid" });
  });

  test("compares different sample grids with interpolation limited to overlap", async () => {
    const f = await fixture(); const baselinePath = await f.write("base.json", waveform([0, 2, 4], { time: [0, 1, 2] }));
    const candidatePath = await f.write("next.json", waveform([0, 1, 2, 3, 4], { time: [10, 10.5, 11, 11.5, 12] }));
    const { comparison } = await f.service.compare({ baselinePath, candidatePath });
    expect(comparison).toMatchObject({ status: "COMPARED", alignment: { interpolation: "linear-on-union-grid-no-extrapolation" } });
    expect(comparison.channels[0]).toMatchObject({ overlap: { comparedSamples: 5 }, errors: { rmse: 0, maxAbsoluteError: 0, meanError: 0 } });
    const shifted = await f.service.compare({ baselinePath, candidatePath, candidateTimeOffsetSeconds: 1 });
    expect(shifted.comparison.channels[0]!.overlap).toMatchObject({ startSeconds: 1, endSeconds: 2, comparedSamples: 3 });
    const separate = await f.service.compare({ baselinePath, candidatePath, candidateTimeOffsetSeconds: 100 });
    expect(separate.comparison.status).toBe("NOT_COMPARABLE");
  });

  test("detects candidate spikes between baseline samples and uses time-weighted linear error", async () => {
    const f = await fixture(); const baselinePath = await f.write("base.json", waveform([0, 0], { time: [0, 1] }));
    const candidatePath = await f.write("spike.json", waveform([0, 10, 0], { time: [0, 0.5, 1] }));
    const { comparison } = await f.service.compare({ baselinePath, candidatePath, channels: [{ name: "voltage", limits: { maxAbsoluteError: 5 } }] });
    expect(comparison.status).toBe("FAILED");
    expect(comparison.channels[0]!.errors).toMatchObject({ maxAbsoluteError: 10, meanError: 5, weighting: "time-weighted-piecewise-linear" });
    expect(comparison.channels[0]!.errors!.rmse).toBeCloseTo(10 / Math.sqrt(3));
  });

  test("aligns recorded triggers and refuses a missing trigger", async () => {
    const f = await fixture(); const baselinePath = await f.write("base.json", waveform([0, 1, 2], { trigger: 1 }));
    const candidatePath = await f.write("next.json", waveform([0, 1, 2], { time: [10, 11, 12], trigger: 11 }));
    expect((await f.service.compare({ baselinePath, candidatePath, alignment: "trigger" })).comparison.channels[0]!.errors!.rmse).toBe(0);
    const missing = await f.write("missing.json", waveform([0, 1, 2]));
    expect((await f.service.compare({ baselinePath, candidatePath: missing, alignment: "trigger" })).comparison.status).toBe("NOT_COMPARABLE");
  });

  test("requires explicit thresholds for a verdict and handles zero-baseline percentages", async () => {
    const f = await fixture(); const baselinePath = await f.write("base.json", waveform([0, 0, 0]));
    const candidatePath = await f.write("next.json", waveform([1, 1, 1]));
    const passed = await f.service.compare({ baselinePath, candidatePath, channels: [{ name: "voltage", limits: { maxRmse: 1, maxAbsoluteError: 1 } }] });
    expect(passed.comparison.status).toBe("PASSED"); expect(passed.comparison.channels[0]!.deltas.mean).toEqual({ absolute: 1, relativePercent: null });
    const failed = await f.service.compare({ baselinePath, candidatePath, channels: [{ name: "voltage", limits: { maxRmse: 0.9 } }] });
    expect(failed.comparison.status).toBe("FAILED");
    const missing = await f.service.compare({ baselinePath, candidatePath, channels: [{ name: "voltage", limits: { maxSettlingTimeIncreaseSeconds: 1 } }] });
    expect(missing.comparison.status).toBe("NOT_COMPARABLE"); expect(missing.comparison.channels[0]!.checks[0]!.status).toBe("MISSING");
  });

  test("blocks incompatible units/channels/evidence and records explicit identity overrides", async () => {
    const f = await fixture(); const baselinePath = await f.write("base.json", dlog([1, 2, 3]));
    const candidatePath = await f.write("next.json", dlog([1, 2, 3], { boardId: "board-b", evidenceClassification: "HARDWARE_TARGET" }));
    expect((await f.service.compare({ baselinePath, candidatePath })).comparison.status).toBe("NOT_COMPARABLE");
    const overridden = await f.service.compare({ baselinePath, candidatePath, allowIdentityMismatch: true });
    expect(overridden.comparison).toMatchObject({ status: "COMPARED", compatibility: { status: "OVERRIDDEN", differences: ["boardId", "evidenceClassification"] } });
    const amps = dlog([1, 2, 3]); amps.channels[0]!.unit = "A"; amps.channelMetadata[0]!.unit = "A";
    const unitPath = await f.write("amps.json", amps);
    expect((await f.service.compare({ baselinePath, candidatePath: unitPath, allowIdentityMismatch: true })).comparison.status).toBe("NOT_COMPARABLE");
    const missing = await f.service.compare({ baselinePath, candidatePath, channels: [{ name: "absent" }] });
    expect(missing.comparison.status).toBe("NOT_COMPARABLE");
  });

  test("uses ring-normalized DLOG trigger positions and records firmware changes", async () => {
    const f = await fixture();
    const baselinePath = await f.write("base.json", dlog([1, 1, 1, 1], { normalizedOrder: [2, 3, 0, 1] }));
    const candidatePath = await f.write("next.json", dlog([1, 1, 1, 1], { normalizedOrder: [3, 0, 1, 2],
      firmwareHashes: { outSha256: "b".repeat(64), mapSha256: null, source: "session-snapshot" } }));
    const { comparison } = await f.service.compare({ baselinePath, candidatePath, alignment: "trigger" });
    expect(comparison).toMatchObject({ status: "COMPARED", alignment: { baselineOriginSeconds: 2, candidateOriginSeconds: 1 } });
    expect(comparison.compatibility.warnings.join(" ")).toMatch(/Firmware hashes differ/);
    expect(comparison.channels[0]!.errors!.rmse).toBe(0);
  });

  test("keeps a demonstrated threshold failure even when another metric is missing", async () => {
    const f = await fixture(); const baselinePath = await f.write("base.json", waveform([0, 0, 0]));
    const candidatePath = await f.write("next.json", waveform([1, 1, 1]));
    const { comparison } = await f.service.compare({ baselinePath, candidatePath,
      channels: [{ name: "voltage", limits: { maxRmse: 0.9, maxSettlingTimeIncreaseSeconds: 1 } }] });
    expect(comparison.status).toBe("FAILED");
    expect(comparison.channels[0]!.checks.map(check => check.status)).toEqual(["FAILED", "MISSING"]);
  });

  test("uses explicit windows and channel selections", async () => {
    const f = await fixture(); const capturePath = await f.write("data.json", waveform([100, 1, 2, 3, 100]));
    const { analysis } = await f.service.analyze({ capturePath, channels: [{ name: "voltage" }], window: { startSeconds: 1, endSeconds: 3 } });
    expect(analysis.channels[0]!.statistics).toMatchObject({ min: 1, max: 3, sampleCount: 3 });
    await expect(f.service.analyze({ capturePath, window: { startSeconds: 100, endSeconds: 101 } })).rejects.toMatchObject({ code: "WaveformInvalid" });
    await expect(f.service.analyze({ capturePath, channels: [{ name: "absent" }] })).rejects.toMatchObject({ code: "WaveformInvalid" });
    expect(analyzeWaveformSchema.safeParse({ capturePath, channels: [{ name: "x" }, { name: "x" }] }).success).toBe(false);
    expect(compareWaveformsSchema.safeParse({ baselinePath: capturePath, candidatePath: capturePath, window: { startSeconds: 2, endSeconds: 1 } }).success).toBe(false);
  });
});

describe("waveform reports and runtime boundaries", () => {
  test("exports standalone overlays with safe text, full-data metrics and verified hashes", async () => {
    const f = await fixture();
    const hostile = '</script><img src=x onerror="alert(1)">';
    const values = Array<number>(2000).fill(0); values[1055] = 1000;
    const baselinePath = await f.write("base.json", waveform(values, { name: hostile }));
    const candidatePath = await f.write("next.json", waveform(values, { name: hostile }));
    const exported = await f.service.export({ outputDir: path.join(f.root, "reports"), request: { kind: "comparison", options: { baselinePath, candidatePath } } });
    const html = await readFile(exported.reportPath, "utf8");
    expect(html).toContain("data-trace="); expect(html).toContain("<svg");
    expect(html).not.toContain(hostile); expect(html).toContain("&lt;/script&gt;");
    expect(html).not.toMatch(/<script[^>]+src=/i);
    expect(exported.result.kind === "comparison" && exported.result.channels[0]!.baseline.statistics.sampleCount).toBe(2000);
    expect(exported.result.kind === "comparison" && exported.result.channels[0]!.baseline.statistics.max).toBe(1000);
    const manifest = JSON.parse(await readFile(exported.manifestPath, "utf8"));
    for (const file of manifest.files) expect(file.sha256).toBe(createHash("sha256").update(await readFile(path.join(exported.artifactDirectory, file.path))).digest("hex"));
    expect((await readdir(exported.artifactDirectory)).sort()).toEqual(["manifest.json", "report.html", "waveform.json"]);
  });

  test("cleans only its own export directory when writing fails", async () => {
    class FailingWriter extends AtomicArtifactWriter {
      override async writeText(file: string, content: string): Promise<void> {
        if (file.endsWith("report.html")) throw new Error("disk fault");
        await super.writeText(file, content);
      }
    }
    const f = await fixture(new FailingWriter()); const capturePath = await f.write("data.json", waveform([1, 2]));
    await f.write("keep.txt", "keep");
    await expect(f.service.export({ outputDir: f.root, request: { kind: "analysis", options: { capturePath } } })).rejects.toThrow("disk fault");
    expect((await readdir(f.root)).sort()).toEqual(["data.json", "keep.txt"]);
  });

  test("enforces read/write roots and rejects oversized files before reading samples", async () => {
    const f = await fixture(); const capturePath = await f.write("data.json", waveform([1, 2]));
    const denied = new WaveformService({ filesystem: { allowedReadRoots: [], allowedWriteRoots: [] } });
    await expect(denied.analyze({ capturePath })).rejects.toMatchObject({ code: "PathOutsideAllowedReadRoots" });
    await expect(denied.export({ outputDir: f.root, request: { kind: "analysis", options: { capturePath } } })).rejects.toMatchObject({ code: "PathOutsideAllowedWriteRoots" });
    const large = await f.write("large.json", {}); await truncate(large, MAX_WAVEFORM_BYTES + 1);
    await expect(f.service.analyze({ capturePath: large })).rejects.toMatchObject({ code: "WaveformTooLarge" });
    await expect(f.service.analyze({ capturePath: f.root })).rejects.toMatchObject({ code: "WaveformInvalid" });
  });

  test("plot compression retains spikes and endpoints without changing time order", () => {
    const time = Array.from({ length: 65_536 }, (_, index) => index);
    const values = time.map(() => 0); values[12345] = 200; values[45555] = -300;
    const displayed = decimateWaveform(time, values);
    expect(displayed.length).toBeLessThanOrEqual(1024);
    expect(displayed).toContainEqual([12345, 200]); expect(displayed).toContainEqual([45555, -300]);
    expect(displayed[0]).toEqual([0, 0]); expect(displayed.at(-1)).toEqual([65_535, 0]);
    expect(displayed.every((point, index) => !index || point[0] > displayed[index - 1]![0])).toBe(true);
  });

  test("MCP invokes offline analyses without opening a debug session", async () => {
    const f = await fixture(); const capturePath = await f.write("data.json", waveform([1, 2, 3]));
    const manager = new DebugSessionManager(new MockDebugAdapter(), new LoadedProgramRegistry());
    const createSession = vi.spyOn(manager, "createDebugSession");
    const invoker = createC2000ToolInvoker(manager, { waveforms: f.service });
    try {
      expect(await invoker.invokeTool("c2000_analyzeWaveform", { capturePath })).toMatchObject({ success: true, analysis: { kind: "analysis" } });
      expect(await invoker.invokeTool("c2000_compareWaveforms", { baselinePath: capturePath, candidatePath: capturePath })).toMatchObject({ success: true, comparison: { status: "COMPARED" } });
      expect(createSession).not.toHaveBeenCalled();
      const unavailable = createC2000ToolInvoker(manager);
      expect(await unavailable.invokeTool("c2000_analyzeWaveform", { capturePath })).toMatchObject({ success: false, error: { code: "WaveformUnavailable" } });
      const readonly = definitionsForSafetyProfile("readonly").map(tool => tool.name);
      expect(readonly).toContain("c2000_analyzeWaveform"); expect(readonly).toContain("c2000_compareWaveforms"); expect(readonly).not.toContain("c2000_exportWaveformReport");
      expect(definitionsForDynamicExposure("safe", "agent", ["observability.metrics"]).map(tool => tool.name)).toEqual(expect.arrayContaining([
        "c2000_analyzeWaveform", "c2000_compareWaveforms", "c2000_exportWaveformReport"
      ]));
    } finally { await manager.disposeAllSessions(); }
  });
});

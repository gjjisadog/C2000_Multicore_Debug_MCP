import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, rm, stat } from "node:fs/promises";
import path from "node:path";
import { AtomicArtifactWriter } from "../artifacts/AtomicArtifactWriter.js";
import { dlogCaptureSchema } from "../observability/DlogSchemas.js";
import { assertAllowedReadPath, assertAllowedWritePath, type FilesystemPolicy } from "../security/pathPolicy.js";
import { DebugMcpError } from "../utils/errors.js";
import { align, analyzeChannel, errorsOnCommonGrid, metricDeltas, thresholdChecks, windowed } from "./WaveformMath.js";
import { renderWaveformReport, type WaveformPlot } from "./WaveformReport.js";
import { analyzeWaveformSchema, compareWaveformsSchema, exportWaveformReportSchema, waveformFileSchema,
  MAX_WAVEFORM_BYTES, MAX_WAVEFORM_CHANNELS, MAX_WAVEFORM_SAMPLES,
  type AnalyzeWaveformInput, type CompareWaveformsInput, type Waveform, type WaveformAnalysis, type WaveformComparison, type ChannelComparison } from "./WaveformSchemas.js";

function invalid(message: string): never { throw new DebugMcpError("WaveformInvalid", message); }
const digest = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

export class WaveformService {
  private readonly writer: AtomicArtifactWriter;
  constructor(private readonly options: { filesystem: FilesystemPolicy; writer?: AtomicArtifactWriter }) {
    this.writer = options.writer ?? new AtomicArtifactWriter();
  }
  async analyze(input: unknown): Promise<{ analysis: WaveformAnalysis }> {
    const prepared = await this.prepareAnalysis(analyzeWaveformSchema.parse(input));
    return { analysis: prepared.document };
  }
  async compare(input: unknown): Promise<{ comparison: WaveformComparison }> {
    const prepared = await this.prepareComparison(compareWaveformsSchema.parse(input));
    return { comparison: prepared.document };
  }
  async export(input: unknown) {
    const parsed = exportWaveformReportSchema.parse(input);
    const root = await assertAllowedWritePath(parsed.outputDir, this.options.filesystem);
    const prepared = parsed.request.kind === "analysis"
      ? await this.prepareAnalysis(parsed.request.options) : await this.prepareComparison(parsed.request.options);
    await mkdir(root, { recursive: true });
    const directory = path.join(root, `waveform-${randomUUID()}`);
    await mkdir(directory);
    try {
      const json = `${JSON.stringify(prepared.document, null, 2)}\n`;
      const html = renderWaveformReport(prepared.document, prepared.plots);
      await this.writer.writeText(path.join(directory, "waveform.json"), json);
      await this.writer.writeText(path.join(directory, "report.html"), html);
      const sources = prepared.document.kind === "analysis" ? [prepared.document.source]
        : [prepared.document.baselineSource, prepared.document.candidateSource];
      await this.writer.writeJson(path.join(directory, "manifest.json"), {
        schemaVersion: 1, kind: "waveform-report", validationScope: "offline-data-only", generatedAt: new Date().toISOString(), sources,
        files: [{ path: "waveform.json", sha256: digest(json), bytes: Buffer.byteLength(json) },
          { path: "report.html", sha256: digest(html), bytes: Buffer.byteLength(html) }]
      });
      return { artifactDirectory: directory, reportPath: path.join(directory, "report.html"),
        resultPath: path.join(directory, "waveform.json"), manifestPath: path.join(directory, "manifest.json"), result: prepared.document };
    } catch (error) {
      await rm(directory, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }
  private async load(candidate: string): Promise<Waveform> {
    const resolved = await assertAllowedReadPath(candidate, this.options.filesystem);
    const metadata = await stat(resolved);
    if (!metadata.isFile()) invalid("Waveform input must be a regular JSON file");
    if (metadata.size > MAX_WAVEFORM_BYTES) throw new DebugMcpError("WaveformTooLarge", "Waveform file exceeds 64 MiB");
    const handle = await open(resolved, "r");
    const chunks: Buffer[] = [];
    let bytes = 0;
    try {
      if (!(await handle.stat()).isFile()) invalid("Waveform input must be a regular JSON file");
      while (true) {
        const chunk = Buffer.allocUnsafe(64 * 1024);
        const read = await handle.read(chunk, 0, chunk.length, null);
        if (!read.bytesRead) break;
        bytes += read.bytesRead;
        if (bytes > MAX_WAVEFORM_BYTES) throw new DebugMcpError("WaveformTooLarge", "Waveform grew beyond 64 MiB while reading");
        chunks.push(chunk.subarray(0, read.bytesRead));
      }
    } finally { await handle.close(); }
    const content = Buffer.concat(chunks);
    let raw: Record<string, any>;
    try { raw = JSON.parse(content.toString("utf8").replace(/^\uFEFF/, "")); } catch { invalid("Waveform input is not valid JSON"); }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) invalid("Waveform input must be an object");
    const source = { path: resolved, sha256: digest(content) };
    if (raw.format === "c2000-waveform") {
      validateSamples(raw.timeSeconds, raw.channels);
      const parsed = waveformFileSchema.safeParse(raw);
      if (!parsed.success) invalid(`Invalid waveform file: ${parsed.error.issues[0]?.message}`);
      const waveform = parsed.data;
      if (waveform.triggerTimeSeconds !== undefined && (waveform.triggerTimeSeconds < waveform.timeSeconds[0]! || waveform.triggerTimeSeconds > waveform.timeSeconds.at(-1)!)) invalid("Trigger time is outside recorded data");
      return { timeSeconds: waveform.timeSeconds, channels: waveform.channels, triggerTimeSeconds: waveform.triggerTimeSeconds ?? null,
        source: { ...source, format: "c2000-waveform", evidenceClassification: "USER_PROVIDED", timeBasis: "user-provided",
          boardId: null, coreId: null, coreName: null, firmwareSha256: null } };
    }
    validateSamples(raw.relativeTimeSeconds, raw.channels);
    const count = raw.relativeTimeSeconds.length;
    if (raw.exportedSampleCount !== count || !Array.isArray(raw.sampleIndex) || raw.sampleIndex.length !== count ||
        !Array.isArray(raw.normalizedOrder) || raw.normalizedOrder.length !== count ||
        !Array.isArray(raw.channelMetadata) || raw.channelMetadata.length !== raw.channels.length) invalid("DLOG dimensions do not match exported sample/channel counts");
    const parsed = dlogCaptureSchema.safeParse(raw);
    if (!parsed.success) invalid(`Invalid DLOG capture: ${parsed.error.issues[0]?.message}`);
    const capture = parsed.data;
    if (capture.captureCompleteness !== "COMPLETE" || capture.consistency.status !== "CONSISTENT" || capture.consistency.changedFields.length) invalid("Incomplete or inconsistent DLOG data cannot establish waveform metrics");
    if (capture.sampleCount < count || capture.sampleCount > MAX_WAVEFORM_SAMPLES ||
        new Set(capture.normalizedOrder).size !== count || capture.normalizedOrder.some(index => index >= capture.sampleCount) ||
        capture.rawIndices.triggerIndex >= capture.sampleCount) invalid("DLOG ring indices are invalid");
    if (capture.channels.some((channel, index) => channel.name !== capture.channelMetadata[index]!.name ||
        channel.unit !== capture.channelMetadata[index]!.unit || channel.type !== capture.channelMetadata[index]!.type)) invalid("DLOG channel metadata disagrees with sample data");
    const fields = ["state", "writeIndex", "triggerIndex", "generation", "sampleRateHz"] as const;
    if (fields.some(field => capture.consistency.before[field] !== capture.consistency.after[field]) ||
        capture.rawIndices.writeIndex !== capture.consistency.after.writeIndex || capture.rawIndices.triggerIndex !== capture.consistency.after.triggerIndex ||
        capture.sampleRateHz !== capture.consistency.after.sampleRateHz || capture.sampleIndex.some((value, index) => value !== index)) invalid("DLOG status/time/index evidence is inconsistent");
    const period = 1 / capture.sampleRateHz;
    for (let index = 1; index < count; index++) if (Math.abs(capture.relativeTimeSeconds[index]! - capture.relativeTimeSeconds[index - 1]! - period) > Math.max(1e-12, period * 1e-6)) invalid("DLOG time axis disagrees with declared sample rate");
    const trigger = capture.normalizedOrder.indexOf(capture.rawIndices.triggerIndex);
    return { timeSeconds: capture.relativeTimeSeconds, channels: capture.channels,
      triggerTimeSeconds: trigger < 0 ? null : capture.relativeTimeSeconds[trigger]!,
      source: { ...source, format: "dlog", evidenceClassification: capture.evidenceClassification, timeBasis: capture.sampleTimeBasis,
        boardId: capture.boardId, coreId: capture.coreId, coreName: capture.coreName, firmwareSha256: capture.firmwareHashes.outSha256 } };
  }
  private async prepareAnalysis(input: AnalyzeWaveformInput): Promise<{ document: WaveformAnalysis; plots: WaveformPlot[] }> {
    const waveform = windowed(await this.load(input.capturePath), input.window);
    const selected: NonNullable<AnalyzeWaveformInput["channels"]> = input.channels ?? waveform.channels.map(channel => ({ name: channel.name }));
    const analyses = selected.map(option => {
      const channel = waveform.channels.find(channel => channel.name === option.name);
      if (!channel) invalid(`Unknown waveform channel: ${option.name}`);
      return analyzeChannel(waveform.timeSeconds, channel.values, channel.name, channel.unit, option.step);
    });
    return { document: { schemaVersion: 1, kind: "analysis", validationScope: "offline-data-only", source: waveform.source, channels: analyses },
      plots: selected.map(option => ({ name: option.name, unit: waveform.channels.find(channel => channel.name === option.name)!.unit,
        traces: [{ label: "Capture", time: waveform.timeSeconds, values: waveform.channels.find(channel => channel.name === option.name)!.values }] })) };
  }
  private async prepareComparison(input: CompareWaveformsInput): Promise<{ document: WaveformComparison; plots: WaveformPlot[] }> {
    let baseline = await this.load(input.baselinePath), candidate = await this.load(input.candidatePath);
    const differences: string[] = [], warnings: string[] = [], reasons: string[] = [];
    for (const key of ["boardId", "coreId", "coreName", "evidenceClassification"] as const) if (baseline.source[key] !== candidate.source[key]) differences.push(key);
    if (baseline.source.firmwareSha256 !== candidate.source.firmwareSha256) warnings.push("Firmware hashes differ; this is a comparison of selected data, not proof of firmware equivalence");
    if (baseline.source.timeBasis !== candidate.source.timeBasis) reasons.push("Time bases differ");
    if (differences.length && !input.allowIdentityMismatch) reasons.push("Source identities/evidence differ; an explicit override is required");
    if (input.alignment === "trigger" && (baseline.triggerTimeSeconds === null || candidate.triggerTimeSeconds === null)) reasons.push("Trigger alignment requires a recorded trigger in both sources");
    const baselineOriginSeconds = input.alignment === "start" ? baseline.timeSeconds[0]! : baseline.triggerTimeSeconds;
    const candidateOriginSeconds = input.alignment === "start" ? candidate.timeSeconds[0]! : candidate.triggerTimeSeconds;
    if (!reasons.length) {
      baseline = align(baseline, baselineOriginSeconds!);
      candidate = align(candidate, candidateOriginSeconds!, input.candidateTimeOffsetSeconds);
      baseline = windowed(baseline, input.window); candidate = windowed(candidate, input.window);
    }
    const selected: NonNullable<CompareWaveformsInput["channels"]> = input.channels ?? baseline.channels.map(channel => ({ name: channel.name }));
    const channels: ChannelComparison[] = [], plots: WaveformPlot[] = [];
    if (!input.channels && candidate.channels.some(channel => !baseline.channels.some(other => channel.name === other.name))) warnings.push("Extra candidate channels are not compared");
    for (const option of selected) {
      const before = baseline.channels.find(channel => channel.name === option.name), after = candidate.channels.find(channel => channel.name === option.name);
      if (!before || !after) { reasons.push(`Missing channel: ${option.name}`); continue; }
      if (before.unit !== after.unit) { reasons.push(`Channel units differ: ${option.name}`); continue; }
      if (reasons.length) continue;
      if (channels.length === 0 && (baseline.timeSeconds[0] !== candidate.timeSeconds[0] || baseline.timeSeconds.at(-1) !== candidate.timeSeconds.at(-1))) {
        warnings.push("Measurement deltas use each source's selected observed window; error metrics use only their overlap");
      }
      const step = option.step;
      const beforeMetrics = analyzeChannel(baseline.timeSeconds, before.values, option.name, before.unit, step);
      const afterMetrics = analyzeChannel(candidate.timeSeconds, after.values, option.name, after.unit, step);
      const residual = errorsOnCommonGrid(baseline, before.values, candidate, after.values);
      if (!residual) reasons.push(`Insufficient time overlap: ${option.name}`);
      const comparison: ChannelComparison = { name: option.name, unit: before.unit, baseline: beforeMetrics, candidate: afterMetrics,
        overlap: residual?.overlap ?? null, errors: residual?.errors ?? null, deltas: metricDeltas(beforeMetrics, afterMetrics), checks: [] };
      comparison.checks = thresholdChecks(comparison, option.limits);
      channels.push(comparison);
      plots.push({ name: option.name, unit: before.unit, traces: [{ label: "Baseline", time: baseline.timeSeconds, values: before.values },
        { label: "Candidate", time: candidate.timeSeconds, values: after.values }] });
    }
    const safeToPlot = reasons.length === 0;
    const checks = channels.flatMap(channel => channel.checks);
    if (checks.some(check => check.status === "MISSING")) reasons.push("Required step-response metrics were not observed; thresholds cannot pass");
    const status = !safeToPlot ? "NOT_COMPARABLE" : checks.some(check => check.status === "FAILED") ? "FAILED"
      : checks.some(check => check.status === "MISSING") ? "NOT_COMPARABLE" : checks.length ? "PASSED" : "COMPARED";
    return { document: { schemaVersion: 1, kind: "comparison", validationScope: "offline-data-only", baselineSource: baseline.source, candidateSource: candidate.source,
      alignment: { mode: input.alignment, baselineOriginSeconds, candidateOriginSeconds, candidateTimeOffsetSeconds: input.candidateTimeOffsetSeconds, interpolation: "linear-on-union-grid-no-extrapolation" },
      compatibility: { status: !safeToPlot ? "INCOMPATIBLE" : differences.length ? "OVERRIDDEN" : "MATCHED", differences, warnings },
      status, reasons, channels }, plots: safeToPlot ? plots : [] };
  }
}

function validateSamples(time: unknown, channels: unknown): void {
  if (!Array.isArray(time) || time.length < 2 || time.length > MAX_WAVEFORM_SAMPLES) invalid("Waveform requires 2–65536 time samples");
  for (let index = 0; index < time.length; index++) if (typeof time[index] !== "number" || !Number.isFinite(time[index]) || (index && time[index] <= time[index - 1])) invalid("Time must be finite and strictly increasing");
  if (!Number.isFinite(time[time.length - 1] - time[0])) invalid("Waveform duration exceeds the numeric range");
  if (!Array.isArray(channels) || channels.length < 1 || channels.length > MAX_WAVEFORM_CHANNELS) invalid("Waveform requires 1–32 channels");
  const names = new Set<string>();
  for (const channel of channels) {
    if (!channel || typeof channel.name !== "string" || names.has(channel.name)) invalid("Channel names must be unique strings");
    names.add(channel.name);
    if (!Array.isArray(channel.values) || channel.values.length !== time.length) invalid("Channel lengths must match the time axis");
    for (const value of channel.values) if (typeof value !== "number" || !Number.isFinite(value)) invalid("Waveform samples must be finite numbers");
  }
}

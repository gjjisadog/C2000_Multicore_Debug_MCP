import { z } from "zod";

export const MAX_WAVEFORM_SAMPLES = 65_536;
export const MAX_WAVEFORM_CHANNELS = 32;
export const MAX_WAVEFORM_BYTES = 64 * 1024 * 1024;
const number = z.number().finite();
const name = z.string().min(1).max(128);
export const stepResponseSchema = z.object({
  initialValue: number, targetValue: number, stepTimeSeconds: number,
  settlingBandPercent: number.positive().max(100).default(2),
  minSettledSamples: z.number().int().min(2).max(MAX_WAVEFORM_SAMPLES).default(5)
}).strict().refine(value => value.initialValue !== value.targetValue && Number.isFinite(value.targetValue - value.initialValue), "Step initial and target values must define a finite nonzero change");
const channelOptions = z.object({ name, step: stepResponseSchema.optional() }).strict();
const windowSchema = z.object({ startSeconds: number, endSeconds: number }).strict()
  .refine(value => value.startSeconds < value.endSeconds, "Window end must follow start");
export const waveformLimitsSchema = z.object({
  maxRmse: number.nonnegative().optional(), maxAbsoluteError: number.nonnegative().optional(),
  maxOvershootIncreasePoints: number.nonnegative().optional(),
  maxSettlingTimeIncreaseSeconds: number.nonnegative().optional()
}).strict();
const uniqueNames = (channels: Array<{ name: string }> | undefined) => !channels || new Set(channels.map(channel => channel.name)).size === channels.length;
export const analyzeWaveformSchema = z.object({
  capturePath: z.string().min(1), window: windowSchema.optional(),
  channels: z.array(channelOptions).min(1).max(MAX_WAVEFORM_CHANNELS).optional()
}).strict().refine(value => uniqueNames(value.channels), "Channel selections must be unique");
export const compareWaveformsSchema = z.object({
  baselinePath: z.string().min(1), candidatePath: z.string().min(1),
  alignment: z.enum(["start", "trigger"]).default("start"),
  candidateTimeOffsetSeconds: number.default(0), window: windowSchema.optional(),
  allowIdentityMismatch: z.boolean().default(false),
  channels: z.array(channelOptions.extend({ limits: waveformLimitsSchema.optional() }).strict()).min(1).max(MAX_WAVEFORM_CHANNELS).optional()
}).strict().refine(value => uniqueNames(value.channels), "Channel selections must be unique");
export const exportWaveformReportSchema = z.object({
  outputDir: z.string().min(1),
  request: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("analysis"), options: analyzeWaveformSchema }).strict(),
    z.object({ kind: z.literal("comparison"), options: compareWaveformsSchema }).strict()
  ])
}).strict();
export const waveformFileSchema = z.object({
  format: z.literal("c2000-waveform"), schemaVersion: z.literal(1),
  timeSeconds: z.array(number).min(2).max(MAX_WAVEFORM_SAMPLES),
  triggerTimeSeconds: number.optional(),
  channels: z.array(z.object({ name, unit: z.string().max(64), values: z.array(number).min(2).max(MAX_WAVEFORM_SAMPLES) }).strict()).min(1).max(MAX_WAVEFORM_CHANNELS)
}).strict();
export type AnalyzeWaveformInput = z.infer<typeof analyzeWaveformSchema>;
export type CompareWaveformsInput = z.infer<typeof compareWaveformsSchema>;
export type StepResponseInput = z.infer<typeof stepResponseSchema>;
export type WaveformLimits = z.infer<typeof waveformLimitsSchema>;

export interface Waveform {
  timeSeconds: number[];
  triggerTimeSeconds: number | null;
  channels: Array<{ name: string; unit: string; values: number[] }>;
  source: { path: string; sha256: string; format: "dlog" | "c2000-waveform";
    evidenceClassification: "MOCK" | "HARDWARE_TARGET" | "USER_PROVIDED";
    timeBasis: "configured-relative-time" | "user-provided";
    boardId: string | null; coreId: number | null; coreName: string | null; firmwareSha256: string | null };
}
export interface WaveformStatistics {
  weighting: "per-sample";
  sampleCount: number; min: number; max: number; mean: number; rms: number;
  peakAbsolute: number; peakToPeak: number; acRms: number;
}
export interface StepResponseMetrics {
  definition: StepResponseInput; overshoot: number | null; overshootPercent: number | null;
  settlingTimeSeconds: number | null;
  settlingStatus: "OBSERVED" | "NOT_SETTLED" | "INSUFFICIENT_HOLD" | "STEP_NOT_OBSERVED";
  observedUntilSeconds: number;
}
export interface ChannelAnalysis {
  name: string; unit: string; startSeconds: number; endSeconds: number;
  statistics: WaveformStatistics; step: StepResponseMetrics | null;
}
export interface WaveformAnalysis {
  schemaVersion: 1; kind: "analysis"; validationScope: "offline-data-only";
  source: Waveform["source"]; channels: ChannelAnalysis[];
}
export interface ChannelComparison {
  name: string; unit: string; baseline: ChannelAnalysis; candidate: ChannelAnalysis;
  overlap: { startSeconds: number; endSeconds: number; comparedSamples: number } | null;
  errors: { weighting: "time-weighted-piecewise-linear"; rmse: number; maxAbsoluteError: number; meanError: number } | null;
  deltas: Record<string, { absolute: number | null; relativePercent: number | null }>;
  checks: Array<{ metric: string; limit: number; value: number | null; status: "PASSED" | "FAILED" | "MISSING" }>;
}
export interface WaveformComparison {
  schemaVersion: 1; kind: "comparison"; validationScope: "offline-data-only";
  baselineSource: Waveform["source"]; candidateSource: Waveform["source"];
  alignment: { mode: "start" | "trigger"; baselineOriginSeconds: number | null; candidateOriginSeconds: number | null; candidateTimeOffsetSeconds: number; interpolation: "linear-on-union-grid-no-extrapolation" };
  compatibility: { status: "MATCHED" | "OVERRIDDEN" | "INCOMPATIBLE"; differences: string[]; warnings: string[] };
  status: "COMPARED" | "PASSED" | "FAILED" | "NOT_COMPARABLE";
  reasons: string[]; channels: ChannelComparison[];
}

import { DebugMcpError } from "../utils/errors.js";
import type { ChannelAnalysis, ChannelComparison, StepResponseInput, StepResponseMetrics, Waveform, WaveformLimits, WaveformStatistics } from "./WaveformSchemas.js";

export function finite(value: number): number {
  if (!Number.isFinite(value)) throw new DebugMcpError("WaveformInvalid", "Waveform arithmetic exceeded the finite numeric range");
  return value;
}
export function statistics(values: readonly number[]): WaveformStatistics {
  let min = Infinity, max = -Infinity, scale = 0;
  for (const value of values) { min = Math.min(min, value); max = Math.max(max, value); scale = Math.max(scale, Math.abs(value)); }
  let mean = 0, m2 = 0, squares = 0;
  values.forEach((value, index) => {
    const normalized = scale === 0 ? 0 : value / scale;
    const delta = normalized - mean;
    mean += delta / (index + 1);
    m2 += delta * (normalized - mean);
    squares += normalized * normalized;
  });
  return { weighting: "per-sample", sampleCount: values.length, min, max, mean: finite(mean * scale), rms: finite(scale * Math.sqrt(squares / values.length)),
    peakAbsolute: scale, peakToPeak: finite(max - min), acRms: finite(scale * Math.sqrt(Math.max(0, m2 / values.length))) };
}
export function analyzeChannel(time: number[], values: number[], name: string, unit: string, step?: StepResponseInput): ChannelAnalysis {
  return { name, unit, startSeconds: time[0]!, endSeconds: time[time.length - 1]!, statistics: statistics(values),
    step: step ? stepResponse(time, values, step) : null };
}
function stepResponse(time: number[], values: number[], definition: StepResponseInput): StepResponseMetrics {
  const lastTime = time[time.length - 1]!;
  const result: StepResponseMetrics = { definition, overshoot: null, overshootPercent: null, settlingTimeSeconds: null,
    settlingStatus: "STEP_NOT_OBSERVED", observedUntilSeconds: lastTime };
  if (definition.stepTimeSeconds < time[0]! || definition.stepTimeSeconds > lastTime) return result;
  const first = time.findIndex(value => value >= definition.stepTimeSeconds);
  const change = definition.targetValue - definition.initialValue;
  const band = finite(Math.abs(change) * definition.settlingBandPercent / 100);
  let peak = -Infinity, lastOutside = first - 1;
  for (let index = first; index < values.length; index++) {
    peak = Math.max(peak, finite((values[index]! - definition.initialValue) / change));
    if (Math.abs(finite(values[index]! - definition.targetValue)) > band) lastOutside = index;
  }
  result.overshootPercent = finite(Math.max(0, peak - 1) * 100);
  result.overshoot = finite(Math.max(0, peak - 1) * Math.abs(change));
  const settledIndex = lastOutside + 1;
  result.settlingStatus = settledIndex === values.length ? "NOT_SETTLED"
    : values.length - settledIndex < definition.minSettledSamples ? "INSUFFICIENT_HOLD" : "OBSERVED";
  if (result.settlingStatus === "OBSERVED") result.settlingTimeSeconds = finite(time[settledIndex]! - definition.stepTimeSeconds);
  return result;
}
export function windowed(waveform: Waveform, window?: { startSeconds: number; endSeconds: number }): Waveform {
  if (!window) return waveform;
  const start = waveform.timeSeconds.findIndex(time => time >= window.startSeconds);
  let end = waveform.timeSeconds.findIndex(time => time > window.endSeconds);
  if (end === -1) end = waveform.timeSeconds.length;
  if (start < 0 || end - start < 2) throw new DebugMcpError("WaveformInvalid", "Analysis window must contain at least two recorded samples");
  return { ...waveform, timeSeconds: waveform.timeSeconds.slice(start, end),
    channels: waveform.channels.map(channel => ({ ...channel, values: channel.values.slice(start, end) })) };
}
export function align(waveform: Waveform, origin: number, offset = 0): Waveform {
  const timeSeconds = waveform.timeSeconds.map(time => finite(time - origin + offset));
  if (timeSeconds.some((time, index) => index > 0 && time <= timeSeconds[index - 1]!)) {
    throw new DebugMcpError("WaveformInvalid", "Time alignment lost sample precision");
  }
  return { ...waveform, timeSeconds };
}
export function errorsOnCommonGrid(baseline: Waveform, baselineValues: number[], candidate: Waveform, candidateValues: number[]) {
  const start = Math.max(baseline.timeSeconds[0]!, candidate.timeSeconds[0]!);
  const end = Math.min(baseline.timeSeconds.at(-1)!, candidate.timeSeconds.at(-1)!);
  if (!(end > start)) return null;
  const time: number[] = [];
  let left = 0, right = 0;
  while (left < baseline.timeSeconds.length || right < candidate.timeSeconds.length) {
    const before = baseline.timeSeconds[left] ?? Infinity, after = candidate.timeSeconds[right] ?? Infinity;
    const next = Math.min(before, after);
    if (before === next) left++;
    if (after === next) right++;
    if (next > end) break;
    if (next >= start) time.push(next);
  }
  if (time.length < 2) return null;
  const interpolate = (waveform: Waveform, values: number[]) => {
    let right = 1;
    return time.map(point => {
      while (right < waveform.timeSeconds.length - 1 && waveform.timeSeconds[right]! < point) right++;
      const left = right - 1;
      const fraction = (point - waveform.timeSeconds[left]!) / (waveform.timeSeconds[right]! - waveform.timeSeconds[left]!);
      return finite((1 - fraction) * values[left]! + fraction * values[right]!);
    });
  };
  const before = interpolate(baseline, baselineValues), after = interpolate(candidate, candidateValues);
  const errors = before.map((value, index) => finite(after[index]! - value));
  let scale = 0;
  for (const error of errors) scale = Math.max(scale, Math.abs(error));
  let integral = 0, squareIntegral = 0;
  for (let index = 1; index < time.length; index++) {
    const weight = (time[index]! - time[index - 1]!) / (end - start);
    const a = scale ? errors[index - 1]! / scale : 0, b = scale ? errors[index]! / scale : 0;
    integral += weight * (a + b) / 2;
    squareIntegral += weight * (a * a + a * b + b * b) / 3;
  }
  return { overlap: { startSeconds: start, endSeconds: end, comparedSamples: time.length },
    errors: { weighting: "time-weighted-piecewise-linear" as const, rmse: finite(scale * Math.sqrt(Math.max(0, squareIntegral))),
      maxAbsoluteError: scale, meanError: finite(scale * integral) } };
}
export function metricDeltas(baseline: ChannelAnalysis, candidate: ChannelAnalysis): ChannelComparison["deltas"] {
  const result: ChannelComparison["deltas"] = {};
  const add = (name: string, before: number | null, after: number | null) => {
    const absolute = before === null || after === null ? null : finite(after - before);
    const percent = before === null || before === 0 || absolute === null ? null : absolute / Math.abs(before) * 100;
    result[name] = { absolute, relativePercent: percent !== null && Number.isFinite(percent) ? percent : null };
  };
  for (const name of ["min", "max", "mean", "rms", "peakAbsolute", "peakToPeak", "acRms"] as const) add(name, baseline.statistics[name], candidate.statistics[name]);
  add("overshootPercent", baseline.step?.overshootPercent ?? null, candidate.step?.overshootPercent ?? null);
  add("settlingTimeSeconds", baseline.step?.settlingTimeSeconds ?? null, candidate.step?.settlingTimeSeconds ?? null);
  return result;
}
export function thresholdChecks(comparison: ChannelComparison, limits?: WaveformLimits): ChannelComparison["checks"] {
  if (!limits) return [];
  const values = {
    maxRmse: comparison.errors?.rmse ?? null,
    maxAbsoluteError: comparison.errors?.maxAbsoluteError ?? null,
    maxOvershootIncreasePoints: comparison.deltas.overshootPercent?.absolute ?? null,
    maxSettlingTimeIncreaseSeconds: comparison.deltas.settlingTimeSeconds?.absolute ?? null
  };
  return Object.entries(limits).filter((entry): entry is [keyof WaveformLimits, number] => typeof entry[1] === "number")
    .map(([metric, limit]) => ({ metric, limit, value: values[metric], status: values[metric] === null ? "MISSING" : values[metric]! <= limit ? "PASSED" : "FAILED" }));
}

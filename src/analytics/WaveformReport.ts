import type { ChannelAnalysis, WaveformAnalysis, WaveformComparison } from "./WaveformSchemas.js";

export interface WaveformPlot {
  name: string; unit: string;
  traces: Array<{ label: string; time: number[]; values: number[] }>;
}
/** Visualization only. Keep first/last and each bucket's extrema in time order. */
export function decimateWaveform(time: readonly number[], values: readonly number[], limit = 1024): Array<[number, number]> {
  if (time.length <= limit) return time.map((value, index) => [value, values[index]!] as [number, number]);
  const result: Array<[number, number]> = [[time[0]!, values[0]!]];
  const buckets = Math.floor((limit - 2) / 2);
  for (let bucket = 0; bucket < buckets; bucket++) {
    const start = 1 + Math.floor(bucket * (time.length - 2) / buckets);
    const end = 1 + Math.floor((bucket + 1) * (time.length - 2) / buckets);
    let min = start, max = start;
    for (let index = start + 1; index < end; index++) {
      if (values[index]! < values[min]!) min = index;
      if (values[index]! > values[max]!) max = index;
    }
    for (const index of [...new Set([min, max])].sort((a, b) => a - b)) result.push([time[index]!, values[index]!]);
  }
  result.push([time.at(-1)!, values.at(-1)!]);
  return result;
}
const escape = (value: unknown) => String(value).replace(/[&<>"']/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[character]!));
const format = (value: number | null | undefined) => value === null || value === undefined ? "—" : Number(value.toPrecision(7)).toString();
function row(label: string, channel: ChannelAnalysis) {
  const metrics = channel.statistics;
  return `<tr><th>${escape(channel.name)}</th><td>${escape(label)}</td><td>${escape(channel.unit)}</td>${[metrics.min, metrics.max, metrics.mean, metrics.rms, metrics.peakToPeak, metrics.acRms, channel.step?.overshootPercent, channel.step?.settlingTimeSeconds].map(value => `<td>${format(value)}</td>`).join("")}<td>${escape(channel.step?.settlingStatus ?? "Not requested")}</td></tr>`;
}
export function renderWaveformReport(document: WaveformAnalysis | WaveformComparison, plots: WaveformPlot[]): string {
  const comparison = document.kind === "comparison";
  const rows = comparison ? document.channels.flatMap(channel => [row("Baseline", channel.baseline), row("Candidate", channel.candidate)]).join("")
    : document.channels.map(channel => row("Capture", channel)).join("");
  const status = comparison ? document.status : "ANALYZED";
  const messages = comparison ? [...document.reasons, ...document.compatibility.warnings, ...document.compatibility.differences.map(value => `Identity difference: ${value}`)] : [];
  const figures = plots.map((plot, plotIndex) => {
    const minTime = Math.min(...plot.traces.map(trace => trace.time[0]!)), maxTime = Math.max(...plot.traces.map(trace => trace.time.at(-1)!));
    let min = Infinity, max = -Infinity;
    for (const trace of plot.traces) for (const value of trace.values) { min = Math.min(min, value); max = Math.max(max, value); }
    const span = max === min ? 1 : max - min;
    const controls = plot.traces.map((trace, index) => `<label><input type="checkbox" checked data-trace="trace-${plotIndex}-${index}"> ${escape(trace.label)}</label>`).join(" ");
    const lines = plot.traces.map((trace, index) => {
      const sampled = decimateWaveform(trace.time, trace.values);
      const points = sampled.map(([time, value]) => `${(65 + (time - minTime) / (maxTime - minTime) * 870).toFixed(2)},${(210 - (value - min) / span * 170).toFixed(2)}`).join(" ");
      return `<polyline id="trace-${plotIndex}-${index}" points="${points}" fill="none" stroke="${index === 0 ? "#2563eb" : "#e05b27"}" stroke-width="1.6" ${index === 0 && plot.traces.length > 1 ? 'stroke-dasharray="5 3"' : ""}><title>${escape(trace.label)}: ${trace.time.length} samples, ${sampled.length} displayed</title></polyline>`;
    }).join("");
    return `<section><h2>${escape(plot.name)} <small>${escape(plot.unit)}</small></h2><div class="legend">${controls}</div><svg role="img" aria-label="${escape(plot.name)} waveform overlay" viewBox="0 0 1000 260"><title>${escape(plot.name)} waveform</title><path d="M65 30V210H945" fill="none" stroke="#94a3b8"/><path d="M65 125H945M65 40H945" stroke="#e2e8f0"/>${lines}<text x="60" y="232">${format(minTime)} s</text><text x="855" y="232">${format(maxTime)} s</text><text x="2" y="44">${format(max)}</text><text x="2" y="212">${format(min)}</text></svg><p class="note">Display uses at most 1024 points per trace, retaining bucket extrema. All metrics use the full selected data. Times follow the source time basis.</p></section>`;
  }).join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'"><title>Waveform analysis and comparison</title><style>body{font:15px/1.5 system-ui,sans-serif;color:#172033;background:#f4f6fa;margin:0}main{max-width:1200px;margin:auto;padding:32px}h1{font-size:28px;margin-bottom:8px}h2{font-size:18px}small,.note{color:#58677e;font-weight:400}.status{display:inline-block;padding:5px 12px;background:#e2e8f0;border-radius:6px}section{background:white;padding:20px;margin:20px 0;border:1px solid #dce2ec;border-radius:10px}svg{width:100%;height:auto}svg text{font:12px system-ui;fill:#475569}.legend label{margin-right:20px}.table{overflow:auto}table{border-collapse:collapse;width:100%;font-size:13px}td,th{padding:9px;text-align:right;border-bottom:1px solid #e2e8f0;white-space:nowrap}th:first-child,td:first-child{text-align:left}pre{white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px}.note{font-size:12px}a{color:#2563eb}</style></head><body><main><h1>Waveform ${comparison ? "comparison" : "analysis"}</h1><span class="status">${status}</span><p>Offline data analysis. Source-declared evidence and configured/user-provided time axes are preserved. This report does not establish hardware acceptance.</p>${messages.length ? `<section><h2>Comparison notes</h2><ul>${messages.map(message => `<li>${escape(message)}</li>`).join("")}</ul></section>` : ""}${figures}<section><h2>Measurements</h2><p class="note">Statistics are sample-weighted. RMS, AC RMS and peak-to-peak cover the selected window. Overshoot is relative to the explicit step size. Settling is observed only through the recorded end and requires the configured minimum in-band tail.</p><div class="table"><table><thead><tr>${["Channel", "Series", "Unit", "Min", "Max", "Mean", "RMS", "Peak-to-peak", "AC RMS", "Overshoot %", "Settling s", "Settling status"].map(label => `<th>${label}</th>`).join("")}</tr></thead><tbody>${rows}</tbody></table></div></section><section><h2>Metrics, thresholds and provenance</h2><a href="waveform.json">Open structured JSON</a><pre>${escape(JSON.stringify(document, null, 2))}</pre></section></main><script>document.querySelectorAll('input[data-trace]').forEach(function(input){input.addEventListener('change',function(){document.getElementById(input.dataset.trace).style.display=input.checked?'':'none';});});</script></body></html>`;
}

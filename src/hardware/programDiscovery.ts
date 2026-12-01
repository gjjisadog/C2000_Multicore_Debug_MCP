import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { normalizeWorkspacePath } from "../utils/pathUtils.js";

export type ProgramDiscoverySource = "env" | "discovered" | "missing";
export type ProgramConfiguration = "RAM" | "FLASH";

export interface ProgramArtifactIdentity {
  path: string;
  core?: "cpu1" | "cpu2";
  device?: string;
  configuration?: ProgramConfiguration;
  example?: string;
  /** Build-family key after removing core/profile qualifiers from the name. */
  pairKey?: string;
}

export interface ProgramPairValidation {
  complete: boolean;
  compatible: boolean;
  cpu1?: ProgramArtifactIdentity;
  cpu2?: ProgramArtifactIdentity;
  issues: string[];
  warnings?: string[];
}

export interface ProgramDiscoveryEntry {
  selected?: string;
  source: ProgramDiscoverySource;
  candidates: string[];
}

export interface ProgramDiscoveryResult {
  cpu1: ProgramDiscoveryEntry;
  cpu2: ProgramDiscoveryEntry;
  pairing?: ProgramPairValidation;
  selectionIssue?: string;
  searchRoots: string[];
}

export interface ProgramDiscoveryOptions {
  singleCore?: boolean;
  cpu1Program?: string;
  cpu2Program?: string;
  searchRoots?: string[];
  maxDepth?: number;
  expectedDevice?: string;
}

export function programSearchRootsFromEnvironment(): string[] | undefined {
  const configured = process.env.C2000_PROGRAM_SEARCH_ROOTS;
  return configured ? configured.split(path.delimiter).filter(Boolean) : undefined;
}

export function resolveProgramSearchRoots(configuredRoots?: string[], workspacePath?: string): string[] {
  return programSearchRootsFromEnvironment() ?? (configuredRoots?.length
    ? configuredRoots
    : [normalizeWorkspacePath(workspacePath) ?? process.cwd()]);
}

export async function discoverAcceptancePrograms(options: ProgramDiscoveryOptions = {}): Promise<ProgramDiscoveryResult> {
  const searchRoots = uniqueStrings((options.searchRoots ?? []).filter(Boolean).map(item => path.resolve(item)));
  const explicitPrograms = Boolean(options.cpu1Program && (options.singleCore || options.cpu2Program));
  const candidates = explicitPrograms ? [] : await collectOutFiles(searchRoots, options.maxDepth ?? 5);
  const cpu1Candidates = options.singleCore
    ? candidates.filter(candidate => {
      const identity = describeProgramArtifact(candidate);
      return identity.core !== "cpu2" && (!identity.device || matchesExpectedDevice(identity.device, options.expectedDevice ?? "F28P65x"));
    }).sort((left, right) => candidateScore(right, "cpu1") - candidateScore(left, "cpu1") || left.localeCompare(right))
    : rankCandidates(candidates, "cpu1");
  const cpu2Candidates = options.singleCore ? [] : rankCandidates(candidates, "cpu2");
  const selection = options.singleCore || explicitPrograms
    ? { cpu1: cpu1Candidates[0] }
    : selectCompatiblePair(
        options.cpu1Program ? [options.cpu1Program] : cpu1Candidates,
        options.cpu2Program ? [options.cpu2Program] : cpu2Candidates,
        options.expectedDevice ?? "F28P65x"
      );
  const cpu1Selected = options.cpu1Program ?? selection.cpu1;
  const cpu2Selected = options.singleCore ? undefined : options.cpu2Program ?? selection.cpu2;
  const pairing = validateProgramPair(cpu1Selected, cpu2Selected, options.expectedDevice ?? "F28P65x", options.singleCore,
    { explicitPair: explicitPrograms });

  return {
    searchRoots,
    cpu1: selectEntry(options.cpu1Program, cpu1Candidates, cpu1Selected),
    cpu2: selectEntry(options.singleCore ? undefined : options.cpu2Program, cpu2Candidates, cpu2Selected),
    pairing,
    ...(selection.issue ? { selectionIssue: selection.issue } : {})
  };
}

const cpu1Label = /(?:^|[^a-z0-9])(?:cpu1|c28x1)(?:[^a-z0-9]|$)/i;
const cpu2Label = /(?:^|[^a-z0-9])(?:cpu2|c28x2)(?:[^a-z0-9]|$)/i;

export function describeProgramArtifact(artifactPath: string): ProgramArtifactIdentity {
  const normalized = artifactPath.toLowerCase().replace(/\\/g, "/");
  const filename = path.basename(normalized, path.extname(normalized));
  const core = cpu1Label.test(normalized)
    ? "cpu1"
    : cpu2Label.test(normalized)
      ? "cpu2"
      : undefined;
  const device = normalized.match(/(?:^|[^a-z0-9])(?:tms320)?((?:f28p|f283|f280)\d+[a-z0-9]*)(?:[^a-z0-9]|$)/)?.[1];
  const configurationLabel = /(?:^|[\/_-])(ram|flash)(?:[\/_-]|$)/;
  const configurationMatch = filename.match(configurationLabel)?.[1] ?? normalized.match(configurationLabel)?.[1];
  const example = filename
    .replace(/(?:cpu1|cpu2|c28x1|c28x2)/g, "")
    .replace(/(?:tms320)?(?:f28p|f283|f280)\d+[a-z0-9]*/g, "")
    .replace(/(?:^|[_-])(?:ram|flash)(?:[_-]|$)/g, "_")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  const pairKey = buildPairKey(example);
  return {
    path: artifactPath,
    ...(core ? { core } : {}),
    ...(device ? { device } : {}),
    ...(configurationMatch ? { configuration: configurationMatch.toUpperCase() as ProgramConfiguration } : {}),
    ...(example ? { example } : {}),
    ...(pairKey ? { pairKey } : {})
  };
}

export function validateProgramPair(
  cpu1Path?: string, cpu2Path?: string, expectedDevice?: string, singleCore = false,
  { explicitPair = false }: { explicitPair?: boolean } = {}
): ProgramPairValidation {
  const cpu1 = cpu1Path ? describeProgramArtifact(cpu1Path) : undefined;
  const cpu2 = cpu2Path ? describeProgramArtifact(cpu2Path) : undefined;
  const issues: string[] = [];
  const warnings: string[] = [];
  if (!cpu1) {
    issues.push("CPU1 artifact is missing");
  }
  if (!singleCore && !cpu2) {
    issues.push("CPU2 artifact is missing");
  }
  if (cpu1?.core && cpu1.core !== "cpu1") {
    issues.push(`CPU1 selection is labeled for ${cpu1.core.toUpperCase()}`);
  }
  if (cpu2?.core && cpu2.core !== "cpu2") {
    issues.push(`CPU2 selection is labeled for ${cpu2.core.toUpperCase()}`);
  }
  if (cpu1 && cpu2) {
    if (path.resolve(cpu1.path) === path.resolve(cpu2.path)) {
      issues.push("CPU1 and CPU2 resolve to the same artifact");
    }
    compareKnownIdentity("device", cpu1.device, cpu2.device, issues);
    compareKnownIdentity("configuration", cpu1.configuration, cpu2.configuration, issues);
    if (cpu1.core && cpu2.core) {
      compareKnownIdentity("build family", cpu1.pairKey ?? cpu1.example, cpu2.pairKey ?? cpu2.example, explicitPair ? warnings : issues);
    }
  }
  const normalizedExpectedDevice = expectedDevice?.toLowerCase();
  if (normalizedExpectedDevice) {
    for (const [label, artifact] of [["CPU1", cpu1], ["CPU2", cpu2]] as const) {
      if (artifact?.device && !matchesExpectedDevice(artifact.device, normalizedExpectedDevice)) {
        issues.push(`${label} device ${artifact.device} does not match expected ${normalizedExpectedDevice}`);
      }
    }
  }
  const complete = cpu1 !== undefined && (singleCore || cpu2 !== undefined);
  return { complete, compatible: complete && issues.length === 0, ...(cpu1 ? { cpu1 } : {}), ...(cpu2 ? { cpu2 } : {}),
    issues, ...(warnings.length ? { warnings } : {}) };
}

function matchesExpectedDevice(device: string, expectedDevice: string): boolean {
  const expected = expectedDevice.toLowerCase().replace(/^tms320/, "");
  return device === expected
    || (expected === "f28p65x" && (device === "f28p650dk8" || device === "f28p650dk9"))
    || (expected === "f28374s" && device === "f2837xs");
}

/**
 * CPU1/CPU2 acceptance images may intentionally use different profile names
 * (for example `DK9_RUNTIME_ACCEPTANCE` vs `DK9_CE_PRELOADED_VALIDATION`).
 * Compare their stable application family while retaining the raw `example`
 * name for diagnostics. This keeps profile-qualified companion artifacts
 * usable without allowing unrelated application names to pair silently.
 */
function buildPairKey(example: string): string | undefined {
  if (!example) return undefined;
  const profileQualifiers = new Set([
    "acceptance", "ce", "debug", "dk8", "dk9", "launchxl", "preloaded", "prod",
    "production", "runtime", "safe", "validation"
  ]);
  const parts = example.split("_").filter(part => part.length > 0 && !profileQualifiers.has(part));
  return parts.join("_") || undefined;
}

function compareKnownIdentity(label: string, left: string | undefined, right: string | undefined, issues: string[]): void {
  if (left && right && left !== right) {
    issues.push(`CPU1/CPU2 ${label} mismatch: ${left} vs ${right}`);
  }
}

function selectCompatiblePair(cpu1Candidates: string[], cpu2Candidates: string[], expectedDevice: string): { cpu1?: string; cpu2?: string; issue?: string } {
  if (cpu1Candidates.length === 0 || cpu2Candidates.length === 0) {
    return { cpu1: cpu1Candidates[0], cpu2: cpu2Candidates[0] };
  }
  const cpu2ByDirectory = new Map<string, string[]>();
  for (const cpu2 of cpu2Candidates) {
    const directory = buildDirectory(cpu2);
    const entries = cpu2ByDirectory.get(directory) ?? [];
    entries.push(cpu2);
    cpu2ByDirectory.set(directory, entries);
  }
  let selected: { cpu1: string; cpu2: string } | undefined;
  for (const cpu1 of cpu1Candidates) {
    for (const cpu2 of cpu2ByDirectory.get(buildDirectory(cpu1)) ?? []) {
      if (validateProgramPair(cpu1, cpu2, expectedDevice).compatible) {
        if (selected) return { issue: "Multiple compatible CPU1/CPU2 pairs were found; supply both program paths explicitly" };
        selected = { cpu1, cpu2 };
      }
    }
  }
  return selected ?? { issue: "No compatible CPU1/CPU2 pair shares a build directory; supply both program paths explicitly" };
}

function buildDirectory(program: string): string {
  const directory = path.dirname(path.resolve(program));
  const root = path.parse(directory).root;
  const parts = path.relative(root, directory).split(path.sep);
  // CCS places the two cores in sibling projects or output directories.
  const coreDirectory = parts.findIndex(part => cpu1Label.test(part) || cpu2Label.test(part));
  if (coreDirectory < 0) return directory;
  const suffix = parts.slice(coreDirectory + 1).map(part =>
    cpu1Label.test(part) || cpu2Label.test(part) ? part.replace(/cpu[12]|c28x[12]/gi, "").toLowerCase() : part
  );
  return path.join(root, ...parts.slice(0, coreDirectory), ...suffix);
}

function selectEntry(explicitProgram: string | undefined, candidates: string[], selected?: string): ProgramDiscoveryEntry {
  if (explicitProgram) {
    return { selected: explicitProgram, source: "env", candidates: uniqueStrings([explicitProgram, ...candidates]) };
  }
  if (selected) {
    return { selected, source: "discovered", candidates };
  }
  return { source: "missing", candidates };
}

async function collectOutFiles(searchRoots: string[], maxDepth: number): Promise<string[]> {
  const collected: string[] = [];
  for (const root of searchRoots) {
    collected.push(...await collectOutFilesFromRoot(root, maxDepth));
  }
  return uniqueStrings(collected).sort();
}

async function collectOutFilesFromRoot(root: string, maxDepth: number): Promise<string[]> {
  try {
    const info = await stat(root);
    if (info.isFile()) {
      return root.toLowerCase().endsWith(".out") ? [root] : [];
    }
    if (!info.isDirectory()) {
      return [];
    }
  } catch {
    return [];
  }
  return walk(root, maxDepth);
}

async function walk(directory: string, depthRemaining: number): Promise<string[]> {
  if (depthRemaining < 0) {
    return [];
  }
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return [];
  }
  const results: string[] = [];
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isFile() && entry.name.toLowerCase().endsWith(".out")) {
      results.push(fullPath);
    } else if (entry.isDirectory() && !shouldSkipDirectory(entry.name)) {
      results.push(...await walk(fullPath, depthRemaining - 1));
    }
  }
  return results;
}

function rankCandidates(candidates: string[], core: "cpu1" | "cpu2"): string[] {
  return candidates
    .filter(candidate => candidateScore(candidate, core) > 0)
    .sort((left, right) => candidateScore(right, core) - candidateScore(left, core) || left.localeCompare(right));
}

function candidateScore(candidate: string, core: "cpu1" | "cpu2"): number {
  const identity = describeProgramArtifact(candidate);
  if (identity.core && identity.core !== core) {
    return 0;
  }
  let score = identity.core === core ? 10 : 0;
  if (identity.configuration) {
    score += 6;
  }
  if (identity.device === "f28p65x") {
    score += 2;
  }
  if (candidate.toLowerCase().includes("ipc")) {
    score += 1;
  }
  return score;
}

function shouldSkipDirectory(name: string): boolean {
  return [".git", "node_modules", "dist", "DebugServer", ".metadata"].includes(name);
}

function uniqueStrings(values: string[]): string[] {
  return Array.from(new Set(values));
}

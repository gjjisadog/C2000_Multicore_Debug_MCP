import { execFile } from "node:child_process";
import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { LoadedProgramInfo, ResolveResult } from "../debug/types.js";
import { DebugMcpError } from "../utils/errors.js";
import { sha256File } from "../utils/fileHash.js";
import { parseAddressCandidates } from "./mapSymbols.js";

const execute = promisify(execFile);
type Line = { start: number; end: number; sourceFile: string; line: number };
type Func = { start: number; end: number; name: string; sourceFile: string };

export function parseOfdLines(output: string): Line[] {
  const lines: Line[] = [];
  const files = new Map<number, string>();
  const dirs = new Map<number, string>();
  let table = "";
  let previous: Omit<Line, "end"> | undefined;
  for (const row of output.split(/\r?\n/)) {
    const entry = row.trim();
    if (entry.startsWith("Line Number Program at Offset")) {
      files.clear();
      dirs.clear();
      previous = undefined;
      table = "";
    } else if (["Include Directories", "Files", "Line Number Program"].includes(entry)) {
      table = entry;
    } else if (table === "Include Directories") {
      const match = /^(\d+)\s+(.+)$/.exec(entry);
      if (match) dirs.set(Number(match[1]), match[2]);
    } else if (table === "Files") {
      const match = /^(\d+)\s+(.+?)\s+(\d+|N\/A)\s+.+?\s+\S+$/.exec(entry);
      if (!match || match[2] === "(unknown)") continue;
      const dir = dirs.get(Number(match[3]));
      const file = match[2];
      files.set(Number(match[1]), dir && !path.win32.isAbsolute(file) ? dir.replace(/[\\/]$/, "") + "/" + file : file);
    } else if (table === "Line Number Program") {
      const match = /^(0x[\da-f]+)\s+(\d+)\s+(\d+)\s+\d+\s+[YN]\s/i.exec(entry);
      if (!match) continue;
      const start = Number(match[1]);
      if (previous && previous.start < start) lines.push({ ...previous, end: start });
      const sourceFile = files.get(Number(match[2]));
      const line = Number(match[3]);
      previous = !entry.endsWith("(end)") && sourceFile && line > 0 ? { start, sourceFile, line } : undefined;
    }
  }
  return lines;
}

export function parseOfdFunctions(output: string): Func[] {
  const functions: Func[] = [];
  for (const row of output.split(/\r?\n/)) {
    const match = /^"([^"]+)","([^"]*)",(0x[\da-f]+),(0x[\da-f]+),\d+$/i.exec(row.trim());
    if (match) functions.push({ name: match[1], sourceFile: match[2], start: Number(match[3]), end: Number(match[4]) });
  }
  return functions;
}

const indexes = new WeakMap<LoadedProgramInfo, { functions: Func[]; lines: Line[] }>();

export async function resolveOutAddress(ccsInstallPath: string, info: LoadedProgramInfo, address: string): Promise<ResolveResult | undefined> {
  const candidates = parseAddressCandidates(address);
  if (!candidates.length || !info.symbolsLoaded || !/\.out$/i.test(info.programUri)) return;
  let index = indexes.get(info);
  if (!index) {
    const compilerRoot = path.join(ccsInstallPath, "tools", "compiler");
    const compiler = (await readdir(compilerRoot)).filter(name => /^ti-cgt-c2000_[\w.-]+$/i.test(name))
      .sort((a, b) => b.localeCompare(a, "en", { numeric: true }))[0];
    if (!compiler) return;
    const ofd = path.join(compilerRoot, compiler, "bin", process.platform === "win32" ? "ofd2000.exe" : "ofd2000");
    // Both OFD invocations must see exactly the bytes registered for this core, even during a rebuild.
    const directory = await mkdtemp(path.join(tmpdir(), "c2000-symbols-"));
    try {
      const image = path.join(directory, "symbols.out");
      await copyFile(info.programUri, image);
      if (await sha256File(image) !== info.sha256) throw new DebugMcpError("TargetImageMismatch", "The .out bytes have changed since this core loaded symbols");
      const options = { timeout: 8000, maxBuffer: 32 * 1024 * 1024, windowsHide: true };
      const functions = parseOfdFunctions((await execute(ofd, ["--func_info", image], options)).stdout);
      // A stripped image or an oversized line table can still provide function ranges.
      const lineDump = await execute(ofd, ["-g", "--obj_display=none", "--dwarf_display=none,dline", image], options).catch(() => undefined);
      index = { functions, lines: lineDump ? parseOfdLines(lineDump.stdout) : [] };
      indexes.set(info, index);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
  for (const pc of candidates) {
    const func = index.functions.find(item => item.start <= pc && pc < item.end);
    const line = index.lines.find(item => item.start <= pc && pc < item.end);
    if (func || line) return {
      success: true, address: "0x" + pc.toString(16).toUpperCase(), resolutionSource: "out-dwarf",
      imageSha256: info.sha256, programUri: info.programUri,
      symbolBinding: info.targetMemoryWritten ? "program-load" : "symbol-load",
      ...(func && { function: func.name, offset: "0x" + (pc - func.start).toString(16).toUpperCase() }),
      ...(line ? { sourceFile: line.sourceFile, line: line.line } : func?.sourceFile ? { sourceFile: func.sourceFile } : {}),
      partial: !(func && line)
    };
  }
}

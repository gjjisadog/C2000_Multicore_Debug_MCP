import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { AtomicArtifactWriter } from "../src/artifacts/AtomicArtifactWriter.js";

test("streams JSONL atomically and removes temporary files if the source fails", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "c2000-stream-writer-"));
  const target = path.join(root, "samples.jsonl");
  const writer = new AtomicArtifactWriter();
  try {
    async function* samples() {
      for (let sequence = 1; sequence <= 2000; sequence++) yield { sequence, value: "中".repeat(50) };
    }
    await writer.writeJsonLinesIterable(target, samples());
    const original = await readFile(target, "utf8");
    const lines = original.trim().split("\n");
    expect(lines).toHaveLength(2000);
    expect(JSON.parse(lines[1999]!)).toEqual({ sequence: 2000, value: "中".repeat(50) });
    async function* broken() {
      yield { value: "x".repeat(100_000) };
      throw new Error("source interrupted");
    }
    await expect(writer.writeJsonLinesIterable(target, broken())).rejects.toThrow("source interrupted");
    expect(await readFile(target, "utf8")).toBe(original);
    expect(await readdir(root)).toEqual(["samples.jsonl"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

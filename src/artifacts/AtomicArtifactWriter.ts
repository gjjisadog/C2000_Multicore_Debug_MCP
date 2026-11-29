import { randomUUID } from "node:crypto";
import { mkdir, open, rename, rm, stat } from "node:fs/promises";
import path from "node:path";

export class AtomicArtifactWriter {
  async ensureDirectory(directory: string): Promise<void> {
    await mkdir(directory, { recursive: true });
  }

  async writeJson(filePath: string, value: unknown): Promise<void> {
    await this.writeText(filePath, `${JSON.stringify(value, null, 2)}\n`);
  }

  async writeJsonLines(filePath: string, values: readonly unknown[]): Promise<void> {
    if (values.length === 0) return;
    await this.writeJsonLinesIterable(filePath, values);
  }

  async writeJsonLinesIterable(filePath: string, values: Iterable<unknown> | AsyncIterable<unknown>): Promise<void> {
    async function* chunks() {
      let lines = "";
      let bytes = 0;
      for await (const value of values) {
        const line = `${JSON.stringify(value)}\n`;
        lines += line;
        bytes += Buffer.byteLength(line);
        if (bytes >= 64 * 1024) {
          yield lines;
          lines = "";
          bytes = 0;
        }
      }
      if (lines) yield lines;
    }
    await this.writeChunks(filePath, chunks());
  }

  async writeText(filePath: string, content: string): Promise<void> {
    await this.writeChunks(filePath, [content]);
  }

  private async writeChunks(filePath: string, chunks: Iterable<string> | AsyncIterable<string>): Promise<void> {
    await mkdir(path.dirname(filePath), { recursive: true });
    const temporaryPath = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${randomUUID()}.tmp`);
    try {
      const handle = await open(temporaryPath, "wx");
      try {
        for await (const chunk of chunks) await handle.writeFile(chunk, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporaryPath, filePath);
    } catch (error) {
      await rm(temporaryPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async exists(filePath: string): Promise<boolean> {
    try {
      await stat(filePath);
      return true;
    } catch {
      return false;
    }
  }
}

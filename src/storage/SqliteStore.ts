import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import Database from "better-sqlite3";
import { migrateDatabase } from "./DatabaseMigrator.js";

/** The sole SQLite driver boundary. Repositories are the only higher-level SQL callers. */
export class SqliteStore {
  private constructor(private readonly database: Database.Database, readonly databasePath: string) {}

  static async open(databasePath: string, options: { wal?: boolean } = {}): Promise<SqliteStore> {
    const resolvedPath = path.resolve(databasePath);
    await mkdir(path.dirname(resolvedPath), { recursive: true });
    const nativeBinding = resolveSqliteNativeBinding();
    const database = nativeBinding
      ? new Database(resolvedPath, { nativeBinding })
      : new Database(resolvedPath);
    const store = new SqliteStore(database, resolvedPath);
    database.pragma("foreign_keys = ON");
    if (options.wal ?? true) {
      database.pragma("journal_mode = WAL");
    }
    database.pragma("busy_timeout = 5000");
    store.schemaVersion = migrateDatabase(store);
    return store;
  }

  schemaVersion = 0;
  private readonly statements = new Map<string, Database.Statement>();

  exec(sql: string): void {
    try { this.database.exec(sql); } finally { this.statements.clear(); }
  }

  run(sql: string, parameters: unknown[] = []): Database.RunResult {
    return this.statement(sql).run(...parameters as any[]);
  }

  get<T>(sql: string, parameters: unknown[] = []): T | undefined {
    return this.statement(sql).get(...parameters as any[]) as T | undefined;
  }

  all<T>(sql: string, parameters: unknown[] = []): T[] {
    return this.statement(sql).all(...parameters as any[]) as T[];
  }

  transaction<T>(work: () => T): T {
    return this.database.transaction(work)();
  }

  journalMode(): string {
    const pragma = this.database.pragma("journal_mode", { simple: true });
    return String(pragma).toLowerCase();
  }

  private statement(sql: string): Database.Statement {
    let statement = this.statements.get(sql);
    if (statement) this.statements.delete(sql);
    else statement = this.database.prepare(sql);
    this.statements.set(sql, statement);
    if (this.statements.size > 128) this.statements.delete(this.statements.keys().next().value!);
    return statement;
  }

  close(): void {
    this.statements.clear();
    this.database.close();
  }
}

/**
 * Bundled esbuild output cannot rely on the `bindings` package's stack-based
 * module-root discovery. Prefer the native binding copied next to dist/src;
 * source/developer execution falls back to better-sqlite3's normal lookup.
 */
export function resolveSqliteNativeBinding(entrypoint = process.argv[1]): string | undefined {
  if (!entrypoint) return undefined;
  const entryDirectory = path.dirname(path.resolve(entrypoint));
  const candidates = [
    path.join(entryDirectory, "build", "Release", "better_sqlite3.node"),
    path.join(entryDirectory, "..", "build", "Release", "better_sqlite3.node"),
    path.join(entryDirectory, "..", "..", "build", "Release", "better_sqlite3.node")
  ];
  return candidates.map(candidate => path.resolve(candidate)).find(candidate => existsSync(candidate));
}

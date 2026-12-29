import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { SqlDatabase, SqlStatement } from "./sql.ts";

const MIGRATIONS = fileURLToPath(new URL("../migrations/", import.meta.url));

/** Opens (creating and migrating if needed) a local database with both public and worker tables. */
export function openDatabase(path: string): DatabaseSync {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path, { timeout: 10_000 });
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA cache_size = -65536;");
  transaction(db, () => {
    db.exec("CREATE TABLE IF NOT EXISTS applied_migrations (name TEXT PRIMARY KEY)");
    for (const set of ["public", "worker"]) {
      for (const file of readdirSync(`${MIGRATIONS}${set}`).filter((f) => f.endsWith(".sql")).sort()) {
        const name = `${set}/${file}`;
        if (db.prepare("SELECT 1 FROM applied_migrations WHERE name = ?").get(name)) continue;
        db.exec(readFileSync(`${MIGRATIONS}${name}`, "utf8"));
        db.prepare("INSERT INTO applied_migrations VALUES (?)").run(name);
      }
    }
  });
  return db;
}

/** Takes the write lock up front, so checks made inside still hold when the writes happen. */
export function transaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

class NodeStatement implements SqlStatement {
  constructor(
    private readonly db: DatabaseSync,
    private readonly sql: string,
    private readonly values: SQLInputValue[] = [],
  ) {}
  bind(...values: unknown[]): SqlStatement {
    return new NodeStatement(this.db, this.sql, values as SQLInputValue[]);
  }
  run<T>(): { results: T[] } {
    return { results: this.db.prepare(this.sql).all(...this.values) as T[] };
  }
  async all<T>() {
    return this.run<T>();
  }
  async first<T>() {
    return this.run<T>().results[0] ?? null;
  }
}

/** Presents a local SQLite database through the interface the API is written against. */
export function asSqlDatabase(db: DatabaseSync): SqlDatabase {
  return {
    prepare: (sql) => new NodeStatement(db, sql),
    batch: async <T>(statements: SqlStatement[]) => transaction(db, () => statements.map((s) => (s as NodeStatement).run<T>())),
  };
}

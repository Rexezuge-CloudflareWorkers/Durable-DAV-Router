import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { D1PreparedStatement, D1Queryable, D1Result } from '@rexezuge/d1';

/**
A D1 binding backed by a real SQLite database with the repository's real migrations applied.

`AGENTS.md` ("Test doubles must model the platform"): a hand-written double that interprets a handful of SQL shapes
agrees with the code that wrote it, so a wrong predicate looks right. This one is SQLite itself, so a constraint, a
collation, a foreign-key cascade or a `NOT NULL` behaves as it does in D1. String comparison is exact and
case-sensitive, as on D1.
*/
class SqliteD1Statement implements D1PreparedStatement {
  constructor(
    private readonly db: DatabaseSync,
    private readonly sql: string,
    private readonly params: readonly SQLInputValue[] = [],
  ) {}

  public bind(...values: unknown[]): D1PreparedStatement {
    return new SqliteD1Statement(this.db, this.sql, values.map(toParam));
  }

  public first<T = unknown>(): Promise<T | null> {
    return Promise.resolve((this.db.prepare(this.sql).get(...this.params) as T | undefined) ?? null);
  }

  public all<T = unknown>(): Promise<{ results: T[] }> {
    return Promise.resolve({ results: this.db.prepare(this.sql).all(...this.params) as T[] });
  }

  public run(): Promise<D1Result> {
    const info = this.db.prepare(this.sql).run(...this.params);
    return Promise.resolve({ success: true, meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } });
  }
}

function toParam(value: unknown): SQLInputValue {
  // D1 binds `undefined` as NULL and a boolean as 0/1.
  const normalized = value === undefined ? null : typeof value === 'boolean' ? Number(value) : value;
  return normalized as SQLInputValue;
}

interface SqliteD1 extends D1Queryable {
  /**
  The underlying database, for seeding and assertions.
  */
  readonly sqlite: DatabaseSync;
}

const MIGRATIONS_DIR = path.resolve(import.meta.dirname, '../../migrations');

/**
Apply every migration, in order, to a fresh in-memory database.
*/
function createSqliteD1(): SqliteD1 {
  const sqlite = new DatabaseSync(':memory:');
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((name) => name.endsWith('.sql'))
    .sort((a, b) => a.localeCompare(b, 'en'));
  for (const name of files) sqlite.exec(readFileSync(path.join(MIGRATIONS_DIR, name), 'utf8'));
  return {
    sqlite,
    prepare: (sql: string) => new SqliteD1Statement(sqlite, sql),
    batch: async (statements: D1PreparedStatement[]) => {
      sqlite.exec('BEGIN');
      try {
        const results: D1Result[] = [];
        for (const statement of statements) results.push(await statement.run());
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  };
}

export { createSqliteD1 };
export type { SqliteD1 };

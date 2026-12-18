import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Client as LibsqlClient, ResultSet } from '@libsql/client';

/**
 * Minimal async SQL layer so the exact same queries run against:
 *
 *  - "file"          local development: a SQLite file at ./data/xmarkets-pay.db (node:sqlite)
 *  - "ephemeral-tmp" Vercel WITHOUT a configured database: SQLite in /tmp (node:sqlite).
 *                    Works, but is per-instance and wiped on cold start. NOT safe for real payments.
 *  - "turso"         Vercel (recommended) or any host: Turso / libSQL over HTTPS (SQLite-compatible,
 *                    durable, shared by every serverless instance). Enabled via TURSO_DATABASE_URL.
 */

export type SqlValue = string | number | null;
export type SqlRow = Record<string, unknown>;

export interface SqlResult {
  rows: SqlRow[];
  changes: number;
}

export interface SqlExecutor {
  execute(sql: string, args?: SqlValue[]): Promise<SqlResult>;
}

export interface SqlDriver extends SqlExecutor {
  /** Runs several statements (schema setup) in as few round-trips as possible. */
  batch(statements: string[]): Promise<void>;
  /** Runs fn inside a write transaction; commits on success, rolls back on throw. */
  transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T>;
}

export type StorageMode = 'turso' | 'file' | 'ephemeral-tmp';

export interface StorageInfo {
  mode: StorageMode;
  /** True when data survives cold starts/redeploys and is shared across instances. */
  durable: boolean;
  note: string;
}

interface ResolvedStorage {
  mode: StorageMode;
  tursoUrl: string;
  tursoToken: string;
  filePath: string;
}

function readEnv(key: string): string {
  const value = process.env[key];
  return typeof value === 'string' ? value.trim() : '';
}

function resolveStorage(): ResolvedStorage {
  const tursoUrl = readEnv('TURSO_DATABASE_URL');
  if (tursoUrl) {
    return { mode: 'turso', tursoUrl, tursoToken: readEnv('TURSO_AUTH_TOKEN'), filePath: '' };
  }
  if (process.env.VERCEL) {
    // /tmp is the only writable path in a Vercel function.
    return {
      mode: 'ephemeral-tmp',
      tursoUrl: '',
      tursoToken: '',
      filePath: path.join(os.tmpdir(), 'xmarkets-pay.db'),
    };
  }
  return {
    mode: 'file',
    tursoUrl: '',
    tursoToken: '',
    filePath: path.resolve(process.cwd(), 'data', 'xmarkets-pay.db'),
  };
}

export function getStorageInfo(): StorageInfo {
  const { mode } = resolveStorage();
  if (mode === 'turso') {
    return { mode, durable: true, note: 'Durable Turso (libSQL) database shared by all instances.' };
  }
  if (mode === 'ephemeral-tmp') {
    return {
      mode,
      durable: false,
      note:
        'EPHEMERAL: SQLite in /tmp is per-instance and lost on cold start. ' +
        'Set TURSO_DATABASE_URL and TURSO_AUTH_TOKEN before taking real payments.',
    };
  }
  return { mode, durable: true, note: 'Local SQLite file at ./data/xmarkets-pay.db.' };
}

/* ------------------------------------------------------------------ */
/* node:sqlite driver (local file and Vercel /tmp)                     */
/* ------------------------------------------------------------------ */

async function createNodeSqliteDriver(filePath: string): Promise<SqlDriver> {
  // Loaded lazily so a Turso-only deployment never touches node:sqlite.
  const { DatabaseSync } = await import('node:sqlite');

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const db = new DatabaseSync(filePath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;
  `);

  const run = (sql: string, args: SqlValue[] = []): SqlResult => {
    const stmt = db.prepare(sql);
    if (/^\s*(SELECT|WITH|PRAGMA)\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) {
      const rows = stmt.all(...args) as SqlRow[];
      return { rows, changes: /^\s*SELECT\b/i.test(sql) ? 0 : rows.length };
    }
    const result = stmt.run(...args);
    return { rows: [], changes: Number(result.changes ?? 0) };
  };

  // node:sqlite is synchronous on ONE connection. Because callers await between statements,
  // two requests could otherwise interleave inside each other's BEGIN/COMMIT. Serialize everything.
  let tail: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(fn: () => T | Promise<T>): Promise<T> => {
    const next = tail.then(fn);
    tail = next.catch(() => undefined);
    return next;
  };

  return {
    execute: (sql, args) => enqueue(() => run(sql, args)),
    batch: (statements) =>
      enqueue(() => {
        for (const statement of statements) {
          db.exec(statement);
        }
      }),
    transaction: (fn) =>
      enqueue(async () => {
        db.exec('BEGIN IMMEDIATE');
        try {
          const result = await fn({ execute: async (sql, args) => run(sql, args) });
          db.exec('COMMIT');
          return result;
        } catch (err) {
          try {
            db.exec('ROLLBACK');
          } catch {
            // Connection already rolled back.
          }
          throw err;
        }
      }),
  };
}

/* ------------------------------------------------------------------ */
/* libSQL / Turso driver                                               */
/* ------------------------------------------------------------------ */

function toResult(rs: ResultSet): SqlResult {
  return {
    rows: rs.rows.map((row) => {
      const out: SqlRow = {};
      rs.columns.forEach((column, index) => {
        out[column] = row[index];
      });
      return out;
    }),
    changes: rs.rowsAffected,
  };
}

/** Exported so it can be exercised against any libSQL client (including a local file in tests). */
export function createLibsqlDriver(client: LibsqlClient): SqlDriver {
  return {
    execute: async (sql, args = []) => toResult(await client.execute({ sql, args })),
    batch: async (statements) => {
      await client.batch(
        statements.map((sql) => ({ sql, args: [] })),
        'write',
      );
    },
    transaction: async (fn) => {
      const tx = await client.transaction('write');
      try {
        const result = await fn({
          execute: async (sql, args = []) => toResult(await tx.execute({ sql, args })),
        });
        await tx.commit();
        return result;
      } catch (err) {
        try {
          await tx.rollback();
        } catch {
          // Transaction already closed by the server.
        }
        throw err;
      } finally {
        tx.close();
      }
    },
  };
}

export async function createDriver(): Promise<SqlDriver> {
  const storage = resolveStorage();

  if (storage.mode === 'turso') {
    // The /web entry is pure fetch (no native binaries), which is what serverless wants.
    const { createClient } = await import('@libsql/client/web');
    const client = createClient({
      url: storage.tursoUrl,
      authToken: storage.tursoToken || undefined,
    });
    return createLibsqlDriver(client);
  }

  return createNodeSqliteDriver(storage.filePath);
}

import { Database } from "bun:sqlite";
import { touchPrivate } from "./files.ts";

export class NewerDatabaseError extends Error {
  override name = "NewerDatabaseError";
  constructor(path: string, found: number, supported: number) {
    super(
      `${path} was written by a newer version of unisql (schema ${found}, this build supports up to ${supported})`,
    );
  }
}

/**
 * Opens one of unisql's own databases (credentials.db, state.db): created 0600, WAL mode,
 * a busy timeout so several unisql processes can share it, then migrated.
 *
 * `migrations[n]` moves the schema from version n to n + 1. They are plain SQL strings in the
 * source, so they work inside the compiled executable.
 */
export function openDatabase(
  path: string,
  migrations: readonly string[],
): Database {
  if (path !== ":memory:") touchPrivate(path); // so the file is created 0600
  const db = new Database(path, { create: true, strict: true });
  try {
    db.run("PRAGMA busy_timeout = 5000");
    db.run("PRAGMA journal_mode = WAL");
    db.run("PRAGMA foreign_keys = ON");
    migrate(db, path, migrations);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

export function migrate(
  db: Database,
  path: string,
  migrations: readonly string[],
): void {
  const current = schemaVersion(db);
  if (current > migrations.length)
    throw new NewerDatabaseError(path, current, migrations.length);
  if (current === migrations.length) return;
  db.transaction(() => {
    // re-read inside the write transaction: another process may have migrated meanwhile
    const version = schemaVersion(db);
    if (version > migrations.length)
      throw new NewerDatabaseError(path, version, migrations.length);
    for (let v = version; v < migrations.length; v++) db.run(migrations[v]!);
    db.run(`PRAGMA user_version = ${migrations.length}`);
  }).immediate();
}

export function schemaVersion(db: Database): number {
  return db.query<{ user_version: number }, []>("PRAGMA user_version").get()!
    .user_version;
}

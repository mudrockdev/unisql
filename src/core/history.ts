/**
 * Query history in state.db: one row per statement run, with an FTS5 index over the text.
 *
 * History holds query text, which is the user's data: it stays in this file, is capped per
 * connection, can be turned off per connection and cleared. It is never logged. See "Local
 * databases" in ROADMAP.md.
 */
import type { Database } from "bun:sqlite";
import { openDatabase } from "./db.ts";
import { log } from "./log.ts";

export interface HistoryEntry {
  id: number;
  connectionId: string;
  database: string | null;
  text: string;
  /** Milliseconds since the epoch. */
  startedAt: number;
  durationMs: number | null;
  rowCount: number | null;
  errorCode: string | null;
}

export type NewHistoryEntry = Omit<HistoryEntry, "id">;

interface Row {
  id: number;
  connection_id: string;
  database: string | null;
  text: string;
  started_at: number;
  duration_ms: number | null;
  row_count: number | null;
  error_code: string | null;
}

const MIGRATIONS = [
  `CREATE TABLE history (
     id INTEGER PRIMARY KEY,
     connection_id TEXT NOT NULL,
     database TEXT,
     text TEXT NOT NULL,
     started_at INTEGER NOT NULL,
     duration_ms INTEGER,
     row_count INTEGER,
     error_code TEXT
   ) STRICT;
   CREATE INDEX history_by_connection ON history (connection_id, started_at);`,
];

/**
 * The full-text index is kept apart from the migrations: where FTS5 isn't compiled in, search
 * falls back to LIKE and the history table works the same.
 */
const FTS = `
  CREATE VIRTUAL TABLE IF NOT EXISTS history_fts USING fts5(text, content='history', content_rowid='id');
  CREATE TRIGGER IF NOT EXISTS history_fts_insert AFTER INSERT ON history BEGIN
    INSERT INTO history_fts (rowid, text) VALUES (new.id, new.text);
  END;
  CREATE TRIGGER IF NOT EXISTS history_fts_delete AFTER DELETE ON history BEGIN
    INSERT INTO history_fts (history_fts, rowid, text) VALUES ('delete', old.id, old.text);
  END;`;

const toEntry = (r: Row): HistoryEntry => ({
  id: r.id,
  connectionId: r.connection_id,
  database: r.database,
  text: r.text,
  startedAt: r.started_at,
  durationMs: r.duration_ms,
  rowCount: r.row_count,
  errorCode: r.error_code,
});

/** User input as an FTS5 query: every word must appear, as a prefix. */
export function ftsQuery(input: string): string {
  return input
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => `"${word.replaceAll('"', '""')}"*`)
    .join(" ");
}

export class History {
  private constructor(
    private readonly db: Database,
    /** False where FTS5 isn't available; search then uses LIKE. */
    readonly fullText: boolean,
  ) {}

  static open(path: string): History {
    const db = openDatabase(path, MIGRATIONS);
    let fullText = true;
    try {
      const existed = db
        .query("SELECT 1 FROM sqlite_schema WHERE name = 'history_fts'")
        .get();
      db.run(FTS);
      if (!existed)
        db.run("INSERT INTO history_fts (history_fts) VALUES ('rebuild')");
    } catch (error) {
      fullText = false;
      log.warn({ event: "history.fts.unavailable", err: error });
    }
    return new History(db, fullText);
  }

  /** Records a statement and keeps at most `cap` entries for its connection. */
  add(entry: NewHistoryEntry, cap: number): void {
    this.db.transaction(() => {
      this.db
        .query(
          `INSERT INTO history (connection_id, database, text, started_at, duration_ms, row_count, error_code)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          entry.connectionId,
          entry.database,
          entry.text,
          entry.startedAt,
          entry.durationMs === null ? null : Math.round(entry.durationMs),
          entry.rowCount,
          entry.errorCode,
        );
      this.db
        .query(
          `DELETE FROM history WHERE connection_id = ?1 AND id NOT IN (
             SELECT id FROM history WHERE connection_id = ?1 ORDER BY started_at DESC, id DESC LIMIT ?2)`,
        )
        .run(entry.connectionId, Math.max(0, cap));
    })();
  }

  /** Newest first. An empty search lists everything; `connectionId` null searches every connection. */
  search(connectionId: string | null, text = "", limit = 200): HistoryEntry[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (connectionId !== null) {
      where.push("h.connection_id = ?");
      params.push(connectionId);
    }
    const query = text.trim();
    if (query && this.fullText) {
      where.push(
        "h.id IN (SELECT rowid FROM history_fts WHERE history_fts MATCH ?)",
      );
      params.push(ftsQuery(query));
    } else if (query) {
      for (const word of query.split(/\s+/)) {
        where.push("h.text LIKE ? ESCAPE '\\'");
        params.push(`%${word.replace(/[\\%_]/g, "\\$&")}%`);
      }
    }
    params.push(limit);
    return this.db
      .query<Row, (string | number)[]>(
        `SELECT * FROM history h ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
         ORDER BY h.started_at DESC, h.id DESC LIMIT ?`,
      )
      .all(...params)
      .map(toEntry);
  }

  /** Deletes the history of one connection, or of all. Returns how many entries went. */
  clear(connectionId?: string): number {
    const result = connectionId
      ? this.db
          .query("DELETE FROM history WHERE connection_id = ?")
          .run(connectionId)
      : this.db.query("DELETE FROM history").run();
    return result.changes;
  }

  close(): void {
    this.db.close();
  }
}

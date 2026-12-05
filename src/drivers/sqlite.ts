import { Database, type Statement } from "bun:sqlite";
import { DriverError } from "./errors.ts";
import type {
  Cell,
  ColumnInfo,
  ConnectRequest,
  Driver,
  IndexInfo,
  KeyInfo,
  RelationalSession,
  ResultColumn,
  ResultSet,
  RoutineInfo,
  TableInfo,
  TableRef,
  TriggerInfo,
} from "./types.ts";

export const sqliteDriver: Driver = {
  info: {
    id: "sqlite",
    name: "SQLite",
    model: "relational",
    dialect: "sqlite",
    capabilities: {
      schemas: true,
      views: true,
      routines: false,
      triggers: true,
      transactions: true,
      explain: true,
      readOnly: true,
      cancel: false,
      tls: false,
      ssh: false,
      unixSocket: false,
    },
    fields: [
      {
        key: "path",
        label: "File",
        type: "path",
        required: true,
        placeholder: "/path/to/data.db",
      },
      {
        key: "create",
        label: "Create it (no file here yet)",
        type: "boolean",
        default: false,
        onlyWhenMissing: "path",
      },
    ],
  },
  async connect(request) {
    return SqliteSession.open(request);
  },
};

/** SQLite's own error codes (`SQLITE_ERROR`, `SQLITE_CONSTRAINT_UNIQUE`, …) when bun:sqlite gives one. */
function wrap(error: unknown): DriverError {
  if (error instanceof DriverError) return error;
  const e = error as { message?: string; code?: string };
  return new DriverError(
    e?.message ?? String(error),
    e?.code ?? "SQLITE_ERROR",
    { cause: error },
  );
}

const quoteIdent = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** A name as SQLite accepts it: quoted with "", ``, [] or bare. */
const NAME = String.raw`(?:"(?:[^"]|"")*"|\`(?:[^\`]|\`\`)*\`|\[[^\]]*\]|[^\s.(]+)`;
const TRIGGER_HEAD = new RegExp(
  String.raw`^\s*CREATE\s+(?:TEMP(?:ORARY)?\s+)?TRIGGER\s+(?:IF\s+NOT\s+EXISTS\s+)?${NAME}(?:\s*\.\s*${NAME})?\s*(BEFORE|AFTER|INSTEAD\s+OF)?\s*(DELETE|INSERT|UPDATE)\b`,
  "i",
);

/** When and on what a trigger fires, read from its `CREATE TRIGGER` text. */
export function triggerShape(
  sql: string,
): Pick<TriggerInfo, "timing" | "events"> {
  const match = TRIGGER_HEAD.exec(sql);
  const timing = (match?.[1] ?? "BEFORE").toUpperCase().replace(/\s+/, " ");
  const event = (match?.[2] ?? "").toUpperCase();
  return {
    timing: timing as TriggerInfo["timing"],
    events: event ? [event as TriggerInfo["events"][number]] : [],
  };
}

/** The `WHERE` of a partial index, from its `CREATE INDEX` text. */
export function partialPredicate(sql: string): string | null {
  return /\)\s*WHERE\s+([\s\S]+?)\s*;?\s*$/i.exec(sql)?.[1] ?? null;
}

export class SqliteSession implements RelationalSession {
  readonly model = "relational" as const;

  private constructor(private readonly db: Database) {}

  static async open({
    options,
    readOnly,
  }: ConnectRequest): Promise<SqliteSession> {
    const path = String(options.path ?? "").trim();
    if (!path)
      throw new DriverError("no database file given", "UNISQL_NO_PATH");
    if (
      path !== ":memory:" &&
      options.create !== true &&
      !(await Bun.file(path).exists())
    ) {
      throw new DriverError(
        "the database file doesn't exist",
        "UNISQL_NOT_FOUND",
      );
    }
    try {
      const db = readOnly
        ? new Database(path, { readonly: true })
        : new Database(path, {
            create: options.create === true || path === ":memory:",
            readwrite: true,
          });
      db.run("PRAGMA busy_timeout = 5000");
      if (readOnly) db.run("PRAGMA query_only = ON");
      return new SqliteSession(db);
    } catch (error) {
      throw wrap(error);
    }
  }

  async ping() {
    try {
      this.db.query("SELECT 1").get();
    } catch (error) {
      throw wrap(error);
    }
  }

  async serverInfo() {
    const { v } = this.db
      .query<{ v: string }, []>("SELECT sqlite_version() AS v")
      .get()!;
    return { product: "SQLite", version: v };
  }

  async listDatabases() {
    return this.listSchemas();
  }

  async cancel() {
    // statements run synchronously between page fetches; nothing to interrupt
  }

  async disconnect() {
    this.db.close();
  }

  async listSchemas() {
    return this.db
      .query<{ name: string }, []>(
        "SELECT name FROM pragma_database_list ORDER BY seq",
      )
      .all()
      .map((r) => r.name);
  }

  async listTables(schema = "main"): Promise<TableInfo[]> {
    try {
      return this.db
        .query<{ name: string; type: "table" | "view" }, []>(
          `SELECT name, type FROM ${quoteIdent(schema)}.sqlite_schema
           WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
           ORDER BY type, name`,
        )
        .all()
        .map((r) => ({ schema, name: r.name, kind: r.type }));
    } catch (error) {
      throw wrap(error);
    }
  }

  async listColumns({
    schema = "main",
    name,
  }: TableRef): Promise<ColumnInfo[]> {
    try {
      return this.db
        .query<
          {
            name: string;
            type: string;
            notnull: number;
            dflt_value: string | null;
            pk: number;
          },
          [string, string]
        >(
          'SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_xinfo(?, ?) WHERE hidden IN (0, 2, 3)',
        )
        .all(name, schema)
        .map((c) => ({
          name: c.name,
          type: c.type,
          nullable: c.notnull === 0,
          default: c.dflt_value,
          primaryKey: c.pk > 0,
        }));
    } catch (error) {
      throw wrap(error);
    }
  }

  /** The primary key, `UNIQUE` constraints and foreign keys. SQLite doesn't keep their names. */
  async listKeys({ schema = "main", name }: TableRef): Promise<KeyInfo[]> {
    try {
      const keys: KeyInfo[] = [];
      const pk = this.db
        .query<{ name: string }, [string, string]>(
          "SELECT name FROM pragma_table_info(?, ?) WHERE pk > 0 ORDER BY pk",
        )
        .all(name, schema);
      if (pk.length > 0)
        keys.push({
          name: null,
          kind: "primary",
          columns: pk.map((c) => c.name),
        });
      for (const index of this.#indexList(schema, name)) {
        if (index.origin !== "u") continue;
        keys.push({
          name: null,
          kind: "unique",
          columns: this.#indexColumns(schema, index.name),
        });
      }
      const fks = new Map<number, KeyInfo>();
      for (const fk of this.db
        .query<
          { id: number; table: string; from: string; to: string | null },
          [string, string]
        >(
          'SELECT id, "table", "from", "to" FROM pragma_foreign_key_list(?, ?) ORDER BY id, seq',
        )
        .all(name, schema)) {
        let key = fks.get(fk.id);
        if (!key) {
          key = {
            name: null,
            kind: "foreign",
            columns: [],
            references: { schema, table: fk.table, columns: [] },
          };
          fks.set(fk.id, key);
          keys.push(key);
        }
        key.columns.push(fk.from);
        if (fk.to !== null) key.references!.columns.push(fk.to);
      }
      return keys;
    } catch (error) {
      throw wrap(error);
    }
  }

  async listIndexes({ schema = "main", name }: TableRef): Promise<IndexInfo[]> {
    try {
      return this.#indexList(schema, name).map((index) => ({
        name: index.name,
        columns: this.#indexColumns(schema, index.name),
        unique: index.unique === 1,
        primary: index.origin === "pk",
        predicate: index.partial
          ? partialPredicate(
              this.db
                .query<{ sql: string | null }, [string]>(
                  `SELECT sql FROM ${quoteIdent(schema)}.sqlite_schema WHERE type = 'index' AND name = ?`,
                )
                .get(index.name)?.sql ?? "",
            )
          : null,
      }));
    } catch (error) {
      throw wrap(error);
    }
  }

  #indexList(schema: string, table: string) {
    return this.db
      .query<
        { name: string; unique: number; origin: string; partial: number },
        [string, string]
      >(
        'SELECT name, "unique", origin, partial FROM pragma_index_list(?, ?) ORDER BY name',
      )
      .all(table, schema);
  }

  /** Key columns in order; an expression shows as `(expression)`, since SQLite doesn't return its text. */
  #indexColumns(schema: string, index: string): string[] {
    return this.db
      .query<{ name: string | null }, [string, string]>(
        "SELECT name FROM pragma_index_xinfo(?, ?) WHERE key = 1 ORDER BY seqno",
      )
      .all(index, schema)
      .map((c) => c.name ?? "(expression)");
  }

  async tableDdl({ schema = "main", name }: TableRef): Promise<string> {
    try {
      const rows = this.db
        .query<{ sql: string }, [string]>(
          `SELECT sql FROM ${quoteIdent(schema)}.sqlite_schema
           WHERE tbl_name = ? AND sql IS NOT NULL
           ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'view' THEN 0 WHEN 'index' THEN 1 ELSE 2 END, name`,
        )
        .all(name);
      return rows.map((r) => `${r.sql};`).join("\n\n");
    } catch (error) {
      throw wrap(error);
    }
  }

  async listRoutines(): Promise<RoutineInfo[]> {
    return [];
  }

  async listTriggers(schema = "main"): Promise<TriggerInfo[]> {
    try {
      return this.db
        .query<{ name: string; table: string; sql: string | null }, []>(
          `SELECT name, tbl_name AS "table", sql FROM ${quoteIdent(schema)}.sqlite_schema
           WHERE type = 'trigger' ORDER BY name`,
        )
        .all()
        .map((r) => ({
          schema,
          name: r.name,
          table: r.table,
          ...triggerShape(r.sql ?? ""),
        }));
    } catch (error) {
      throw wrap(error);
    }
  }

  quoteIdent(name: string): string {
    return quoteIdent(name);
  }

  qualifiedName({ schema, name }: TableRef): string {
    return schema && schema !== "main"
      ? `${quoteIdent(schema)}.${quoteIdent(name)}`
      : quoteIdent(name);
  }

  async execute(sql: string): Promise<ResultSet> {
    let stmt: Statement;
    try {
      stmt = this.db.prepare(sql);
    } catch (error) {
      throw wrap(error);
    }
    const columnNames = stmt.columnNames;
    if (columnNames.length === 0) {
      try {
        const { changes } = stmt.run();
        return finished([], changes);
      } catch (error) {
        throw wrap(error);
      } finally {
        stmt.finalize();
      }
    }
    return SqliteResult.create(this.db, stmt, sql);
  }
}

function finished(
  columns: ResultColumn[],
  affectedRows: number | null,
): ResultSet {
  return {
    columns,
    affectedRows,
    done: true,
    fetch: async () => [],
    close() {},
  };
}

/**
 * Streams rows with a cursor. bun:sqlite's iterator yields objects keyed by column name, which
 * would merge duplicate names (`SELECT a.id, b.id`), so the query is wrapped in
 * `SELECT * FROM (…)`: SQLite then gives each column a unique name (`id`, `id:1`). Statements
 * that can't be wrapped (PRAGMA, EXPLAIN, …) are read in one go.
 */
class SqliteResult implements ResultSet {
  done = false;
  readonly affectedRows = null;
  #iterator: IterableIterator<Record<string, Cell>> | null;
  #keys: string[];
  #buffered: Cell[][] | null;

  private constructor(
    readonly columns: ResultColumn[],
    private readonly stmt: Statement,
    iterator: IterableIterator<Record<string, Cell>> | null,
    keys: string[],
    buffered: Cell[][] | null,
  ) {
    this.#iterator = iterator;
    this.#keys = keys;
    this.#buffered = buffered;
  }

  static create(db: Database, original: Statement, sql: string): SqliteResult {
    const columns = original.columnNames.map((name, i) => ({
      name,
      type: original.declaredTypes[i] ?? original.columnTypes[i] ?? "",
    }));
    const body = sql.trim().replace(/;\s*$/, "");
    let wrapped: Statement | null = null;
    if (/^(select|with|values)\b/i.test(body)) {
      try {
        wrapped = db.prepare(`SELECT * FROM (\n${body}\n)`);
        if (wrapped.columnNames.length !== columns.length) {
          wrapped.finalize();
          wrapped = null;
        }
      } catch {
        wrapped = null;
      }
    }
    try {
      if (wrapped) {
        original.finalize();
        wrapped.safeIntegers(true);
        const iterator = wrapped.iterate() as IterableIterator<
          Record<string, Cell>
        >;
        return new SqliteResult(
          columns,
          wrapped,
          iterator,
          wrapped.columnNames,
          null,
        );
      }
      original.safeIntegers(true);
      const rows = original.values() as Cell[][];
      return new SqliteResult(columns, original, null, [], rows);
    } catch (error) {
      wrapped?.finalize();
      original.finalize();
      throw wrap(error);
    }
  }

  async fetch(count: number): Promise<Cell[][]> {
    if (this.done) return [];
    const rows: Cell[][] = [];
    try {
      if (this.#buffered) {
        rows.push(...this.#buffered.splice(0, count));
        if (this.#buffered.length === 0) this.close();
        return rows.map(normalizeRow);
      }
      while (rows.length < count) {
        const next = this.#iterator!.next();
        if (next.done) {
          this.close();
          break;
        }
        rows.push(this.#keys.map((key) => next.value[key] ?? null));
      }
    } catch (error) {
      this.close();
      throw wrap(error);
    }
    return rows.map(normalizeRow);
  }

  close(): void {
    if (this.done) return;
    this.done = true;
    this.#iterator = null;
    this.#buffered = null;
    this.stmt.finalize();
  }
}

/** Integers come back as bigint (no precision loss); small ones are turned back into numbers. */
function normalizeRow(row: Cell[]): Cell[] {
  return row.map((cell) =>
    typeof cell === "bigint" &&
    cell <= BigInt(Number.MAX_SAFE_INTEGER) &&
    cell >= BigInt(Number.MIN_SAFE_INTEGER)
      ? Number(cell)
      : cell,
  );
}

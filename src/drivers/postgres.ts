import type { SQL } from "bun";
import {
  BufferedResult,
  clientOptions,
  integer,
  pickResult,
  reserve,
  text,
  type RawResult,
} from "./bunsql.ts";
import { DriverError } from "./errors.ts";
import { sqlFields } from "./fields.ts";
import type {
  Cell,
  ColumnInfo,
  ConnectRequest,
  Driver,
  RelationalSession,
  ResultColumn,
  ResultSet,
  TableInfo,
  TableRef,
} from "./types.ts";

export const postgresDriver: Driver = {
  info: {
    id: "postgres",
    name: "PostgreSQL",
    model: "relational",
    capabilities: {
      schemas: true,
      views: true,
      routines: true,
      triggers: true,
      transactions: true,
      explain: true,
      readOnly: true,
      cancel: true,
      tls: true,
      ssh: false,
      unixSocket: false,
    },
    fields: sqlFields(5432),
  },
  connect: (request) => PostgresSession.open(request),
};

interface PgErrorFields {
  message?: string;
  code?: string;
  errno?: string;
  detail?: string;
  hint?: string;
}

/** The SQLSTATE (`42P01`, …) when the server sent one, else Bun's code (`ERR_POSTGRES_…`). */
function wrap(error: unknown): DriverError {
  if (error instanceof DriverError) return error;
  const e = (error ?? {}) as PgErrorFields;
  const message = [
    e.message ?? String(error),
    e.detail,
    e.hint && `Hint: ${e.hint}`,
  ]
    .filter(Boolean)
    .join("\n");
  return new DriverError(message, e.errno ?? e.code ?? "PG_ERROR", {
    cause: error,
  });
}

const quoteIdent = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** Rows read per round trip from a cursor before the first `fetch`. */
const FIRST_PAGE = 500;

export class PostgresSession implements RelationalSession {
  readonly model = "relational" as const;
  #active = new Set<SQL.Query<unknown>>();
  #typeNames = new Map<number, string>();
  #cursors = 0;

  private constructor(
    private readonly pool: SQL,
    private readonly conn: Bun.ReservedSQL,
  ) {}

  static async open(request: ConnectRequest): Promise<PostgresSession> {
    const options = clientOptions("postgres", request, 5432);
    options.bigint = true;
    options.connection = {
      application_name: "unisql",
      ...(request.readOnly ? { default_transaction_read_only: "on" } : {}),
    };
    const { pool, conn } = await reserve(options, wrap);
    return new PostgresSession(pool, conn);
  }

  /** Runs a statement on the session's connection, so `cancel` can reach it. */
  async run(sql: string): Promise<RawResult> {
    const query = this.conn.unsafe(sql).simple().raw();
    this.#active.add(query);
    try {
      return pickResult(await query);
    } catch (error) {
      throw wrap(error);
    } finally {
      this.#active.delete(query);
    }
  }

  async ping() {
    await this.run("SELECT 1");
  }

  async serverInfo() {
    try {
      const [row] = await this.conn<{ v: string }[]>`SHOW server_version`;
      return {
        product: "PostgreSQL",
        version: String(Object.values(row ?? {})[0] ?? "").split(" ")[0]!,
      };
    } catch (error) {
      throw wrap(error);
    }
  }

  async listDatabases() {
    try {
      const rows = await this.conn<{ name: string }[]>`
        SELECT datname AS name FROM pg_database
        WHERE datallowconn AND NOT datistemplate ORDER BY datname`;
      return rows.map((r) => r.name);
    } catch (error) {
      throw wrap(error);
    }
  }

  async cancel() {
    for (const query of this.#active) query.cancel();
  }

  async disconnect() {
    this.#active.clear();
    try {
      this.conn.release();
    } finally {
      await this.pool.close({ timeout: 1 });
    }
  }

  /** Schemas in the current database, without PostgreSQL's own; `public` first. */
  async listSchemas() {
    try {
      const rows = await this.conn<{ name: string }[]>`
        SELECT nspname AS name FROM pg_namespace
        WHERE nspname NOT LIKE 'pg\_%' AND nspname <> 'information_schema'
        ORDER BY nspname <> 'public', nspname`;
      return rows.map((r) => r.name);
    } catch (error) {
      throw wrap(error);
    }
  }

  /** Tables (including partitioned and foreign tables) and views (including materialized ones), without partitions. */
  async listTables(schema = "public"): Promise<TableInfo[]> {
    try {
      const rows = await this.conn<{ name: string; view: boolean }[]>`
        SELECT c.relname AS name, c.relkind IN ('v', 'm') AS view
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = ${schema} AND c.relkind IN ('r', 'p', 'f', 'v', 'm')
          AND NOT c.relispartition
        ORDER BY 2, 1`;
      return rows.map((r) => ({
        schema,
        name: r.name,
        kind: r.view ? "view" : "table",
      }));
    } catch (error) {
      throw wrap(error);
    }
  }

  async listColumns({
    schema = "public",
    name,
  }: TableRef): Promise<ColumnInfo[]> {
    try {
      const rows = await this.conn<
        {
          name: string;
          type: string;
          nullable: boolean;
          dflt: string | null;
          pk: boolean;
        }[]
      >`
        SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type,
          NOT a.attnotnull AS nullable, pg_get_expr(d.adbin, d.adrelid) AS dflt,
          COALESCE(a.attnum = ANY (i.indkey), false) AS pk
        FROM pg_attribute a
        JOIN pg_class c ON c.oid = a.attrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
        LEFT JOIN pg_index i ON i.indrelid = c.oid AND i.indisprimary
        WHERE n.nspname = ${schema} AND c.relname = ${name}
          AND a.attnum > 0 AND NOT a.attisdropped
        ORDER BY a.attnum`;
      return rows.map((r) => ({
        name: r.name,
        type: r.type,
        nullable: r.nullable,
        default: r.dflt,
        primaryKey: r.pk,
      }));
    } catch (error) {
      throw wrap(error);
    }
  }

  qualifiedName({ schema, name }: TableRef): string {
    return schema
      ? `${quoteIdent(schema)}.${quoteIdent(name)}`
      : quoteIdent(name);
  }

  /**
   * Queries that a cursor can hold are read in pages through a `WITH HOLD` cursor: the server
   * keeps the result, so a large one never has to fit in memory here, and no transaction stays
   * open between pages. Everything else is read in one go.
   */
  async execute(sql: string): Promise<ResultSet> {
    const body = cursorBody(sql);
    if (body !== null) {
      const name = `unisql_cursor_${++this.#cursors}`;
      try {
        await this.run(
          `DECLARE ${name} NO SCROLL CURSOR WITH HOLD FOR ${body}`,
        );
        return await CursorResult.open(this, name);
      } catch (error) {
        // a query the cursor check let through but PostgreSQL can't hold: run it directly
        if ((error as DriverError).code !== "0A000") throw error;
      }
    }
    const result = await this.run(sql);
    const columns = await this.resultColumns(result);
    if (columns.length > 0)
      return new BufferedResult(columns, this.decodeRows(result), null);
    const writes = /^(INSERT|UPDATE|DELETE|MERGE|COPY)\b/.test(
      result.command ?? "",
    );
    return new BufferedResult([], [], writes ? result.affectedRows : null);
  }

  async resultColumns(result: RawResult): Promise<ResultColumn[]> {
    const columns = result.columns ?? [];
    const missing = [...new Set(columns.map((c) => c.type))].filter(
      (oid) => !this.#typeNames.has(oid),
    );
    if (missing.length > 0) {
      try {
        // OIDs are integers from the server, so they can go into the text as they are
        const rows = await this.conn.unsafe<{ oid: number; name: string }[]>(
          `SELECT oid::int AS oid, format_type(oid, NULL) AS name FROM pg_type WHERE oid IN (${missing.map(Number).join(",")})`,
        );
        for (const row of rows) this.#typeNames.set(row.oid, row.name);
      } catch {
        // type names are only for display
      }
    }
    return columns.map((c) => ({
      name: c.name,
      type: this.#typeNames.get(c.type) ?? String(c.type),
    }));
  }

  decodeRows(result: RawResult): Cell[][] {
    const types = (result.columns ?? []).map((c) => c.type);
    return result.map((row) =>
      row.map((bytes, i) => (bytes === null ? null : decode(types[i]!, bytes))),
    );
  }

  /** Closes a cursor without waiting; a failure only means it is already gone. */
  closeCursor(name: string): void {
    this.run(`CLOSE ${name}`).catch(() => {});
  }
}

/** A value in PostgreSQL's text format, by type OID. */
function decode(oid: number, bytes: Uint8Array): Cell {
  const value = text(bytes);
  switch (oid) {
    case 16: // bool
      return value === "t";
    case 20: // int8
    case 21: // int2
    case 23: // int4
    case 26: // oid
      return integer(value);
    case 700: // float4
    case 701: // float8
      return Number(value);
    case 17: // bytea, as \x and hex digits
      return Uint8Array.fromHex(value.slice(2));
    default:
      return value;
  }
}

/**
 * The query to put in `DECLARE … CURSOR FOR`, or null when it should run directly: anything
 * that isn't a plain read, or several statements. A false "no" only costs reading the result
 * in one go, so the checks err on that side.
 */
export function cursorBody(sql: string): string | null {
  const body = sql.trim().replace(/[\s;]+$/, "");
  if (body.includes(";")) return null;
  const start = body
    .replace(/^(\s+|--[^\n]*(\n|$)|\/\*[\s\S]*?\*\/)+/, "")
    .replace(/^\(+\s*/, "");
  const keyword = /^[a-z]+/i.exec(start)?.[0]?.toLowerCase();
  if (!keyword || !["select", "with", "values", "table"].includes(keyword))
    return null;
  if (/\binto\b/i.test(body)) return null;
  if (/\bfor\s+(no\s+key\s+)?(update|share|key\s+share)\b/i.test(body))
    return null;
  if (keyword === "with" && /\b(insert|update|delete|merge)\b/i.test(body))
    return null;
  return body;
}

/** Rows read in pages from a `WITH HOLD` cursor. */
class CursorResult implements ResultSet {
  readonly affectedRows = null;
  done = false;
  #buffer: Cell[][];
  /** True once the cursor has no more rows (it is then closed). */
  #exhausted = false;

  private constructor(
    private readonly session: PostgresSession,
    private readonly name: string,
    readonly columns: ResultColumn[],
    rows: Cell[][],
  ) {
    this.#buffer = rows;
  }

  static async open(
    session: PostgresSession,
    name: string,
  ): Promise<CursorResult> {
    try {
      const first = await session.run(
        `FETCH FORWARD ${FIRST_PAGE} FROM ${name}`,
      );
      const result = new CursorResult(
        session,
        name,
        await session.resultColumns(first),
        session.decodeRows(first),
      );
      if (first.length < FIRST_PAGE) result.#finish();
      return result;
    } catch (error) {
      session.closeCursor(name);
      throw error;
    }
  }

  #finish(): void {
    if (this.#exhausted) return;
    this.#exhausted = true;
    this.session.closeCursor(this.name);
    if (this.#buffer.length === 0) this.done = true;
  }

  async fetch(count: number): Promise<Cell[][]> {
    if (this.done) return [];
    if (this.#buffer.length < count && !this.#exhausted) {
      const wanted = count - this.#buffer.length;
      try {
        const page = await this.session.run(
          `FETCH FORWARD ${wanted} FROM ${this.name}`,
        );
        this.#buffer.push(...this.session.decodeRows(page));
        if (page.length < wanted) this.#finish();
      } catch (error) {
        this.close();
        throw error;
      }
    }
    const rows = this.#buffer.splice(0, count);
    if (this.#exhausted && this.#buffer.length === 0) this.done = true;
    return rows;
  }

  close(): void {
    if (this.done) return;
    this.done = true;
    this.#buffer = [];
    if (!this.#exhausted) {
      this.#exhausted = true;
      this.session.closeCursor(this.name);
    }
  }
}

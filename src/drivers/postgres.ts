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
import { socketFields, sqlFields } from "./fields.ts";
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

export const postgresDriver: Driver = {
  info: {
    id: "postgres",
    name: "PostgreSQL",
    model: "relational",
    dialect: "postgres",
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

/** PostgreSQL over a local unix socket, with no password. */
export const postgresSocketDriver: Driver = {
  info: {
    ...postgresDriver.info,
    id: "postgres-socket",
    name: "PostgreSQL (Socket)",
    detectedOnly: true,
    capabilities: {
      ...postgresDriver.info.capabilities,
      tls: false,
      unixSocket: true,
    },
    fields: socketFields("/run/postgresql/.s.PGSQL.5432"),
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

  async listKeys({ schema = "public", name }: TableRef): Promise<KeyInfo[]> {
    try {
      const rows = await this.conn<
        {
          name: string;
          kind: "p" | "u" | "f";
          columns: string;
          ref_schema: string | null;
          ref_table: string | null;
          ref_columns: string | null;
        }[]
      >`
        SELECT k.conname AS name, k.contype AS kind,
          array_to_json(ARRAY(
            SELECT a.attname FROM unnest(k.conkey) WITH ORDINALITY AS u(n, i)
            JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = u.n ORDER BY u.i
          ))::text AS columns,
          rn.nspname AS ref_schema, rc.relname AS ref_table,
          array_to_json(ARRAY(
            SELECT a.attname FROM unnest(k.confkey) WITH ORDINALITY AS u(n, i)
            JOIN pg_attribute a ON a.attrelid = k.confrelid AND a.attnum = u.n ORDER BY u.i
          ))::text AS ref_columns
        FROM pg_constraint k
        JOIN pg_class c ON c.oid = k.conrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        LEFT JOIN pg_class rc ON rc.oid = k.confrelid
        LEFT JOIN pg_namespace rn ON rn.oid = rc.relnamespace
        WHERE n.nspname = ${schema} AND c.relname = ${name} AND k.contype IN ('p', 'u', 'f')
        ORDER BY position(k.contype IN 'puf'), k.conname`;
      return rows.map((r) => ({
        name: r.name,
        kind: ({ p: "primary", u: "unique", f: "foreign" } as const)[r.kind],
        columns: JSON.parse(r.columns),
        ...(r.kind === "f"
          ? {
              references: {
                schema: r.ref_schema!,
                table: r.ref_table!,
                columns: JSON.parse(r.ref_columns ?? "[]"),
              },
            }
          : {}),
      }));
    } catch (error) {
      throw wrap(error);
    }
  }

  async listIndexes({
    schema = "public",
    name,
  }: TableRef): Promise<IndexInfo[]> {
    try {
      const rows = await this.conn<
        {
          name: string;
          columns: string;
          unique: boolean;
          primary: boolean;
          predicate: string | null;
        }[]
      >`
        SELECT ic.relname AS name,
          array_to_json(ARRAY(
            SELECT pg_get_indexdef(x.indexrelid, k, true)
            FROM generate_series(1, x.indnkeyatts) AS k ORDER BY k
          ))::text AS columns,
          x.indisunique AS unique, x.indisprimary AS primary,
          pg_get_expr(x.indpred, x.indrelid, true) AS predicate
        FROM pg_index x
        JOIN pg_class ic ON ic.oid = x.indexrelid
        JOIN pg_class c ON c.oid = x.indrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = ${schema} AND c.relname = ${name}
        ORDER BY NOT x.indisprimary, ic.relname`;
      return rows.map((r) => ({
        name: r.name,
        columns: JSON.parse(r.columns),
        unique: r.unique,
        primary: r.primary,
        predicate: r.predicate,
      }));
    } catch (error) {
      throw wrap(error);
    }
  }

  /**
   * PostgreSQL has no `SHOW CREATE TABLE`, so the DDL is put together from the catalogs:
   * columns, constraints (`pg_get_constraintdef`), other indexes, triggers; views from
   * `pg_get_viewdef`.
   */
  async tableDdl({ schema = "public", name }: TableRef): Promise<string> {
    try {
      const [rel] = await this.conn<
        {
          oid: number;
          kind: string;
          qname: string;
          viewdef: string | null;
          partkey: string | null;
        }[]
      >`
        SELECT c.oid::int AS oid, c.relkind AS kind,
          quote_ident(n.nspname) || '.' || quote_ident(c.relname) AS qname,
          CASE WHEN c.relkind IN ('v', 'm') THEN pg_get_viewdef(c.oid, true) END AS viewdef,
          CASE WHEN c.relkind = 'p' THEN pg_get_partkeydef(c.oid) END AS partkey
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = ${schema} AND c.relname = ${name}`;
      if (!rel)
        throw new DriverError(
          `relation "${schema}.${name}" does not exist`,
          "42P01",
        );
      const parts: string[] = [];
      if (rel.viewdef !== null) {
        const materialized = rel.kind === "m" ? "MATERIALIZED " : "";
        parts.push(
          `CREATE ${materialized}VIEW ${rel.qname} AS\n${rel.viewdef.trim().replace(/;$/, "")};`,
        );
      } else {
        const columns = await this.conn<
          {
            name: string;
            type: string;
            notnull: boolean;
            dflt: string | null;
            identity: string;
            generated: string;
            serial: boolean;
          }[]
        >`
          SELECT quote_ident(a.attname) AS name, format_type(a.atttypid, a.atttypmod) AS type,
            a.attnotnull AS notnull, pg_get_expr(d.adbin, d.adrelid) AS dflt,
            a.attidentity AS identity, a.attgenerated AS generated,
            pg_get_serial_sequence(${rel.qname}, a.attname) IS NOT NULL
              AND a.attidentity = '' AS serial
          FROM pg_attribute a
          LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
          WHERE a.attrelid = ${rel.oid} AND a.attnum > 0 AND NOT a.attisdropped
          ORDER BY a.attnum`;
        const constraints = await this.conn<{ name: string; def: string }[]>`
          SELECT quote_ident(conname) AS name, pg_get_constraintdef(oid, true) AS def
          FROM pg_constraint
          WHERE conrelid = ${rel.oid} AND contype IN ('p', 'u', 'f', 'c', 'x')
          ORDER BY position(contype IN 'pufcx'), conname`;
        const lines = columns.map((c) => {
          // a sequence the column owns goes away with the table: write it as serial
          const serial =
            c.serial && c.dflt?.startsWith("nextval(")
              ? SERIAL_TYPES[c.type]
              : undefined;
          let line = `  ${c.name} ${serial ?? c.type}`;
          if (serial) {
            // the sequence comes with the type
          } else if (c.generated === "s" || c.generated === "v")
            line += ` GENERATED ALWAYS AS (${c.dflt}) ${c.generated === "s" ? "STORED" : "VIRTUAL"}`;
          else if (c.identity === "a") line += " GENERATED ALWAYS AS IDENTITY";
          else if (c.identity === "d")
            line += " GENERATED BY DEFAULT AS IDENTITY";
          else if (c.dflt !== null) line += ` DEFAULT ${c.dflt}`;
          if (c.notnull && c.identity === "") line += " NOT NULL";
          return line;
        });
        for (const k of constraints)
          lines.push(`  CONSTRAINT ${k.name} ${k.def}`);
        const partition = rel.partkey ? ` PARTITION BY ${rel.partkey}` : "";
        parts.push(
          `CREATE TABLE ${rel.qname} (\n${lines.join(",\n")}\n)${partition};`,
        );
      }
      const indexes = await this.conn<{ def: string }[]>`
        SELECT pg_get_indexdef(i.indexrelid) AS def
        FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
        WHERE i.indrelid = ${rel.oid} AND NOT EXISTS (
          SELECT 1 FROM pg_constraint k WHERE k.conindid = i.indexrelid AND k.conrelid = i.indrelid)
        ORDER BY ic.relname`;
      const triggers = await this.conn<{ def: string }[]>`
        SELECT pg_get_triggerdef(oid, true) AS def FROM pg_trigger
        WHERE tgrelid = ${rel.oid} AND NOT tgisinternal ORDER BY tgname`;
      for (const { def } of [...indexes, ...triggers]) parts.push(`${def};`);
      return parts.join("\n\n");
    } catch (error) {
      throw wrap(error);
    }
  }

  /** Functions and procedures, without aggregates, window functions and those of extensions. */
  async listRoutines(schema = "public"): Promise<RoutineInfo[]> {
    try {
      const rows = await this.conn<
        {
          name: string;
          kind: "f" | "p";
          args: string;
          returns: string | null;
        }[]
      >`
        SELECT p.proname AS name, p.prokind AS kind,
          pg_get_function_identity_arguments(p.oid) AS args,
          CASE WHEN p.prokind = 'f' THEN pg_get_function_result(p.oid) END AS returns
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = ${schema} AND p.prokind IN ('f', 'p')
          AND NOT EXISTS (
            SELECT 1 FROM pg_depend d
            WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e'
          )
        ORDER BY 1, 3`;
      return rows.map((r) => ({
        schema,
        name: r.name,
        kind: r.kind === "p" ? "procedure" : "function",
        arguments: r.args,
        returns: r.returns,
      }));
    } catch (error) {
      throw wrap(error);
    }
  }

  async listTriggers(schema = "public"): Promise<TriggerInfo[]> {
    try {
      const rows = await this.conn<
        { name: string; table: string; type: number }[]
      >`
        SELECT t.tgname AS name, c.relname AS table, t.tgtype::int AS type
        FROM pg_trigger t
        JOIN pg_class c ON c.oid = t.tgrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = ${schema} AND NOT t.tgisinternal
        ORDER BY 1, 2`;
      return rows.map((r) => ({
        schema,
        name: r.name,
        table: r.table,
        ...triggerType(r.type),
      }));
    } catch (error) {
      throw wrap(error);
    }
  }

  quoteIdent(name: string): string {
    return quoteIdent(name);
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

const SERIAL_TYPES: Record<string, string> = {
  smallint: "smallserial",
  integer: "serial",
  bigint: "bigserial",
};

/** Timing and events from `pg_trigger.tgtype` (see `TRIGGER_TYPE_*` in PostgreSQL's source). */
export function triggerType(
  type: number,
): Pick<TriggerInfo, "timing" | "events"> {
  const events: TriggerInfo["events"] = [];
  if (type & 4) events.push("INSERT");
  if (type & 16) events.push("UPDATE");
  if (type & 8) events.push("DELETE");
  if (type & 32) events.push("TRUNCATE");
  return {
    timing: type & 64 ? "INSTEAD OF" : type & 2 ? "BEFORE" : "AFTER",
    events,
  };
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

/**
 * MySQL and MariaDB. They share the wire protocol and Bun's MySQL client, so one session class
 * serves both.
 *
 * Bun's MySQL client has no cursors, so a result is read in one go and handed out in pages.
 */
import { SQL } from "bun";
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

type Flavor = "mysql" | "mariadb";

function mysqlFamily(id: Flavor, name: string): Driver {
  return {
    info: {
      id,
      name,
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
      fields: sqlFields(3306),
    },
    connect: (request) => MysqlSession.open(id, request),
  };
}

export const mysqlDriver = mysqlFamily("mysql", "MySQL");
export const mariadbDriver = mysqlFamily("mariadb", "MariaDB");

/** The server's error number (`1146`, …) when it sent one, else Bun's code (`ERR_MYSQL_…`). */
function wrap(error: unknown): DriverError {
  if (error instanceof DriverError) return error;
  const e = (error ?? {}) as {
    message?: string;
    code?: string;
    errno?: number;
  };
  return new DriverError(
    e.message ?? String(error),
    e.errno !== undefined ? String(e.errno) : (e.code ?? "MYSQL_ERROR"),
    { cause: error },
  );
}

const quoteIdent = (name: string) => `\`${name.replaceAll("`", "``")}\``;

/** The server's own databases, left out of the explorer. */
const SYSTEM_SCHEMAS = new Set([
  "information_schema",
  "performance_schema",
  "mysql",
  "sys",
]);

/** information_schema columns can arrive as bytes, depending on the server's character set. */
const str = (value: unknown): string =>
  value instanceof Uint8Array ? text(value) : String(value);

export class MysqlSession implements RelationalSession {
  readonly model = "relational" as const;
  #running = 0;

  private constructor(
    private readonly flavor: Flavor,
    private readonly options: Bun.SQL.PostgresOrMySQLOptions,
    private readonly pool: SQL,
    private readonly conn: Bun.ReservedSQL,
    private readonly connectionId: number,
    private readonly version: string,
  ) {}

  get #mariadb(): boolean {
    return /mariadb/i.test(this.version);
  }

  static async open(
    flavor: Flavor,
    request: ConnectRequest,
  ): Promise<MysqlSession> {
    const options = clientOptions(flavor, request, 3306);
    options.bigint = true;
    // count the rows an UPDATE matched, as PostgreSQL and SQLite do
    options.foundRows = true;
    const { pool, conn } = await reserve(options, wrap);
    try {
      if (request.readOnly)
        await conn.unsafe("SET SESSION TRANSACTION READ ONLY").simple();
      const [row] = await conn<
        { id: number | bigint; v: unknown }[]
      >`SELECT CONNECTION_ID() AS id, VERSION() AS v`;
      return new MysqlSession(
        flavor,
        options,
        pool,
        conn,
        Number(row!.id),
        str(row!.v),
      );
    } catch (error) {
      conn.release();
      await pool.close({ timeout: 0 });
      throw wrap(error);
    }
  }

  async #run(sql: string): Promise<RawResult> {
    this.#running++;
    try {
      return pickResult(await this.conn.unsafe(sql).simple().raw());
    } catch (error) {
      throw wrap(error);
    } finally {
      this.#running--;
    }
  }

  async #query<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      throw wrap(error);
    }
  }

  async ping() {
    await this.#run("SELECT 1");
  }

  async serverInfo() {
    return {
      product: this.#mariadb || this.flavor === "mariadb" ? "MariaDB" : "MySQL",
      version: this.version.split("-")[0]!,
    };
  }

  async listDatabases() {
    const rows = await this.#query(() =>
      this.conn.unsafe("SHOW DATABASES").values(),
    );
    return (rows as unknown[][]).map((r) => str(r[0]));
  }

  /**
   * Stops the running statement with `KILL QUERY` from a second connection: Bun can't cancel a
   * MySQL query that it has sent.
   */
  async cancel() {
    if (this.#running === 0) return;
    const killer = new SQL({ ...this.options, max: 1 });
    try {
      await killer.unsafe(`KILL QUERY ${this.connectionId}`);
    } catch (error) {
      throw wrap(error);
    } finally {
      await killer.close({ timeout: 0 });
    }
  }

  async disconnect() {
    try {
      this.conn.release();
    } finally {
      await this.pool.close({ timeout: 1 });
    }
  }

  /** Databases, without the server's own. */
  async listSchemas() {
    return (await this.listDatabases()).filter(
      (name) => !SYSTEM_SCHEMAS.has(name),
    );
  }

  async #currentDatabase(): Promise<string | null> {
    const [row] = await this.#query(
      () => this.conn<{ db: unknown }[]>`SELECT DATABASE() AS db`,
    );
    return row?.db == null ? null : str(row.db);
  }

  async listTables(schema?: string): Promise<TableInfo[]> {
    const database = schema ?? (await this.#currentDatabase());
    if (database === null) return [];
    const rows = await this.#query(
      () => this.conn<{ name: unknown; type: unknown }[]>`
        SELECT TABLE_NAME AS name, TABLE_TYPE AS type FROM information_schema.TABLES
        WHERE TABLE_SCHEMA = ${database}
        ORDER BY TABLE_TYPE LIKE '%VIEW', TABLE_NAME`,
    );
    return rows.map((r) => ({
      schema: database,
      name: str(r.name),
      kind: str(r.type).endsWith("VIEW") ? "view" : "table",
    }));
  }

  async listColumns({ schema, name }: TableRef): Promise<ColumnInfo[]> {
    const database = schema ?? (await this.#currentDatabase());
    if (database === null) return [];
    const rows = await this.#query(
      () => this.conn<
        {
          name: unknown;
          type: unknown;
          nullable: unknown;
          dflt: unknown;
          ckey: unknown;
        }[]
      >`
        SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable,
          COLUMN_DEFAULT AS dflt, COLUMN_KEY AS ckey
        FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = ${database} AND TABLE_NAME = ${name}
        ORDER BY ORDINAL_POSITION`,
    );
    return rows.map((r) => ({
      name: str(r.name),
      type: str(r.type),
      nullable: str(r.nullable) === "YES",
      // MariaDB writes defaults as SQL ('text', NULL), MySQL as plain values
      default:
        r.dflt == null || (this.#mariadb && str(r.dflt) === "NULL")
          ? null
          : str(r.dflt),
      primaryKey: str(r.ckey) === "PRI",
    }));
  }

  qualifiedName({ schema, name }: TableRef): string {
    return schema
      ? `${quoteIdent(schema)}.${quoteIdent(name)}`
      : quoteIdent(name);
  }

  async execute(sql: string): Promise<ResultSet> {
    const result = await this.#run(sql);
    const columns = result.columns ?? [];
    if (columns.length === 0)
      return new BufferedResult([], [], result.affectedRows);
    return new BufferedResult(
      columns.map(resultColumn),
      result.map((row) =>
        row.map((bytes, i) =>
          bytes === null ? null : decode(columns[i]!, bytes),
        ),
      ),
      null,
    );
  }
}

// Column type codes and flags of the MySQL protocol
const enum T {
  Decimal = 0,
  Tiny = 1,
  Short = 2,
  Long = 3,
  Float = 4,
  Double = 5,
  Null = 6,
  Timestamp = 7,
  LongLong = 8,
  Int24 = 9,
  Date = 10,
  Time = 11,
  DateTime = 12,
  Year = 13,
  VarChar = 15,
  Bit = 16,
  Json = 245,
  NewDecimal = 246,
  Enum = 247,
  Set = 248,
  TinyBlob = 249,
  MediumBlob = 250,
  LongBlob = 251,
  Blob = 252,
  VarString = 253,
  String = 254,
  Geometry = 255,
}
const UNSIGNED = 32;
const BINARY = 128;
const ENUM = 256;
const SET = 2048;

const strict = new TextDecoder("utf-8", { fatal: true });

/**
 * A value in the text protocol, by column type. The protocol marks binary strings and text
 * with a binary collation (`utf8mb4_bin`) the same way, so a binary-flagged value is shown as
 * text when it is valid UTF-8 without control characters, and as bytes otherwise.
 */
function decode(column: Bun.SQL.ResultColumn, bytes: Uint8Array): Cell {
  switch (column.type) {
    case T.Tiny:
    case T.Short:
    case T.Long:
    case T.LongLong:
    case T.Int24:
    case T.Year:
      return integer(text(bytes));
    case T.Float:
    case T.Double:
      return Number(text(bytes));
    case T.Null:
      return null;
    case T.Bit: {
      let n = 0n;
      for (const byte of bytes) n = (n << 8n) | BigInt(byte);
      return n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : n;
    }
    case T.Geometry:
      return bytes.slice();
    case T.VarChar:
    case T.TinyBlob:
    case T.MediumBlob:
    case T.LongBlob:
    case T.Blob:
    case T.VarString:
    case T.String:
      if ((column.flags ?? 0) & BINARY && !(column.flags! & (ENUM | SET))) {
        try {
          const value = strict.decode(bytes);
          if (!/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value)) return value;
        } catch {
          // not UTF-8
        }
        return bytes.slice();
      }
      return text(bytes);
    default:
      return text(bytes);
  }
}

const TYPE_NAMES: Partial<Record<number, string>> = {
  [T.Decimal]: "DECIMAL",
  [T.NewDecimal]: "DECIMAL",
  [T.Tiny]: "TINYINT",
  [T.Short]: "SMALLINT",
  [T.Long]: "INT",
  [T.Float]: "FLOAT",
  [T.Double]: "DOUBLE",
  [T.Null]: "NULL",
  [T.Timestamp]: "TIMESTAMP",
  [T.LongLong]: "BIGINT",
  [T.Int24]: "MEDIUMINT",
  [T.Date]: "DATE",
  [T.Time]: "TIME",
  [T.DateTime]: "DATETIME",
  [T.Year]: "YEAR",
  [T.Bit]: "BIT",
  [T.Json]: "JSON",
  [T.Enum]: "ENUM",
  [T.Set]: "SET",
  [T.Geometry]: "GEOMETRY",
};

function resultColumn(column: Bun.SQL.ResultColumn): ResultColumn {
  const flags = column.flags ?? 0;
  const binary = (flags & BINARY) !== 0;
  let type: string;
  switch (column.type) {
    case T.TinyBlob:
    case T.MediumBlob:
    case T.LongBlob:
    case T.Blob:
      type = binary ? "BLOB" : "TEXT";
      break;
    case T.VarChar:
    case T.VarString:
      type = binary ? "VARBINARY" : "VARCHAR";
      break;
    case T.String:
      type =
        flags & ENUM
          ? "ENUM"
          : flags & SET
            ? "SET"
            : binary
              ? "BINARY"
              : "CHAR";
      break;
    default:
      type = TYPE_NAMES[column.type] ?? String(column.type);
      if (flags & UNSIGNED && /INT|DECIMAL|FLOAT|DOUBLE/.test(type))
        type += " UNSIGNED";
  }
  return { name: column.name, type };
}

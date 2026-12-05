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

type Flavor = "mysql" | "mariadb";

function mysqlFamily(id: Flavor, name: string): Driver {
  return {
    info: {
      id,
      name,
      model: "relational",
      dialect: "mysql",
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

/** MySQL or MariaDB over a local unix socket, with no password. */
function socketVariant(base: Driver, flavor: Flavor): Driver {
  return {
    info: {
      ...base.info,
      id: `${flavor}-socket`,
      name: `${base.info.name} (Socket)`,
      detectedOnly: true,
      capabilities: { ...base.info.capabilities, tls: false, unixSocket: true },
      fields: socketFields("/run/mysqld/mysqld.sock"),
    },
    connect: (request) => MysqlSession.open(flavor, request),
  };
}

export const mysqlSocketDriver = socketVariant(mysqlDriver, "mysql");
export const mariadbSocketDriver = socketVariant(mariadbDriver, "mariadb");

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

  async listKeys({ schema, name }: TableRef): Promise<KeyInfo[]> {
    const database = schema ?? (await this.#currentDatabase());
    if (database === null) return [];
    const rows = await this.#query(
      () => this.conn<
        {
          name: unknown;
          type: unknown;
          col: unknown;
          ref_schema: unknown;
          ref_table: unknown;
          ref_col: unknown;
        }[]
      >`
        SELECT c.CONSTRAINT_NAME AS name, c.CONSTRAINT_TYPE AS type, k.COLUMN_NAME AS col,
          k.REFERENCED_TABLE_SCHEMA AS ref_schema, k.REFERENCED_TABLE_NAME AS ref_table,
          k.REFERENCED_COLUMN_NAME AS ref_col
        FROM information_schema.TABLE_CONSTRAINTS c
        JOIN information_schema.KEY_COLUMN_USAGE k
          ON k.CONSTRAINT_SCHEMA = c.CONSTRAINT_SCHEMA AND k.CONSTRAINT_NAME = c.CONSTRAINT_NAME
          AND k.TABLE_SCHEMA = c.TABLE_SCHEMA AND k.TABLE_NAME = c.TABLE_NAME
        WHERE c.TABLE_SCHEMA = ${database} AND c.TABLE_NAME = ${name}
          AND c.CONSTRAINT_TYPE IN ('PRIMARY KEY', 'UNIQUE', 'FOREIGN KEY')
        ORDER BY FIELD(c.CONSTRAINT_TYPE, 'PRIMARY KEY', 'UNIQUE', 'FOREIGN KEY'),
          c.CONSTRAINT_NAME, k.ORDINAL_POSITION`,
    );
    const keys = new Map<string, KeyInfo>();
    for (const r of rows) {
      const keyName = str(r.name);
      const type = str(r.type);
      let key = keys.get(`${type}\0${keyName}`);
      if (!key) {
        const kind =
          type === "PRIMARY KEY"
            ? "primary"
            : type === "UNIQUE"
              ? "unique"
              : "foreign";
        key = { name: keyName, kind, columns: [] };
        if (kind === "foreign")
          key.references = {
            schema: str(r.ref_schema),
            table: str(r.ref_table),
            columns: [],
          };
        keys.set(`${type}\0${keyName}`, key);
      }
      key.columns.push(str(r.col));
      if (key.references && r.ref_col != null)
        key.references.columns.push(str(r.ref_col));
    }
    return [...keys.values()];
  }

  async listIndexes({ schema, name }: TableRef): Promise<IndexInfo[]> {
    const database = schema ?? (await this.#currentDatabase());
    if (database === null) return [];
    // functional indexes have no column name; MariaDB doesn't have them (or the EXPRESSION column)
    const rows = await this.#query(
      () => this.conn<{ name: unknown; non_unique: unknown; col: unknown }[]>`
        SELECT INDEX_NAME AS name, NON_UNIQUE AS non_unique, COLUMN_NAME AS col
        FROM information_schema.STATISTICS
        WHERE TABLE_SCHEMA = ${database} AND TABLE_NAME = ${name}
        ORDER BY INDEX_NAME <> 'PRIMARY', INDEX_NAME, SEQ_IN_INDEX`,
    );
    const indexes = new Map<string, IndexInfo>();
    for (const r of rows) {
      const indexName = str(r.name);
      let index = indexes.get(indexName);
      if (!index) {
        index = {
          name: indexName,
          columns: [],
          unique: Number(r.non_unique) === 0,
          primary: indexName === "PRIMARY",
          predicate: null,
        };
        indexes.set(indexName, index);
      }
      index.columns.push(r.col == null ? "(expression)" : str(r.col));
    }
    return [...indexes.values()];
  }

  /** `SHOW CREATE TABLE` (or `VIEW`), then the table's triggers. */
  async tableDdl({ schema, name }: TableRef): Promise<string> {
    const table = this.qualifiedName({ schema, name });
    const [row] = (await this.#query(() =>
      this.conn.unsafe(`SHOW CREATE TABLE ${table}`).values(),
    )) as unknown[][];
    const parts = [`${str(row![1])};`];
    const database = schema ?? (await this.#currentDatabase());
    const triggers = await this.#query(
      () => this.conn<
        { name: unknown; timing: unknown; event: unknown; body: unknown }[]
      >`
        SELECT TRIGGER_NAME AS name, ACTION_TIMING AS timing, EVENT_MANIPULATION AS event,
          ACTION_STATEMENT AS body
        FROM information_schema.TRIGGERS
        WHERE EVENT_OBJECT_SCHEMA = ${database} AND EVENT_OBJECT_TABLE = ${name}
        ORDER BY ACTION_ORDER`,
    );
    for (const t of triggers)
      parts.push(
        `CREATE TRIGGER ${quoteIdent(str(t.name))} ${str(t.timing)} ${str(t.event)} ON ${quoteIdent(name)}\nFOR EACH ROW ${str(t.body)};`,
      );
    return parts.join("\n\n");
  }

  async listRoutines(schema?: string): Promise<RoutineInfo[]> {
    const database = schema ?? (await this.#currentDatabase());
    if (database === null) return [];
    const rows = await this.#query(
      () => this.conn<
        { name: unknown; type: unknown; args: unknown; returns: unknown }[]
      >`
        SELECT r.ROUTINE_NAME AS name, r.ROUTINE_TYPE AS type,
          (SELECT GROUP_CONCAT(
              CONCAT_WS(' ', IF(r.ROUTINE_TYPE = 'PROCEDURE', p.PARAMETER_MODE, NULL),
                p.PARAMETER_NAME, p.DTD_IDENTIFIER)
              ORDER BY p.ORDINAL_POSITION SEPARATOR ', ')
            FROM information_schema.PARAMETERS p
            WHERE p.SPECIFIC_SCHEMA = r.ROUTINE_SCHEMA AND p.SPECIFIC_NAME = r.SPECIFIC_NAME
              AND p.ORDINAL_POSITION > 0) AS args,
          IF(r.ROUTINE_TYPE = 'FUNCTION', r.DTD_IDENTIFIER, NULL) AS returns
        FROM information_schema.ROUTINES r
        WHERE r.ROUTINE_SCHEMA = ${database}
        ORDER BY r.ROUTINE_NAME`,
    );
    return rows.map((r) => ({
      schema: database,
      name: str(r.name),
      kind: str(r.type) === "PROCEDURE" ? "procedure" : "function",
      arguments: r.args == null ? "" : str(r.args),
      returns: r.returns == null ? null : str(r.returns),
    }));
  }

  async listTriggers(schema?: string): Promise<TriggerInfo[]> {
    const database = schema ?? (await this.#currentDatabase());
    if (database === null) return [];
    const rows = await this.#query(
      () => this.conn<
        { name: unknown; table: unknown; timing: unknown; event: unknown }[]
      >`
        SELECT TRIGGER_NAME AS name, EVENT_OBJECT_TABLE AS \`table\`,
          ACTION_TIMING AS timing, EVENT_MANIPULATION AS event
        FROM information_schema.TRIGGERS
        WHERE TRIGGER_SCHEMA = ${database}
        ORDER BY TRIGGER_NAME`,
    );
    return rows.map((r) => ({
      schema: database,
      name: str(r.name),
      table: str(r.table),
      timing: str(r.timing) as TriggerInfo["timing"],
      events: [str(r.event) as TriggerInfo["events"][number]],
    }));
  }

  quoteIdent(name: string): string {
    return quoteIdent(name);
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

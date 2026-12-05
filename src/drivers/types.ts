/**
 * The driver interface (draft). Built-in drivers implement it directly; plugin drivers will
 * implement it over JSON-RPC. See "Driver interface" in ROADMAP.md.
 */
import type { Credentials } from "../core/credentials.ts";
import type { OptionValue } from "../core/connections.ts";

export type DataModel = "relational" | "document" | "keyvalue";

/** The SQL a relational driver speaks, for splitting scripts and highlighting. */
export type SqlDialect = "postgres" | "mysql" | "sqlite";

/** What a driver supports. The UI only shows what is declared here. */
export interface Capabilities {
  schemas: boolean;
  views: boolean;
  routines: boolean;
  triggers: boolean;
  transactions: boolean;
  explain: boolean;
  readOnly: boolean;
  cancel: boolean;
  tls: boolean;
  ssh: boolean;
  unixSocket: boolean;
}

/** A field in the connection form. Secret fields are stored in the vault, never in connections.json. */
export interface FieldSpec {
  key: string;
  label: string;
  type: "text" | "number" | "path" | "boolean" | "password";
  required?: boolean;
  default?: OptionValue;
  placeholder?: string;
  secret?: boolean;
  /** Shown only while the path in the field with this key names a file that doesn't exist. */
  onlyWhenMissing?: string;
}

export interface DriverInfo {
  id: string;
  name: string;
  model: DataModel;
  /** Offered for new connections only when a local socket is found (see sockets.ts). */
  detectedOnly?: boolean;
  /** For relational drivers; scripts are split as PostgreSQL's when it isn't given. */
  dialect?: SqlDialect;
  capabilities: Capabilities;
  fields: FieldSpec[];
}

export interface ConnectRequest {
  options: Record<string, OptionValue>;
  credentials: Credentials;
  readOnly: boolean;
}

export interface Driver {
  info: DriverInfo;
  connect(request: ConnectRequest): Promise<Session>;
}

export interface ServerInfo {
  product: string;
  version: string;
}

export interface Session {
  readonly model: DataModel;
  ping(): Promise<void>;
  serverInfo(): Promise<ServerInfo>;
  listDatabases(): Promise<string[]>;
  /** Cancels the running request, if the driver can. */
  cancel(): Promise<void>;
  disconnect(): Promise<void>;
}

export type ObjectKind = "table" | "view";

export interface TableRef {
  schema?: string;
  name: string;
}

export interface TableInfo extends TableRef {
  kind: ObjectKind;
}

export interface ColumnInfo {
  name: string;
  type: string;
  nullable: boolean;
  default: string | null;
  primaryKey: boolean;
}

export interface RoutineInfo {
  schema?: string;
  name: string;
  kind: "function" | "procedure";
  /** The argument list as the engine writes it, e.g. `uid bigint`. */
  arguments: string;
  /** The return type; null for procedures. */
  returns: string | null;
}

export interface TriggerInfo {
  schema?: string;
  name: string;
  /** The table or view it fires on. */
  table: string;
  timing: "BEFORE" | "AFTER" | "INSTEAD OF";
  events: ("INSERT" | "UPDATE" | "DELETE" | "TRUNCATE")[];
}

export interface KeyInfo {
  /** Null when the engine doesn't name it (SQLite). */
  name: string | null;
  kind: "primary" | "unique" | "foreign";
  columns: string[];
  /** For foreign keys. `columns` is empty when the key points at the primary key implicitly. */
  references?: { schema?: string; table: string; columns: string[] };
}

export interface IndexInfo {
  name: string;
  /** Column names; an expression is written as SQL. */
  columns: string[];
  unique: boolean;
  primary: boolean;
  /** The `WHERE` of a partial index. */
  predicate: string | null;
}

export interface ResultColumn {
  name: string;
  type: string;
}

/** A cell value as the driver returns it. */
export type Cell = string | number | bigint | boolean | Uint8Array | null;

/**
 * The result of one statement. Rows are read in pages with `fetch`, so a large result never has
 * to be held in memory at once.
 */
export interface ResultSet {
  /** Empty when the statement returns no rows. */
  readonly columns: ResultColumn[];
  /** Rows changed by a write statement. */
  readonly affectedRows: number | null;
  /** Up to `count` more rows; an empty array once the result is exhausted. */
  fetch(count: number): Promise<Cell[][]>;
  readonly done: boolean;
  close(): void;
}

export interface RelationalSession extends Session {
  readonly model: "relational";
  listSchemas(): Promise<string[]>;
  listTables(schema?: string): Promise<TableInfo[]>;
  listColumns(table: TableRef): Promise<ColumnInfo[]>;
  /** Primary, unique and foreign keys of a table. */
  listKeys(table: TableRef): Promise<KeyInfo[]>;
  listIndexes(table: TableRef): Promise<IndexInfo[]>;
  /** Functions and procedures; empty unless the `routines` capability is declared. */
  listRoutines(schema?: string): Promise<RoutineInfo[]>;
  /** Empty unless the `triggers` capability is declared. */
  listTriggers(schema?: string): Promise<TriggerInfo[]>;
  /** `CREATE` statements for a table or view, with its indexes and triggers. */
  tableDdl(table: TableRef): Promise<string>;
  /** A name quoted the engine's way. */
  quoteIdent(name: string): string;
  /** The table's name as the engine's SQL spells it, quoted and qualified where needed. */
  qualifiedName(table: TableRef): string;
  /** Runs one statement. */
  execute(sql: string): Promise<ResultSet>;
}

export function isRelational(session: Session): session is RelationalSession {
  return session.model === "relational";
}

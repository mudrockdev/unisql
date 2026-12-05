/**
 * What the PostgreSQL and MySQL / MariaDB drivers share: both run on `Bun.SQL`.
 *
 * A session holds one reserved connection, so session state (`SET`, `USE`, temporary tables,
 * transactions, cursors) carries over from one statement to the next, as in a terminal client.
 * User statements run with `.simple().raw()`: the text protocol, with every value as the bytes
 * the server sent. Each driver decodes them by column type, so values are shown exactly as the
 * server wrote them (Bun's own parsing turns timestamps into `Date`s and drops microseconds).
 */
import { SQL } from "bun";
import { userInfo } from "os";
import type { OptionValue } from "../core/connections.ts";
import { DriverError } from "./errors.ts";
import type { Cell, ConnectRequest, ResultColumn, ResultSet } from "./types.ts";

export type TlsMode =
  "disable" | "allow" | "prefer" | "require" | "verify-ca" | "verify-full";

const TLS_MODES: Record<string, TlsMode> = {
  disable: "disable",
  disabled: "disable",
  false: "disable",
  allow: "allow",
  prefer: "prefer",
  preferred: "prefer",
  require: "require",
  required: "require",
  true: "require",
  "verify-ca": "verify-ca",
  verify_ca: "verify-ca",
  "verify-full": "verify-full",
  verify_identity: "verify-full",
};

/**
 * The TLS mode from an imported URL (`?sslmode=`, `?ssl-mode=`, `?ssl=`), else `prefer`: use TLS
 * when the server offers it, as `psql` and `mysql` do. Full TLS settings arrive in 0.7.
 */
export function tlsMode(options: Record<string, OptionValue>): TlsMode {
  for (const key of ["param.sslmode", "param.ssl-mode", "param.ssl"]) {
    const value = options[key];
    if (value === undefined) continue;
    const mode = TLS_MODES[String(value).toLowerCase()];
    if (!mode)
      throw new DriverError(`unknown TLS mode "${value}"`, "UNISQL_TLS_MODE");
    return mode;
  }
  return "prefer";
}

/** The login name, which socket authentication (peer, auth_socket, unix_socket) expects as the user. */
export function loginName(
  env: Record<string, string | undefined> = process.env,
): string {
  // os.userInfo: Bun has no API for the current user
  return env.USER || env.LOGNAME || userInfo().username;
}

/**
 * Options for `new SQL()` from a connection's settings. Without a user or a database, Bun's
 * defaults apply, as in `psql` and `mysql`: `PGUSER` / `USER`, then `postgres` or `root`.
 *
 * With a `socket` option the connection goes through that unix socket, without TLS or a
 * password, and the user defaults to the login name.
 */
export function clientOptions(
  adapter: "postgres" | "mysql" | "mariadb",
  { options, credentials }: ConnectRequest,
  defaultPort: number,
): Bun.SQL.PostgresOrMySQLOptions {
  const socket = String(options.socket ?? "").trim();
  if (socket) {
    const database = String(options.database ?? "").trim();
    return {
      adapter,
      path: socket,
      username: String(options.user ?? "").trim() || loginName(),
      password: "",
      ...(database ? { database } : {}),
      tls: false,
      max: 1,
      connectionTimeout: 15,
    };
  }
  const port = Number(options.port ?? defaultPort);
  if (!Number.isInteger(port) || port <= 0 || port > 65535)
    throw new DriverError(
      "the port must be a number from 1 to 65535",
      "UNISQL_PORT",
    );
  const database = String(options.database ?? "").trim();
  const user = String(options.user ?? "").trim();
  return {
    adapter,
    hostname: String(options.host ?? "localhost").trim() || "localhost",
    port,
    ...(user ? { username: user } : {}),
    password: credentials.password ?? "",
    ...(database ? { database } : {}),
    tls: tlsMode(options),
    max: 1,
    connectionTimeout: 15,
  };
}

/** Opens a pool of one and reserves its connection for the session. */
export async function reserve(
  options: Bun.SQL.PostgresOrMySQLOptions,
  toError: (error: unknown) => DriverError,
): Promise<{ pool: SQL; conn: Bun.ReservedSQL }> {
  const pool = new SQL(options);
  try {
    return { pool, conn: await pool.reserve() };
  } catch (error) {
    await pool.close({ timeout: 0 }).catch(() => {});
    throw toError(error);
  }
}

export interface RawResult extends Array<(Uint8Array | null)[]> {
  columns: Bun.SQL.ResultColumn[] | null;
  affectedRows: number;
  command: string | null;
}

/**
 * A query with several statements resolves to an array of results. The first one that returns
 * rows is shown (a MySQL `CALL` ends with a result that has none), else the last.
 */
export function pickResult(result: unknown): RawResult {
  const r = result as RawResult & RawResult[];
  if (r.columns !== undefined) return r;
  const results = r as unknown as RawResult[];
  return (
    results.find((x) => (x.columns?.length ?? 0) > 0) ??
    results.at(-1) ??
    Object.assign([], { columns: [], affectedRows: 0, command: null })
  );
}

const decoder = new TextDecoder();
export const text = (bytes: Uint8Array): string => decoder.decode(bytes);

/** An integer as a number when it fits, else a bigint. */
export function integer(value: string): number | bigint {
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : BigInt(value);
}

/** Rows that were read in one go. */
export class BufferedResult implements ResultSet {
  done: boolean;
  #rows: Cell[][];

  constructor(
    readonly columns: ResultColumn[],
    rows: Cell[][],
    readonly affectedRows: number | null,
  ) {
    this.#rows = rows;
    this.done = rows.length === 0;
  }

  async fetch(count: number): Promise<Cell[][]> {
    const page = this.#rows.splice(0, count);
    if (this.#rows.length === 0) this.close();
    return page;
  }

  close(): void {
    this.done = true;
    this.#rows = [];
  }
}

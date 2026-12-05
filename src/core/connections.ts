/**
 * Saved connections (connections.json). Credentials are never written here: they go to the vault,
 * and `credentials` only says where.
 */
import { isAbsolute, resolve } from "path";
import type { Credentials } from "./credentials.ts";
import {
  ConfigError,
  readVersioned,
  writeVersioned,
  type VersionedFile,
} from "./files.ts";

/** Where a connection's credentials are kept. `ask` saves nothing and asks on each connect. */
export type CredentialMode = "keyring" | "local" | "ask";

export type OptionValue = string | number | boolean;

export interface Connection {
  id: string;
  name: string;
  /** Driver id: `sqlite`, `postgres`, `mysql`, `mariadb`, `redis`, `valkey`, `mongodb`, or a plugin's. */
  driver: string;
  group?: string;
  color?: string;
  readOnly?: boolean;
  production?: boolean;
  credentials: CredentialMode;
  /** Driver-specific, non-secret settings: host, port, database, user, path, … */
  options: Record<string, OptionValue>;
}

export interface ConnectionsDoc {
  connections: Connection[];
}

const CREDENTIAL_MODES: readonly CredentialMode[] = ["keyring", "local", "ask"];

export const connectionsFile: VersionedFile<ConnectionsDoc> = {
  version: 1,
  migrations: [],
  defaults: () => ({ connections: [] }),
  normalize(doc) {
    if (!Array.isArray(doc.connections))
      throw new ConfigError("connections.json: `connections` must be a list");
    const seen = new Set<string>();
    const connections = doc.connections.map((c: any, i: number): Connection => {
      const where = `connections.json: connection ${i + 1}`;
      if (typeof c !== "object" || c === null)
        throw new ConfigError(`${where} is not an object`);
      for (const field of ["id", "name", "driver"] as const) {
        if (typeof c[field] !== "string" || !c[field])
          throw new ConfigError(`${where} has no ${field}`);
      }
      if (seen.has(c.id))
        throw new ConfigError(`${where} repeats the id ${c.id}`);
      seen.add(c.id);
      const credentials = c.credentials ?? "ask";
      if (!CREDENTIAL_MODES.includes(credentials)) {
        throw new ConfigError(
          `${where}: credentials must be one of ${CREDENTIAL_MODES.join(", ")}`,
        );
      }
      const options = c.options ?? {};
      if (typeof options !== "object" || Array.isArray(options)) {
        throw new ConfigError(`${where}: options must be an object`);
      }
      return {
        id: c.id,
        name: c.name,
        driver: c.driver,
        ...(typeof c.group === "string" && c.group ? { group: c.group } : {}),
        ...(typeof c.color === "string" && c.color ? { color: c.color } : {}),
        ...(c.readOnly === true ? { readOnly: true } : {}),
        ...(c.production === true ? { production: true } : {}),
        credentials,
        options,
      };
    });
    return { connections };
  },
};

export class ConnectionStore {
  #connections: Connection[] = [];

  private constructor(private readonly path: string) {}

  static async load(path: string): Promise<ConnectionStore> {
    const store = new ConnectionStore(path);
    store.#connections = (
      await readVersioned(path, connectionsFile)
    ).connections;
    return store;
  }

  list(): readonly Connection[] {
    return this.#connections;
  }

  get(id: string): Connection | undefined {
    return this.#connections.find((c) => c.id === id);
  }

  /** Adds or replaces a connection, then writes the file. */
  async put(connection: Connection): Promise<Connection> {
    const index = this.#connections.findIndex((c) => c.id === connection.id);
    if (index === -1) this.#connections.push(connection);
    else this.#connections[index] = connection;
    await this.#save();
    return connection;
  }

  async remove(id: string): Promise<boolean> {
    const before = this.#connections.length;
    this.#connections = this.#connections.filter((c) => c.id !== id);
    if (this.#connections.length === before) return false;
    await this.#save();
    return true;
  }

  duplicate(id: string): Promise<Connection> {
    const source = this.get(id);
    if (!source) throw new Error(`no connection with id ${id}`);
    return this.put({
      ...structuredClone(source),
      id: newConnectionId(),
      name: uniqueName(`${source.name} copy`, this.#connections),
    });
  }

  #save(): Promise<void> {
    return writeVersioned(this.path, connectionsFile, {
      connections: this.#connections,
    });
  }
}

export const newConnectionId = () => crypto.randomUUID();

function uniqueName(base: string, existing: readonly Connection[]): string {
  const names = new Set(existing.map((c) => c.name));
  if (!names.has(base)) return base;
  for (let n = 2; ; n++) if (!names.has(`${base} ${n}`)) return `${base} ${n}`;
}

/** What a URL or path turns into: the connection's settings, plus credentials kept apart. */
export interface ImportedConnection {
  driver: string;
  name: string;
  options: Record<string, OptionValue>;
  credentials: Credentials;
}

const DEFAULT_PORTS: Record<string, number> = {
  postgres: 5432,
  mysql: 3306,
  mariadb: 3306,
  redis: 6379,
  valkey: 6379,
};

const SCHEMES: Record<string, string> = {
  "postgres:": "postgres",
  "postgresql:": "postgres",
  "mysql:": "mysql",
  "mariadb:": "mariadb",
  "redis:": "redis",
  "rediss:": "redis",
  "valkey:": "valkey",
  "valkeys:": "valkey",
  "mongodb:": "mongodb",
  "mongodb+srv:": "mongodb",
  "sqlite:": "sqlite",
  "file:": "sqlite",
};

/**
 * Turns a connection URL (`postgres://`, `mysql://`, `redis://`, `rediss://`, `mongodb://`,
 * `mongodb+srv://`, …) or a SQLite file path into connection settings. The password is returned
 * separately in `credentials` and never ends up in `options`.
 */
export function importConnection(
  input: string,
  cwd = process.cwd(),
): ImportedConnection {
  const text = input.trim();
  if (!text) throw new ConfigError("enter a connection URL or a file path");
  const scheme = /^([a-z][a-z0-9+.-]*:)/i.exec(text)?.[1]?.toLowerCase();
  // `C:\data.db` and `./x.db` are paths; so is anything without a known scheme
  if (!scheme || !(scheme in SCHEMES) || /^[a-z]:[\\/]/i.test(text))
    return sqliteImport(text, cwd);

  const driver = SCHEMES[scheme]!;
  if (driver === "sqlite") {
    const path =
      scheme === "file:"
        ? decodeURIComponent(new URL(text).pathname)
        : text.slice(scheme.length).replace(/^\/\//, "");
    return sqliteImport(path, cwd);
  }
  if (driver === "mongodb") return mongoImport(text);

  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new ConfigError("that doesn't look like a valid connection URL");
  }
  const credentials: Credentials = {};
  if (url.password) credentials.password = decodeURIComponent(url.password);

  const options: Record<string, OptionValue> = {};
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
  if (host) options.host = host;
  options.port = url.port ? Number(url.port) : DEFAULT_PORTS[driver]!;
  if (url.username) options.user = decodeURIComponent(url.username);

  const path = decodeURIComponent(url.pathname.replace(/^\//, ""));
  if (driver === "redis" || driver === "valkey") {
    if (path) {
      const index = Number(path);
      if (!Number.isInteger(index) || index < 0)
        throw new ConfigError(`invalid database index "${path}"`);
      options.database = index;
    }
    if (scheme === "rediss:" || scheme === "valkeys:") options.tls = true;
  } else if (path) {
    options.database = path;
  }
  for (const [key, value] of url.searchParams) {
    if (/pass(word)?|secret|token/i.test(key)) credentials[key] = value;
    else options[`param.${key}`] = value;
  }
  const name = [
    options.user && `${options.user}@`,
    host,
    options.database !== undefined && `/${options.database}`,
  ]
    .filter(Boolean)
    .join("");
  return { driver, name: name || driver, options, credentials };
}

function sqliteImport(path: string, cwd: string): ImportedConnection {
  const full =
    isAbsolute(path) || /^[a-z]:[\\/]/i.test(path) ? path : resolve(cwd, path);
  const base = full.split(/[\\/]/).pop() || full;
  return {
    driver: "sqlite",
    name: base,
    options: { path: full },
    credentials: {},
  };
}

/** MongoDB URLs can list several hosts, so the whole URL (minus credentials) is kept. */
function mongoImport(text: string): ImportedConnection {
  const match =
    /^(mongodb(?:\+srv)?:\/\/)(?:([^:@/]*)(?::([^@/]*))?@)?([^/?]+)(\/[^?]*)?(\?.*)?$/i.exec(
      text,
    );
  if (!match)
    throw new ConfigError("that doesn't look like a valid MongoDB URL");
  const [, prefix, user, password, hosts, path, query] = match;
  const credentials: Credentials = {};
  if (password) credentials.password = decodeURIComponent(password);
  const options: Record<string, OptionValue> = {
    uri: `${prefix}${hosts}${path ?? ""}${query ?? ""}`,
  };
  if (user) options.user = decodeURIComponent(user);
  const database = decodeURIComponent((path ?? "").replace(/^\//, ""));
  if (database) options.database = database;
  const firstHost = hosts!.split(",")[0]!;
  return {
    driver: "mongodb",
    name: `${firstHost}${database ? `/${database}` : ""}`,
    options,
    credentials,
  };
}

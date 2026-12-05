/**
 * Finds database servers listening on local unix sockets, for the "(Socket)" engines in the
 * new-connection form. Nothing is connected to except a MySQL-family socket, whose greeting
 * (sent before any login) names the server, so MySQL and MariaDB can be told apart.
 *
 * Socket connections send no password: the server lets the user in by who they are on this
 * machine (PostgreSQL `peer` / `trust`, MySQL `auth_socket`, MariaDB `unix_socket`), or not at all.
 */
import { join } from "path";
import { listDirectory } from "../core/files.ts";

export type SocketDriverId =
  "postgres-socket" | "mysql-socket" | "mariadb-socket";

export interface DetectedSocket {
  driver: SocketDriverId;
  path: string;
  /** e.g. `PostgreSQL (Socket)`. */
  label: string;
  /** Port for PostgreSQL, server version for MySQL / MariaDB. */
  detail: string;
}

export interface SocketCandidates {
  /** Directories that may hold PostgreSQL's `.s.PGSQL.<port>` sockets. */
  postgresDirs: string[];
  /** Paths where a MySQL or MariaDB socket may be. */
  mysqlPaths: string[];
}

/** Where distributions, Homebrew and the official images put the sockets, plus `PGHOST` and `MYSQL_UNIX_PORT`. */
export function defaultCandidates(
  env: Record<string, string | undefined> = process.env,
): SocketCandidates {
  const postgresDirs = ["/run/postgresql", "/var/run/postgresql", "/tmp"];
  if (env.PGHOST?.startsWith("/")) postgresDirs.unshift(env.PGHOST);
  const mysqlPaths = [
    "/run/mysqld/mysqld.sock",
    "/var/run/mysqld/mysqld.sock",
    "/var/lib/mysql/mysql.sock",
    "/tmp/mysql.sock",
    "/opt/homebrew/var/mysql/mysql.sock",
    "/usr/local/var/mysql/mysql.sock",
  ];
  if (env.MYSQL_UNIX_PORT) mysqlPaths.unshift(env.MYSQL_UNIX_PORT);
  return { postgresDirs, mysqlPaths };
}

/** The socket's inode, or null when `path` isn't a socket. Symlinked paths give the same inode. */
async function socketId(path: string): Promise<string | null> {
  try {
    const stat = await Bun.file(path).stat();
    return stat.isSocket() ? `${stat.dev}:${stat.ino}` : null;
  } catch {
    return null;
  }
}

/**
 * The server version from a MySQL-protocol greeting: a 4-byte packet header, the protocol
 * version (10), then the version as a NUL-terminated string. Null if none arrives in time.
 */
export function readGreeting(
  path: string,
  timeoutMs = 1000,
): Promise<string | null> {
  return new Promise((resolve) => {
    let buffer = new Uint8Array(0);
    let done = false;
    const finish = (version: string | null, socket?: { end(): void }) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket?.end();
      resolve(version);
    };
    const timer = setTimeout(() => finish(null, connection), timeoutMs);
    let connection: { end(): void } | undefined;
    Bun.connect({
      unix: path,
      socket: {
        data(socket, data) {
          const merged = new Uint8Array(buffer.length + data.length);
          merged.set(buffer);
          merged.set(data, buffer.length);
          buffer = merged;
          if (buffer.length < 5) return;
          if (buffer[4] !== 10) return finish(null, socket); // an error packet, or not MySQL
          const end = buffer.indexOf(0, 5);
          if (end !== -1)
            finish(new TextDecoder().decode(buffer.subarray(5, end)), socket);
        },
        close: () => finish(null),
        error: () => finish(null),
      },
    }).then(
      (socket) => {
        connection = socket;
        if (done) socket.end();
      },
      () => finish(null),
    );
  });
}

export async function detectSockets(
  candidates: SocketCandidates = defaultCandidates(),
  platform: NodeJS.Platform = process.platform,
): Promise<DetectedSocket[]> {
  // Windows servers use named pipes, which Bun.SQL doesn't speak
  if (platform === "win32") return [];
  const found: DetectedSocket[] = [];
  const seen = new Set<string>();

  for (const dir of candidates.postgresDirs) {
    const names = (await listDirectory(dir))
      .filter((name) => /^\.s\.PGSQL\.\d+$/.test(name))
      .sort();
    for (const name of names) {
      const path = join(dir, name);
      const id = await socketId(path);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const port = name.slice(".s.PGSQL.".length);
      found.push({
        driver: "postgres-socket",
        path,
        label: "PostgreSQL (Socket)",
        detail: `port ${port}`,
      });
    }
  }

  for (const path of candidates.mysqlPaths) {
    const id = await socketId(path);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const version = await readGreeting(path);
    if (version === null) continue; // nothing answering: it can't be used
    const mariadb = /mariadb/i.test(version);
    found.push({
      driver: mariadb ? "mariadb-socket" : "mysql-socket",
      path,
      label: mariadb ? "MariaDB (Socket)" : "MySQL (Socket)",
      // MariaDB before 11 prefixes its version with 5.5.5-
      detail: version.replace(/^5\.5\.5-/, "").split("-")[0]!,
    });
  }
  return found;
}

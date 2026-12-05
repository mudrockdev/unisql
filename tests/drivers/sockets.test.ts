import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, symlinkSync } from "fs";
import { join } from "path";
import {
  defaultCandidates,
  detectSockets,
  readGreeting,
} from "../../src/drivers/sockets.ts";
import { tempDataDir } from "../helpers.ts";

const tmp = tempDataDir();
const servers: { stop(): void }[] = [];
const pgDir = join(tmp.root, "pg");
const pgAlias = join(tmp.root, "pg-alias");

/** A MySQL-protocol greeting packet carrying `version`. */
function greeting(version: string): Uint8Array {
  const payload = new Uint8Array([
    10,
    ...new TextEncoder().encode(version),
    0,
    1,
    2,
    3,
  ]);
  const header = new Uint8Array([
    payload.length & 0xff,
    payload.length >> 8,
    0,
    0,
  ]);
  return new Uint8Array([...header, ...payload]);
}

function listen(path: string, hello?: Uint8Array) {
  servers.push(
    Bun.listen({
      unix: path,
      socket: {
        open(socket) {
          if (hello) socket.write(hello);
        },
        data() {},
      },
    }),
  );
}

beforeAll(async () => {
  mkdirSync(pgDir);
  listen(join(pgDir, ".s.PGSQL.5433"));
  await Bun.write(join(pgDir, ".s.PGSQL.5433.lock"), "lock");
  await Bun.write(join(pgDir, ".s.PGSQL.5999"), "not a socket");
  symlinkSync(pgDir, pgAlias); // the same socket under another path
  listen(
    join(tmp.root, "maria.sock"),
    greeting("5.5.5-10.11.6-MariaDB-0+deb12u1"),
  );
  listen(join(tmp.root, "mysql.sock"), greeting("8.4.3"));
  listen(
    join(tmp.root, "refuses.sock"),
    new Uint8Array([5, 0, 0, 0, 0xff, 1, 2, 3, 4]),
  );
  listen(join(tmp.root, "silent.sock"));
  await Bun.write(join(tmp.root, "file.sock"), "x");
});
afterAll(() => {
  for (const server of servers) server.stop();
  tmp.cleanup();
});

test("finds PostgreSQL sockets once, and tells MySQL from MariaDB by the greeting", async () => {
  const found = await detectSockets(
    {
      postgresDirs: [pgDir, pgAlias, join(tmp.root, "missing")],
      mysqlPaths: [
        join(tmp.root, "maria.sock"),
        join(tmp.root, "mysql.sock"),
        join(tmp.root, "refuses.sock"),
        join(tmp.root, "file.sock"),
        join(tmp.root, "missing.sock"),
      ],
    },
    "linux",
  );
  expect(found).toEqual([
    {
      driver: "postgres-socket",
      path: join(pgDir, ".s.PGSQL.5433"),
      label: "PostgreSQL (Socket)",
      detail: "port 5433",
    },
    {
      driver: "mariadb-socket",
      path: join(tmp.root, "maria.sock"),
      label: "MariaDB (Socket)",
      detail: "10.11.6",
    },
    {
      driver: "mysql-socket",
      path: join(tmp.root, "mysql.sock"),
      label: "MySQL (Socket)",
      detail: "8.4.3",
    },
  ]);
});

test("a socket that says nothing is left out after the timeout", async () => {
  const started = performance.now();
  expect(await readGreeting(join(tmp.root, "silent.sock"), 100)).toBeNull();
  expect(performance.now() - started).toBeLessThan(1000);
});

test("Windows has no unix sockets to look for", async () => {
  expect(
    await detectSockets({ postgresDirs: [pgDir], mysqlPaths: [] }, "win32"),
  ).toEqual([]);
});

test("PGHOST and MYSQL_UNIX_PORT are looked at first", () => {
  const candidates = defaultCandidates({
    PGHOST: "/srv/pg",
    MYSQL_UNIX_PORT: "/srv/my.sock",
  });
  expect(candidates.postgresDirs[0]).toBe("/srv/pg");
  expect(candidates.mysqlPaths[0]).toBe("/srv/my.sock");
  // a host name isn't a socket directory
  expect(
    defaultCandidates({ PGHOST: "db.example" }).postgresDirs,
  ).not.toContain("db.example");
});

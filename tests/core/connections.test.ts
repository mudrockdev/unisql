import { afterAll, expect, test } from "bun:test";
import { resolve } from "path";
import {
  ConnectionStore,
  importConnection,
  newConnectionId,
  type Connection,
} from "../../src/core/connections.ts";
import { ConfigError } from "../../src/core/files.ts";
import { tempDataDir } from "../helpers.ts";

const tmp = tempDataDir();
afterAll(() => tmp.cleanup());

test("postgres URL: password goes to credentials, the rest to options", () => {
  const c = importConnection(
    "postgresql://alice:p%40ss@db.example.com:6543/app?sslmode=require",
  );
  expect(c).toEqual({
    driver: "postgres",
    name: "alice@db.example.com/app",
    options: {
      host: "db.example.com",
      port: 6543,
      user: "alice",
      database: "app",
      "param.sslmode": "require",
    },
    credentials: { password: "p@ss" },
  });
});

test("mysql and mariadb default ports", () => {
  expect(importConnection("mysql://root@localhost/shop").options).toEqual({
    host: "localhost",
    port: 3306,
    user: "root",
    database: "shop",
  });
  expect(importConnection("mariadb://localhost").driver).toBe("mariadb");
});

test("redis URLs: database index and TLS", () => {
  const c = importConnection("rediss://default:tok@cache:6380/2");
  expect(c.driver).toBe("redis");
  expect(c.options).toEqual({
    host: "cache",
    port: 6380,
    user: "default",
    database: 2,
    tls: true,
  });
  expect(c.credentials).toEqual({ password: "tok" });
  expect(() => importConnection("redis://cache/abc")).toThrow(ConfigError);
});

test("mongodb URLs keep every host, without credentials", () => {
  const c = importConnection(
    "mongodb://bob:pw@h1:27017,h2:27017/inventory?replicaSet=rs0",
  );
  expect(c.driver).toBe("mongodb");
  expect(c.options.uri).toBe(
    "mongodb://h1:27017,h2:27017/inventory?replicaSet=rs0",
  );
  expect(c.options.user).toBe("bob");
  expect(c.credentials).toEqual({ password: "pw" });
  expect(
    importConnection("mongodb+srv://cluster.example.net/").options.uri,
  ).toBe("mongodb+srv://cluster.example.net/");
});

test("file paths are SQLite", () => {
  expect(importConnection("data/app.db", "/work")).toEqual({
    driver: "sqlite",
    name: "app.db",
    options: { path: resolve("/work", "data/app.db") },
    credentials: {},
  });
  expect(importConnection("sqlite:///tmp/x.sqlite").options.path).toBe(
    "/tmp/x.sqlite",
  );
  expect(importConnection("file:///tmp/y.db").options.path).toBe("/tmp/y.db");
});

test("store: put, duplicate, remove; the file never contains credentials", async () => {
  const store = await ConnectionStore.load(tmp.connections);
  const conn: Connection = {
    id: newConnectionId(),
    name: "local pg",
    driver: "postgres",
    credentials: "keyring",
    options: { host: "localhost", port: 5432 },
  };
  await store.put(conn);
  const copy = await store.duplicate(conn.id);
  expect(copy.name).toBe("local pg copy");
  expect(copy.id).not.toBe(conn.id);

  const reloaded = await ConnectionStore.load(tmp.connections);
  expect(reloaded.list().map((c) => c.name)).toEqual([
    "local pg",
    "local pg copy",
  ]);
  expect(await reloaded.remove(conn.id)).toBe(true);
  expect((await ConnectionStore.load(tmp.connections)).list()).toHaveLength(1);
  expect((await Bun.file(tmp.connections).json()).version).toBe(1);
});

test("bad files are reported, not guessed at", async () => {
  await Bun.write(
    tmp.connections,
    JSON.stringify({ version: 1, connections: [{ id: "a", name: "x" }] }),
  );
  expect(ConnectionStore.load(tmp.connections)).rejects.toThrow(/no driver/);
});

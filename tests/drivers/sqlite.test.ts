import { afterAll, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "path";
import { DriverError } from "../../src/drivers/errors.ts";
import { sqliteDriver } from "../../src/drivers/sqlite.ts";
import {
  isRelational,
  type RelationalSession,
} from "../../src/drivers/types.ts";
import { tempDataDir } from "../helpers.ts";

const tmp = tempDataDir();
const path = join(tmp.root, "sample.db");
let session: RelationalSession;

beforeAll(async () => {
  const db = new Database(path, { create: true });
  db.run(`CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, big INTEGER, data BLOB);
          CREATE TABLE orders (id INTEGER PRIMARY KEY, user_id INTEGER REFERENCES users(id));
          CREATE VIEW names AS SELECT name FROM users;`);
  const insert = db.prepare(
    "INSERT INTO users (name, big, data) VALUES (?, ?, ?)",
  );
  db.transaction(() => {
    for (let i = 1; i <= 1000; i++)
      insert.run(`user ${i}`, i === 1 ? 9007199254740993n : i, null);
  })();
  db.run("INSERT INTO orders (user_id) VALUES (1), (2)");
  db.close();
  const s = await sqliteDriver.connect({
    options: { path },
    credentials: {},
    readOnly: false,
  });
  if (!isRelational(s)) throw new Error("expected a relational session");
  session = s;
});
afterAll(async () => {
  await session.disconnect();
  tmp.cleanup();
});

test("lists tables, views and columns", async () => {
  expect(await session.listSchemas()).toEqual(["main"]);
  expect(await session.listTables()).toEqual([
    { schema: "main", name: "orders", kind: "table" },
    { schema: "main", name: "users", kind: "table" },
    { schema: "main", name: "names", kind: "view" },
  ]);
  const columns = await session.listColumns({ name: "users" });
  expect(
    columns.map((c) => [c.name, c.type, c.primaryKey, c.nullable]),
  ).toEqual([
    ["id", "INTEGER", true, true],
    ["name", "TEXT", false, false],
    ["big", "INTEGER", false, true],
    ["data", "BLOB", false, true],
  ]);
});

test("pages through a result without losing duplicate column names or big integers", async () => {
  const result = await session.execute(
    "SELECT u.id, o.id, u.big FROM users u LEFT JOIN orders o ON o.user_id = u.id ORDER BY u.id;",
  );
  expect(result.columns.map((c) => c.name)).toEqual(["id", "id", "big"]);
  const first = await result.fetch(100);
  expect(first).toHaveLength(100);
  expect(first[0]).toEqual([1, 1, 9007199254740993n]);
  expect(first[2]).toEqual([3, null, 3]);
  let total = first.length;
  for (
    let page = await result.fetch(300);
    page.length;
    page = await result.fetch(300)
  )
    total += page.length;
  expect(total).toBe(1000);
  expect(result.done).toBe(true);
});

test("statements that can't be wrapped still return rows", async () => {
  const result = await session.execute("PRAGMA table_info(orders)");
  expect(result.columns[1]!.name).toBe("name");
  expect(await result.fetch(10)).toHaveLength(2);
});

test("write statements report affected rows", async () => {
  const result = await session.execute(
    "UPDATE users SET name = name WHERE id <= 5",
  );
  expect(result.columns).toEqual([]);
  expect(result.affectedRows).toBe(5);
});

test("errors are DriverErrors with SQLite's code", async () => {
  const error = await session.execute("SELECT * FROM nope").catch((e) => e);
  expect(error).toBeInstanceOf(DriverError);
  expect(error.code).toStartWith("SQLITE_");
});

test("read-only connections refuse writes", async () => {
  const ro = (await sqliteDriver.connect({
    options: { path },
    credentials: {},
    readOnly: true,
  })) as RelationalSession;
  expect(ro.execute("DELETE FROM users")).rejects.toBeInstanceOf(DriverError);
  await ro.disconnect();
});

test("a missing file is an error unless create is set", async () => {
  const missing = join(tmp.root, "missing.db");
  expect(
    sqliteDriver.connect({
      options: { path: missing },
      credentials: {},
      readOnly: false,
    }),
  ).rejects.toThrow(/doesn't exist/);
  const created = await sqliteDriver.connect({
    options: { path: missing, create: true },
    credentials: {},
    readOnly: false,
  });
  await created.disconnect();
  expect(await Bun.file(missing).exists()).toBe(true);
});

import { expect, test } from "bun:test";
import {
  BufferedResult,
  clientOptions,
  pickResult,
  tlsMode,
} from "../../src/drivers/bunsql.ts";
import { DriverError } from "../../src/drivers/errors.ts";
import { cursorBody } from "../../src/drivers/postgres.ts";

test("the TLS mode comes from an imported URL, else prefer", () => {
  expect(tlsMode({})).toBe("prefer");
  expect(tlsMode({ "param.sslmode": "require" })).toBe("require");
  expect(tlsMode({ "param.ssl-mode": "VERIFY_IDENTITY" })).toBe("verify-full");
  expect(tlsMode({ "param.ssl": "false" })).toBe("disable");
  expect(() => tlsMode({ "param.sslmode": "sometimes" })).toThrow(DriverError);
});

test("client options use the connection's settings and the password from credentials", () => {
  const options = clientOptions(
    "postgres",
    {
      options: { host: "db.local", port: 6543, database: "app", user: "me" },
      credentials: { password: "secret" },
      readOnly: false,
    },
    5432,
  );
  expect(options).toMatchObject({
    adapter: "postgres",
    hostname: "db.local",
    port: 6543,
    database: "app",
    username: "me",
    password: "secret",
    tls: "prefer",
    max: 1,
  });
  const defaults = clientOptions(
    "mysql",
    { options: {}, credentials: {}, readOnly: false },
    3306,
  );
  expect(defaults).toMatchObject({
    hostname: "localhost",
    port: 3306,
    password: "",
  });
  expect(defaults).not.toHaveProperty("database");
  expect(() =>
    clientOptions(
      "mysql",
      { options: { port: 70000 }, credentials: {}, readOnly: false },
      3306,
    ),
  ).toThrow(DriverError);
});

test("of several results, the first with rows is shown, else the last", () => {
  const result = (columns: number, affectedRows = 0) =>
    Object.assign([], {
      columns: Array.from({ length: columns }, (_, i) => ({
        name: `c${i}`,
        type: 0,
        table: "",
      })),
      affectedRows,
      command: null,
    });
  const single = result(1);
  expect(pickResult(single)).toBe(single);
  const rows = result(2);
  expect(pickResult([result(0), rows, result(0)])).toBe(rows);
  const last = result(0, 3);
  expect(pickResult([result(0), last])).toBe(last);
});

test("a buffered result hands out pages and then is done", async () => {
  const result = new BufferedResult(
    [{ name: "n", type: "int" }],
    [[1], [2], [3]],
    null,
  );
  expect(result.done).toBe(false);
  expect(await result.fetch(2)).toEqual([[1], [2]]);
  expect(await result.fetch(2)).toEqual([[3]]);
  expect(result.done).toBe(true);
  expect(new BufferedResult([], [], 4).done).toBe(true);
});

test("plain reads go through a cursor; writes and several statements don't", () => {
  expect(cursorBody("SELECT 1;  ")).toBe("SELECT 1");
  expect(
    cursorBody("  -- top\n/* x */ (select 1) union (select 2)"),
  ).not.toBeNull();
  expect(cursorBody("WITH t AS (SELECT 1) SELECT * FROM t")).not.toBeNull();
  expect(cursorBody("VALUES (1), (2)")).not.toBeNull();
  expect(cursorBody("TABLE users")).not.toBeNull();
  for (const sql of [
    "UPDATE t SET a = 1",
    "SELECT 1; SELECT 2",
    "SELECT * INTO copy FROM t",
    "SELECT * FROM t FOR UPDATE",
    "SELECT * FROM t FOR NO KEY UPDATE",
    "WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d",
    "EXPLAIN SELECT 1",
    "SHOW search_path",
    "",
  ])
    expect([sql, cursorBody(sql)]).toEqual([sql, null]);
});

test("a socket connection sends no password and uses the login name", async () => {
  const { clientOptions, loginName } =
    await import("../../src/drivers/bunsql.ts");
  const options = clientOptions(
    "postgres",
    {
      options: {
        socket: "/run/postgresql/.s.PGSQL.5432",
        database: "app",
        host: "ignored",
      },
      credentials: { password: "never-sent" },
      readOnly: false,
    },
    5432,
  );
  expect(options).toMatchObject({
    adapter: "postgres",
    path: "/run/postgresql/.s.PGSQL.5432",
    username: loginName(),
    password: "",
    database: "app",
    tls: false,
  });
  expect(options.hostname).toBeUndefined();
  expect(loginName({ USER: "alice" })).toBe("alice");
  expect(loginName({ LOGNAME: "bob" })).toBe("bob");
});

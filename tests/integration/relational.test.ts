/**
 * The relational drivers against real servers. Each engine runs when its URL is set, for
 * example after `docker compose -f docker-compose-postgres.yaml up -d --wait`:
 *
 *   UNISQL_TEST_POSTGRES=postgres://unisql:unisql@localhost:15432/unisql
 *   UNISQL_TEST_MYSQL=mysql://unisql:unisql@localhost:13306/unisql
 *   UNISQL_TEST_MARIADB=mariadb://unisql:unisql@localhost:13307/unisql
 *
 * The seed data is in docker/<engine>/seed.sql.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "path";
import { boot } from "../../src/app/core.ts";
import { nodeId, tableKey } from "../../src/app/explorer.svelte.ts";
import { AppState } from "../../src/app/state.svelte.ts";
import { importConnection } from "../../src/core/connections.ts";
import { MemoryKeyring } from "../../src/core/credentials.ts";
import { closeLogging } from "../../src/core/log.ts";
import { getDriver } from "../../src/drivers/index.ts";
import { DriverError } from "../../src/drivers/errors.ts";
import {
  isRelational,
  type Cell,
  type ConnectRequest,
  type RelationalSession,
} from "../../src/drivers/types.ts";
import { FakeUi, tempDataDir } from "../helpers.ts";

interface Engine {
  driver: string;
  env: string;
  product: string;
  /** The default schema of the seed and the second one. */
  schemas: [string, string];
  /** SQLSTATE / error number for: missing table, write in a read-only session. */
  codes: { missingTable: string; readOnly: string };
  sleep: (seconds: number) => string;
  /** Expected values in row 1 of `all_types`, by column. */
  values: Record<string, Cell>;
}

const engines: Engine[] = [
  {
    driver: "postgres",
    env: "UNISQL_TEST_POSTGRES",
    product: "PostgreSQL",
    schemas: ["public", "sales"],
    codes: { missingTable: "42P01", readOnly: "25006" },
    sleep: (s) => `SELECT pg_sleep(${s})`,
    values: {
      c_smallint: 32767,
      c_bigint: 9223372036854775807n,
      c_numeric: "12345678901234567890.0123456789",
      c_real: 1.5,
      c_bool: true,
      c_text: "multi\nline",
      c_bytea: new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
      c_date: "2024-02-29",
      c_timestamp: "2024-02-29 13:14:15.123456",
      c_timestamptz: "2024-02-29 13:14:15.123456+00",
      c_jsonb: '{"b": {"c": null}}',
      c_int_array: "{1,2,3}",
      c_mood: "happy",
      c_generated: 4294967294,
    },
  },
  ...(["mysql", "mariadb"] as const).map((driver): Engine => ({
    driver,
    env: `UNISQL_TEST_${driver.toUpperCase()}`,
    product: driver === "mysql" ? "MySQL" : "MariaDB",
    schemas: ["unisql", "sales"],
    codes: { missingTable: "1146", readOnly: "1792" },
    sleep: (s) => `SELECT SLEEP(${s})`,
    values: {
      c_tinyint: 127,
      c_bigint: 9223372036854775807n,
      c_ubigint: 18446744073709551615n,
      c_decimal: "12345678901234567890.0123456789",
      c_double: 3.141592653589793,
      c_bit: 0b10101010,
      c_text: "multi\nline",
      c_blob: new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
      c_binary: new Uint8Array([1, 2, 3, 4]),
      c_enum: "happy",
      c_set: "a,c",
      c_date: "2024-02-29",
      c_datetime: "2024-02-29 13:14:15.123456",
      c_year: 2024,
      c_generated: 4294967294,
    },
  })),
];

for (const engine of engines) {
  const url = process.env[engine.env];

  describe.skipIf(!url)(`${engine.product} (${engine.env})`, () => {
    const imported = url ? importConnection(url) : null;
    const request = (readOnly = false): ConnectRequest => ({
      options: imported!.options,
      credentials: imported!.credentials,
      readOnly,
    });
    const connect = async (readOnly = false) => {
      const session = await getDriver(engine.driver)!.connect(
        request(readOnly),
      );
      if (!isRelational(session))
        throw new Error("expected a relational session");
      return session;
    };
    const [main, second] = engine.schemas;
    let session: RelationalSession;

    beforeAll(async () => {
      session = await connect();
    });
    afterAll(async () => {
      await session?.disconnect();
    });

    async function all(sql: string): Promise<Cell[][]> {
      const result = await session.execute(sql);
      const rows: Cell[][] = [];
      for (
        let page = await result.fetch(700);
        page.length;
        page = await result.fetch(700)
      )
        rows.push(...page);
      return rows;
    }

    test("server info and databases", async () => {
      const info = await session.serverInfo();
      expect(info.product).toBe(engine.product);
      expect(info.version).toMatch(/^\d+\.\d+/);
      expect(await session.listDatabases()).toContain(
        main === "public" ? "unisql" : main,
      );
      await session.ping();
    });

    test("lists schemas, tables, views and columns", async () => {
      const schemas = await session.listSchemas();
      expect(schemas.slice(0, 2).sort()).toEqual([main, second].sort());
      const tables = await session.listTables(main);
      expect(
        tables.filter((t) => t.kind === "table").map((t) => t.name),
      ).toEqual(expect.arrayContaining(["users", "all_types", "Mixed Case"]));
      expect(tables.find((t) => t.name === "active_users")).toEqual({
        schema: main,
        name: "active_users",
        kind: "view",
      });
      // tables come before views
      expect(tables.at(-1)!.kind).toBe("view");
      expect((await session.listTables(second)).map((t) => t.name)).toContain(
        "orders",
      );

      const columns = await session.listColumns({
        schema: main,
        name: "users",
      });
      expect(columns.map((c) => c.name)).toEqual([
        "id",
        "name",
        "email",
        "active",
        "created_at",
        "note",
      ]);
      expect(columns[0]).toMatchObject({ primaryKey: true, nullable: false });
      expect(columns[1]).toMatchObject({ primaryKey: false, nullable: false });
      expect(columns[5]).toMatchObject({ nullable: true, default: null });
      expect(columns[1]!.type.toLowerCase()).toMatch(/text|varchar/);
    });

    test("lists keys and indexes", async () => {
      const userKeys = await session.listKeys({ schema: main, name: "users" });
      expect(userKeys.map((k) => [k.kind, k.columns])).toEqual([
        ["primary", ["id"]],
        ["unique", ["email"]],
      ]);
      const orderKeys = await session.listKeys({
        schema: second,
        name: "orders",
      });
      expect(orderKeys.find((k) => k.kind === "foreign")).toMatchObject({
        columns: ["user_id"],
        references: { schema: main, table: "users", columns: ["id"] },
      });

      const indexes = await session.listIndexes({
        schema: second,
        name: "orders",
      });
      expect(indexes[0]).toMatchObject({
        primary: true,
        unique: true,
        columns: ["id"],
      });
      expect(indexes.find((i) => i.name === "orders_user_idx")).toMatchObject({
        columns: ["user_id"],
        unique: false,
        primary: false,
        predicate: null,
      });
      if (engine.driver === "postgres")
        expect(
          indexes.find((i) => i.name === "orders_status_idx")?.predicate,
        ).toContain("<> 'done'");
    });

    test("lists routines and triggers", async () => {
      const routines = await session.listRoutines(second);
      const count = routines.find((r) => r.name === "order_count");
      expect(count).toMatchObject({ schema: second, kind: "function" });
      expect(count!.arguments).toContain("uid");
      expect(count!.returns!.toLowerCase()).toMatch(/^bigint/); // MariaDB: bigint(20)
      expect(routines.find((r) => r.name === "close_order")).toMatchObject({
        kind: "procedure",
        returns: null,
      });

      const triggers = await session.listTriggers(second);
      const trigger = triggers.find((t) => t.name === "orders_lower_status");
      expect(trigger).toMatchObject({
        schema: second,
        table: "orders",
        timing: "BEFORE",
      });
      expect(trigger!.events).toContain("INSERT");
    });

    test("generates DDL for tables and views", async () => {
      const ddl = await session.tableDdl({ schema: second, name: "orders" });
      expect(ddl).toMatch(/CREATE TABLE [`"]?(sales[`"]?\.[`"]?)?orders/);
      expect(ddl).toContain("FOREIGN KEY");
      expect(ddl).toContain("orders_user_idx");
      expect(ddl).toContain("CREATE TRIGGER");
      expect(ddl).toContain("orders_lower_status");
      const view = await session.tableDdl({
        schema: main,
        name: "active_users",
      });
      expect(view).toMatch(/CREATE .*VIEW/);
      expect(view.toLowerCase()).toContain("users");

      if (engine.driver === "postgres") {
        // the DDL recreates the table: drop it and run the DDL in a transaction, then roll back
        const { splitStatements } = await import("../../src/app/sql.ts");
        await session.execute("BEGIN");
        try {
          await session.execute("DROP TABLE sales.orders CASCADE");
          for (const statement of splitStatements(ddl, "postgres"))
            (await session.execute(statement.text)).close();
          expect(await all("SELECT count(*) FROM sales.orders")).toEqual([[0]]);
          const again = await session.tableDdl({
            schema: second,
            name: "orders",
          });
          expect(again).toBe(ddl);
        } finally {
          await session.execute("ROLLBACK");
        }
        expect(await all("SELECT count(*) > 0 FROM sales.orders")).toEqual([
          [true],
        ]);
      }
    });

    test("pages through a large result", async () => {
      const result = await session.execute(
        `SELECT id, name FROM ${main}.users ORDER BY id`,
      );
      expect(result.columns.map((c) => c.name)).toEqual(["id", "name"]);
      const first = await result.fetch(500);
      expect(first).toHaveLength(500);
      expect(first[0]).toEqual([1, "user 1"]);
      let total = first.length;
      for (
        let page = await result.fetch(300);
        page.length;
        page = await result.fetch(300)
      )
        total += page.length;
      expect(total).toBe(2000);
      expect(result.done).toBe(true);
    });

    test("closing a result early frees it", async () => {
      const result = await session.execute(`SELECT * FROM ${main}.users`);
      expect(await result.fetch(10)).toHaveLength(10);
      result.close();
      expect(result.done).toBe(true);
      expect(await result.fetch(10)).toEqual([]);
      if (engine.driver === "postgres")
        // the count itself runs in a cursor
        expect(
          await all(
            "SELECT count(*) FROM pg_cursors WHERE statement NOT LIKE '%pg_cursors%'",
          ),
        ).toEqual([[0]]);
    });

    test("empty results still have columns", async () => {
      const result = await session.execute(
        `SELECT id, name FROM ${main}.users WHERE id < 0`,
      );
      expect(result.columns.map((c) => c.name)).toEqual(["id", "name"]);
      expect(await result.fetch(10)).toEqual([]);
      expect(result.done).toBe(true);
    });

    test("decodes every type exactly", async () => {
      const result = await session.execute(
        `SELECT * FROM ${main}.all_types ORDER BY id`,
      );
      const names = result.columns.map((c) => c.name);
      const [row, nulls] = await result.fetch(10);
      for (const [column, expected] of Object.entries(engine.values)) {
        expect([column, row![names.indexOf(column)]]).toEqual([
          column,
          expected,
        ]);
      }
      expect(nulls!.filter((v) => v !== null)).toHaveLength(2); // id and c_bigint
      expect(
        result.columns.find((c) => c.name === "c_bigint")!.type.toLowerCase(),
      ).toBe("bigint");
    });

    test("keeps duplicate column names", async () => {
      expect(
        (await session.execute("SELECT 1 AS a, 2 AS a")).columns.map(
          (c) => c.name,
        ),
      ).toEqual(["a", "a"]);
      expect(await all("SELECT 1 AS a, 2 AS a")).toEqual([[1, 2]]);
    });

    test("quotes names the engine's way", async () => {
      const name = session.qualifiedName({ schema: main, name: "Mixed Case" });
      const result = await session.execute(`SELECT * FROM ${name}`);
      expect(result.columns.map((c) => c.name)).toEqual([
        engine.driver === "postgres" ? 'Weird "Name"' : "Weird `Name`",
      ]);
    });

    test("write statements report affected rows, including unchanged ones", async () => {
      const result = await session.execute(
        `UPDATE ${main}.users SET note = note WHERE id <= 5`,
      );
      expect(result.columns).toEqual([]);
      expect(result.affectedRows).toBe(5);
      expect(result.done).toBe(true);
    });

    test("session state carries over between statements", async () => {
      await session.execute("CREATE TEMPORARY TABLE scratch (v INT)");
      await session.execute("INSERT INTO scratch VALUES (1), (2)");
      expect(await all("SELECT count(*) FROM scratch")).toEqual([[2]]);
      await session.execute("DROP TABLE scratch");
    });

    test("errors are DriverErrors with the engine's code", async () => {
      const error = await session.execute("SELECT * FROM nope").catch((e) => e);
      expect(error).toBeInstanceOf(DriverError);
      expect(error.code).toBe(engine.codes.missingTable);
      // the session is still usable
      expect(await all("SELECT 1")).toEqual([[1]]);
    });

    test("read-only sessions refuse writes", async () => {
      const ro = await connect(true);
      try {
        const error = await ro
          .execute(`UPDATE ${main}.users SET note = note WHERE id = 1`)
          .catch((e) => e);
        expect(error).toBeInstanceOf(DriverError);
        expect(error.code).toBe(engine.codes.readOnly);
        expect((await ro.execute("SELECT 1")).columns).toHaveLength(1);
      } finally {
        await ro.disconnect();
      }
    });

    test("cancels a running query", async () => {
      const started = performance.now();
      const running = session.execute(engine.sleep(20)).then(
        (r) => r.fetch(1),
        (e) => e,
      );
      await Bun.sleep(300);
      await session.cancel();
      await running;
      expect(performance.now() - started).toBeLessThan(10_000);
      expect(await all("SELECT 1")).toEqual([[1]]);
    });

    test("a wrong password is a DriverError", async () => {
      const error = await getDriver(engine.driver)!
        .connect({ ...request(), credentials: { password: "wrong" } })
        .catch((e) => e);
      expect(error).toBeInstanceOf(DriverError);
    });

    test("explore → query → read through the app state", async () => {
      const tmp = tempDataDir();
      const core = await boot({
        root: tmp.root,
        logging: false,
        keyring: new MemoryKeyring(),
      });
      const ui = new FakeUi();
      const state = new AppState(core, ui);
      try {
        const draft = state.newDraft(engine.driver);
        draft.name = "it";
        draft.options = { ...draft.options, ...imported!.options };
        draft.secrets = imported!.credentials;
        draft.credentials = "local";
        const { id } = (await state.saveConnection(draft))!;
        await state.connect(id);
        const explorer = state.explorer.get(id)!;
        expect([...explorer.schemas]).toEqual(
          expect.arrayContaining([main, second]),
        );
        expect(explorer.flat).toBe(false);

        state.setExpanded(nodeId("schema", id, second), true);
        state.setExpanded(nodeId("table", id, second, "orders"), true);
        await state.loadExplorerNodes(state.explorerExpanded);
        const objects = explorer.objects.get(second)!;
        expect(objects.tables.map((t) => t.name)).toContain("orders");
        expect(objects.routines.map((r) => r.name)).toEqual(
          expect.arrayContaining(["order_count", "close_order"]),
        );
        expect(objects.triggers.map((t) => t.name)).toEqual([
          "orders_lower_status",
        ]);
        const details = explorer.details.get(
          tableKey({ schema: second, name: "orders" }),
        )!;
        expect(details.columns.map((c) => c.name)).toEqual([
          "id",
          "user_id",
          "total",
          "status",
          "placed",
        ]);
        expect(details.keys.map((k) => k.kind)).toEqual(["primary", "foreign"]);

        // a filter finds tables in schemas that weren't opened
        await state.setExplorerFilter("all_ty");
        expect(explorer.objects.get(main)!.tables.map((t) => t.name)).toContain(
          "all_types",
        );

        await state.openTable(id, { schema: second, name: "orders" });
        const view = state.activeResult()!;
        expect(view.columns.map((c) => c.name)).toContain("status");
        expect(view.rows).toHaveLength(500);
        expect(ui.errors).toEqual([]);
      } finally {
        await state.disconnectAll();
        core.close();
        tmp.cleanup();
      }
    });

    test("scripts, cancelling and structure through the app state", async () => {
      const tmp = tempDataDir();
      const core = await boot({
        root: tmp.root,
        logging: false,
        keyring: new MemoryKeyring(),
      });
      const ui = new FakeUi();
      const state = new AppState(core, ui);
      try {
        const draft = state.newDraft(engine.driver);
        draft.name = "it";
        draft.options = { ...draft.options, ...imported!.options };
        draft.secrets = imported!.credentials;
        draft.credentials = "local";
        const { id } = (await state.saveConnection(draft))!;

        // a script with a routine body, split the engine's way
        const script =
          engine.driver === "postgres"
            ? `CREATE TEMPORARY TABLE t (v int);
CREATE FUNCTION pg_temp.f() RETURNS int LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO t VALUES (1); INSERT INTO t VALUES (2);
  RETURN 1;
END $$;
SELECT pg_temp.f();
SELECT count(*) AS n FROM t;`
            : `CREATE TEMPORARY TABLE t (v INT);
DROP PROCEDURE IF EXISTS fill_t;
DELIMITER //
CREATE PROCEDURE fill_t()
BEGIN
  INSERT INTO t VALUES (1); INSERT INTO t VALUES (2);
END//
DELIMITER ;
CALL fill_t();
DROP PROCEDURE fill_t;
SELECT count(*) AS n FROM t;`;
        const tab = state.newQueryTab(id, script)!;
        await state.runQuery(tab.id, "all");
        expect(tab.error).toBeNull();
        const results = state.resultsOf(tab.id);
        expect(results.every((r) => r.status === "done")).toBe(true);
        expect(state.activeResult(tab.id)!.rows).toEqual([[2]]);

        // cancel stops the running statement and the ones after it
        tab.sql = `${engine.sleep(20)}; SELECT 'after'`;
        const running = state.runQuery(tab.id, "all");
        await Bun.sleep(300);
        expect(tab.running).toBe(true);
        expect(state.canCancel(tab.id)).toBe(true);
        await state.cancelQuery(tab.id);
        await running;
        expect(state.resultsOf(tab.id).map((r) => r.status)).toEqual([
          "cancelled",
        ]);
        expect(tab.error).toBeNull();
        // the session still works
        tab.sql = "SELECT 1 AS one";
        await state.runQuery(tab.id);
        expect(state.activeResult(tab.id)!.rows).toEqual([[1]]);

        await state.openStructure(id, { schema: second, name: "orders" });
        const structure = state.structures.get(state.activeTabId!)!;
        if (!structure || "error" in structure) throw new Error("no structure");
        expect(structure.columns.map((c) => c.name)).toContain("user_id");
        expect(structure.ddl).toContain("FOREIGN KEY");
        expect(core.history.search(id, "count").length).toBeGreaterThan(0);
        expect(ui.errors).toEqual([]);
      } finally {
        await state.disconnectAll();
        core.close();
        tmp.cleanup();
      }
    });

    test("logs never contain query text, data or engine messages", async () => {
      const marker = "zq-marker-91c2";
      const tmp = tempDataDir();
      const core = await boot({
        root: tmp.root,
        debug: true,
        keyring: new MemoryKeyring(),
      });
      const ui = new FakeUi();
      const state = new AppState(core, ui);
      const draft = state.newDraft(engine.driver);
      draft.name = "it";
      draft.options = { ...draft.options, ...imported!.options };
      draft.secrets = imported!.credentials;
      draft.credentials = "local";
      const connection = (await state.saveConnection(draft))!;
      expect(connection).not.toBeNull();

      const tab = state.newQueryTab(
        connection.id,
        `SELECT '${marker}-literal' AS v`,
      )!;
      await state.runQuery(tab.id);
      expect(state.activeResult(tab.id)!.rows).toEqual([[`${marker}-literal`]]);
      tab.sql = `SELECT * FROM ${main}.users WHERE email = '${marker}' AND nope = 1`;
      await state.runQuery(tab.id);
      expect(tab.error?.message).toContain("nope");
      await state.openTable(connection.id, {
        schema: main,
        name: "users",
      });
      expect(state.activeResult()!.rows).toHaveLength(500);

      await state.disconnectAll();
      core.close();
      await closeLogging();
      let text = "";
      for await (const name of new Bun.Glob("*.log").scan({ cwd: tmp.logs }))
        text += await Bun.file(join(tmp.logs, name)).text();
      expect(text).toContain('"event":"query.failed"');
      expect(text).not.toContain(marker);
      tmp.cleanup();
    });
  });
}

// SQLite needs no server, so it always runs: the same explore → query → read workflow
describe("SQLite", () => {
  test("explore → query → read through the app state", async () => {
    const tmp = tempDataDir();
    const core = await boot({
      root: tmp.root,
      logging: false,
      keyring: new MemoryKeyring(),
    });
    const ui = new FakeUi();
    const state = new AppState(core, ui);
    try {
      const { Database } = await import("bun:sqlite");
      const main = join(tmp.root, "main.db");
      const sales = join(tmp.root, "sales.db");
      const db = new Database(main, { create: true });
      db.run(`CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE);
        CREATE TABLE orders (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users (id),
          total REAL, status TEXT DEFAULT 'new');
        CREATE INDEX orders_user_idx ON orders (user_id);
        CREATE TRIGGER orders_lower_status BEFORE INSERT ON orders BEGIN SELECT 1; END;
        CREATE VIEW active_users AS SELECT id, name FROM users;
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000)
        INSERT INTO users (name, email) SELECT 'user ' || i, 'u' || i || '@x' FROM n;
        INSERT INTO orders (user_id, total) SELECT id, id * 1.5 FROM users;`);
      db.close();
      const salesDb = new Database(sales, { create: true });
      salesDb.run("CREATE TABLE invoices (id INTEGER PRIMARY KEY)");
      salesDb.close();

      await state.openTarget(main);
      const id = state.connections[0]!.id;
      const explorer = state.explorer.get(id)!;
      expect(explorer.flat).toBe(true);
      const tab = state.newQueryTab(id, `ATTACH DATABASE '${sales}' AS sales`)!;
      await state.runQuery(tab.id);
      expect([...explorer.schemas]).toEqual(["main", "sales"]);

      state.setExpanded(nodeId("schema", id, "main"), true);
      state.setExpanded(nodeId("table", id, "main", "orders"), true);
      await state.loadExplorerNodes(state.explorerExpanded);
      const objects = explorer.objects.get("main")!;
      expect(objects.tables.map((t) => t.name)).toEqual([
        "orders",
        "users",
        "active_users",
      ]);
      expect(objects.triggers.map((t) => t.name)).toEqual([
        "orders_lower_status",
      ]);
      const details = explorer.details.get(
        tableKey({ schema: "main", name: "orders" }),
      )!;
      expect(details.keys.map((k) => k.kind)).toEqual(["primary", "foreign"]);
      expect(details.indexes.map((i) => i.name)).toEqual(["orders_user_idx"]);

      await state.setExplorerFilter("invo");
      expect(explorer.objects.get("sales")!.tables.map((t) => t.name)).toEqual([
        "invoices",
      ]);

      await state.openTable(id, { schema: "main", name: "orders" });
      const view = state.activeResult()!;
      expect(view.columns.map((c) => c.name)).toEqual([
        "id",
        "user_id",
        "total",
        "status",
      ]);
      expect(view.rows).toHaveLength(500);
      await state.loadMore();
      expect(state.activeResult()!.rows).toHaveLength(1000);
      expect(ui.errors).toEqual([]);
    } finally {
      await state.disconnectAll();
      core.close();
      tmp.cleanup();
    }
  });
});

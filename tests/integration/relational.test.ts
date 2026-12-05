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
      expect(state.results.get(tab.id)!.rows).toEqual([[`${marker}-literal`]]);
      tab.sql = `SELECT * FROM ${main}.users WHERE email = '${marker}' AND nope = 1`;
      await state.runQuery(tab.id);
      expect(tab.error?.message).toContain("nope");
      await state.openTable(connection.id, {
        schema: main,
        name: "users",
        kind: "table",
      });
      expect(state.results.get(state.activeTabId!)!.rows).toHaveLength(500);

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

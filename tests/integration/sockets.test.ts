/**
 * Connections through unix sockets. Each engine runs when its socket variable is set, after
 * `docker compose -f docker-compose-<engine>.yaml up -d --wait` (Linux only):
 *
 *   UNISQL_TEST_POSTGRES_SOCKET=/tmp/unisql-sockets/postgres/.s.PGSQL.5432
 *   UNISQL_TEST_MYSQL_SOCKET=/tmp/unisql-sockets/mysql/mysqld.sock
 *   UNISQL_TEST_MARIADB_SOCKET=/tmp/unisql-sockets/mariadb/mysqld.sock
 *
 * No password is involved: PostgreSQL's image trusts local connections, and the MySQL / MariaDB
 * seeds have a `peer` user without one.
 */
import { describe, expect, test } from "bun:test";
import { dirname } from "path";
import { nodeId } from "../../src/app/explorer.svelte.ts";
import { AppState } from "../../src/app/state.svelte.ts";
import { detectSockets } from "../../src/drivers/sockets.ts";
import { FakeUi, testCore } from "../helpers.ts";

const engines = [
  {
    driver: "postgres-socket",
    env: "UNISQL_TEST_POSTGRES_SOCKET",
    label: "PostgreSQL (Socket)",
    user: "unisql",
    schema: "sales",
  },
  {
    driver: "mysql-socket",
    env: "UNISQL_TEST_MYSQL_SOCKET",
    label: "MySQL (Socket)",
    user: "peer",
    schema: "sales",
  },
  {
    driver: "mariadb-socket",
    env: "UNISQL_TEST_MARIADB_SOCKET",
    label: "MariaDB (Socket)",
    user: "peer",
    schema: "sales",
  },
] as const;

for (const engine of engines) {
  const path = process.env[engine.env];

  describe.skipIf(!path)(`${engine.label} (${engine.env})`, () => {
    test("is detected, and connects without a password", async () => {
      const core = await testCore();
      const ui = new FakeUi();
      const state = new AppState(core, ui);
      try {
        core.socketCandidates =
          engine.driver === "postgres-socket"
            ? { postgresDirs: [dirname(path!)], mysqlPaths: [] }
            : { postgresDirs: [], mysqlPaths: [path!] };
        const [socket] = await state.detectSockets();
        expect(socket).toMatchObject({
          driver: engine.driver,
          path,
          label: engine.label,
        });

        const draft = state.socketDraft(socket!);
        expect(draft.name).toBe(engine.label);
        draft.options.user = engine.user;
        draft.options.database = "unisql";
        const saved = (await state.saveConnection(draft))!;
        expect(saved.credentials).toBe("ask");
        expect(saved.options).toEqual({
          socket: path!,
          user: engine.user,
          database: "unisql",
        });

        // nothing asked for, nothing stored
        expect(await state.connect(saved.id)).not.toBeNull();
        expect(ui.prompts).toEqual([]);
        expect(await core.vault.load(saved.id, "local")).toBeNull();

        const explorer = state.explorer.get(saved.id)!;
        expect([...explorer.schemas]).toContain(engine.schema);
        state.setExpanded(nodeId("schema", saved.id, engine.schema), true);
        await state.loadExplorerNodes(state.explorerExpanded);
        expect(
          explorer.objects.get(engine.schema)!.tables.map((t) => t.name),
        ).toContain("orders");

        await state.openTable(saved.id, {
          schema: engine.schema,
          name: "orders",
        });
        expect(state.activeResult()!.rows).toHaveLength(500);
        expect(ui.errors).toEqual([]);
      } finally {
        await state.disconnectAll();
        core.cleanup();
      }
    });

    test("a wrong user is refused, and says so", async () => {
      const core = await testCore();
      const ui = new FakeUi();
      const state = new AppState(core, ui);
      try {
        const draft = state.newDraft(engine.driver);
        draft.name = "nobody";
        draft.options.socket = path!;
        draft.options.user = "no_such_user";
        const saved = (await state.saveConnection(draft))!;
        expect(await state.connect(saved.id)).toBeNull();
        expect(ui.prompts).toEqual([]);
        expect(ui.errors[0]).toStartWith("Can't connect to nobody");
      } finally {
        await state.disconnectAll();
        core.cleanup();
      }
    });
  });
}

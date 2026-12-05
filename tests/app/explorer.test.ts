import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "path";
import {
  nodeId,
  parseNodeId,
  tableKey,
} from "../../src/app/explorer.svelte.ts";
import { AppState } from "../../src/app/state.svelte.ts";
import { FakeUi, sampleDatabase, testCore } from "../helpers.ts";

let core: Awaited<ReturnType<typeof testCore>>;
let ui: FakeUi;
let state: AppState;
let id: string;

beforeEach(async () => {
  core = await testCore();
  ui = new FakeUi();
  state = new AppState(core, ui);
  const path = sampleDatabase(join(core.dir.root, "app.db"), 3);
  const db = new Database(path);
  db.run("CREATE INDEX users_name ON users (name)");
  db.run(
    "CREATE TRIGGER users_touch AFTER UPDATE ON users BEGIN SELECT 1; END",
  );
  db.close();
  await state.openTarget(path);
  id = state.connections[0]!.id;
  users = nodeId("table", id, "main", "users");
});
afterEach(async () => {
  await state.disconnectAll();
  core.cleanup();
});

/** Runs a statement in a query tab, as the user would. */
async function run(sql: string) {
  const tab = state.newQueryTab(id, sql)!;
  await state.runQuery(tab.id);
  expect(tab.error).toBeNull();
}

const explorer = () => state.explorer.get(id)!;
let users: string;

test("node ids round-trip any name", () => {
  const ref = parseNodeId(nodeId("table", id, 'a:"b"', "c\nd"));
  expect(ref).toEqual({
    kind: "table",
    connectionId: id,
    path: ['a:"b"', "c\nd"],
  });
  expect(parseNodeId(nodeId("conn", id))).toEqual({
    kind: "conn",
    connectionId: id,
    path: [],
  });
  expect(parseNodeId("nonsense")).toBeNull();
});

test("connecting loads the schema list and opens the connection; tables load lazily", async () => {
  expect(ui.errors).toEqual([]);
  expect(explorer().schemas).toEqual(["main"]);
  expect(explorer().flat).toBe(true);
  expect(state.explorerExpanded).toContain(nodeId("conn", id));
  // the single schema is shown in place of the connection's children, so it loaded too
  const main = explorer().objects.get("main")!;
  expect(main.tables.map((t) => t.name)).toEqual(["users", "user_names"]);
  expect(main.triggers.map((t) => t.name)).toEqual(["users_touch"]);
  expect(main.routines).toEqual([]);
  expect(explorer().details.size).toBe(0);

  state.setExpanded(users, true);
  await state.loadExplorerNodes(state.explorerExpanded);
  const details = explorer().details.get(
    tableKey({ schema: "main", name: "users" }),
  )!;
  expect(details.columns.map((c) => c.name)).toEqual(["id", "name", "note"]);
  expect(details.keys).toEqual([
    { name: null, kind: "primary", columns: ["id"] },
  ]);
  expect(details.indexes.map((i) => i.name)).toEqual(["users_name"]);
});

test("refresh reloads what is open and drops what is closed", async () => {
  state.setExpanded(users, true);
  await state.loadExplorerNodes(state.explorerExpanded);
  // a statement without a result refreshes the explorer
  await run("ALTER TABLE users ADD COLUMN age INTEGER");
  await run("CREATE TABLE extra (x)");
  const usersKey = tableKey({ schema: "main", name: "users" });
  expect(
    explorer()
      .details.get(usersKey)!
      .columns.map((c) => c.name),
  ).toContain("age");
  expect(
    explorer()
      .objects.get("main")!
      .tables.map((t) => t.name),
  ).toContain("extra");

  state.setExpanded(users, false);
  await state.refreshExplorer(id);
  expect(explorer().details.has(usersKey)).toBe(false);
});

test("a second schema brings the schema level back", async () => {
  const other = join(core.dir.root, "other.db");
  const db = new Database(other, { create: true });
  db.run("CREATE TABLE things (id INTEGER PRIMARY KEY)");
  db.close();
  await run(`ATTACH DATABASE '${other}' AS other`);
  expect(explorer().schemas).toEqual(["main", "other"]);
  expect(explorer().flat).toBe(false);
  // neither schema node is open, so neither stays loaded
  expect(explorer().objects.size).toBe(0);

  state.setExpanded(nodeId("schema", id, "other"), true);
  await state.loadExplorerNodes(state.explorerExpanded);
  expect(
    explorer()
      .objects.get("other")!
      .tables.map((t) => t.name),
  ).toEqual(["things"]);
  expect(explorer().objects.has("main")).toBe(false);

  // a filter looks everywhere
  await state.setExplorerFilter("user");
  expect(explorer().objects.has("main")).toBe(true);
});

test("a failed load is reported once and retried when expanded again", async () => {
  const bogus = nodeId("table", id, "main", "missing");
  state.setExpanded(bogus, true);
  await state.loadExplorerNodes([bogus]);
  // SQLite returns no columns for a missing table rather than failing
  expect(ui.errors).toEqual([]);

  // a closed session fails every load
  const session = state.sessions.get(id)!;
  await session.disconnect();
  state.setExpanded(users, true);
  await state.loadExplorerNodes([users]);
  await state.loadExplorerNodes([users]);
  expect(ui.errors).toHaveLength(1);
  expect(explorer().failed.has(users)).toBe(true);
  state.setExpanded(users, true);
  expect(explorer().failed.has(users)).toBe(false);
  state.sessions.delete(id);
});

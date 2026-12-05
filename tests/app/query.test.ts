import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "path";
import { nodeId } from "../../src/app/explorer.svelte.ts";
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
  await state.openTarget(sampleDatabase(join(core.dir.root, "app.db"), 30));
  id = state.connections[0]!.id;
});
afterEach(async () => {
  await state.disconnectAll();
  core.cleanup();
});

const SCRIPT = `SELECT 1 AS a;
UPDATE users SET note = note WHERE id <= 3;

SELECT name FROM users WHERE id = 2`;

test("F5 runs the statement under the cursor", async () => {
  const tab = state.newQueryTab(id, SCRIPT)!;
  tab.cursor = SCRIPT.indexOf("UPDATE") + 3;
  await state.runQuery(tab.id);
  expect(state.resultsOf(tab.id).map((r) => r.sql)).toEqual([
    "UPDATE users SET note = note WHERE id <= 3",
  ]);
  expect(state.activeResult(tab.id)).toMatchObject({
    status: "done",
    affectedRows: 3,
  });

  // between statements: the one before
  tab.cursor = SCRIPT.indexOf("\n\n") + 1;
  await state.runQuery(tab.id);
  expect(state.activeResult(tab.id)!.sql).toStartWith("UPDATE");
});

test("a selection runs just what is selected", async () => {
  const tab = state.newQueryTab(id, SCRIPT)!;
  const start = SCRIPT.indexOf("SELECT name");
  tab.selection = { start, end: start + "SELECT name FROM users".length };
  await state.runQuery(tab.id);
  const view = state.activeResult(tab.id)!;
  expect(view.sql).toBe("SELECT name FROM users");
  expect(view.rows).toHaveLength(30);
});

test("run all gives one result per statement and shows the last one with rows", async () => {
  const tab = state.newQueryTab(id, SCRIPT)!;
  await state.runQuery(tab.id, "all");
  const results = state.resultsOf(tab.id);
  expect(results.map((r) => [r.index, r.status])).toEqual([
    [1, "done"],
    [2, "done"],
    [3, "done"],
  ]);
  expect(results[1]!.affectedRows).toBe(3);
  expect(state.activeResult(tab.id)!.rows).toEqual([["user 2"]]);
  expect(results.every((r) => r.durationMs >= 0)).toBe(true);

  state.cycleResult(1);
  expect(state.activeResult(tab.id)!.index).toBe(1);
  state.cycleResult(-1);
  expect(state.activeResult(tab.id)!.index).toBe(3);
});

test("a failing statement stops the run and stays visible", async () => {
  const tab = state.newQueryTab(
    id,
    "SELECT 1; SELECT * FROM missing; SELECT 3",
  )!;
  await state.runQuery(tab.id, "all");
  const results = state.resultsOf(tab.id);
  expect(results.map((r) => r.status)).toEqual(["done", "error"]);
  expect(state.activeResult(tab.id)!.status).toBe("error");
  expect(tab.error?.message).toContain("no such table");
  expect(tab.error?.code).toBe("SQLITE_ERROR");
});

test("a statement without rows refreshes the explorer once", async () => {
  const tab = state.newQueryTab(id, "CREATE TABLE a (x); CREATE TABLE b (y);")!;
  await state.runQuery(tab.id, "all");
  const tables = state.explorer.get(id)!.objects.get("main")!.tables;
  expect(tables.map((t) => t.name)).toEqual(expect.arrayContaining(["a", "b"]));
});

test("every statement goes into the history, unless the connection turns it off", async () => {
  const tab = state.newQueryTab(id, SCRIPT)!;
  await state.runQuery(tab.id, "all");
  tab.sql = "SELECT * FROM missing";
  await state.runQuery(tab.id);
  const entries = core.history.search(id);
  expect(entries.map((e) => e.text)).toEqual([
    "SELECT * FROM missing",
    "SELECT name FROM users WHERE id = 2",
    "UPDATE users SET note = note WHERE id <= 3",
    "SELECT 1 AS a",
  ]);
  expect(entries[0]).toMatchObject({
    errorCode: "SQLITE_ERROR",
    rowCount: null,
  });
  expect(entries[1]).toMatchObject({ rowCount: 1, errorCode: null });
  expect(entries[2]).toMatchObject({ rowCount: 3 });
  expect(entries[0]!.database).toEndWith("app.db");

  expect(state.searchHistory("users name").map((e) => e.text)).toEqual([
    "SELECT name FROM users WHERE id = 2",
  ]);

  // turned off
  const draft = state.draftFor(state.connection(id)!);
  draft.history = false;
  await state.saveConnection(draft);
  expect(state.connection(id)!.history).toBe(false);
  expect(await Bun.file(core.dir.connections).text()).toContain(
    '"history": false',
  );
  await state.connect(id);
  const again = state.newQueryTab(id, "SELECT 'not kept'")!;
  await state.runQuery(again.id);
  expect(core.history.search(id, "kept")).toEqual([]);
});

test("history follows the size cap, and clears per connection", async () => {
  core.settings.history.maxEntries = 2;
  const tab = state.newQueryTab(id, "SELECT 1; SELECT 2; SELECT 3")!;
  await state.runQuery(tab.id, "all");
  expect(core.history.search(id).map((e) => e.text)).toEqual([
    "SELECT 3",
    "SELECT 2",
  ]);
  await state.clearHistory(id);
  expect(core.history.search(id)).toEqual([]);
  expect(ui.messages.at(-1)?.text).toBe("Deleted 2 entries");
});

test("a history entry goes into the editor after what is there", async () => {
  const tab = state.newQueryTab(id, "SELECT 1")!;
  await state.runQuery(tab.id);
  state.useHistoryEntry(core.history.search(id)[0]!);
  expect(tab.sql).toBe("SELECT 1;\n\nSELECT 1");
  expect(tab.cursor).toBe(tab.sql.length);
  expect(state.focus.target).toBe("editor");
});

test("sorting a table re-queries it; other results sort the rows read so far", async () => {
  await state.openTable(id, { schema: "main", name: "users" });
  const tab = state.activeTab!;
  let view = state.activeResult()!;
  expect(view.table).toEqual({ schema: "main", name: "users" });

  await state.sortResult(view.id, 1); // name, ascending
  view = state.activeResult()!;
  expect(tab.sql).toBe('SELECT * FROM "users" ORDER BY "name";');
  expect(view.sort).toEqual({ column: 1, descending: false });
  expect(view.rows[1]![1]).toBe("user 10"); // the server's text order

  await state.sortResult(view.id, 1);
  expect(tab.sql).toBe('SELECT * FROM "users" ORDER BY "name" DESC;');
  await state.sortResult(state.activeResult()!.id, 1);
  expect(tab.sql).toBe('SELECT * FROM "users";');
  expect(state.activeResult()!.sort).toBeNull();

  const other = state.newQueryTab(id, "SELECT id FROM users WHERE id < 4")!;
  await state.runQuery(other.id);
  const plain = state.activeResult(other.id)!;
  expect(plain.table).toBeUndefined();
  await state.sortResult(plain.id, 0);
  await state.sortResult(plain.id, 0);
  expect(state.activeResult(other.id)!.sort).toEqual({
    column: 0,
    descending: true,
  });
  expect(other.sql).toBe("SELECT id FROM users WHERE id < 4");
});

test("structure tab: columns, keys, indexes and DDL; opened once per table", async () => {
  state.explorerSelected = nodeId("table", id, "main", "users");
  expect(state.selectedTable).toEqual({
    connectionId: id,
    table: { schema: "main", name: "users" },
  });
  await state.openStructure(id, { schema: "main", name: "users" });
  const tab = state.activeTab!;
  expect(tab.kind).toBe("structure");
  const structure = state.structures.get(tab.id)!;
  if (!structure || "error" in structure) throw new Error("no structure");
  expect(structure.columns.map((c) => c.name)).toEqual(["id", "name", "note"]);
  expect(structure.keys[0]!.kind).toBe("primary");
  expect(structure.ddl).toStartWith("CREATE TABLE users");

  state.newQueryTab(id);
  await state.openStructure(id, { schema: "main", name: "users" });
  expect(state.activeTabId).toBe(tab.id);
  expect(state.tabs.filter((t) => t.kind === "structure")).toHaveLength(1);
  // structure tabs don't run SQL
  await state.runQuery(tab.id);
  expect(state.resultsOf(tab.id)).toEqual([]);
});

test("closing a tab frees its results", async () => {
  const tab = state.newQueryTab(id, "SELECT 1; SELECT 2")!;
  await state.runQuery(tab.id, "all");
  const ids = [...tab.resultIds];
  state.closeTab(tab.id);
  expect(ids.some((r) => state.results.has(r))).toBe(false);
});

import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "path";
import { AppState, PAGE_SIZE } from "../../src/app/state.svelte.ts";
import { MemoryKeyring } from "../../src/core/credentials.ts";
import { FakeUi, sampleDatabase, testCore } from "../helpers.ts";

let core: Awaited<ReturnType<typeof testCore>>;
let ui: FakeUi;
let state: AppState;
let keyring: MemoryKeyring;

beforeEach(async () => {
  keyring = new MemoryKeyring();
  core = await testCore(keyring);
  ui = new FakeUi();
  state = new AppState(core, ui);
});
afterEach(async () => {
  await state.disconnectAll();
  core.cleanup();
});

test("opening a SQLite file saves a connection, connects and lists its tables", async () => {
  const path = sampleDatabase(join(core.dir.root, "app.db"));
  await state.openTarget(path);
  expect(ui.errors).toEqual([]);
  expect(state.connections).toHaveLength(1);
  const id = state.connections[0]!.id;
  expect(state.sessions.has(id)).toBe(true);
  expect(
    state.explorer
      .get(id)!
      .objects.get("main")!
      .tables.map((t) => t.name),
  ).toEqual(["users", "user_names"]);

  // opening the same file again reuses the connection
  await state.disconnect(id);
  await state.openTarget(path);
  expect(state.connections).toHaveLength(1);
});

test("browse a table and page through the rows", async () => {
  const path = sampleDatabase(join(core.dir.root, "app.db"));
  await state.openTarget(path);
  const id = state.connections[0]!.id;
  await state.openTable(id, { schema: "main", name: "users" });
  const tab = state.activeTab!;
  expect(tab.title).toBe("users");
  expect(tab.sql).toBe('SELECT * FROM "users";');
  let view = state.activeResult(tab.id)!;
  expect(view.columns.map((c) => c.name)).toEqual(["id", "name", "note"]);
  expect(view.rows).toHaveLength(PAGE_SIZE);
  expect(view.done).toBe(false);
  await state.loadMore();
  await state.loadMore();
  view = state.activeResult(tab.id)!;
  expect(view.rows).toHaveLength(1200);
  expect(view.done).toBe(true);
});

test("query errors stay on the tab", async () => {
  await state.openTarget(sampleDatabase(join(core.dir.root, "app.db")));
  const tab = state.newQueryTab(undefined, "SELECT * FROM missing")!;
  await state.runQuery(tab.id);
  expect(state.activeTab!.error?.message).toContain("no such table");
  expect(state.activeResult(tab.id)!.status).toBe("error");
});

test("passwords go to the chosen store, never to connections.json", async () => {
  const draft = state.newDraft("postgres");
  draft.name = "pg";
  draft.options.database = "app";
  draft.secrets.password = "pg-marker-secret";
  draft.credentials = "local";
  const saved = await state.saveConnection(draft);
  expect(saved).not.toBeNull();
  expect(await Bun.file(core.dir.connections).text()).not.toContain(
    "pg-marker-secret",
  );
  expect(await core.vault.load(saved!.id, "local")).toEqual({
    password: "pg-marker-secret",
  });

  // editing with an empty password keeps the saved one; switching store moves it
  const edit = state.draftFor(saved!);
  edit.credentials = "keyring";
  await state.saveConnection(edit);
  expect(await core.vault.load(saved!.id, "local")).toBeNull();
  expect(await core.vault.load(saved!.id, "keyring")).toEqual({
    password: "pg-marker-secret",
  });

  // "ask" forgets it
  const ask = state.draftFor(state.connection(saved!.id)!);
  ask.credentials = "ask";
  await state.saveConnection(ask);
  expect(await core.vault.load(saved!.id, "keyring")).toBeNull();
});

test("drivers that aren't implemented yet say so", async () => {
  const draft = state.newDraft("redis");
  draft.name = "cache";
  draft.credentials = "ask";
  const saved = await state.saveConnection(draft);
  ui.answers = ["pw"];
  expect(await state.connect(saved!.id)).toBeNull();
  expect(ui.errors[0]).toContain("isn't available yet");
});

test("importing a URL opens the form with the password kept apart", async () => {
  await state.importFromUrl("postgres://alice:secret@db:5432/app");
  expect(state.overlay?.kind).toBe("connection-form");
  if (state.overlay?.kind !== "connection-form") return;
  expect(state.overlay.draft.driver).toBe("postgres");
  expect(state.overlay.draft.options).toMatchObject({
    host: "db",
    port: 5432,
    user: "alice",
    database: "app",
  });
  expect(state.overlay.draft.secrets).toEqual({ password: "secret" });
});

test("a locked vault asks for the master password before using credentials", async () => {
  const draft = state.newDraft("postgres");
  draft.name = "pg";
  draft.secrets.password = "pw";
  draft.credentials = "local";
  await state.saveConnection(draft);

  ui.answers = ["master", "master"];
  await state.setMasterPassword();
  expect(state.hasMasterPassword).toBe(true);
  state.lockVault();
  expect(state.vaultLocked).toBe(true);

  ui.answers = ["wrong", "master"];
  expect(await state.ensureUnlocked()).toBe(true);
  expect(ui.errors).toContain("Wrong master password");
  expect(state.vaultLocked).toBe(false);
});

test("idle lock follows the setting", async () => {
  ui.answers = ["m", "m"];
  await state.setMasterPassword();
  core.settings.credentials.lockAfterMinutes = 5;
  state.touch();
  state.lockIfIdle(Date.now() + 4 * 60_000);
  expect(state.vaultLocked).toBe(false);
  state.lockIfIdle(Date.now() + 6 * 60_000);
  expect(state.vaultLocked).toBe(true);
});

test("delete removes the connection, its tabs and its credentials", async () => {
  const draft = state.newDraft("postgres");
  draft.name = "pg";
  draft.secrets.password = "pw";
  const saved = (await state.saveConnection(draft))!;
  state.newQueryTab(saved.id);
  await state.deleteConnection(saved.id);
  expect(state.connections).toEqual([]);
  expect(state.tabs).toEqual([]);
  expect(keyring.entries.size).toBe(1); // only the data key is left
});

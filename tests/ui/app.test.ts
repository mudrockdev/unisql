import { afterEach, beforeEach, expect, test } from "bun:test";
import { renderTest, type TestRenderer } from "mudui/testing";
import { join } from "path";
import type { AppState } from "../../src/app/state.svelte.ts";
import App from "../../src/ui/App.svelte";
import { sampleDatabase, testCore } from "../helpers.ts";

let core: Awaited<ReturnType<typeof testCore>>;
let t: TestRenderer;
let state: AppState;

async function render(target?: string) {
  t = renderTest(App, {
    width: 120,
    height: 36,
    props: { core, target, onready: (s: AppState) => (state = s) },
  });
  await settle();
}

/**
 * Lets async work (connecting, queries, focus moves) finish. The virtual terminal only lays out
 * when a frame is taken, and focus can only move to laid-out elements, so render in between.
 */
async function settle(ms = 30) {
  await Bun.sleep(ms);
  t.frame();
  await Bun.sleep(ms);
  t.frame();
}

beforeEach(async () => {
  core = await testCore();
});
afterEach(async () => {
  await state?.disconnectAll();
  t?.unmount();
  core.cleanup();
});

test("first start explains what to do", async () => {
  await render();
  const frame = t.frame();
  expect(frame).toContain("No connections yet");
  expect(frame).toContain("to add a connection");
  expect(frame).toContain("NORMAL");
});

test("exit criteria 0.1: open a SQLite file, browse its tables, run SELECT and page through", async () => {
  const path = sampleDatabase(join(core.dir.root, "shop.db"));
  await render(path);
  expect(t.frame()).toContain("shop.db");
  expect(t.frame()).toContain("users");
  expect(t.frame()).toContain("user_names");

  // move to the users table and open it
  t.press("ArrowDown");
  t.press("Enter");
  await settle();
  let frame = t.frame();
  expect(frame).toContain('SELECT * FROM "users";');
  expect(frame).toContain("user 1");
  expect(frame).toContain("500 rows so far");
  expect(frame).toContain("NULL");

  // page through: the cursor nearing the end reads the next page
  t.press("End");
  await settle();
  t.press("End");
  await settle();
  t.press("End");
  await settle();
  frame = t.frame();
  expect(frame).toContain("1,200 rows");
  expect(frame).toContain("user 1200");

  // write a query of our own
  t.press("alt+2");
  await settle();
  expect(t.frame()).toContain("INSERT");
  t.press("ctrl+a", "ctrl+k");
  t.type("SELECT count(*) AS n FROM users");
  t.press("f5");
  await settle();
  frame = t.frame();
  expect(frame).toContain("1200");
  expect(frame).toContain("1 row");
});

test("command palette lists commands and runs them", async () => {
  await render();
  t.press("ctrl+p");
  await settle();
  expect(t.frame()).toContain("New connection");
  t.type("new conn");
  t.press("Enter");
  await settle();
  expect(t.frame()).toContain("New connection");
  expect(t.frame()).toContain("Engine");
  t.press("Escape");
  await settle();
  expect(t.frame()).not.toContain("Engine");
});

test("help overlay shows the keybindings", async () => {
  await render();
  t.press("?");
  await settle();
  const frame = t.frame();
  expect(frame).toContain("Keybindings");
  expect(frame).toContain("Ctrl+p");
  expect(frame).toContain("Command palette");
  expect(frame).toContain("New connection");
});

test("new connection form saves a SQLite connection", async () => {
  const path = sampleDatabase(join(core.dir.root, "x.db"), 3);
  await render();
  t.press("n");
  await settle();
  t.type("local file");
  // name → engine list: PostgreSQL → SQLite → File
  t.press("Tab", "ArrowDown", "ArrowDown", "ArrowDown");
  await settle();
  t.press("Tab");
  t.type(path);
  t.press("ctrl+s");
  await settle();
  expect(state.connections.map((c) => c.name)).toEqual(["local file"]);
  expect(state.connections[0]!.options.path).toBe(path);
  expect(t.frame()).toContain("local file");
});

test("the connection form starts with the name, then the engine", async () => {
  await render();
  t.press("n");
  await settle();
  const lines = t.frame().split("\n");
  const title = lines.findIndex((l) => l.includes("╭─ New connection"));
  const left = lines[title]!.indexOf("╭");
  const right = lines[title]!.indexOf("╮");
  const modal = lines.map((l) => l.slice(left + 1, right));
  const nameRow = modal.findIndex((l) => l.includes("Name"));
  expect(nameRow).toBeGreaterThan(title);
  expect(nameRow).toBeLessThan(modal.findIndex((l) => l.includes("Engine")));
  expect(
    modal
      .slice(title + 1, nameRow)
      .join("")
      .trim(),
  ).toBe("");
  // centered: "Name", a space and the 40-cell input, with as much room on each side
  const row = modal[nameRow]!;
  const before = row.length - row.trimStart().length;
  const after = row.length - before - "Name ".length - 40;
  expect(Math.abs(before - after)).toBeLessThanOrEqual(1);
  for (const gone of ["Group", "Color", "Production", "Read-only"])
    expect(t.frame()).not.toContain(gone);

  // a new connection starts on the first engine in the list
  expect(t.frame()).toContain("❯ PostgreSQL");
  expect(t.frame()).toContain("Host");
  t.type("pg");
  t.press("Tab");
  t.press("Tab", "ctrl+a", "ctrl+k"); // Host starts as localhost
  t.type("db.example.com");
  t.press("ctrl+s");
  await settle();
  expect(state.connections[0]).toMatchObject({
    name: "pg",
    driver: "postgres",
    options: { host: "db.example.com" },
  });
});

test("the create option only shows for a path with no file", async () => {
  const existing = sampleDatabase(join(core.dir.root, "e.db"), 1);
  const missing = join(core.dir.root, "new.db");
  await render();
  t.press("n");
  await settle();
  expect(t.frame()).not.toContain("Create it");
  t.type("fresh");
  t.press("Tab", "ArrowDown", "ArrowDown", "ArrowDown"); // → SQLite
  await settle();
  t.press("Tab");
  t.type(missing);
  await settle();
  expect(t.frame()).toContain("Create it (no file here yet)");
  t.press("ctrl+a", "ctrl+k");
  t.type(existing);
  await settle();
  expect(t.frame()).not.toContain("Create it");

  t.press("ctrl+a", "ctrl+k");
  t.type(missing);
  await settle();
  t.press("ArrowDown", " "); // → the create checkbox, ticked
  t.press("ctrl+s");
  await settle();
  expect(state.connections[0]!.options).toEqual({
    path: missing,
    create: true,
  });
});

test("Enter moves through the connection form, ↑ ↓ move between fields", async () => {
  await render();
  t.press("n");
  await settle();
  t.type("pg");
  t.press("Enter"); // → engine, PostgreSQL already chosen
  t.press("Enter"); // → Host
  await settle();
  t.press("ctrl+a", "ctrl+k");
  t.type("db.example.com");
  t.press("Enter"); // → Port
  t.press("ctrl+a", "ctrl+k");
  t.type("6543");
  t.press("ArrowUp", "ArrowUp"); // → Host → Name
  t.type("-main");
  t.press("ArrowDown"); // → engine (PostgreSQL stays chosen)
  expect(t.frame()).toContain("Host");
  t.press("Tab", "ArrowDown", "ArrowDown"); // → Host → Port → Database
  t.type("app");
  t.press("Enter", "Enter"); // → User → Password
  t.type("secret");
  t.press("Enter"); // → where to save credentials
  t.press("ArrowDown"); // local store
  t.press("Enter"); // → Save button
  t.press("Enter"); // saves
  await settle();
  expect(state.connections[0]).toMatchObject({
    name: "pg-main",
    driver: "postgres",
    credentials: "local",
    options: { host: "db.example.com", port: 6543, database: "app" },
  });
  expect(await core.vault.load(state.connections[0]!.id, "local")).toEqual({
    password: "secret",
  });
});

test("↓ goes from the fields to where credentials are saved, then to Save, and ↑ back", async () => {
  await render();
  t.press("n");
  await settle();
  t.type("pg");
  t.press("Enter", "Enter"); // → engine → Host
  t.press("ArrowDown", "ArrowDown", "ArrowDown", "ArrowDown"); // → Password
  t.type("pw");
  t.press("ArrowDown"); // → Save credentials in (OS keyring chosen)
  await settle();
  const form = () =>
    state.overlay?.kind === "connection-form" ? state.overlay.draft : null;
  t.press("ArrowDown", "ArrowDown"); // → local store → ask each time
  await settle();
  expect(form()?.credentials).toBe("ask");
  t.press("ArrowDown"); // past the last option → Save button
  t.press("ArrowUp"); // → back to the credentials
  t.press("ArrowUp"); // → local store
  await settle();
  expect(form()?.credentials).toBe("local");
  t.press("ArrowUp", "ArrowUp"); // → OS keyring → past the first option, Password
  t.type("2");
  t.press("ArrowDown", "ArrowDown"); // → credentials (on OS keyring) → local store
  await settle();
  expect(form()?.credentials).toBe("local");
  expect(form()?.secrets.password).toBe("pw2");
});

test("Tab jumps between the sections of the connection form", async () => {
  await render();
  t.press("n");
  await settle();
  const form = () =>
    state.overlay?.kind === "connection-form" ? state.overlay.draft : null;
  t.type("pg");
  t.press("Tab", "Tab"); // name → engine → Host
  t.press("ArrowDown"); // → Port
  t.press("Tab"); // → where to save credentials, not Database
  t.press("ArrowDown"); // OS keyring → local store
  await settle();
  expect(form()?.credentials).toBe("local");
  t.press("shift+Tab"); // → back to the fields, at Host
  t.press("ctrl+a", "ctrl+k");
  t.type("db.example.com");
  await settle();
  expect(form()?.options.host).toBe("db.example.com");
  t.press("shift+Tab", "shift+Tab"); // → engine → name
  t.type("-x");
  await settle();
  expect(form()?.name).toBe("pg-x");
});

test("← → move between the form's buttons", async () => {
  await render();
  t.press("n");
  await settle();
  t.type("pg");
  t.press("shift+Tab"); // name → buttons (Test)
  t.press("ArrowRight", "ArrowRight", "ArrowRight"); // → Cancel → Save, and stays there
  t.press("ArrowLeft"); // → Cancel
  t.press("Enter");
  await settle();
  expect(state.overlay).toBeNull();
  expect(state.connections).toEqual([]);
});

test("→ goes from the engine list to the fields, ← comes back", async () => {
  await render();
  t.press("n");
  await settle();
  const form = () =>
    state.overlay?.kind === "connection-form" ? state.overlay.draft : null;
  t.type("pg");
  t.press("Tab", "ArrowRight"); // name → engine → Host
  t.press("ctrl+a", "ctrl+k");
  t.type("h1");
  t.press("ArrowLeft"); // inside a text field ← moves the cursor
  t.type("x");
  await settle();
  expect(form()?.options.host).toBe("hx1");
  t.press("Tab", "ArrowLeft"); // → credentials → engine
  t.press("ArrowDown"); // PostgreSQL → MySQL
  await settle();
  expect(form()?.driver).toBe("mysql");
});

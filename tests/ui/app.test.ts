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
  // name → path field (engine list comes first in tab order? move with Tab until the File field)
  t.press("Tab");
  t.type(path);
  t.press("ctrl+s");
  await settle();
  expect(state.connections.map((c) => c.name)).toEqual(["local file"]);
  expect(state.connections[0]!.options.path).toBe(path);
  expect(t.frame()).toContain("local file");
});

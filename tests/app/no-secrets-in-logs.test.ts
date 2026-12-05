/**
 * The logging rule, checked end to end: marker values go in as a password, a master password,
 * query text, stored data and an engine error, with logging at debug level, and must never
 * show up in a log file.
 */
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "path";
import { boot } from "../../src/app/core.ts";
import { AppState } from "../../src/app/state.svelte.ts";
import { MemoryKeyring } from "../../src/core/credentials.ts";
import { closeLogging } from "../../src/core/log.ts";
import { FakeUi, tempDataDir } from "../helpers.ts";

const MARKER = "zq-marker-7f3a";

test("logs never contain credentials, query text, data or engine messages", async () => {
  const tmp = tempDataDir();
  const core = await boot({
    root: tmp.root,
    debug: true,
    keyring: new MemoryKeyring(),
  });
  const ui = new FakeUi();
  const state = new AppState(core, ui);

  // a password and a master password
  const pg = state.newDraft("postgres");
  pg.name = "pg";
  pg.secrets.password = `${MARKER}-password`;
  pg.credentials = "local";
  await state.saveConnection(pg);
  ui.answers = [`${MARKER}-master`, `${MARKER}-master`];
  await state.setMasterPassword();
  state.lockVault();
  ui.answers = ["wrong", `${MARKER}-master`];
  await state.ensureUnlocked();

  // data, query text and an engine error that quotes the data
  const path = join(tmp.root, "data.db");
  const db = new Database(path, { create: true });
  db.run("CREATE TABLE t (v TEXT UNIQUE)");
  db.run("INSERT INTO t VALUES (?)", [`${MARKER}-row`]);
  db.close();
  await state.openTarget(path);
  const tab = state.newQueryTab(
    undefined,
    `SELECT v, '${MARKER}-literal' FROM t`,
  )!;
  await state.runQuery(tab.id);
  expect(state.activeResult(tab.id)!.rows[0]![0]).toBe(`${MARKER}-row`);
  tab.sql = `INSERT INTO t VALUES ('${MARKER}-row')`;
  await state.runQuery(tab.id);
  expect(state.activeTab!.error?.message).toContain("UNIQUE");
  // an import URL with a password
  await state.importFromUrl(`postgres://u:${MARKER}-url@h/db`);

  await state.disconnectAll();
  core.close();
  await closeLogging();

  let text = "";
  for await (const name of new Bun.Glob("*.log").scan({ cwd: tmp.logs })) {
    text += await Bun.file(join(tmp.logs, name)).text();
  }
  expect(text).toContain('"event":"query.failed"');
  expect(text).not.toContain(MARKER);
  tmp.cleanup();
});

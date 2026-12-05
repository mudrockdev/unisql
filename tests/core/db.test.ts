import { afterAll, expect, test } from "bun:test";
import { statSync } from "fs";
import { join } from "path";
import {
  NewerDatabaseError,
  openDatabase,
  schemaVersion,
} from "../../src/core/db.ts";
import { tempDataDir } from "../helpers.ts";

const tmp = tempDataDir();
afterAll(() => tmp.cleanup());

const v1 = ["CREATE TABLE a (id INTEGER PRIMARY KEY) STRICT"];
const v2 = [...v1, "ALTER TABLE a ADD COLUMN name TEXT"];

test("creates the file 0600 in WAL mode and applies migrations", () => {
  const path = join(tmp.root, "one.db");
  const db = openDatabase(path, v2);
  expect(schemaVersion(db)).toBe(2);
  expect(
    db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()!
      .journal_mode,
  ).toBe("wal");
  db.run("INSERT INTO a (name) VALUES ('x')");
  db.close();
  if (process.platform !== "win32")
    expect(statSync(path).mode & 0o777).toBe(0o600);
});

test("migrates an older database forward", () => {
  const path = join(tmp.root, "two.db");
  openDatabase(path, v1).close();
  const db = openDatabase(path, v2);
  expect(schemaVersion(db)).toBe(2);
  db.close();
});

test("refuses a database from a newer version", () => {
  const path = join(tmp.root, "three.db");
  openDatabase(path, v2).close();
  expect(() => openDatabase(path, v1)).toThrow(NewerDatabaseError);
});

test("a failing migration leaves the database untouched", () => {
  const path = join(tmp.root, "four.db");
  openDatabase(path, v1).close();
  expect(() =>
    openDatabase(path, [...v1, "CREATE TABLE b (x INTEGER) STRICT", "NOT SQL"]),
  ).toThrow();
  const db = openDatabase(path, v1);
  expect(schemaVersion(db)).toBe(1);
  expect(
    db.query("SELECT name FROM sqlite_schema WHERE name = 'b'").get(),
  ).toBeNull();
  db.close();
});

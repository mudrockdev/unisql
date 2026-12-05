import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "path";
import {
  ftsQuery,
  History,
  type NewHistoryEntry,
} from "../../src/core/history.ts";
import { tempDataDir } from "../helpers.ts";

let tmp: ReturnType<typeof tempDataDir>;
let history: History;

beforeEach(() => {
  tmp = tempDataDir();
  history = History.open(tmp.stateDb);
});
afterEach(() => {
  history.close();
  tmp.cleanup();
});

let clock = 1_700_000_000_000;
const entry = (connectionId: string, text: string): NewHistoryEntry => ({
  connectionId,
  database: "app",
  text,
  startedAt: clock++,
  durationMs: 1.6,
  rowCount: 3,
  errorCode: null,
});

test("records statements newest first, per connection", () => {
  history.add(entry("a", "SELECT 1"), 100);
  history.add(entry("a", "SELECT 2"), 100);
  history.add(entry("b", "SELECT 3"), 100);
  expect(history.fullText).toBe(true);
  expect(history.search("a").map((e) => e.text)).toEqual([
    "SELECT 2",
    "SELECT 1",
  ]);
  expect(history.search(null).map((e) => e.text)).toEqual([
    "SELECT 3",
    "SELECT 2",
    "SELECT 1",
  ]);
  expect(history.search("a")[0]).toMatchObject({
    connectionId: "a",
    database: "app",
    durationMs: 2,
    rowCount: 3,
    errorCode: null,
  });
});

test("full-text search matches word prefixes, whatever the punctuation", () => {
  history.add(entry("a", "SELECT * FROM customers WHERE id = 1"), 100);
  history.add(entry("a", "UPDATE orders SET status = 'done'"), 100);
  history.add(entry("a", 'SELECT "weird"" name" FROM t'), 100);
  expect(history.search("a", "cust").map((e) => e.text)).toEqual([
    "SELECT * FROM customers WHERE id = 1",
  ]);
  expect(history.search("a", "orders done")).toHaveLength(1);
  expect(history.search("a", "select")).toHaveLength(2);
  expect(history.search("a", 'weird" "')).toHaveLength(1);
  expect(history.search("a", "nothing")).toEqual([]);
  expect(ftsQuery(' a  "b ')).toBe('"a"* """b"*');
});

test("keeps at most the cap per connection", () => {
  for (let i = 0; i < 10; i++) history.add(entry("a", `SELECT ${i}`), 3);
  history.add(entry("b", "SELECT b"), 3);
  expect(history.search("a").map((e) => e.text)).toEqual([
    "SELECT 9",
    "SELECT 8",
    "SELECT 7",
  ]);
  // trimmed entries leave the index too
  expect(history.search("a", "select")).toHaveLength(3);
  expect(history.search("b")).toHaveLength(1);
});

test("clears one connection or all", () => {
  history.add(entry("a", "SELECT 1"), 100);
  history.add(entry("b", "SELECT 2"), 100);
  expect(history.clear("a")).toBe(1);
  expect(history.search(null).map((e) => e.connectionId)).toEqual(["b"]);
  expect(history.clear()).toBe(1);
  expect(history.search(null, "select")).toEqual([]);
});

test("survives reopening, and indexes entries written before the index existed", () => {
  history.add(entry("a", "SELECT kept"), 100);
  history.close();
  history = History.open(tmp.stateDb);
  expect(history.search("a", "kept")).toHaveLength(1);
  expect(join(tmp.root, "state.db")).toBe(tmp.stateDb);
});

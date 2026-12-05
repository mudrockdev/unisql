import { afterEach, expect, test } from "bun:test";
import { statSync } from "fs";
import { join, resolve } from "path";
import {
  dataDir,
  ensureDataDir,
  resolveDataDir,
} from "../../src/core/paths.ts";
import { tempDataDir } from "../helpers.ts";

test("UNISQL_DIR wins, relative paths resolve from the current directory", () => {
  expect(
    resolveDataDir({ UNISQL_DIR: "./unisqldata", HOME: "/home/x" }, "linux"),
  ).toBe(resolve("./unisqldata"));
});

test("defaults to ~/.local/share/unisql, or %LOCALAPPDATA%\\unisql on Windows", () => {
  expect(resolveDataDir({ HOME: "/home/x" }, "linux")).toBe(
    join("/home/x", ".local", "share", "unisql"),
  );
  expect(resolveDataDir({ HOME: "/Users/x" }, "darwin")).toBe(
    join("/Users/x", ".local", "share", "unisql"),
  );
  expect(
    resolveDataDir({ LOCALAPPDATA: "C:\\Users\\x\\AppData\\Local" }, "win32"),
  ).toBe(join("C:\\Users\\x\\AppData\\Local", "unisql"));
});

let cleanup: (() => void) | undefined;
afterEach(() => cleanup?.());

test("creates the directory with 0700 and its subdirectories", () => {
  const tmp = tempDataDir();
  cleanup = tmp.cleanup;
  const dir = ensureDataDir(dataDir(join(tmp.root, "nested", "unisql")));
  if (process.platform !== "win32")
    expect(statSync(dir.root).mode & 0o777).toBe(0o700);
  for (const sub of [dir.logs, dir.queries, dir.plugins, dir.themes])
    expect(statSync(sub).isDirectory()).toBe(true);
});

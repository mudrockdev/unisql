import { afterAll, expect, test } from "bun:test";
import { ConfigError } from "../../src/core/files.ts";
import {
  parseSize,
  readSettings,
  writeSettings,
} from "../../src/core/settings.ts";
import { tempDataDir } from "../helpers.ts";

const tmp = tempDataDir();
afterAll(() => tmp.cleanup());

test("sizes", () => {
  expect(parseSize("256MB")).toBe(256 * 1024 * 1024);
  expect(parseSize("1gb")).toBe(1024 ** 3);
  expect(parseSize(4096)).toBe(4096);
  expect(() => parseSize("lots")).toThrow(ConfigError);
  expect(() => parseSize(0)).toThrow(ConfigError);
});

test("missing file gives defaults; values round-trip", async () => {
  const settings = await readSettings(tmp.settings);
  expect(settings.logging.maxSize).toBe("256MB");
  settings.logging.maxSize = "64MB";
  await writeSettings(tmp.settings, settings);
  expect((await readSettings(tmp.settings)).logging.maxSize).toBe("64MB");
  expect((await Bun.file(tmp.settings).json()).version).toBe(1);
});

test("a file from a newer version is refused", async () => {
  await Bun.write(tmp.settings, JSON.stringify({ version: 99 }));
  expect(readSettings(tmp.settings)).rejects.toThrow(/newer version/);
});

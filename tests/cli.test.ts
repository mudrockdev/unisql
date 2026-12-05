import { expect, test } from "bun:test";
import { parseCli } from "../src/cli.ts";
import { VERSION } from "../src/version.ts";

test("--version and --help", () => {
  expect(parseCli(["--version"])).toEqual({
    kind: "exit",
    code: 0,
    stream: "stdout",
    output: `${VERSION}\n`,
  });
  const help = parseCli(["-h"]);
  expect(help.kind === "exit" && help.output).toContain("UNISQL_DIR");
});

test("--debug and a target", () => {
  expect(parseCli(["--debug", "./app.db"])).toEqual({
    kind: "run",
    options: { debug: true, target: "./app.db" },
  });
  expect(parseCli([])).toEqual({
    kind: "run",
    options: { debug: false, target: undefined },
  });
});

test("bad arguments exit with 2", () => {
  expect(parseCli(["--nope"])).toMatchObject({
    kind: "exit",
    code: 2,
    stream: "stderr",
  });
  expect(parseCli(["a", "b"])).toMatchObject({ kind: "exit", code: 2 });
});

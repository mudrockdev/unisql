import { expect, test } from "bun:test";
import type { ResultView } from "../../src/app/state.svelte.ts";
import {
  autoWidths,
  cellDetail,
  cellText,
  compareCells,
  hexDump,
  MAX_AUTO_WIDTH,
  rowOrder,
} from "../../src/ui/grid.ts";

const view = (
  rows: ResultView["rows"],
  change: Partial<ResultView> = {},
): ResultView => ({
  id: "r",
  index: 1,
  sql: "",
  status: "done",
  columns: rows[0]!.map((_, i) => ({ name: `c${i}`, type: "text" })),
  rows,
  done: true,
  affectedRows: null,
  durationMs: 0,
  loading: false,
  error: null,
  sort: null,
  filter: "",
  ...change,
});

test("cell text is one line, with NULL and binary visible", () => {
  expect(cellText(null)).toBe("NULL");
  expect(cellText("a\nb\tc")).toBe("a↵b→c");
  expect(cellText(new Uint8Array([0xde, 0xad]))).toBe("0xdead");
  expect(cellText(new Uint8Array(1024))).toBe("0x0000000000000000… 1.0 KB");
  expect(cellText(12n)).toBe("12");
  expect(cellText(false)).toBe("false");
  expect(cellText("x".repeat(2000)).length).toBe(501);
});

test("columns fit their names and values, within limits", () => {
  expect(
    autoWidths(
      ["id", "description"],
      [
        [1, "short"],
        [2, "x".repeat(100)],
      ],
    ),
  ).toEqual([4, MAX_AUTO_WIDTH]);
});

test("sorting puts NULLs last and compares numbers by value", () => {
  const sorted = (cells: ResultView["rows"][number]) =>
    [...cells].sort(compareCells);
  expect(sorted([3, null, 10n, 2])).toEqual([2, 3, 10n, null]);
  expect(sorted(["10.5", "9", "-1", null])).toEqual(["-1", "9", "10.5", null]);
  expect(sorted(["b", "a10", "a9"])).toEqual(["a9", "a10", "b"]);
  expect(sorted([true, false])).toEqual([false, true]);
});

test("row order: filter, then a stable sort; tables are left in the server's order", () => {
  const rows = [
    ["b", 2],
    ["a", 1],
    ["c", null],
    ["a", 3],
  ];
  expect(rowOrder(view(rows))).toEqual([0, 1, 2, 3]);
  expect(
    rowOrder(view(rows, { sort: { column: 0, descending: false } })),
  ).toEqual([1, 3, 0, 2]);
  expect(
    rowOrder(view(rows, { sort: { column: 1, descending: true } })),
  ).toEqual([3, 0, 1, 2]);
  expect(rowOrder(view(rows, { filter: "A" }))).toEqual([1, 3]);
  expect(rowOrder(view(rows, { filter: "null" }))).toEqual([2]);
  expect(
    rowOrder(
      view(rows, {
        sort: { column: 0, descending: true },
        table: { name: "t" },
      }),
    ),
  ).toEqual([0, 1, 2, 3]);
});

test("cell detail pretty-prints JSON and dumps binary", () => {
  expect(cellDetail('{"a":[1,2]}')).toEqual({
    text: '{\n  "a": [\n    1,\n    2\n  ]\n}',
    format: "JSON",
  });
  expect(cellDetail("{not json").format).toBe("text, 9 characters");
  expect(cellDetail(null)).toEqual({ text: "NULL", format: "null" });
  const bytes = new Uint8Array([0x41, 0x42, 0x00, ...new Array(20).fill(0x7a)]);
  expect(hexDump(bytes).split("\n")).toEqual([
    "00000000  41 42 00 7a 7a 7a 7a 7a  7a 7a 7a 7a 7a 7a 7a 7a  |AB.zzzzzzzzzzzzz|",
    "00000010  7a 7a 7a 7a 7a 7a 7a                              |zzzzzzz|",
  ]);
  expect(hexDump(new Uint8Array(40), 16).split("\n").at(-1)).toBe(
    "… 24 B more",
  );
  expect(cellDetail(bytes).format).toBe("binary, 23 B");
});

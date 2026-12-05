/**
 * What the data grid shows: one-line cell text, column widths, and the order of the rows
 * after the quick filter and a sort done on the rows read so far.
 */
import { stringWidth } from "mudui";
import type { ResultView } from "../app/state.svelte.ts";
import type { Cell } from "../drivers/types.ts";
import { formatBytes } from "./format.ts";

export const MIN_WIDTH = 3;
export const MAX_AUTO_WIDTH = 40;
/** Text longer than this is cut before it is measured or shown in a cell. */
const CELL_TEXT_LIMIT = 500;

const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

/** A cell on one line: NULL and binary made visible, line breaks and tabs as symbols. */
export function cellText(cell: Cell): string {
  if (cell === null) return "NULL";
  if (cell instanceof Uint8Array) {
    if (cell.length <= 8) return `0x${hex(cell)}`;
    return `0x${hex(cell.subarray(0, 8))}… ${formatBytes(cell.length)}`;
  }
  if (typeof cell === "string") {
    const text =
      cell.length > CELL_TEXT_LIMIT
        ? `${cell.slice(0, CELL_TEXT_LIMIT)}…`
        : cell;
    return text.replace(/\r?\n/g, "↵").replace(/\t/g, "→");
  }
  return String(cell);
}

export const isNumeric = (cell: Cell) =>
  typeof cell === "number" || typeof cell === "bigint";

/** Each column as wide as its name or its widest value in the first rows, up to a limit. */
export function autoWidths(
  names: string[],
  rows: Cell[][],
  sample = 200,
): number[] {
  return names.map((name, i) => {
    let width = stringWidth(name) + 2; // room for the sort mark
    for (let r = 0; r < Math.min(rows.length, sample); r++) {
      width = Math.max(width, stringWidth(cellText(rows[r]![i] ?? null)));
      if (width >= MAX_AUTO_WIDTH) break;
    }
    return Math.max(MIN_WIDTH, Math.min(width, MAX_AUTO_WIDTH));
  });
}

const NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;

/** Order for sorting: NULLs last, numbers (and numeric text, like DECIMAL) by value, text naturally. */
export function compareCells(a: Cell, b: Cell): number {
  if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
  if (isNumeric(a) && isNumeric(b)) return a < b ? -1 : a > b ? 1 : 0;
  if (typeof a === "boolean" && typeof b === "boolean")
    return Number(a) - Number(b);
  if (a instanceof Uint8Array || b instanceof Uint8Array) {
    const x = a instanceof Uint8Array ? hex(a) : String(a);
    const y = b instanceof Uint8Array ? hex(b) : String(b);
    return x < y ? -1 : x > y ? 1 : 0;
  }
  const x = String(a);
  const y = String(b);
  if (NUMBER.test(x) && NUMBER.test(y)) {
    const d = Number(x) - Number(y);
    if (d !== 0) return d;
  }
  return x.localeCompare(y, "en", { numeric: true });
}

/**
 * Indexes into `view.rows` in the order to show them: rows matching the quick filter, sorted
 * unless the server already sorted them (a table opened from the explorer).
 */
export function rowOrder(view: ResultView): number[] {
  let order = view.rows.map((_, i) => i);
  const filter = view.filter.trim().toLowerCase();
  if (filter)
    order = order.filter((i) =>
      view.rows[i]!.some((cell) =>
        cellText(cell).toLowerCase().includes(filter),
      ),
    );
  const sort = view.sort;
  if (sort && !view.table) {
    const direction = sort.descending ? -1 : 1;
    order.sort((a, b) => {
      const x = view.rows[a]![sort.column] ?? null;
      const y = view.rows[b]![sort.column] ?? null;
      // NULLs stay last either way
      if (x === null || y === null)
        return x === y ? a - b : x === null ? 1 : -1;
      return direction * compareCells(x, y) || a - b;
    });
  }
  return order;
}

/** A cell for the detail view: JSON pretty-printed, binary as a hex dump, text as it is. */
export function cellDetail(cell: Cell): { text: string; format: string } {
  if (cell === null) return { text: "NULL", format: "null" };
  if (cell instanceof Uint8Array)
    return {
      text: hexDump(cell),
      format: `binary, ${formatBytes(cell.length)}`,
    };
  if (typeof cell === "string") {
    const trimmed = cell.trim();
    if (/^[[{]/.test(trimmed)) {
      try {
        return {
          text: JSON.stringify(JSON.parse(trimmed), null, 2),
          format: "JSON",
        };
      } catch {
        // not JSON after all
      }
    }
    return {
      text: cell,
      format: `text, ${cell.length.toLocaleString("en-US")} characters`,
    };
  }
  return { text: String(cell), format: typeof cell };
}

/** `00000000  de ad be ef …  |....|`, 16 bytes a line, up to `limit` bytes. */
export function hexDump(bytes: Uint8Array, limit = 64 * 1024): string {
  const lines: string[] = [];
  const shown = bytes.subarray(0, limit);
  for (let offset = 0; offset < shown.length; offset += 16) {
    const chunk = shown.subarray(offset, offset + 16);
    const hexes = Array.from(chunk, (b) => b.toString(16).padStart(2, "0"));
    const ascii = Array.from(chunk, (b) =>
      b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : ".",
    ).join("");
    lines.push(
      `${offset.toString(16).padStart(8, "0")}  ${hexes.slice(0, 8).join(" ").padEnd(23)}  ${hexes.slice(8).join(" ").padEnd(23)}  |${ascii}|`,
    );
  }
  if (bytes.length > limit)
    lines.push(`… ${formatBytes(bytes.length - limit)} more`);
  return lines.join("\n");
}

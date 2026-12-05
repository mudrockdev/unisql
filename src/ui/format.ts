import type { Cell } from "../drivers/types.ts";

/** How a cell is shown in the grid: one line, NULL and binary made visible. */
export function formatCell(cell: Cell): string {
  if (cell === null) return "NULL";
  if (cell instanceof Uint8Array) return `<binary ${formatBytes(cell.length)}>`;
  if (typeof cell === "string")
    return cell.replace(/\r?\n/g, "↵").replace(/\t/g, "→");
  return String(cell);
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

export function formatDuration(ms: number): string {
  if (ms < 1) return "<1 ms";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;
}

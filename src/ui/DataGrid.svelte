<!--
  The result grid. Only the rows and columns that fit are drawn, so a result of any size
  scrolls at the same speed; the next page is read as the cursor nears the end.

  Keys: arrows / hjkl move, PageUp / PageDown, Home / g and End / G for the first and last row,
  0 and $ for the first and last column. Enter shows the cell, v the whole row. s sorts by the
  column (ascending, descending, off), < and > narrow and widen it, = resets the widths.
  / filters the rows read so far.
-->
<script lang="ts">
  import {
    fit,
    getTheme,
    stringWidth,
    TextInput,
    truncate,
    useApp,
  } from "mudui";
  import type {
    KeyEvent,
    LayoutEvent,
    MouseEvent,
    TElement,
    WheelEvent,
  } from "mudui";
  import { tick } from "svelte";
  import type { ResultView } from "../app/state.svelte.ts";
  import type { Cell } from "../drivers/types.ts";
  import {
    autoWidths,
    cellText,
    isNumeric,
    MIN_WIDTH,
    rowOrder,
  } from "./grid.ts";

  let {
    view,
    onmore,
    onsort,
    onfilter,
    oncell,
    onrow,
    onfocusfilter,
  }: {
    view: ResultView;
    onmore: () => void;
    onsort: (column: number) => void;
    onfilter: (text: string) => void;
    oncell: (column: number, value: Cell) => void;
    onrow: (row: Cell[]) => void;
    /** The filter input took or left the focus (for insert mode). */
    onfocusfilter?: (focused: boolean) => void;
  } = $props();

  const theme = getTheme();
  const app = useApp();

  let focused = $state(false);
  let width = $state(80);
  let height = $state(10);
  /** Index into `order`. */
  let cursorRow = $state(0);
  let cursorCol = $state(0);
  let topOffset = $state(0);
  let leftOffset = $state(0);
  /** Widths the user set, by column. */
  let custom = $state<Record<number, number>>({});
  let filterOpen = $state(false);
  let gridBox = $state<TElement | null>(null);
  let filterBox = $state<TElement | null>(null);

  const order = $derived(rowOrder(view));
  const names = $derived(view.columns.map((c) => c.name));
  // columns widen (never narrow) as pages arrive; only the new rows are measured
  let measured = $state<number[]>([]);
  let measuredRows = 0;
  $effect.pre(() => {
    const rows = view.rows;
    if (measured.length !== names.length) {
      measured = autoWidths(names, []);
      measuredRows = 0;
    }
    if (rows.length <= measuredRows) return;
    const fresh = autoWidths(
      names,
      rows.slice(measuredRows, measuredRows + 2000),
      2000,
    );
    measuredRows = rows.length;
    if (fresh.some((w, i) => w > measured[i]!))
      measured = measured.map((w, i) => Math.max(w, fresh[i]!));
  });
  const widths = $derived(measured.map((w, i) => custom[i] ?? w));

  const filterShown = $derived(filterOpen || view.filter !== "");
  const bodyRows = $derived(Math.max(1, height - 2));
  const gutter = $derived(String(Math.max(order.length, 1)).length + 1);
  const room = $derived(Math.max(1, width - gutter));

  // keep the cursor inside the rows
  $effect.pre(() => {
    if (cursorRow > order.length - 1) cursorRow = Math.max(0, order.length - 1);
    if (cursorCol > view.columns.length - 1)
      cursorCol = Math.max(0, view.columns.length - 1);
  });

  const top = $derived.by(() => {
    let start = Math.min(topOffset, cursorRow);
    if (cursorRow >= start + bodyRows) start = cursorRow - bodyRows + 1;
    return Math.max(0, Math.min(start, Math.max(0, order.length - bodyRows)));
  });

  /** First visible column: moved so the cursor's column is fully in view. */
  const left = $derived.by(() => {
    let start = Math.min(leftOffset, cursorCol);
    const fits = (from: number) => {
      let used = 0;
      for (let c = from; c <= cursorCol; c++) used += widths[c]! + 1;
      return used <= room + 1;
    };
    while (start < cursorCol && !fits(start)) start++;
    return start;
  });

  $effect.pre(() => {
    topOffset = top;
    leftOffset = left;
  });

  /** Visible columns from `left`, the last one cut to what's left of the width. */
  const visibleColumns = $derived.by(() => {
    const out: { index: number; width: number }[] = [];
    let used = 0;
    for (let c = left; c < widths.length && used < room; c++) {
      const w = Math.min(widths[c]!, room - used);
      out.push({ index: c, width: w });
      used += w + 1;
    }
    return out;
  });

  function cellRun(cell: Cell, w: number): { text: string; color?: string } {
    const text = cellText(cell);
    const shown =
      stringWidth(text) > w
        ? truncate(text, w)
        : fit(text, w, isNumeric(cell) ? "right" : "left");
    if (cell === null) return { text: fit(shown, w), color: "gray" };
    if (cell instanceof Uint8Array)
      return { text: fit(shown, w), color: "magenta" };
    return { text: fit(shown, w) };
  }

  const header = $derived(
    visibleColumns.map(({ index, width: w }) => {
      const mark =
        view.sort?.column === index ? (view.sort.descending ? " ▼" : " ▲") : "";
      const name = names[index]!;
      const label =
        stringWidth(name + mark) > w
          ? truncate(name, Math.max(1, w - stringWidth(mark))) + mark
          : name + mark;
      const numeric = isNumeric(view.rows[0]?.[index] ?? null);
      return { index, text: fit(label, w, numeric ? "right" : "left") };
    }),
  );

  const body = $derived(
    order.slice(top, top + bodyRows).map((rowIndex, i) => {
      const position = top + i;
      const row = view.rows[rowIndex]!;
      return {
        position,
        number: fit(String(rowIndex + 1), gutter - 1, "right"),
        cells: visibleColumns.map(({ index, width: w }) => ({
          index,
          ...cellRun(row[index] ?? null, w),
        })),
      };
    }),
  );

  // read the next page when the cursor gets close to the end of what has been read
  $effect(() => {
    if (!view.done && !view.loading && cursorRow >= order.length - 20) onmore();
  });

  function move(rows: number, cols: number) {
    cursorRow = Math.max(0, Math.min(order.length - 1, cursorRow + rows));
    cursorCol = Math.max(
      0,
      Math.min(view.columns.length - 1, cursorCol + cols),
    );
  }

  function resize(delta: number) {
    const w = widths[cursorCol];
    if (w === undefined) return;
    custom = { ...custom, [cursorCol]: Math.max(MIN_WIDTH, w + delta) };
  }

  function currentRow(): Cell[] | undefined {
    const index = order[cursorRow];
    return index === undefined ? undefined : view.rows[index];
  }

  function onkeydown(event: KeyEvent) {
    const k = event.key;
    let handled = true;
    if (k === "ArrowUp" || event.is("k")) move(-1, 0);
    else if (k === "ArrowDown" || event.is("j")) move(1, 0);
    else if (k === "ArrowLeft" || event.is("h")) move(0, -1);
    else if (k === "ArrowRight" || event.is("l")) move(0, 1);
    else if (k === "PageUp") move(-bodyRows, 0);
    else if (k === "PageDown") move(bodyRows, 0);
    else if (k === "Home" || event.is("g")) cursorRow = 0;
    else if (k === "End" || event.is("G"))
      cursorRow = Math.max(0, order.length - 1);
    else if (event.is("0") || event.is("^")) cursorCol = 0;
    else if (event.is("$")) cursorCol = Math.max(0, view.columns.length - 1);
    else if (k === "Enter") {
      const row = currentRow();
      if (row) oncell(cursorCol, row[cursorCol] ?? null);
    } else if (event.is("v") || k === " ") {
      const row = currentRow();
      if (row) onrow(row);
    } else if (event.is("s")) onsort(cursorCol);
    else if (event.is("<") || event.is("-")) resize(-2);
    else if (event.is(">") || event.is("+")) resize(2);
    else if (event.is("=")) custom = {};
    else if (event.is("/")) openFilter();
    else handled = false;
    if (handled) {
      event.preventDefault();
      event.stopPropagation();
    }
  }

  function onclick(event: MouseEvent) {
    const y = event.localY - 2;
    if (y >= 0) cursorRow = Math.min(order.length - 1, top + y);
    let x = event.localX - gutter;
    for (const column of visibleColumns) {
      if (x < column.width + 1) {
        cursorCol = column.index;
        if (y === -2) onsort(column.index);
        break;
      }
      x -= column.width + 1;
    }
  }

  function onwheel(event: WheelEvent) {
    move(event.deltaY * 3, 0);
  }

  /** Focuses the first focusable element inside `box` (duck-typed: see App.svelte). */
  function focusWithin(box: TElement | null) {
    if (!box) return;
    for (const element of app.focusable()) {
      for (
        let node = element as Partial<TElement> | null;
        node;
        node = node.parent as Partial<TElement> | null
      ) {
        if (node === box) return app.focus(element);
      }
    }
  }

  async function openFilter() {
    filterOpen = true;
    await tick();
    // laid out on the next frame
    setTimeout(() => focusWithin(filterBox), 0);
  }

  function closeFilter(clear: boolean) {
    if (clear) onfilter("");
    filterOpen = false;
    focusWithin(gridBox);
  }
</script>

<box grow={1} gap={0}>
  <box
    bind:this={gridBox}
    grow={1}
    scrollY={0}
    focusable
    onfocus={() => (focused = true)}
    onblur={() => (focused = false)}
    onlayout={(e: LayoutEvent) => {
      width = e.width;
      height = e.height;
    }}
    {onkeydown}
    {onclick}
    {onwheel}
  >
    <txt wrap="none" bold
      ><txt color={theme.muted}>{" ".repeat(gutter)}</txt
      >{#each header as cell (cell.index)}<txt
          color={cell.index === cursorCol ? theme.accent : undefined}
          >{cell.text}</txt
        >{" "}{/each}</txt
    >
    <txt wrap="none" color={theme.border}
      >{"─".repeat(
        Math.max(
          0,
          Math.min(
            width,
            gutter + visibleColumns.reduce((n, c) => n + c.width + 1, 0),
          ),
        ),
      )}</txt
    >
    {#if order.length === 0}
      <txt color={theme.muted}
        >{view.filter ? "No rows match the filter" : "No rows"}</txt
      >
    {/if}
    {#each body as line (line.position)}
      {@const current = line.position === cursorRow}
      <txt wrap="none"
        ><txt color={current ? theme.accent : theme.muted}
          >{line.number}{" "}</txt
        >{#each line.cells as cell (cell.index)}<txt
            color={current && focused && cell.index === cursorCol
              ? undefined
              : cell.color}
            inverse={current && cell.index === cursorCol && focused}
            bold={current}>{cell.text}</txt
          >{" "}{/each}</txt
      >
    {/each}
  </box>
  {#if filterShown}
    <box
      row
      bind:this={filterBox}
      onfocusin={() => onfocusfilter?.(true)}
      onfocusout={() => onfocusfilter?.(false)}
    >
      <TextInput
        value={view.filter}
        prefix="/"
        placeholder="filter the rows read so far"
        onchange={(text) => {
          onfilter(text);
          cursorRow = 0;
        }}
        onsubmit={() => closeFilter(false)}
        oncancel={() => closeFilter(true)}
      />
    </box>
  {/if}
</box>

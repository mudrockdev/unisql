<!--
  The SQL editor: multi-line editing with syntax highlighting, a selection, undo, and the
  statement under the cursor marked in the gutter. Positions are offsets into the text, so the
  app state can split it into statements and run the one under the cursor.

  Keys: arrows / Home / End / PageUp / PageDown move (ctrl or alt + ←→ by word, ctrl+Home / End
  to the ends), shift extends the selection, alt+a selects everything, ctrl+z / ctrl+y undo and
  redo, Enter keeps the indentation, Tab indents, alt+Enter runs, Esc leaves. ctrl+a / ctrl+e /
  ctrl+k / ctrl+u / ctrl+w work as in a shell.
-->
<script lang="ts">
  import { getTheme, graphemes, stringWidth } from "mudui";
  import type {
    KeyEvent,
    LayoutEvent,
    MouseEvent,
    PasteEvent,
    WheelEvent,
  } from "mudui";
  import {
    splitStatements,
    statementAt,
    tokenize,
    type Dialect,
    type TokenKind,
  } from "../app/sql.ts";

  let {
    value = $bindable(""),
    cursor = $bindable(0),
    selection = $bindable(null),
    dialect = "postgres",
    height = 8,
    placeholder = "",
    onsubmit,
    oncancel,
  }: {
    value?: string;
    /** Offset of the cursor in `value`. */
    cursor?: number;
    selection?: { start: number; end: number } | null;
    dialect?: Dialect;
    height?: number;
    placeholder?: string;
    onsubmit?: () => void;
    oncancel?: () => void;
  } = $props();

  const theme = getTheme();
  const TAB = "  ";

  const COLORS: Partial<Record<TokenKind, string>> = {
    keyword: "blue",
    string: "green",
    number: "yellow",
    comment: "gray",
    quoted: "cyan",
    parameter: "magenta",
    directive: "magenta",
  };

  let focused = $state(false);
  let columns = $state(0);
  /** Where the selection started; null without a selection. */
  let anchor = $state<number | null>(null);
  /** Display column to come back to when moving through shorter lines. */
  let goal: number | null = null;
  let topOffset = $state(0);
  let leftOffset = $state(0);

  // --- undo
  interface Snapshot {
    value: string;
    cursor: number;
  }
  let undoStack: Snapshot[] = [];
  let redoStack: Snapshot[] = [];
  /** Typing in a row goes into one undo step. */
  let typing = false;

  const lines = $derived(value.split("\n"));
  const lineStarts = $derived.by(() => {
    const starts = [0];
    for (let i = 0; i < lines.length - 1; i++)
      starts.push(starts[i]! + lines[i]!.length + 1);
    return starts;
  });

  function rowOf(offset: number): number {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid]! <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  // keep the cursor inside the text when it changes from outside
  $effect.pre(() => {
    if (cursor > value.length || cursor < 0)
      cursor = Math.max(0, Math.min(cursor, value.length));
  });
  // a selection cleared from outside drops the anchor
  $effect.pre(() => {
    if (selection === null && anchor !== null && anchor !== cursor)
      anchor = null;
  });

  const row = $derived(rowOf(cursor));
  const lineText = $derived(lines[row] ?? "");
  const colOffset = $derived(cursor - lineStarts[row]!);
  const x = $derived(stringWidth(lineText.slice(0, colOffset)));

  const gutter = $derived(String(lines.length).length + 2);
  const textColumns = $derived(Math.max(1, columns - gutter));

  const top = $derived.by(() => {
    let start = Math.min(topOffset, row);
    if (row >= start + height) start = row - height + 1;
    return Math.max(0, start);
  });
  const left = $derived.by(() => {
    let start = Math.min(leftOffset, x);
    if (x >= start + textColumns) start = x - textColumns + 1;
    return Math.max(0, start);
  });
  $effect.pre(() => {
    topOffset = top;
    leftOffset = left;
  });

  const tokens = $derived(tokenize(value, dialect));
  const current = $derived(
    statementAt(splitStatements(value, dialect, tokens), cursor),
  );
  const currentRows = $derived(
    current
      ? { from: rowOf(current.start), to: rowOf(current.end) }
      : { from: -1, to: -1 },
  );

  const range = $derived(
    anchor !== null && anchor !== cursor
      ? { start: Math.min(anchor, cursor), end: Math.max(anchor, cursor) }
      : null,
  );

  interface Run {
    text: string;
    color?: string;
    bg?: string;
    inverse?: boolean;
  }

  /** The visible part of a line as runs of the same style. */
  function runsFor(r: number): Run[] {
    const text = lines[r] ?? "";
    const start = lineStarts[r]!;
    const runs: Run[] = [];
    // first token that ends after the line start
    let lo = 0;
    let hi = tokens.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tokens[mid]!.end <= start) lo = mid + 1;
      else hi = mid;
    }
    let t = lo;
    let offset = start;
    let col = 0;
    const end = left + textColumns;
    const push = (glyph: string, style: Omit<Run, "text">) => {
      const last = runs.at(-1);
      if (
        last &&
        last.color === style.color &&
        last.bg === style.bg &&
        last.inverse === style.inverse
      )
        last.text += glyph;
      else runs.push({ text: glyph, ...style });
    };
    const glyphs = graphemes(text);
    for (let i = 0; i <= glyphs.length; i++) {
      const atEnd = i === glyphs.length;
      const glyph = atEnd ? " " : glyphs[i]!;
      const width = stringWidth(glyph);
      if (col >= end) break;
      if (atEnd && !(focused && offset === cursor)) break;
      while (t < tokens.length && tokens[t]!.end <= offset) t++;
      const kind =
        tokens[t] && tokens[t]!.start <= offset ? tokens[t]!.kind : undefined;
      if (col >= left && col + width <= end) {
        const selected = range && offset >= range.start && offset < range.end;
        push(glyph, {
          color: kind ? COLORS[kind] : undefined,
          bg: selected ? "blue" : undefined,
          inverse: focused && offset === cursor ? true : undefined,
        });
      }
      col += width;
      offset += glyph.length;
    }
    return runs;
  }

  const view = $derived(
    lines.slice(top, top + height).map((_, i) => {
      const r = top + i;
      return {
        r,
        number: `${String(r + 1).padStart(gutter - 2)} `,
        marked: r >= currentRows.from && r <= currentRows.to,
        runs: runsFor(r),
      };
    }),
  );

  // --- editing

  function sync() {
    selection = range;
  }

  function moveTo(offset: number, extend: boolean) {
    if (extend) anchor ??= cursor;
    else anchor = null;
    cursor = Math.max(0, Math.min(offset, value.length));
    typing = false;
    sync();
  }

  function snapshot(coalesce: boolean) {
    if (coalesce && typing) return;
    undoStack.push({ value, cursor });
    if (undoStack.length > 500) undoStack.shift();
    redoStack = [];
    typing = coalesce;
  }

  /** Replaces [from, to) with `text` and puts the cursor after it. */
  function replace(from: number, to: number, text: string, coalesce = false) {
    snapshot(coalesce);
    value = value.slice(0, from) + text + value.slice(to);
    cursor = from + text.length;
    anchor = null;
    goal = null;
    sync();
  }

  function insert(text: string, coalesce = false) {
    const clean = text.replace(/\r\n?/g, "\n").replace(/\t/g, TAB);
    if (range) typing = false;
    replace(range?.start ?? cursor, range?.end ?? cursor, clean, coalesce);
  }

  function deleteRange(from: number, to: number) {
    if (from === to) return;
    replace(Math.min(from, to), Math.max(from, to), "");
  }

  function restore(from: Snapshot[], to: Snapshot[]) {
    const state = from.pop();
    if (!state) return;
    to.push({ value, cursor });
    value = state.value;
    cursor = state.cursor;
    anchor = null;
    typing = false;
    sync();
  }

  /** Grapheme boundaries of a line, as offsets into the text. */
  function boundaries(r: number): number[] {
    const start = lineStarts[r]!;
    const out = [start];
    for (const g of graphemes(lines[r] ?? "")) out.push(out.at(-1)! + g.length);
    return out;
  }

  function stepLeft(): number {
    if (colOffset === 0) return Math.max(0, cursor - 1);
    const b = boundaries(row);
    return b[b.findIndex((o) => o >= cursor) - 1] ?? lineStarts[row]!;
  }

  function stepRight(): number {
    if (cursor === lineStarts[row]! + lineText.length)
      return Math.min(value.length, cursor + 1);
    return boundaries(row).find((o) => o > cursor) ?? cursor;
  }

  const isWordChar = (c: string | undefined) =>
    !!c && /[\p{L}\p{N}_$]/u.test(c);

  function wordLeft(): number {
    let i = cursor;
    while (i > 0 && !isWordChar(value[i - 1])) i--;
    while (i > 0 && isWordChar(value[i - 1])) i--;
    return i;
  }

  function wordRight(): number {
    let i = cursor;
    while (i < value.length && !isWordChar(value[i])) i++;
    while (i < value.length && isWordChar(value[i])) i++;
    return i;
  }

  /** The offset in row `r` at display column `column`, or the line end. */
  function offsetAt(r: number, column: number): number {
    let offset = lineStarts[r]!;
    let col = 0;
    for (const g of graphemes(lines[r] ?? "")) {
      const width = stringWidth(g);
      if (col + width > column) return offset;
      col += width;
      offset += g.length;
    }
    return offset;
  }

  function vertical(delta: number, extend: boolean) {
    const column = goal ?? x;
    const target = Math.max(0, Math.min(lines.length - 1, row + delta));
    const offset =
      target === row && delta !== 0
        ? delta < 0
          ? lineStarts[row]!
          : lineStarts[row]! + lineText.length
        : offsetAt(target, column);
    moveTo(offset, extend);
    goal = column;
  }

  function newline() {
    const indent = /^[ \t]*/.exec(lineText)![0].slice(0, colOffset);
    insert(`\n${indent}`);
  }

  function onkeydown(event: KeyEvent) {
    const k = event.key;
    const shift = event.shift;
    const lineStart = lineStarts[row]!;
    const lineEnd = lineStart + lineText.length;
    let handled = true;
    let keepGoal = false;

    if ((k === "Enter" && event.alt) || event.is("ctrl+s")) onsubmit?.();
    else if (k === "Escape") {
      if (range) moveTo(cursor, false);
      else oncancel?.();
    } else if (k === "Enter" && !event.ctrl) newline();
    else if (k === "Tab" && !shift && !event.ctrl) insert(TAB);
    else if (k === "ArrowUp") {
      vertical(-1, shift);
      keepGoal = true;
    } else if (k === "ArrowDown") {
      vertical(1, shift);
      keepGoal = true;
    } else if (k === "PageUp") {
      vertical(-height, shift);
      keepGoal = true;
    } else if (k === "PageDown") {
      vertical(height, shift);
      keepGoal = true;
    } else if (k === "ArrowLeft" && (event.ctrl || event.alt))
      moveTo(wordLeft(), shift);
    else if (k === "ArrowRight" && (event.ctrl || event.alt))
      moveTo(wordRight(), shift);
    else if (k === "ArrowLeft") {
      if (range && !shift) moveTo(range.start, false);
      else moveTo(stepLeft(), shift);
    } else if (k === "ArrowRight") {
      if (range && !shift) moveTo(range.end, false);
      else moveTo(stepRight(), shift);
    } else if (k === "Home" && event.ctrl) moveTo(0, shift);
    else if (k === "End" && event.ctrl) moveTo(value.length, shift);
    else if (k === "Home" || event.is("ctrl+a")) {
      // first press: after the indentation; second: the very start
      const indent = lineStart + /^[ \t]*/.exec(lineText)![0].length;
      moveTo(cursor === indent ? lineStart : indent, shift);
    } else if (k === "End" || event.is("ctrl+e")) moveTo(lineEnd, shift);
    else if (event.is("alt+a")) {
      anchor = 0;
      cursor = value.length;
      sync();
    } else if (event.is("ctrl+z")) restore(undoStack, redoStack);
    else if (event.is("ctrl+y")) restore(redoStack, undoStack);
    else if (k === "Backspace" && range) deleteRange(range.start, range.end);
    else if (k === "Backspace" && (event.ctrl || event.alt))
      deleteRange(wordLeft(), cursor);
    else if (k === "Backspace") deleteRange(stepLeft(), cursor);
    else if ((k === "Delete" || event.is("ctrl+d")) && range)
      deleteRange(range.start, range.end);
    else if (k === "Delete" || event.is("ctrl+d"))
      deleteRange(cursor, stepRight());
    else if (event.is("ctrl+w")) deleteRange(wordLeft(), cursor);
    else if (event.is("ctrl+u")) deleteRange(lineStart, cursor);
    else if (event.is("ctrl+k"))
      deleteRange(cursor, cursor === lineEnd ? stepRight() : lineEnd);
    else if (event.printable) insert(k, k !== " ");
    else handled = false;

    if (!keepGoal && handled) goal = null;
    if (handled) {
      event.preventDefault();
      event.stopPropagation();
    }
  }

  function onpaste(event: PasteEvent) {
    event.preventDefault();
    insert(event.text);
  }

  function onwheel(event: WheelEvent) {
    vertical(event.deltaY, false);
  }

  function onclick(event: MouseEvent) {
    const r = Math.min(lines.length - 1, top + event.localY);
    const column = Math.max(0, left + event.localX - gutter);
    moveTo(offsetAt(r, column), event.shift);
  }
</script>

<box
  {height}
  focusable
  onfocus={() => (focused = true)}
  onblur={() => (focused = false)}
  onlayout={(e: LayoutEvent) => (columns = e.width)}
  {onkeydown}
  {onpaste}
  {onwheel}
  {onclick}
>
  {#if value === "" && placeholder}
    <txt wrap="none" color={theme.muted}
      >{"1".padStart(gutter - 2)}{" "}{#if focused}<txt inverse
          >{placeholder[0]}</txt
        >{placeholder.slice(1)}{:else}{placeholder}{/if}</txt
    >
  {:else}
    {#each view as line (line.r)}
      <txt wrap="none"
        ><txt color={line.marked ? theme.accent : theme.muted}
          >{line.marked ? "▎" : " "}{line.number}</txt
        >{#each line.runs as run, i (i)}<txt
            color={run.color}
            bg={run.bg}
            inverse={run.inverse}>{run.text}</txt
          >{/each}</txt
      >
    {/each}
  {/if}
</box>

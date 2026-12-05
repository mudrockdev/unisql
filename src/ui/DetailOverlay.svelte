<!-- The full value of a cell, or every column of a row. -->
<script lang="ts">
  import {
    fit,
    getTheme,
    Modal,
    ScrollView,
    stringWidth,
    useTerminalSize,
  } from "mudui";
  import type { ResultColumn, Cell } from "../drivers/types.ts";
  import { cellDetail, cellText } from "./grid.ts";

  let {
    detail,
    onclose,
  }: {
    detail:
      | { kind: "cell"; column: ResultColumn; value: Cell }
      | { kind: "row"; columns: ResultColumn[]; row: Cell[] };
    onclose: () => void;
  } = $props();

  const theme = getTheme();
  const size = useTerminalSize();
  const width = $derived(Math.max(40, Math.min(110, size.columns - 6)));
  const height = $derived(Math.max(5, size.rows - 10));

  const cell = $derived(
    detail.kind === "cell" ? cellDetail(detail.value) : null,
  );

  const rowLines = $derived.by(() => {
    if (detail.kind !== "row") return [];
    const nameWidth = Math.min(
      30,
      Math.max(...detail.columns.map((c) => stringWidth(c.name))),
    );
    return detail.columns.map((column, i) => {
      const value = detail.row[i] ?? null;
      return {
        name: fit(column.name, nameWidth),
        value: cellText(value),
        null: value === null,
      };
    });
  });
</script>

<Modal
  title={detail.kind === "cell"
    ? `${detail.column.name} · ${detail.column.type} · ${cell?.format}`
    : "Row"}
  {width}
  {onclose}
>
  <ScrollView {height}>
    {#if cell}
      {#each cell.text.split("\n") as line, i (i)}
        <txt
          wrap="wrap"
          color={detail.kind === "cell" && detail.value === null
            ? theme.muted
            : undefined}>{line || " "}</txt
        >
      {/each}
    {:else}
      {#each rowLines as line, i (i)}
        <box row gap={2}>
          <txt wrap="none" color={theme.muted}>{line.name}</txt>
          <txt
            wrap="truncate"
            grow={1}
            color={line.null ? theme.muted : undefined}>{line.value}</txt
          >
        </box>
      {/each}
    {/if}
  </ScrollView>
  <txt dim>↑↓ scroll · Esc close</txt>
</Modal>

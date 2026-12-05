<script lang="ts">
  import { Table } from "mudui";
  import type { LayoutEvent, TableColumn } from "mudui";
  import type { ResultView } from "../app/state.svelte.ts";
  import { formatCell } from "./format.ts";

  let { view, onmore }: { view: ResultView; onmore: () => void } = $props();

  let selected = $state(0);
  let height = $state(10);

  type Row = Record<string, string>;

  const columns = $derived(
    view.columns.map((column, i): TableColumn<Row> => ({
      key: `c${i}`,
      title: column.name,
      maxWidth: 40,
      color: (row: Row) => (row[`n${i}`] ? "gray" : undefined),
    })),
  );

  const rows = $derived(
    view.rows.map((cells) => {
      const row: Row = {};
      cells.forEach((cell, i) => {
        row[`c${i}`] = formatCell(cell);
        if (cell === null) row[`n${i}`] = "1";
      });
      return row;
    }),
  );

  // read the next page when the cursor gets close to the end
  function onchange(index: number) {
    if (!view.done && !view.loading && index >= view.rows.length - 20) onmore();
  }
</script>

<!-- scrollY makes this a viewport: its height comes from the free space, not from the table.
     The table needs two lines more than its rows: header and separator. -->
<box
  grow={1}
  scrollY={0}
  onlayout={(e: LayoutEvent) => (height = Math.max(1, e.height - 2))}
>
  <Table
    {columns}
    {rows}
    bind:selected
    {height}
    {onchange}
    emptyText="No rows"
  />
</box>

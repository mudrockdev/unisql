<script lang="ts">
  import { getTheme, Spinner, truncate } from "mudui";
  import type { AppState, QueryTab, ResultView } from "../app/state.svelte.ts";
  import { driverInfo } from "../drivers/index.ts";
  import DataGrid from "./DataGrid.svelte";
  import { formatDuration, plural } from "./format.ts";
  import SqlEditor from "./SqlEditor.svelte";

  let { appState, tab }: { appState: AppState; tab: QueryTab } = $props();

  const theme = getTheme();
  const dialect = $derived(
    driverInfo(appState.connection(tab.connectionId)?.driver ?? "")?.dialect ??
      "postgres",
  );
  const results = $derived(appState.resultsOf(tab.id));
  const view = $derived(appState.activeResult(tab.id));

  function summary(result: ResultView): string {
    const time = formatDuration(result.durationMs);
    if (result.columns.length === 0) {
      return result.affectedRows === null
        ? `Done · ${time}`
        : `${plural(result.affectedRows, "row")} affected · ${time}`;
    }
    const count = plural(result.rows.length, "row");
    const sorted =
      result.sort && !result.table && !result.done
        ? " · sorted rows read so far"
        : "";
    if (result.loading) return `${count} · loading more…${sorted}`;
    return result.done
      ? `${count} · ${time}${sorted}`
      : `${count} so far · m or scroll down for more · ${time}${sorted}`;
  }

  function label(result: ResultView): string {
    const outcome =
      result.status === "running"
        ? "…"
        : result.status === "error"
          ? "error"
          : result.status === "cancelled"
            ? "cancelled"
            : result.columns.length > 0
              ? `${result.rows.length}${result.done ? "" : "+"} rows`
              : result.affectedRows !== null
                ? `${result.affectedRows} affected`
                : "done";
    const sql = result.sql.replace(/\s+/g, " ");
    return ` ${result.index}: ${truncate(sql, 16)} · ${outcome} `;
  }

  /** At most five results in the strip, around the one shown. */
  const strip = $derived.by(() => {
    const active = Math.max(
      0,
      results.findIndex((r) => r.id === tab.activeResultId),
    );
    const start = Math.max(0, Math.min(active - 2, results.length - 5));
    return {
      before: start,
      items: results.slice(start, start + 5),
      after: Math.max(0, results.length - start - 5),
    };
  });

  const runningIndex = $derived(
    results.find((r) => r.status === "running")?.index,
  );
</script>

<box grow={1} gap={0}>
  <box
    region="editor"
    onfocusin={() => (appState.mode = "insert")}
    onfocusout={() => (appState.mode = "normal")}
    border="single"
    borderColor="gray"
    title="SQL · F5 statement · shift+F5 all · Esc leave"
  >
    <SqlEditor
      bind:value={tab.sql}
      bind:cursor={tab.cursor}
      bind:selection={tab.selection}
      {dialect}
      height={8}
      placeholder="SELECT …"
      onsubmit={() => appState.runQuery(tab.id, "current")}
      oncancel={() => appState.focusOn(view ? "results" : "sidebar")}
    />
  </box>

  <box row gap={1} paddingX={1}>
    {#if tab.running}
      <Spinner /><txt dim
        >running{runningIndex && results.length > 1
          ? ` statement ${runningIndex}`
          : ""}…{appState.canCancel(tab.id) ? " ctrl+g cancels" : ""}</txt
      >
    {:else if tab.error}
      <txt color="red" wrap="wrap">
        {tab.error.code ? `${tab.error.code}: ` : ""}{tab.error.message}
      </txt>
    {:else if view?.status === "cancelled"}
      <txt color="yellow">Cancelled</txt>
    {:else if view}
      <txt dim>{summary(view)}</txt>
    {:else}
      <txt dim>F5 runs the statement under the cursor.</txt>
    {/if}
  </box>

  {#if results.length > 1}
    <box row gap={1} paddingX={1}>
      {#if strip.before}<txt dim wrap="none">‹{strip.before}</txt>{/if}
      {#each strip.items as result (result.id)}
        <txt
          wrap="none"
          inverse={result.id === tab.activeResultId}
          color={result.status === "error" ? "red" : undefined}
          onclick={() => (tab.activeResultId = result.id)}>{label(result)}</txt
        >
      {/each}
      {#if strip.after}<txt dim wrap="none">{strip.after}›</txt>{/if}
      <txt dim wrap="none">{"{ }"} switch</txt>
    </box>
  {/if}

  {#if view && view.columns.length > 0}
    <box grow={1} region="results">
      {#key view.id}
        <DataGrid
          {view}
          onmore={() => appState.loadMore(tab.id)}
          onsort={(column) => appState.sortResult(view.id, column)}
          onfilter={(text) => appState.setResultFilter(view.id, text)}
          oncell={(column, value) =>
            appState.showCell(view.columns[column]!, value)}
          onrow={(row) => appState.showRow(view.columns, row)}
          onfocusfilter={(focused) =>
            (appState.mode = focused ? "insert" : "normal")}
        />
      {/key}
    </box>
  {:else if view && view.status !== "running"}
    <box grow={1} region="results" focusable paddingX={1}>
      {#if view.status === "error" && view.error}
        <txt color={theme.muted} wrap="wrap">{view.sql}</txt>
      {:else if results.length > 1}
        <txt dim>{summary(view)}</txt>
      {/if}
    </box>
  {/if}
</box>

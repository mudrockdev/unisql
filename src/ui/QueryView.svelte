<script lang="ts">
  import { Spinner, TextArea } from "mudui";
  import type { QueryTab, AppState } from "../app/state.svelte.ts";
  import { formatDuration, plural } from "./format.ts";
  import ResultGrid from "./ResultGrid.svelte";

  let { appState, tab }: { appState: AppState; tab: QueryTab } = $props();

  const view = $derived(appState.results.get(tab.id));

  const summary = $derived.by(() => {
    if (!view) return "";
    const time = formatDuration(view.durationMs);
    if (view.columns.length === 0) {
      return view.affectedRows === null
        ? `Done · ${time}`
        : `${plural(view.affectedRows, "row")} affected · ${time}`;
    }
    const count = plural(view.rows.length, "row");
    if (view.loading) return `${count} · loading more…`;
    return view.done
      ? `${count} · ${time}`
      : `${count} so far · m or scroll down for more · ${time}`;
  });
</script>

<box grow={1} gap={0}>
  <box
    region="editor"
    onfocusin={() => (appState.mode = "insert")}
    onfocusout={() => (appState.mode = "normal")}
    border="single"
    borderColor="gray"
    title="SQL · F5 / ctrl+r run · Esc leave"
  >
    <TextArea
      bind:value={tab.sql}
      height={6}
      lineNumbers
      insertTabs
      placeholder="SELECT …"
      onsubmit={() => appState.runQuery(tab.id)}
      oncancel={() => appState.focusOn(view ? "results" : "sidebar")}
    />
  </box>

  <box row gap={1} paddingX={1}>
    {#if tab.running}
      <Spinner /><txt dim>running…</txt>
    {:else if tab.error}
      <txt color="red" wrap="wrap">
        {tab.error.code ? `${tab.error.code}: ` : ""}{tab.error.message}
      </txt>
    {:else if view}
      <txt dim>{summary}</txt>
    {:else}
      <txt dim>Run the query to see results.</txt>
    {/if}
  </box>

  {#if view && view.columns.length > 0}
    <box grow={1} scrollY={0} region="results">
      <ResultGrid {view} onmore={() => appState.loadMore(tab.id)} />
    </box>
  {/if}
</box>

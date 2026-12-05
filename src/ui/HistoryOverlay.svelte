<!--
  Query history: type to search (full-text, every word as a prefix), ↑↓ to pick, Enter puts the
  statement into the editor. alt+a switches between this connection and all of them.
-->
<script lang="ts">
  import {
    fit,
    getTheme,
    Modal,
    TextInput,
    truncate,
    useTerminalSize,
  } from "mudui";
  import type { KeyEvent } from "mudui";
  import type { AppState } from "../app/state.svelte.ts";
  import { formatDuration } from "./format.ts";

  let { appState, onclose }: { appState: AppState; onclose: () => void } =
    $props();

  const theme = getTheme();
  const size = useTerminalSize();
  const width = $derived(Math.max(50, Math.min(120, size.columns - 6)));
  const listHeight = $derived(Math.max(3, size.rows - 18));

  let search = $state("");
  let everywhere = $state(false);
  let selected = $state(0);
  let top = $state(0);

  const entries = $derived(appState.searchHistory(search, everywhere));
  const current = $derived(entries[selected]);

  $effect.pre(() => {
    if (selected > entries.length - 1)
      selected = Math.max(0, entries.length - 1);
    if (selected < top) top = selected;
    if (selected >= top + listHeight) top = selected - listHeight + 1;
  });

  function when(ms: number): string {
    const date = new Date(ms);
    const today = new Date();
    const time = date.toTimeString().slice(0, 5);
    return date.toDateString() === today.toDateString()
      ? time
      : `${date.toISOString().slice(0, 10)} ${time}`;
  }

  function outcome(entry: (typeof entries)[number]): string {
    if (entry.errorCode) return `✗ ${entry.errorCode}`;
    const time =
      entry.durationMs === null ? "" : formatDuration(entry.durationMs);
    return entry.rowCount === null ? time : `${entry.rowCount} · ${time}`;
  }

  function connectionName(id: string): string {
    return appState.connection(id)?.name ?? "(deleted)";
  }

  function onkeydown(event: KeyEvent) {
    const k = event.key;
    if (k === "ArrowUp") selected = Math.max(0, selected - 1);
    else if (k === "ArrowDown")
      selected = Math.min(entries.length - 1, selected + 1);
    else if (k === "PageUp") selected = Math.max(0, selected - listHeight);
    else if (k === "PageDown")
      selected = Math.min(entries.length - 1, selected + listHeight);
    else if (event.is("alt+a")) everywhere = !everywhere;
    else return;
    event.preventDefault();
    event.stopPropagation();
  }

  function use() {
    if (current) appState.useHistoryEntry($state.snapshot(current));
  }
</script>

<Modal
  title={everywhere ? "History · all connections" : "History"}
  {width}
  {onclose}
>
  <box {onkeydown} gap={0}>
    <TextInput
      bind:value={search}
      prefix="Search: "
      placeholder="words from the query"
      autofocus
      onsubmit={use}
      oncancel={onclose}
    />
    <txt> </txt>
    {#if entries.length === 0}
      <txt dim>{search ? "Nothing matches." : "No queries run yet."}</txt>
    {/if}
    {#each entries.slice(top, top + listHeight) as entry, i (entry.id)}
      {@const active = top + i === selected}
      <box row gap={1} onclick={() => (selected = top + i)}>
        <txt wrap="none" color={theme.muted}
          >{fit(when(entry.startedAt), 16)}</txt
        >
        {#if everywhere}
          <txt wrap="none" color="cyan"
            >{fit(truncate(connectionName(entry.connectionId), 14), 14)}</txt
          >
        {/if}
        <txt grow={1} wrap="truncate" inverse={active} bold={active}
          >{entry.text.replace(/\s+/g, " ")}</txt
        >
        <txt wrap="none" color={entry.errorCode ? "red" : theme.muted}
          >{outcome(entry)}</txt
        >
      </box>
    {/each}
    {#if current}
      <txt> </txt>
      <box border="single" borderColor="gray" maxHeight={8}>
        {#each current.text.split("\n").slice(0, 6) as line, i (i)}
          <txt wrap="truncate">{line || " "}</txt>
        {/each}
      </box>
    {/if}
  </box>
  <txt dim
    >↑↓ pick · Enter use · alt+a {everywhere
      ? "this connection"
      : "all connections"} · Esc close</txt
  >
</Modal>

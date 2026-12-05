<script lang="ts">
  import { KeyHints } from "mudui";
  import type { AppState } from "../app/state.svelte.ts";

  let { appState }: { appState: AppState } = $props();

  const connection = $derived(
    appState.activeTab
      ? appState.connection(appState.activeTab.connectionId)
      : appState.selectedConnection,
  );
  const connected = $derived(
    connection ? appState.sessions.has(connection.id) : false,
  );
</script>

<box row gap={1} paddingX={1}>
  <txt bold inverse color={appState.mode === "insert" ? "green" : "blue"}>
    {appState.mode === "insert" ? " INSERT " : " NORMAL "}
  </txt>
  {#if connection}
    <txt
      color={connection.production ? "red" : undefined}
      bold={connection.production}
    >
      {connection.name}{connection.production
        ? " [production]"
        : ""}{connection.readOnly ? " [read-only]" : ""}
    </txt>
    <txt dim>{connected ? "connected" : "not connected"}</txt>
  {/if}
  {#if appState.vaultLocked}
    <txt color="yellow">credentials locked</txt>
  {/if}
  <box grow={1}></box>
  <KeyHints hints={{ "ctrl+p": "commands", "?": "keys", q: "quit" }} />
</box>

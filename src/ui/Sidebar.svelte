<script lang="ts">
  import { Tree } from "mudui";
  import type { TreeNode } from "mudui";
  import type { AppState } from "../app/state.svelte.ts";
  import { driverInfo } from "../drivers/index.ts";
  import type { TableInfo } from "../drivers/types.ts";

  type Item =
    | { type: "connection"; id: string }
    | { type: "table"; connectionId: string; table: TableInfo };

  let { appState }: { appState: AppState } = $props();

  let selected = $state<string | undefined>(
    appState.selectedConnectionId
      ? `conn:${appState.selectedConnectionId}`
      : undefined,
  );
  let expanded = $state<string[]>([]);

  function connectionNode(id: string): TreeNode<Item> {
    const connection = appState.connection(id)!;
    const connected = appState.sessions.has(id);
    const tables = appState.explorer.get(id);
    const status = appState.connecting.has(id)
      ? "connecting…"
      : connected
        ? "●"
        : "";
    const tags = [
      driverInfo(connection.driver)?.name ?? connection.driver,
      status,
    ].filter(Boolean);
    return {
      id: `conn:${id}`,
      label: connection.name,
      hint: tags.join(" "),
      value: { type: "connection", id },
      children: connected
        ? (tables ?? []).map((table) => ({
            id: `table:${id}:${table.schema ?? ""}.${table.name}`,
            label:
              table.schema && table.schema !== "main"
                ? `${table.schema}.${table.name}`
                : table.name,
            hint: table.kind === "view" ? "view" : undefined,
            value: { type: "table", connectionId: id, table } as Item,
          }))
        : undefined,
    };
  }

  const nodes = $derived(appState.connections.map((c) => connectionNode(c.id)));

  // a connection opens when it connects (once, so the user can collapse it again)
  const autoExpanded = new Set<string>();
  $effect(() => {
    const opened: string[] = [];
    for (const id of appState.sessions.keys()) {
      if (!autoExpanded.has(id) && appState.explorer.has(id)) {
        autoExpanded.add(id);
        opened.push(`conn:${id}`);
      }
    }
    for (const id of autoExpanded)
      if (!appState.sessions.has(id)) autoExpanded.delete(id);
    if (opened.length)
      expanded = [...expanded.filter((id) => !opened.includes(id)), ...opened];
  });

  // keep the selected connection in the app state, for commands like edit and delete
  $effect(() => {
    const match = /^(?:conn|table):([^:]+)/.exec(selected ?? "");
    if (match) appState.selectedConnectionId = match[1]!;
  });

  // follow selection changes made elsewhere (new connection saved, deleted, …)
  $effect(() => {
    const id = appState.selectedConnectionId;
    if (id && !selected?.includes(`:${id}`)) selected = `conn:${id}`;
  });

  async function onselect(node: TreeNode<Item>) {
    const item = node.value;
    if (!item) return;
    if (item.type === "connection" && !appState.sessions.has(item.id)) {
      await appState.connect(item.id);
    } else if (item.type === "table") {
      await appState.openTable(item.connectionId, item.table);
      appState.focusOn("results");
    }
  }
</script>

{#if appState.connections.length === 0}
  <box padding="0 1" gap={1}>
    <txt dim>No connections yet.</txt>
    <txt dim>n new · i import URL</txt>
    <box focusable></box>
  </box>
{:else}
  <Tree {nodes} bind:selected bind:expanded grow={1} {onselect} />
{/if}

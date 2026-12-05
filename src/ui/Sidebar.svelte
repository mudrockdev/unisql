<script lang="ts">
  import { TextInput, Tree } from "mudui";
  import type { TreeNode } from "mudui";
  import { untrack } from "svelte";
  import { nodeId, parseNodeId } from "../app/explorer.svelte.ts";
  import type { AppState } from "../app/state.svelte.ts";
  import { explorerTree, type ExplorerItem } from "./explorerTree.ts";

  let { appState }: { appState: AppState } = $props();

  const tree = $derived(explorerTree(appState));

  // while filtering, the branches that hold matches are open as well
  const expanded = $derived(
    tree.forced.length
      ? [...new Set([...appState.explorerExpanded, ...tree.forced])]
      : appState.explorerExpanded,
  );

  // load what the open nodes show
  $effect(() => {
    const ids = expanded;
    untrack(() => appState.loadExplorerNodes(ids));
  });

  // keep the selected connection in the app state, for commands like edit and delete
  $effect(() => {
    const id = parseNodeId(appState.explorerSelected ?? "")?.connectionId;
    if (id) appState.selectedConnectionId = id;
  });

  // follow selection changes made elsewhere (new connection saved, deleted, …)
  $effect(() => {
    const id = appState.selectedConnectionId;
    if (id && parseNodeId(appState.explorerSelected ?? "")?.connectionId !== id)
      appState.explorerSelected = nodeId("conn", id);
  });

  function ontoggle(node: TreeNode<ExplorerItem>, open: boolean) {
    appState.setExpanded(node.id, open);
  }

  async function onselect(node: TreeNode<ExplorerItem>) {
    const item = node.value;
    if (!item) return;
    if (item.type === "connection" && !appState.sessions.has(item.id)) {
      await appState.connect(item.id);
    } else if (item.type === "table") {
      // Enter opens the table's rows; it shows the structure too, and never folds it away
      appState.setExpanded(node.id, true);
      await appState.openTable(item.connectionId, item.table);
      appState.focusOn("results");
    }
  }

  function leaveFilter(clear: boolean) {
    if (clear) appState.setExplorerFilter("");
    appState.explorerFilterOpen = false;
    appState.focusOn("sidebar");
  }
</script>

{#if appState.connections.length === 0}
  <box padding="0 1" gap={1}>
    <txt dim>No connections yet.</txt>
    <txt dim>n new · i import URL</txt>
    <box focusable></box>
  </box>
{:else}
  <Tree
    nodes={tree.nodes}
    bind:selected={appState.explorerSelected}
    {expanded}
    grow={1}
    {onselect}
    {ontoggle}
  />
  {#if appState.explorerFilterOpen || appState.explorerFilter}
    <box
      region="filter"
      row
      onfocusin={() => (appState.mode = "insert")}
      onfocusout={() => (appState.mode = "normal")}
    >
      <TextInput
        value={appState.explorerFilter}
        prefix="/"
        placeholder="filter by name"
        onchange={(text) => appState.setExplorerFilter(text)}
        onsubmit={() => leaveFilter(false)}
        oncancel={() => leaveFilter(true)}
      />
    </box>
  {/if}
{/if}

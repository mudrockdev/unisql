<script lang="ts">
  import {
    CommandPalette,
    DialogHost,
    Tabs,
    Toaster,
    useApp,
    useDialog,
    useInput,
    useToast,
  } from "mudui";
  import type { TElement } from "mudui";
  import { onMount, untrack } from "svelte";
  import { createCommands, type AppCommand } from "../app/commands.ts";
  import type { Core } from "../app/core.ts";
  import { Keymap } from "../app/keybindings.ts";
  import { AppState, type Focus, type UiPort } from "../app/state.svelte.ts";
  import { log } from "../core/log.ts";
  import ConnectionForm from "./ConnectionForm.svelte";
  import DetailOverlay from "./DetailOverlay.svelte";
  import HelpOverlay from "./HelpOverlay.svelte";
  import HistoryOverlay from "./HistoryOverlay.svelte";
  import QueryView from "./QueryView.svelte";
  import Sidebar from "./Sidebar.svelte";
  import StatusBar from "./StatusBar.svelte";
  import StructureView from "./StructureView.svelte";

  let {
    core,
    target,
    onready,
  }: {
    core: Core;
    /** URL or file from the command line */
    target?: string;
    /** Hands the state to main.ts, which disconnects everything on exit */
    onready?: (state: AppState) => void;
  } = $props();

  const app = useApp();
  const dialog = useDialog();
  const toast = useToast();

  const ui: UiPort = {
    prompt: (message, options) => dialog.prompt(message, options),
    confirm: (message, options) => dialog.confirm(message, options),
    info: (message) => toast(message),
    success: (message) => toast.success(message),
    error: (message, title) => toast.error(message, { title, duration: 8000 }),
  };

  const appState = new AppState(core, ui);
  const commands = createCommands(appState);
  const keymap = new Keymap(commands);
  onready?.(appState);

  async function execute(command: AppCommand) {
    try {
      await command.run();
    } catch (error) {
      log.error({ event: "command.failed", command: command.id, err: error });
      ui.error((error as Error).message, `${command.label} failed`);
    }
  }

  useInput((event) => {
    appState.touch();
    if (appState.overlay) return;
    const command = keymap.match(event);
    if (!command) return;
    event.preventDefault();
    event.stopPropagation();
    execute(command);
  });

  // not tied to the overlay: the palette closes itself before it runs the chosen command
  const paletteCommands = $derived(
    commands
      .filter((c) => c.enabled?.() !== false && c.id !== "palette.open")
      .map((c) => ({
        label: c.label,
        group: c.group,
        shortcut: keymap.keysFor(c.id)[0],
        // after the palette has gone, so a command can open its own overlay
        run: () => setTimeout(() => execute(c), 0),
      })),
  );

  function closeOverlay() {
    appState.overlay = null;
  }

  // --- focus regions: elements marked with `region="…"`
  function focusRegion(name: Focus): boolean {
    for (const element of app.focusable()) {
      // duck-typed: the renderer's node classes can be a different module instance than mudui's exports
      for (
        let node = element as Partial<TElement> | null;
        node;
        node = node.parent as Partial<TElement> | null
      ) {
        if (
          typeof node.getAttribute === "function" &&
          node.getAttribute("region") === name
        ) {
          app.focus(element);
          return true;
        }
      }
    }
    return false;
  }

  $effect(() => {
    const { target } = appState.focus;
    let tries = 0;
    // the region may only appear after the next frame is laid out
    const attempt = () => {
      if (!focusRegion(target) && ++tries < 10) timer = setTimeout(attempt, 16);
    };
    let timer = setTimeout(attempt, 0);
    return () => clearTimeout(timer);
  });

  // the sidebar swaps its placeholder for the tree when the first connection appears
  $effect(() => {
    const empty = appState.connections.length === 0;
    untrack(() => {
      if (!empty && appState.focus.target === "sidebar")
        appState.focusOn("sidebar");
    });
  });

  $effect(() => {
    if (appState.exitRequested) app.exit();
  });

  const tabItems = $derived(
    appState.tabs.map((t) => ({ label: t.title, value: t.id })),
  );

  onMount(() => {
    const timer = setInterval(() => appState.lockIfIdle(), 30_000);
    if (target) appState.openTarget(target);
    void appState.detectSockets();
    return () => clearInterval(timer);
  });
</script>

<box height="100%" width="100%">
  <box row grow={1}>
    <box
      region="sidebar"
      width={34}
      border="round"
      title="Connections"
      borderColor={appState.focus.target === "sidebar" ? "cyan" : "gray"}
    >
      <Sidebar {appState} />
    </box>

    <box grow={1}>
      {#if appState.activeTab}
        <Tabs items={tabItems} bind:value={appState.activeTabId} />
        {#key appState.activeTab.id}
          {#if appState.activeTab.kind === "structure"}
            <StructureView {appState} tab={appState.activeTab} />
          {:else}
            <QueryView {appState} tab={appState.activeTab} />
          {/if}
        {/key}
      {:else}
        <box padding="1 2" gap={1}>
          <txt bold>unisql</txt>
          {#if appState.connections.length === 0}
            <txt
              >Press <txt color="yellow">n</txt> to add a connection, or
              <txt color="yellow">i</txt> to import a URL or SQLite file.</txt
            >
            {#if appState.sockets.length}
              <txt
                >Found on this machine: {appState.sockets
                  .map((s) => s.label)
                  .join(", ")}. Pick it in the new connection form, no password
                needed.</txt
              >
            {/if}
          {:else}
            <txt
              >Pick a connection and press <txt color="yellow">Enter</txt> to
              connect, then <txt color="yellow">t</txt> for a query tab.</txt
            >
          {/if}
          <txt dim>ctrl+p lists every command · ? shows the keys</txt>
        </box>
      {/if}
    </box>
  </box>

  <StatusBar {appState} />

  {#if appState.overlay?.kind === "palette"}
    <CommandPalette
      commands={paletteCommands}
      onclose={closeOverlay}
      placeholder="Type a command…"
    />
  {:else if appState.overlay?.kind === "help"}
    <HelpOverlay {commands} {keymap} onclose={closeOverlay} />
  {:else if appState.overlay?.kind === "connection-form"}
    <ConnectionForm {appState} draft={appState.overlay.draft} />
  {:else if appState.overlay?.kind === "history"}
    <HistoryOverlay {appState} onclose={closeOverlay} />
  {:else if appState.overlay?.kind === "cell" || appState.overlay?.kind === "row"}
    <DetailOverlay detail={appState.overlay} onclose={closeOverlay} />
  {/if}

  <Toaster />
  <DialogHost />
</box>

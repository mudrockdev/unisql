/**
 * Every action is a named command. The command palette lists them, keybindings point at them by
 * id, and the help overlay shows both.
 */
import type { AppState } from "./state.svelte.ts";

export interface AppCommand {
  id: string;
  label: string;
  group: string;
  run: () => unknown;
  /** False hides the command from the palette and ignores its keys. */
  enabled?: () => boolean;
}

export function createCommands(state: AppState): AppCommand[] {
  const hasConnection = () => state.selectedConnection !== undefined;
  const isConnected = () =>
    state.sessions.has(state.selectedConnectionId ?? "");
  const hasTab = () => state.activeTab !== undefined;
  const queryTab = () => state.activeTab?.kind === "query";
  const hasResults = () => (state.activeTab?.resultIds.length ?? 0) > 1;

  return [
    // app
    {
      id: "palette.open",
      label: "Command palette",
      group: "App",
      run: () => (state.overlay = { kind: "palette" }),
    },
    {
      id: "help.open",
      label: "Keybindings",
      group: "App",
      run: () => (state.overlay = { kind: "help" }),
    },
    {
      id: "app.quit",
      label: "Quit",
      group: "App",
      run: () => state.requestExit(),
    },

    // connections
    {
      id: "connection.new",
      label: "New connection",
      group: "Connection",
      run: () => state.openConnectionForm(),
    },
    {
      id: "connection.import",
      label: "Import connection from URL or file",
      group: "Connection",
      run: () => state.importFromUrl(),
    },
    {
      id: "connection.connect",
      label: "Connect",
      group: "Connection",
      enabled: () => hasConnection() && !isConnected(),
      run: () =>
        state.selectedConnectionId && state.connect(state.selectedConnectionId),
    },
    {
      id: "connection.disconnect",
      label: "Disconnect",
      group: "Connection",
      enabled: isConnected,
      run: () => state.disconnect(),
    },
    {
      id: "connection.edit",
      label: "Edit connection",
      group: "Connection",
      enabled: hasConnection,
      run: () => state.editConnection(),
    },
    {
      id: "connection.duplicate",
      label: "Duplicate connection",
      group: "Connection",
      enabled: hasConnection,
      run: () => state.duplicateConnection(),
    },
    {
      id: "connection.delete",
      label: "Delete connection",
      group: "Connection",
      enabled: hasConnection,
      run: () => state.deleteConnection(),
    },
    {
      id: "connection.refresh",
      label: "Refresh schema explorer",
      group: "Connection",
      enabled: isConnected,
      run: () =>
        state.selectedConnectionId &&
        state.refreshExplorer(state.selectedConnectionId),
    },
    {
      id: "explorer.filter",
      label: "Filter tables and other objects by name",
      group: "Explorer",
      enabled: () => state.explorer.size > 0,
      run: () => state.openExplorerFilter(),
    },
    {
      id: "explorer.clearFilter",
      label: "Clear the explorer filter",
      group: "Explorer",
      enabled: () => state.explorerFilter !== "",
      run: () => state.clearExplorerFilter(),
    },
    {
      id: "credentials.move",
      label: "Move credentials between keyring and local store",
      group: "Credentials",
      enabled: () =>
        hasConnection() && state.selectedConnection?.credentials !== "ask",
      run: () => state.moveCredentials(),
    },

    // queries and tabs
    {
      id: "query.new",
      label: "New query tab",
      group: "Query",
      enabled: hasConnection,
      run: () => state.newQueryTab() && state.focusOn("editor"),
    },
    {
      id: "query.run",
      label: "Run the statement under the cursor, or the selection",
      group: "Query",
      enabled: queryTab,
      run: () => state.runQuery(undefined, "current"),
    },
    {
      id: "query.runAll",
      label: "Run every statement in the editor",
      group: "Query",
      enabled: queryTab,
      run: () => state.runQuery(undefined, "all"),
    },
    {
      id: "query.cancel",
      label: "Cancel the running query",
      group: "Query",
      enabled: () => state.canCancel(),
      run: () => state.cancelQuery(),
    },
    {
      id: "query.more",
      label: "Load more rows",
      group: "Query",
      enabled: () => state.activeResult() !== undefined,
      run: () => state.loadMore(),
    },
    {
      id: "result.next",
      label: "Next result",
      group: "Query",
      enabled: hasResults,
      run: () => state.cycleResult(1),
    },
    {
      id: "result.previous",
      label: "Previous result",
      group: "Query",
      enabled: hasResults,
      run: () => state.cycleResult(-1),
    },
    {
      id: "history.open",
      label: "Query history",
      group: "History",
      enabled: hasConnection,
      run: () => (state.overlay = { kind: "history" }),
    },
    {
      id: "history.clear",
      label: "Clear this connection's query history",
      group: "History",
      enabled: hasConnection,
      run: () => state.clearHistory(),
    },
    {
      id: "history.clearAll",
      label: "Clear the query history of every connection",
      group: "History",
      run: () => state.clearAllHistory(),
    },
    {
      id: "table.structure",
      label: "Show the table's structure",
      group: "Explorer",
      enabled: () => state.selectedTable !== null,
      run: () => {
        const selected = state.selectedTable;
        if (selected)
          return state
            .openStructure(selected.connectionId, selected.table)
            .then(() => state.focusOn("results"));
      },
    },
    {
      id: "table.reloadStructure",
      label: "Reload the structure",
      group: "Explorer",
      enabled: () => state.activeTab?.kind === "structure",
      run: () => state.loadStructure(),
    },
    {
      id: "tab.close",
      label: "Close tab",
      group: "Tab",
      enabled: hasTab,
      run: () => state.closeTab(),
    },
    {
      id: "tab.next",
      label: "Next tab",
      group: "Tab",
      enabled: hasTab,
      run: () => state.cycleTab(1),
    },
    {
      id: "tab.previous",
      label: "Previous tab",
      group: "Tab",
      enabled: hasTab,
      run: () => state.cycleTab(-1),
    },

    // focus
    {
      id: "focus.sidebar",
      label: "Focus connections",
      group: "Focus",
      run: () => state.focusOn("sidebar"),
    },
    {
      id: "focus.editor",
      label: "Focus editor",
      group: "Focus",
      enabled: hasTab,
      run: () => state.focusOn("editor"),
    },
    {
      id: "focus.results",
      label: "Focus results",
      group: "Focus",
      enabled: hasTab,
      run: () => state.focusOn("results"),
    },

    // master password
    {
      id: "vault.setMasterPassword",
      label: "Set or change master password",
      group: "Credentials",
      run: () => state.setMasterPassword(),
    },
    {
      id: "vault.removeMasterPassword",
      label: "Remove master password",
      group: "Credentials",
      enabled: () => state.hasMasterPassword,
      run: () => state.removeMasterPassword(),
    },
    {
      id: "vault.lock",
      label: "Lock saved credentials",
      group: "Credentials",
      enabled: () => state.hasMasterPassword && !state.vaultLocked,
      run: () => state.lockVault(),
    },
    {
      id: "vault.unlock",
      label: "Unlock saved credentials",
      group: "Credentials",
      enabled: () => state.vaultLocked,
      run: () => state.ensureUnlocked(),
    },
    {
      id: "vault.reset",
      label: "Reset saved credentials (forgotten master password)",
      group: "Credentials",
      run: () => state.resetCredentials(),
    },
  ];
}

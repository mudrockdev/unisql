/**
 * Application state and actions. Components read this state and call these methods; commands
 * (commands.ts) are thin wrappers around them. Prompts and notifications go through `UiPort`,
 * so the logic can be tested without a terminal.
 */
import { SvelteMap, SvelteSet } from "svelte/reactivity";
import {
  importConnection,
  newConnectionId,
  type Connection,
  type CredentialMode,
  type OptionValue,
} from "../core/connections.ts";
import type { CredentialStore, Credentials } from "../core/credentials.ts";
import type { HistoryEntry } from "../core/history.ts";
import { log } from "../core/log.ts";
import { catalog, driverInfo, getDriver } from "../drivers/index.ts";
import { detectSockets, type DetectedSocket } from "../drivers/sockets.ts";
import {
  isRelational,
  type Cell,
  type ColumnInfo,
  type DriverInfo,
  type IndexInfo,
  type KeyInfo,
  type ResultColumn,
  type ResultSet,
  type RelationalSession,
  type Session,
  type TableInfo,
  type TableRef,
} from "../drivers/types.ts";
import type { Core } from "./core.ts";
import { splitStatements, statementAt, type Statement } from "./sql.ts";
import {
  Explorer,
  nodeId,
  parseNodeId,
  tableKey,
  type TableDetails,
} from "./explorer.svelte.ts";

export interface UiPort {
  prompt(
    message: string,
    options?: {
      title?: string;
      mask?: string;
      initial?: string;
      placeholder?: string;
    },
  ): Promise<string | null>;
  confirm(
    message: string,
    options?: { title?: string; danger?: boolean; confirmLabel?: string },
  ): Promise<boolean>;
  info(message: string): void;
  success(message: string): void;
  error(message: string, title?: string): void;
}

/** The connection form's working copy. */
export interface ConnectionDraft {
  /** Set when editing a saved connection. */
  id?: string;
  name: string;
  driver: string;
  credentials: CredentialMode;
  options: Record<string, OptionValue>;
  /** Secrets typed into the form; empty fields keep what is already saved. */
  secrets: Credentials;
  /** Keep query history for this connection. */
  history: boolean;
}

export interface QueryError {
  message: string;
  code?: string;
}

/** The result of one statement of a run. Values are replaced, never mutated, so rows aren't proxied. */
export interface ResultView {
  id: string;
  /** Position in the run, from 1. */
  index: number;
  /** The statement. */
  sql: string;
  status: "running" | "done" | "error" | "cancelled";
  columns: ResultColumn[];
  rows: Cell[][];
  /** All rows have been read. */
  done: boolean;
  affectedRows: number | null;
  durationMs: number;
  loading: boolean;
  error: QueryError | null;
  /** Set when the statement is the `SELECT` of a table opened from the explorer: sorting then re-queries. */
  table?: TableRef;
  /** Sort by a column. On a table it is done by the server, otherwise on the rows read so far. */
  sort: { column: number; descending: boolean } | null;
  /** Shows only the rows read so far with a cell that contains this (case-insensitive). */
  filter: string;
}

export interface TableStructure {
  columns: ColumnInfo[];
  keys: KeyInfo[];
  indexes: IndexInfo[];
  ddl: string;
}

export interface QueryTab {
  id: string;
  connectionId: string;
  kind: "query" | "structure";
  title: string;
  sql: string;
  /** Editor cursor, as an offset into `sql`. */
  cursor: number;
  /** Selected text in the editor, as offsets; null when nothing is selected. */
  selection: { start: number; end: number } | null;
  running: boolean;
  /** The error that stopped the last run. */
  error: QueryError | null;
  /** Results of the last run, one per statement that ran. */
  resultIds: string[];
  activeResultId: string | null;
  /** The table, for structure tabs and tabs opened from the explorer. */
  table?: TableRef;
}

export type Overlay =
  | { kind: "palette" }
  | { kind: "help" }
  | { kind: "connection-form"; draft: ConnectionDraft }
  | { kind: "history" }
  | { kind: "cell"; column: ResultColumn; value: Cell }
  | { kind: "row"; columns: ResultColumn[]; row: Cell[] }
  | null;

export type Focus = "sidebar" | "filter" | "editor" | "results";

/** Rows fetched per page of a result. */
export const PAGE_SIZE = 500;

export class AppState {
  connections = $state<Connection[]>([]);
  /** Connected sessions by connection id. Class instances, so not deeply reactive. */
  readonly sessions = new SvelteMap<string, Session>();
  readonly connecting = new SvelteSet<string>();
  /** Schema explorer data per connected connection. */
  readonly explorer = new SvelteMap<string, Explorer>();
  /** Ids of the expanded explorer nodes; kept across reconnects. */
  explorerExpanded = $state<string[]>([]);
  /** Narrows the explorer to objects whose name contains this (case-insensitive). */
  explorerFilter = $state("");
  /** The filter input is shown while open or while a filter is set. */
  explorerFilterOpen = $state(false);
  tabs = $state<QueryTab[]>([]);
  activeTabId = $state<string | null>(null);
  /** Results by result id. */
  readonly results = new SvelteMap<string, ResultView>();
  /** Structure tabs' contents by tab id. */
  readonly structures = new SvelteMap<
    string,
    TableStructure | { error: string } | null
  >();
  overlay = $state<Overlay>(null);
  /** Explorer node under the cursor. */
  explorerSelected = $state<string | undefined>(undefined);
  /** Connection highlighted in the sidebar. */
  selectedConnectionId = $state<string | null>(null);
  /** Which part of the screen should have focus; the shell moves focus when this changes. */
  focus = $state<{ target: Focus; seq: number }>({ target: "sidebar", seq: 0 });
  /** `insert` while a text editor has focus. */
  mode = $state<"normal" | "insert">("normal");
  /** Database servers found on local unix sockets, offered as "(Socket)" engines. */
  sockets = $state<DetectedSocket[]>([]);
  vaultLocked = $state(false);
  hasMasterPassword = $state(false);
  exitRequested = $state(false);

  /** Open result sets by result id, for reading more rows. */
  #resultSets = new Map<string, ResultSet>();
  /** Tabs whose run should stop. */
  #cancelled = new Set<string>();
  #tabCounter = 0;
  #resultCounter = 0;
  #lastActivity = Date.now();

  constructor(
    readonly core: Core,
    readonly ui: UiPort,
  ) {
    this.connections = [...core.connections.list()];
    this.selectedConnectionId = this.connections[0]?.id ?? null;
    if (this.selectedConnectionId)
      this.explorerSelected = nodeId("conn", this.selectedConnectionId);
    this.#syncVault();
  }

  get activeTab(): QueryTab | undefined {
    return this.tabs.find((t) => t.id === this.activeTabId);
  }

  /** The results of a tab's last run, in order. */
  resultsOf(tabId = this.activeTabId): ResultView[] {
    const tab = this.tabs.find((t) => t.id === tabId);
    return (tab?.resultIds ?? []).flatMap((id) => {
      const view = this.results.get(id);
      return view ? [view] : [];
    });
  }

  /** The result shown in a tab. */
  activeResult(tabId = this.activeTabId): ResultView | undefined {
    const tab = this.tabs.find((t) => t.id === tabId);
    return tab?.activeResultId
      ? this.results.get(tab.activeResultId)
      : undefined;
  }

  get selectedConnection(): Connection | undefined {
    return this.connections.find((c) => c.id === this.selectedConnectionId);
  }

  get keyringAvailable(): boolean {
    return this.core.vault.keyringAvailable;
  }

  connection(id: string): Connection | undefined {
    return this.connections.find((c) => c.id === id);
  }

  focusOn(target: Focus): void {
    this.focus = { target, seq: this.focus.seq + 1 };
  }

  // --- vault

  #syncVault(): void {
    this.vaultLocked = this.core.vault.locked;
    this.hasMasterPassword = this.core.vault.hasMasterPassword;
  }

  /** Records activity, for locking the vault after the idle timeout. */
  touch(): void {
    this.#lastActivity = Date.now();
  }

  /** Locks the vault when idle for longer than the setting. Called on a timer. */
  lockIfIdle(now = Date.now()): void {
    const minutes = this.core.settings.credentials.lockAfterMinutes;
    if (!minutes || !this.hasMasterPassword || this.vaultLocked) return;
    if (now - this.#lastActivity >= minutes * 60_000) this.lockVault();
  }

  /** Asks for the master password if the vault is locked. False when the user gives up. */
  async ensureUnlocked(): Promise<boolean> {
    if (!this.core.vault.locked) return true;
    for (let attempt = 0; attempt < 3; attempt++) {
      const password = await this.ui.prompt("Enter the master password", {
        title: "Unlock saved credentials",
        mask: "•",
      });
      if (password === null) return false;
      if (await this.core.vault.unlock(password)) {
        this.#syncVault();
        return true;
      }
      this.ui.error("Wrong master password");
    }
    return false;
  }

  lockVault(): void {
    this.core.vault.lock();
    this.#syncVault();
    if (this.vaultLocked) this.ui.info("Saved credentials locked");
  }

  async setMasterPassword(): Promise<void> {
    const changing = this.hasMasterPassword;
    if (changing && !(await this.ensureUnlocked())) return;
    const first = await this.ui.prompt(
      changing ? "New master password" : "Master password",
      {
        title: changing ? "Change master password" : "Set master password",
        mask: "•",
      },
    );
    if (!first) return;
    const second = await this.ui.prompt("Type it again", {
      title: "Confirm master password",
      mask: "•",
    });
    if (second === null) return;
    if (first !== second) return this.ui.error("The passwords don't match");
    await this.core.vault.setMasterPassword(first);
    this.#syncVault();
    this.ui.success(
      changing ? "Master password changed" : "Master password set",
    );
  }

  async removeMasterPassword(): Promise<void> {
    if (!this.hasMasterPassword)
      return this.ui.info("No master password is set");
    if (!(await this.ensureUnlocked())) return;
    await this.core.vault.removeMasterPassword();
    this.#syncVault();
    this.ui.success("Master password removed");
  }

  /** For a forgotten master password: deletes every saved credential. */
  async resetCredentials(): Promise<void> {
    const ok = await this.ui.confirm(
      "This deletes every saved password and removes the master password. You'll be asked for passwords again when you connect.",
      {
        title: "Reset saved credentials",
        danger: true,
        confirmLabel: "Delete all",
      },
    );
    if (!ok) return;
    await this.core.vault.reset();
    this.#syncVault();
    this.ui.success("Saved credentials deleted");
  }

  // --- connections

  #refreshConnections(): void {
    this.connections = [...this.core.connections.list()];
    if (!this.connection(this.selectedConnectionId ?? "")) {
      this.selectedConnectionId = this.connections[0]?.id ?? null;
    }
  }

  defaultCredentialMode(): CredentialMode {
    return this.keyringAvailable ? "keyring" : "local";
  }

  /** A blank connection; a new one starts on the first engine in the list. */
  newDraft(driver = catalog[0]!.id): ConnectionDraft {
    const info = driverInfo(driver);
    const options: Record<string, OptionValue> = {};
    for (const field of info?.fields ?? []) {
      if (!field.secret && field.default !== undefined)
        options[field.key] = field.default;
    }
    return {
      name: "",
      driver,
      credentials: this.defaultCredentialMode(),
      options,
      secrets: {},
      history: true,
    };
  }

  /** Looks for local database sockets again. */
  async detectSockets(): Promise<DetectedSocket[]> {
    try {
      this.sockets = await detectSockets(this.core.socketCandidates);
    } catch (error) {
      log.warn({ event: "sockets.detect.failed", err: error });
      this.sockets = [];
    }
    log.debug({ event: "sockets.detected", count: this.sockets.length });
    return this.sockets;
  }

  /** A new connection through a detected socket: nothing to fill in but the name. */
  socketDraft(socket: DetectedSocket): ConnectionDraft {
    const draft = this.newDraft(socket.driver);
    draft.options.socket = socket.path;
    draft.credentials = "ask";
    const port = /^port (\d+)$/.exec(socket.detail)?.[1];
    draft.name =
      port && port !== "5432" ? `${socket.label} ${port}` : socket.label;
    return draft;
  }

  draftFor(connection: Connection): ConnectionDraft {
    return {
      id: connection.id,
      name: connection.name,
      driver: connection.driver,
      credentials: connection.credentials,
      options: { ...connection.options },
      secrets: {},
      history: connection.history !== false,
    };
  }

  openConnectionForm(draft: ConnectionDraft = this.newDraft()): void {
    this.overlay = { kind: "connection-form", draft };
    // a new connection may want a socket that appeared since the last look
    if (!draft.id) void this.detectSockets();
  }

  editConnection(id = this.selectedConnectionId): void {
    const connection = id ? this.connection(id) : undefined;
    if (connection) this.openConnectionForm(this.draftFor(connection));
  }

  async importFromUrl(input?: string): Promise<void> {
    const text =
      input ??
      (await this.ui.prompt("Connection URL or SQLite file", {
        title: "Import connection",
        placeholder: "postgres://user@host/db",
      }));
    if (!text) return;
    try {
      const imported = importConnection(text);
      const draft = this.newDraft(imported.driver);
      draft.name = imported.name;
      draft.options = { ...draft.options, ...imported.options };
      draft.secrets = imported.credentials;
      this.openConnectionForm(draft);
    } catch (error) {
      this.ui.error((error as Error).message, "Can't import");
    }
  }

  /** Checks a draft; returns a message for the first problem, or null. */
  validate(draft: ConnectionDraft): string | null {
    if (!draft.name.trim()) return "Give the connection a name";
    const info = driverInfo(draft.driver);
    if (!info) return `Unknown driver "${draft.driver}"`;
    for (const field of info.fields) {
      if (
        field.required &&
        !field.secret &&
        String(draft.options[field.key] ?? "").trim() === ""
      ) {
        return `${field.label} is required`;
      }
    }
    return null;
  }

  /** Saves the connection form. Returns the saved connection, or null if it was not saved. */
  async saveConnection(draft: ConnectionDraft): Promise<Connection | null> {
    const problem = this.validate(draft);
    if (problem) {
      this.ui.error(problem);
      return null;
    }
    const previous = draft.id ? this.core.connections.get(draft.id) : undefined;
    // an engine without secret fields (SQLite, sockets) has nothing to keep
    const hasSecrets = driverInfo(draft.driver)!.fields.some((f) => f.secret);
    const connection: Connection = {
      id: draft.id ?? newConnectionId(),
      name: draft.name.trim(),
      driver: draft.driver,
      credentials: hasSecrets ? draft.credentials : "ask",
      options: cleanOptions(draft.options),
      ...(draft.history === false ? { history: false } : {}),
    };
    const secrets = Object.fromEntries(
      Object.entries(draft.secrets).filter(([, v]) => v !== ""),
    );

    try {
      if (connection.credentials === "ask") {
        if (previous && previous.credentials !== "ask")
          await this.core.vault.delete(connection.id);
      } else {
        const store: CredentialStore = connection.credentials;
        const touchesVault =
          Object.keys(secrets).length > 0 ||
          (previous !== undefined &&
            previous.credentials !== "ask" &&
            previous.credentials !== store);
        if (touchesVault && !(await this.ensureUnlocked())) return null;
        if (
          previous &&
          previous.credentials !== "ask" &&
          previous.credentials !== store
        ) {
          await this.core.vault.move(
            connection.id,
            previous.credentials,
            store,
          );
        }
        if (Object.keys(secrets).length > 0) {
          const existing =
            (await this.core.vault.load(connection.id, store)) ?? {};
          await this.core.vault.save(connection.id, store, {
            ...existing,
            ...secrets,
          });
        }
      }
      await this.core.connections.put(connection);
    } catch (error) {
      log.error({
        event: "connection.save.failed",
        connectionId: connection.id,
        err: error,
      });
      this.ui.error((error as Error).message, "Couldn't save the connection");
      return null;
    }
    log.info({
      event: previous ? "connection.updated" : "connection.created",
      connectionId: connection.id,
    });
    this.#refreshConnections();
    this.selectedConnectionId = connection.id;
    // reconnect with the new settings next time
    if (previous && this.sessions.has(connection.id))
      await this.disconnect(connection.id);
    return connection;
  }

  async duplicateConnection(id = this.selectedConnectionId): Promise<void> {
    if (!id) return;
    const copy = await this.core.connections.duplicate(id);
    const source = this.connection(id);
    if (
      source &&
      source.credentials !== "ask" &&
      (await this.ensureUnlocked())
    ) {
      const secrets = await this.core.vault.load(id, source.credentials);
      if (secrets)
        await this.core.vault.save(
          copy.id,
          copy.credentials as CredentialStore,
          secrets,
        );
    }
    this.#refreshConnections();
    this.selectedConnectionId = copy.id;
    this.ui.success(`Duplicated as "${copy.name}"`);
  }

  async deleteConnection(id = this.selectedConnectionId): Promise<void> {
    const connection = id ? this.connection(id) : undefined;
    if (!connection) return;
    const ok = await this.ui.confirm(
      `Delete the connection "${connection.name}" and its saved credentials?`,
      {
        title: "Delete connection",
        danger: true,
        confirmLabel: "Delete",
      },
    );
    if (!ok) return;
    await this.disconnect(connection.id);
    for (const tab of this.tabs.filter((t) => t.connectionId === connection.id))
      this.closeTab(tab.id);
    await this.core.vault.delete(connection.id);
    await this.core.connections.remove(connection.id);
    log.info({ event: "connection.deleted", connectionId: connection.id });
    this.#refreshConnections();
  }

  /** Moves a connection's saved credentials to the other store. */
  async moveCredentials(id = this.selectedConnectionId): Promise<void> {
    const connection = id ? this.connection(id) : undefined;
    if (!connection) return;
    if (connection.credentials === "ask")
      return this.ui.info("This connection doesn't save credentials");
    const target: CredentialStore =
      connection.credentials === "keyring" ? "local" : "keyring";
    if (target === "keyring" && !this.keyringAvailable)
      return this.ui.error("The OS keyring is not available");
    if (!(await this.ensureUnlocked())) return;
    await this.core.vault.move(connection.id, connection.credentials, target);
    await this.core.connections.put({ ...connection, credentials: target });
    this.#refreshConnections();
    this.ui.success(
      target === "keyring"
        ? "Credentials moved to the OS keyring"
        : "Credentials moved to the local store",
    );
  }

  /** Credentials for connecting: from the vault, then asked for what is missing. Null if cancelled. */
  async #credentialsFor(
    connection: Connection,
    info: DriverInfo,
    typed: Credentials = {},
  ): Promise<Credentials | null> {
    const secretFields = info.fields.filter((f) => f.secret);
    if (secretFields.length === 0) return {};
    let credentials: Credentials = {};
    if (
      connection.credentials !== "ask" &&
      secretFields.some((f) => !typed[f.key])
    ) {
      if (!(await this.ensureUnlocked())) return null;
      credentials =
        (await this.core.vault.load(connection.id, connection.credentials)) ??
        {};
    }
    credentials = {
      ...credentials,
      ...Object.fromEntries(Object.entries(typed).filter(([, v]) => v !== "")),
    };
    for (const field of secretFields) {
      if (credentials[field.key] !== undefined) continue;
      const value = await this.ui.prompt(
        `${field.label} for ${connection.name}`,
        { title: "Connect", mask: "•" },
      );
      if (value === null) return null;
      credentials[field.key] = value;
    }
    return credentials;
  }

  async connect(id: string): Promise<Session | null> {
    const existing = this.sessions.get(id);
    if (existing) return existing;
    const connection = this.connection(id);
    if (!connection || this.connecting.has(id)) return null;
    const info = driverInfo(connection.driver);
    const driver = getDriver(connection.driver);
    if (!info || !driver) {
      this.ui.error(
        `${info?.name ?? connection.driver} support isn't available yet in this version`,
      );
      return null;
    }
    const credentials = await this.#credentialsFor(connection, info);
    if (!credentials) return null;
    this.connecting.add(id);
    try {
      const session = await driver.connect({
        options: connection.options,
        credentials,
        readOnly: false,
      });
      this.sessions.set(id, session);
      log.info({
        event: "connect",
        connectionId: id,
        driver: connection.driver,
      });
      await this.#openExplorer(id, session);
      return session;
    } catch (error) {
      log.warn({
        event: "connect.failed",
        connectionId: id,
        driver: connection.driver,
        err: error,
      });
      this.ui.error(
        (error as Error).message,
        `Can't connect to ${connection.name}`,
      );
      return null;
    } finally {
      this.connecting.delete(id);
    }
  }

  async disconnect(id = this.selectedConnectionId): Promise<void> {
    if (!id) return;
    const session = this.sessions.get(id);
    if (!session) return;
    for (const tab of this.tabs.filter((t) => t.connectionId === id))
      this.#closeResults(tab);
    this.sessions.delete(id);
    this.explorer.delete(id);
    try {
      await session.disconnect();
    } catch (error) {
      log.warn({ event: "disconnect.failed", connectionId: id, err: error });
    }
    log.info({ event: "disconnect", connectionId: id });
  }

  async disconnectAll(): Promise<void> {
    for (const id of [...this.sessions.keys()]) await this.disconnect(id);
  }

  // --- schema explorer

  #relational(id: string): RelationalSession | null {
    const session = this.sessions.get(id);
    return session && isRelational(session) ? session : null;
  }

  async #openExplorer(id: string, session: Session): Promise<void> {
    if (!isRelational(session)) return;
    const explorer = new Explorer();
    this.explorer.set(id, explorer);
    try {
      explorer.schemas = await session.listSchemas();
    } catch (error) {
      this.#explorerFailed(id, error, "Can't list schemas");
      return;
    }
    this.setExpanded(nodeId("conn", id), true);
    await this.loadExplorerNodes(this.explorerExpanded);
  }

  setExpanded(id: string, open: boolean): void {
    const has = this.explorerExpanded.includes(id);
    if (open && !has) this.explorerExpanded = [...this.explorerExpanded, id];
    else if (!open && has)
      this.explorerExpanded = this.explorerExpanded.filter((x) => x !== id);
    if (open) {
      // expanding again retries a failed load
      const ref = parseNodeId(id);
      this.explorer.get(ref?.connectionId ?? "")?.failed.delete(id);
    }
  }

  /** Loads what the given (expanded) nodes need and isn't loaded yet. */
  async loadExplorerNodes(ids: readonly string[]): Promise<void> {
    const loads: Promise<void>[] = [];
    for (const id of ids) {
      const ref = parseNodeId(id);
      const explorer = ref && this.explorer.get(ref.connectionId);
      if (!ref || !explorer) continue;
      if (ref.kind === "conn" && explorer.flat)
        loads.push(this.loadSchema(ref.connectionId, explorer.schemas[0]!));
      else if (ref.kind === "schema")
        loads.push(this.loadSchema(ref.connectionId, String(ref.path[0])));
      else if (ref.kind === "table")
        loads.push(
          this.loadTable(ref.connectionId, {
            schema: String(ref.path[0]),
            name: String(ref.path[1]),
          }),
        );
    }
    await Promise.all(loads);
  }

  /** A schema's tables, views, routines and triggers, unless already loaded. */
  async loadSchema(
    connectionId: string,
    schema: string,
    force = false,
  ): Promise<void> {
    const explorer = this.explorer.get(connectionId);
    const session = this.#relational(connectionId);
    const id = nodeId("schema", connectionId, schema);
    if (!explorer || !session || explorer.loading.has(id)) return;
    if (!force && (explorer.objects.has(schema) || explorer.failed.has(id)))
      return;
    const capabilities = driverInfo(
      this.connection(connectionId)?.driver ?? "",
    )?.capabilities;
    explorer.loading.add(id);
    try {
      const tables = await session.listTables(schema);
      const routines = capabilities?.routines
        ? await session.listRoutines(schema)
        : [];
      const triggers = capabilities?.triggers
        ? await session.listTriggers(schema)
        : [];
      if (this.explorer.get(connectionId) !== explorer) return;
      explorer.objects.set(schema, { tables, routines, triggers });
      explorer.failed.delete(id);
    } catch (error) {
      explorer.failed.add(id);
      this.#explorerFailed(connectionId, error, "Can't list tables");
    } finally {
      explorer.loading.delete(id);
    }
  }

  /** A table's columns, keys and indexes, unless already loaded. */
  async loadTable(
    connectionId: string,
    table: TableRef,
    force = false,
  ): Promise<void> {
    const explorer = this.explorer.get(connectionId);
    const session = this.#relational(connectionId);
    const id = nodeId("table", connectionId, table.schema ?? "", table.name);
    const key = tableKey(table);
    if (!explorer || !session || explorer.loading.has(id)) return;
    if (!force && (explorer.details.has(key) || explorer.failed.has(id)))
      return;
    explorer.loading.add(id);
    try {
      const details: TableDetails = {
        columns: await session.listColumns(table),
        keys: await session.listKeys(table),
        indexes: await session.listIndexes(table),
      };
      if (this.explorer.get(connectionId) !== explorer) return;
      explorer.details.set(key, details);
      explorer.failed.delete(id);
    } catch (error) {
      explorer.failed.add(id);
      this.#explorerFailed(connectionId, error, "Can't read the table");
    } finally {
      explorer.loading.delete(id);
    }
  }

  #explorerFailed(connectionId: string, error: unknown, title: string): void {
    log.warn({ event: "explorer.failed", connectionId, err: error });
    this.ui.error((error as Error).message, title);
  }

  /**
   * Reloads the schema list, and the schemas and tables that are expanded, in place. What is
   * loaded but collapsed is dropped and loads again when it is expanded.
   */
  async refreshExplorer(id: string): Promise<void> {
    const explorer = this.explorer.get(id);
    const session = this.#relational(id);
    if (!explorer || !session) return;
    try {
      explorer.schemas = await session.listSchemas();
    } catch (error) {
      this.#explorerFailed(id, error, "Can't list schemas");
      return;
    }
    explorer.failed.clear();
    const open = new Set(this.explorerExpanded);
    const schemas = new Set(explorer.schemas);
    const schemaOpen = (schema: string) =>
      schemas.has(schema) &&
      ((explorer.flat && open.has(nodeId("conn", id))) ||
        open.has(nodeId("schema", id, schema)) ||
        this.explorerFilter !== "");
    for (const schema of [...explorer.objects.keys()])
      if (!schemaOpen(schema)) explorer.objects.delete(schema);
    for (const schema of explorer.schemas)
      if (explorer.objects.has(schema)) await this.loadSchema(id, schema, true);

    const tables = new Set(
      [...explorer.objects.values()].flatMap((o) => o.tables.map(tableKey)),
    );
    for (const key of [...explorer.details.keys()]) {
      const [schema, name] = JSON.parse(key) as [string, string];
      if (tables.has(key) && open.has(nodeId("table", id, schema, name)))
        await this.loadTable(id, { schema, name }, true);
      else explorer.details.delete(key);
    }
    // schemas that are expanded but weren't loaded (new, or failed before)
    await this.loadExplorerNodes(this.explorerExpanded);
  }

  openExplorerFilter(): void {
    this.explorerFilterOpen = true;
    this.focusOn("filter");
  }

  clearExplorerFilter(): void {
    this.explorerFilterOpen = false;
    void this.setExplorerFilter("");
  }

  /** Sets the explorer filter; a filter looks in every schema, so they are all loaded. */
  async setExplorerFilter(text: string): Promise<void> {
    this.explorerFilter = text;
    if (!text) return;
    await Promise.all(
      [...this.explorer.entries()].map(async ([id, explorer]) => {
        for (const schema of explorer.schemas)
          await this.loadSchema(id, schema);
      }),
    );
  }

  /** Tests the form's settings without saving them. */
  async testConnection(draft: ConnectionDraft): Promise<boolean> {
    const info = driverInfo(draft.driver);
    const driver = getDriver(draft.driver);
    if (!info || !driver) {
      this.ui.error(
        `${info?.name ?? draft.driver} support isn't available yet in this version`,
      );
      return false;
    }
    const problem = this.validate({ ...draft, name: draft.name || "test" });
    if (problem) {
      this.ui.error(problem);
      return false;
    }
    const saved = draft.id ? this.connection(draft.id) : undefined;
    const probe: Connection = saved
      ? {
          ...saved,
          credentials: draft.credentials === "ask" ? "ask" : saved.credentials,
        }
      : {
          id: "test",
          name: draft.name || "this connection",
          driver: draft.driver,
          credentials: "ask",
          options: {},
        };
    const credentials = await this.#credentialsFor(probe, info, draft.secrets);
    if (!credentials) return false;
    try {
      const session = await driver.connect({
        options: cleanOptions(draft.options),
        credentials,
        readOnly: true,
      });
      const server = await session.serverInfo();
      await session.disconnect();
      this.ui.success(`Connected: ${server.product} ${server.version}`);
      return true;
    } catch (error) {
      log.info({
        event: "connection.test.failed",
        driver: draft.driver,
        err: error,
      });
      this.ui.error((error as Error).message, "Connection failed");
      return false;
    }
  }

  // --- tabs and queries

  newQueryTab(
    connectionId = this.selectedConnectionId,
    sql = "",
    title?: string,
  ): QueryTab | null {
    if (!connectionId) {
      this.ui.info("Add a connection first");
      return null;
    }
    const tab: QueryTab = {
      id: `tab-${++this.#tabCounter}`,
      connectionId,
      kind: "query",
      title: title ?? `Query ${this.#tabCounter}`,
      sql,
      cursor: 0,
      selection: null,
      running: false,
      error: null,
      resultIds: [],
      activeResultId: null,
    };
    this.tabs.push(tab);
    this.activeTabId = tab.id;
    return this.tabs.at(-1)!;
  }

  closeTab(id = this.activeTabId): void {
    if (!id) return;
    const index = this.tabs.findIndex((t) => t.id === id);
    if (index === -1) return;
    this.#closeResults(this.tabs[index]!);
    this.#cancelled.delete(id);
    this.structures.delete(id);
    this.tabs.splice(index, 1);
    if (this.activeTabId === id)
      this.activeTabId =
        this.tabs[Math.min(index, this.tabs.length - 1)]?.id ?? null;
  }

  cycleTab(step: 1 | -1): void {
    if (this.tabs.length === 0) return;
    const index = this.tabs.findIndex((t) => t.id === this.activeTabId);
    this.activeTabId =
      this.tabs[(index + step + this.tabs.length) % this.tabs.length]!.id;
  }

  /** Shows the next or previous result of the active tab's run. */
  cycleResult(step: 1 | -1): void {
    const tab = this.activeTab;
    if (!tab || tab.resultIds.length === 0) return;
    const index = tab.resultIds.indexOf(tab.activeResultId ?? "");
    const count = tab.resultIds.length;
    tab.activeResultId = tab.resultIds[(index + step + count) % count]!;
  }

  /** The SQL that shows a table's rows, sorted by a column when given. */
  #tableSelect(
    session: RelationalSession,
    table: TableRef,
    sort: { column: string; descending: boolean } | null = null,
  ): string {
    const order = sort
      ? ` ORDER BY ${session.quoteIdent(sort.column)}${sort.descending ? " DESC" : ""}`
      : "";
    return `SELECT * FROM ${session.qualifiedName(table)}${order}`;
  }

  /** Opens a table in a new tab and shows its rows. */
  async openTable(connectionId: string, table: TableRef): Promise<void> {
    const session = await this.connect(connectionId);
    if (!session || !isRelational(session)) return;
    const tab = this.newQueryTab(
      connectionId,
      `${this.#tableSelect(session, table)};`,
      table.name,
    );
    if (!tab) return;
    tab.table = { schema: table.schema, name: table.name };
    await this.runQuery(tab.id, "all");
  }

  /** Opens a table's structure: columns, keys, indexes and its DDL. */
  async openStructure(connectionId: string, table: TableRef): Promise<void> {
    const existing = this.tabs.find(
      (t) =>
        t.kind === "structure" &&
        t.connectionId === connectionId &&
        t.table?.schema === table.schema &&
        t.table?.name === table.name,
    );
    if (existing) {
      this.activeTabId = existing.id;
      return;
    }
    const session = await this.connect(connectionId);
    if (!session || !isRelational(session)) return;
    const tab = this.newQueryTab(connectionId, "", `${table.name} (structure)`);
    if (!tab) return;
    tab.kind = "structure";
    tab.table = { schema: table.schema, name: table.name };
    await this.loadStructure(tab.id);
  }

  async loadStructure(tabId = this.activeTabId): Promise<void> {
    const tab = this.tabs.find((t) => t.id === tabId);
    if (!tab || tab.kind !== "structure" || !tab.table) return;
    const session = this.#relational(tab.connectionId);
    if (!session) return;
    this.structures.set(tab.id, null);
    try {
      const structure: TableStructure = {
        columns: await session.listColumns(tab.table),
        keys: await session.listKeys(tab.table),
        indexes: await session.listIndexes(tab.table),
        ddl: await session.tableDdl(tab.table),
      };
      if (this.tabs.some((t) => t.id === tab.id))
        this.structures.set(tab.id, structure);
    } catch (error) {
      log.warn({
        event: "structure.failed",
        connectionId: tab.connectionId,
        err: error,
      });
      this.structures.set(tab.id, { error: (error as Error).message });
    }
  }

  /** The table under the cursor in the explorer, if it is one. */
  get selectedTable(): { connectionId: string; table: TableRef } | null {
    const ref = parseNodeId(this.explorerSelected ?? "");
    if (ref?.kind !== "table") return null;
    return {
      connectionId: ref.connectionId,
      table: { schema: String(ref.path[0]), name: String(ref.path[1]) },
    };
  }

  #closeResults(tab: QueryTab): void {
    for (const id of tab.resultIds) {
      this.#resultSets.get(id)?.close();
      this.#resultSets.delete(id);
      this.results.delete(id);
    }
    tab.resultIds = [];
    tab.activeResultId = null;
  }

  #setResult(id: string, change: Partial<ResultView>): void {
    const view = this.results.get(id);
    if (view) this.results.set(id, { ...view, ...change });
  }

  /**
   * The statements a run covers: with `all`, the whole editor; otherwise the selection when
   * there is one, else the statement under the cursor.
   */
  statementsToRun(tab: QueryTab, scope: "all" | "current"): Statement[] {
    const dialect =
      driverInfo(this.connection(tab.connectionId)?.driver ?? "")?.dialect ??
      "postgres";
    if (scope === "current" && tab.selection) {
      const { start, end } = tab.selection;
      return splitStatements(tab.sql.slice(start, end), dialect).map((s) => ({
        ...s,
        start: s.start + start,
        end: s.end + start,
        until: s.until + start,
      }));
    }
    const statements = splitStatements(tab.sql, dialect);
    if (scope === "all") return statements;
    const current = statementAt(statements, tab.cursor);
    return current ? [current] : [];
  }

  /**
   * Runs statements one after another, with a result for each. A failed or cancelled statement
   * stops the run. Each statement goes into the connection's history.
   */
  async runQuery(
    tabId = this.activeTabId,
    scope: "all" | "current" = "current",
  ): Promise<void> {
    const tab = this.tabs.find((t) => t.id === tabId);
    if (!tab || tab.running || tab.kind !== "query") return;
    const statements = this.statementsToRun(tab, scope);
    if (statements.length === 0) return;
    const session = await this.connect(tab.connectionId);
    if (!session) return;
    if (!isRelational(session))
      return this.ui.error("This connection doesn't run SQL");

    this.#closeResults(tab);
    this.#cancelled.delete(tab.id);
    tab.running = true;
    tab.error = null;
    let changedSchema = false;
    try {
      for (const [i, statement] of statements.entries()) {
        if (this.#cancelled.has(tab.id)) break;
        const id = `result-${++this.#resultCounter}`;
        const tableSql = tab.table
          ? this.#tableSelect(session, tab.table)
          : null;
        this.results.set(id, {
          id,
          index: i + 1,
          sql: statement.text,
          status: "running",
          columns: [],
          rows: [],
          done: false,
          affectedRows: null,
          durationMs: 0,
          loading: false,
          error: null,
          table:
            tab.table && statement.text === tableSql ? tab.table : undefined,
          sort: null,
          filter: "",
        });
        tab.resultIds.push(id);
        tab.activeResultId = id;
        const ok = await this.#runStatement(tab, session, id, statement.text);
        const view = this.results.get(id)!;
        if (view.status === "done" && view.columns.length === 0)
          changedSchema = true;
        if (!ok) break;
      }
    } finally {
      tab.running = false;
      this.#cancelled.delete(tab.id);
    }
    // show the last result with rows, else the last one
    const shown =
      tab.resultIds.findLast(
        (id) => (this.results.get(id)?.columns.length ?? 0) > 0,
      ) ?? tab.resultIds.at(-1);
    if (shown && this.results.get(tab.activeResultId ?? "")?.status !== "error")
      tab.activeResultId = shown;
    if (changedSchema) await this.refreshExplorer(tab.connectionId);
  }

  /** Runs one statement into the result `id`. False when the run should stop. */
  async #runStatement(
    tab: QueryTab,
    session: RelationalSession,
    id: string,
    sql: string,
  ): Promise<boolean> {
    const startedAt = Date.now();
    const started = performance.now();
    try {
      const resultSet = await session.execute(sql);
      const rows = await resultSet.fetch(PAGE_SIZE);
      const durationMs = performance.now() - started;
      if (this.results.has(id)) this.#resultSets.set(id, resultSet);
      else resultSet.close();
      // an interrupted statement can still return (MySQL's SLEEP returns 1)
      const cancelled = this.#cancelled.has(tab.id);
      this.#setResult(id, {
        status: cancelled ? "cancelled" : "done",
        columns: resultSet.columns,
        rows,
        done: resultSet.done,
        affectedRows: resultSet.affectedRows,
        durationMs,
      });
      log.info({
        event: "query.run",
        connectionId: tab.connectionId,
        durationMs: Math.round(durationMs),
        rowCount: rows.length,
      });
      this.#remember(tab.connectionId, sql, startedAt, durationMs, {
        rowCount:
          resultSet.columns.length > 0
            ? resultSet.done
              ? rows.length
              : null
            : resultSet.affectedRows,
      });
      return !cancelled;
    } catch (error) {
      const durationMs = performance.now() - started;
      const e = error as { message: string; code?: string };
      const cancelled = this.#cancelled.has(tab.id);
      const queryError = { message: e.message, code: e.code };
      this.#setResult(id, {
        status: cancelled ? "cancelled" : "error",
        error: cancelled ? null : queryError,
        done: true,
        durationMs,
      });
      if (!cancelled) tab.error = queryError;
      log.info({
        event: cancelled ? "query.cancelled" : "query.failed",
        connectionId: tab.connectionId,
        err: error,
      });
      this.#remember(tab.connectionId, sql, startedAt, durationMs, {
        errorCode: e.code ?? "ERROR",
      });
      return false;
    }
  }

  /** Adds a statement to the connection's history, unless it is turned off. */
  #remember(
    connectionId: string,
    text: string,
    startedAt: number,
    durationMs: number,
    outcome: { rowCount?: number | null; errorCode?: string },
  ): void {
    const connection = this.connection(connectionId);
    const cap = this.core.settings.history.maxEntries;
    if (!connection || connection.history === false || cap === 0) return;
    const database = connection.options.database ?? connection.options.path;
    try {
      this.core.history.add(
        {
          connectionId,
          database: database === undefined ? null : String(database),
          text,
          startedAt,
          durationMs,
          rowCount: outcome.rowCount ?? null,
          errorCode: outcome.errorCode ?? null,
        },
        cap,
      );
    } catch (error) {
      log.warn({ event: "history.add.failed", connectionId, err: error });
    }
  }

  /** Stops the active tab's run: the running statement is cancelled and the rest don't run. */
  async cancelQuery(tabId = this.activeTabId): Promise<void> {
    const tab = this.tabs.find((t) => t.id === tabId);
    if (!tab?.running) return;
    this.#cancelled.add(tab.id);
    const session = this.sessions.get(tab.connectionId);
    try {
      await session?.cancel();
      log.info({ event: "query.cancel", connectionId: tab.connectionId });
    } catch (error) {
      log.warn({
        event: "query.cancel.failed",
        connectionId: tab.connectionId,
        err: error,
      });
      this.ui.error((error as Error).message, "Can't cancel the query");
    }
  }

  canCancel(tabId = this.activeTabId): boolean {
    const tab = this.tabs.find((t) => t.id === tabId);
    if (!tab?.running) return false;
    const driver = this.connection(tab.connectionId)?.driver ?? "";
    return driverInfo(driver)?.capabilities.cancel ?? false;
  }

  /** Fetches the next page of the active result. */
  async loadMore(tabId = this.activeTabId): Promise<void> {
    const tab = this.tabs.find((t) => t.id === tabId);
    const id = tab?.activeResultId;
    if (!id) return;
    const view = this.results.get(id);
    const resultSet = this.#resultSets.get(id);
    if (!view || !resultSet || view.done || view.loading) return;
    this.#setResult(id, { loading: true });
    try {
      const rows = await resultSet.fetch(PAGE_SIZE);
      const current = this.results.get(id);
      if (!current) return;
      this.results.set(id, {
        ...current,
        rows: [...current.rows, ...rows],
        done: resultSet.done,
        loading: false,
      });
    } catch (error) {
      this.#setResult(id, { done: true, loading: false });
      this.ui.error((error as Error).message, "Can't read more rows");
    }
  }

  /**
   * Sorts a result by a column: ascending, then descending, then unsorted. A table opened
   * from the explorer is sorted by the server, so the order covers every row; any other result
   * is sorted on the rows read so far.
   */
  async sortResult(resultId: string, column: number): Promise<void> {
    const view = this.results.get(resultId);
    const tab = this.tabs.find((t) => t.resultIds.includes(resultId));
    if (!view || !tab || tab.running) return;
    const sort =
      view.sort?.column !== column
        ? { column, descending: false }
        : view.sort.descending
          ? null
          : { column, descending: true };
    const session = this.#relational(tab.connectionId);
    if (view.table && session) {
      const name = view.columns[column]?.name;
      const sql = this.#tableSelect(
        session,
        view.table,
        sort && name ? { column: name, descending: sort.descending } : null,
      );
      tab.sql = `${sql};`;
      tab.cursor = 0;
      tab.selection = null;
      await this.runQuery(tab.id, "all");
      const fresh = this.activeResult(tab.id);
      if (fresh?.status === "done") {
        this.#setResult(fresh.id, { sort, table: view.table });
      }
      return;
    }
    this.#setResult(resultId, { sort });
  }

  setResultFilter(resultId: string, filter: string): void {
    this.#setResult(resultId, { filter });
  }

  showCell(column: ResultColumn, value: Cell): void {
    this.overlay = { kind: "cell", column, value };
  }

  showRow(columns: ResultColumn[], row: Cell[]): void {
    this.overlay = { kind: "row", columns, row };
  }

  // --- history

  /** History entries for the history overlay: the selected connection's, newest first. */
  searchHistory(text: string, everywhere = false): HistoryEntry[] {
    const connectionId = everywhere
      ? null
      : (this.activeTab?.connectionId ?? this.selectedConnectionId);
    try {
      return this.core.history.search(connectionId, text);
    } catch (error) {
      log.warn({ event: "history.search.failed", err: error });
      return [];
    }
  }

  /** Puts a statement from the history into the editor, after what is there. */
  useHistoryEntry(entry: HistoryEntry): void {
    let tab = this.activeTab;
    if (
      !tab ||
      tab.kind !== "query" ||
      tab.connectionId !== entry.connectionId ||
      tab.running
    ) {
      if (!this.connection(entry.connectionId))
        return this.ui.error("That connection no longer exists");
      tab = this.newQueryTab(entry.connectionId) ?? undefined;
      if (!tab) return;
    }
    const before = tab.sql.trimEnd();
    const separator = before ? (before.endsWith(";") ? "\n\n" : ";\n\n") : "";
    tab.sql = `${before}${separator}${entry.text}`;
    tab.cursor = tab.sql.length;
    tab.selection = null;
    this.overlay = null;
    this.focusOn("editor");
  }

  async clearHistory(connectionId = this.selectedConnectionId): Promise<void> {
    const connection = connectionId ? this.connection(connectionId) : undefined;
    if (!connection) return;
    const ok = await this.ui.confirm(
      `Delete the query history of "${connection.name}"?`,
      { title: "Clear history", danger: true, confirmLabel: "Delete" },
    );
    if (!ok) return;
    const count = this.core.history.clear(connection.id);
    log.info({ event: "history.cleared", connectionId: connection.id, count });
    this.ui.success(`Deleted ${count === 1 ? "1 entry" : `${count} entries`}`);
  }

  async clearAllHistory(): Promise<void> {
    const ok = await this.ui.confirm(
      "Delete the query history of every connection?",
      { title: "Clear all history", danger: true, confirmLabel: "Delete all" },
    );
    if (!ok) return;
    const count = this.core.history.clear();
    log.info({ event: "history.cleared", count });
    this.ui.success(`Deleted ${count === 1 ? "1 entry" : `${count} entries`}`);
  }

  /**
   * Opens what was given on the command line. A SQLite file is saved as a connection (or reuses
   * the one for that file) and connected; anything with credentials opens the connection form,
   * so the user picks where the password goes.
   */
  async openTarget(target: string): Promise<void> {
    let imported;
    try {
      imported = importConnection(target);
    } catch (error) {
      return this.ui.error((error as Error).message, "Can't open");
    }
    if (
      imported.driver !== "sqlite" ||
      Object.keys(imported.credentials).length > 0
    ) {
      return this.importFromUrl(target);
    }
    let connection = this.connections.find(
      (c) => c.driver === "sqlite" && c.options.path === imported.options.path,
    );
    if (!connection) {
      const draft = this.newDraft("sqlite");
      draft.name = imported.name;
      draft.options = { ...draft.options, ...imported.options };
      draft.credentials = "ask";
      connection = (await this.saveConnection(draft)) ?? undefined;
      if (!connection) return;
    }
    this.selectedConnectionId = connection.id;
    await this.connect(connection.id);
  }

  requestExit(): void {
    this.exitRequested = true;
  }
}

/** Drops empty strings, so cleared fields don't get saved as "". */
function cleanOptions(
  options: Record<string, OptionValue>,
): Record<string, OptionValue> {
  return Object.fromEntries(
    Object.entries(options).filter(
      ([, v]) => v !== "" && v !== undefined && v !== null,
    ),
  );
}

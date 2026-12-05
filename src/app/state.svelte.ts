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
import { log } from "../core/log.ts";
import { driverInfo, getDriver } from "../drivers/index.ts";
import {
  isRelational,
  type Cell,
  type DriverInfo,
  type ResultColumn,
  type ResultSet,
  type Session,
  type TableInfo,
} from "../drivers/types.ts";
import type { Core } from "./core.ts";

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
  group: string;
  color: string;
  readOnly: boolean;
  production: boolean;
  credentials: CredentialMode;
  options: Record<string, OptionValue>;
  /** Secrets typed into the form; empty fields keep what is already saved. */
  secrets: Credentials;
}

export interface ResultView {
  columns: ResultColumn[];
  rows: Cell[][];
  done: boolean;
  affectedRows: number | null;
  durationMs: number;
  loading: boolean;
}

export interface QueryTab {
  id: string;
  connectionId: string;
  title: string;
  sql: string;
  running: boolean;
  error: { message: string; code?: string } | null;
}

export type Overlay =
  | { kind: "palette" }
  | { kind: "help" }
  | { kind: "connection-form"; draft: ConnectionDraft }
  | null;

export type Focus = "sidebar" | "editor" | "results";

/** Rows fetched per page of a result. */
export const PAGE_SIZE = 500;

export class AppState {
  connections = $state<Connection[]>([]);
  /** Connected sessions by connection id. Class instances, so not deeply reactive. */
  readonly sessions = new SvelteMap<string, Session>();
  readonly connecting = new SvelteSet<string>();
  /** Tables and views per connected connection. */
  readonly explorer = new SvelteMap<string, TableInfo[]>();
  tabs = $state<QueryTab[]>([]);
  activeTabId = $state<string | null>(null);
  /** Results per tab id; values are replaced, never mutated, so rows aren't proxied. */
  readonly results = new SvelteMap<string, ResultView>();
  overlay = $state<Overlay>(null);
  /** Connection highlighted in the sidebar. */
  selectedConnectionId = $state<string | null>(null);
  /** Which part of the screen should have focus; the shell moves focus when this changes. */
  focus = $state<{ target: Focus; seq: number }>({ target: "sidebar", seq: 0 });
  /** `insert` while a text editor has focus. */
  mode = $state<"normal" | "insert">("normal");
  vaultLocked = $state(false);
  hasMasterPassword = $state(false);
  exitRequested = $state(false);

  #resultSets = new Map<string, ResultSet>();
  #tabCounter = 0;
  #lastActivity = Date.now();

  constructor(
    readonly core: Core,
    readonly ui: UiPort,
  ) {
    this.connections = [...core.connections.list()];
    this.selectedConnectionId = this.connections[0]?.id ?? null;
    this.#syncVault();
  }

  get activeTab(): QueryTab | undefined {
    return this.tabs.find((t) => t.id === this.activeTabId);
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

  newDraft(driver = "sqlite"): ConnectionDraft {
    const info = driverInfo(driver);
    const options: Record<string, OptionValue> = {};
    for (const field of info?.fields ?? []) {
      if (!field.secret && field.default !== undefined)
        options[field.key] = field.default;
    }
    return {
      name: "",
      driver,
      group: "",
      color: "",
      readOnly: false,
      production: false,
      credentials: this.defaultCredentialMode(),
      options,
      secrets: {},
    };
  }

  draftFor(connection: Connection): ConnectionDraft {
    return {
      id: connection.id,
      name: connection.name,
      driver: connection.driver,
      group: connection.group ?? "",
      color: connection.color ?? "",
      readOnly: connection.readOnly ?? false,
      production: connection.production ?? false,
      credentials: connection.credentials,
      options: { ...connection.options },
      secrets: {},
    };
  }

  openConnectionForm(draft: ConnectionDraft = this.newDraft()): void {
    this.overlay = { kind: "connection-form", draft };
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
    const connection: Connection = {
      id: draft.id ?? newConnectionId(),
      name: draft.name.trim(),
      driver: draft.driver,
      ...(draft.group.trim() ? { group: draft.group.trim() } : {}),
      ...(draft.color.trim() ? { color: draft.color.trim() } : {}),
      ...(draft.readOnly ? { readOnly: true } : {}),
      ...(draft.production ? { production: true } : {}),
      credentials: draft.credentials,
      options: cleanOptions(draft.options),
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
        readOnly: connection.readOnly ?? false,
      });
      this.sessions.set(id, session);
      log.info({
        event: "connect",
        connectionId: id,
        driver: connection.driver,
      });
      await this.refreshExplorer(id);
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
      this.#closeResult(tab.id);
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

  async refreshExplorer(id: string): Promise<void> {
    const session = this.sessions.get(id);
    if (!session || !isRelational(session)) return;
    try {
      const tables: TableInfo[] = [];
      for (const schema of await session.listSchemas())
        tables.push(...(await session.listTables(schema)));
      this.explorer.set(id, tables);
    } catch (error) {
      log.warn({ event: "explorer.failed", connectionId: id, err: error });
      this.ui.error((error as Error).message, "Can't list tables");
    }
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
      title: title ?? `Query ${this.#tabCounter}`,
      sql,
      running: false,
      error: null,
    };
    this.tabs.push(tab);
    this.activeTabId = tab.id;
    return this.tabs.at(-1)!;
  }

  closeTab(id = this.activeTabId): void {
    if (!id) return;
    const index = this.tabs.findIndex((t) => t.id === id);
    if (index === -1) return;
    this.#closeResult(id);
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

  /** Opens a table in a new tab and shows its rows. */
  async openTable(connectionId: string, table: TableInfo): Promise<void> {
    const name =
      table.schema && table.schema !== "main"
        ? `${quote(table.schema)}.${quote(table.name)}`
        : quote(table.name);
    const tab = this.newQueryTab(
      connectionId,
      `SELECT * FROM ${name};`,
      table.name,
    );
    if (tab) await this.runQuery(tab.id);
  }

  #closeResult(tabId: string): void {
    this.#resultSets.get(tabId)?.close();
    this.#resultSets.delete(tabId);
    this.results.delete(tabId);
  }

  async runQuery(tabId = this.activeTabId): Promise<void> {
    const tab = this.tabs.find((t) => t.id === tabId);
    if (!tab || tab.running) return;
    const sql = tab.sql.trim();
    if (!sql) return;
    const session = await this.connect(tab.connectionId);
    if (!session) return;
    if (!isRelational(session))
      return this.ui.error("This connection doesn't run SQL");

    this.#closeResult(tab.id);
    tab.running = true;
    tab.error = null;
    const started = performance.now();
    try {
      const resultSet = await session.execute(sql);
      const rows = await resultSet.fetch(PAGE_SIZE);
      this.#resultSets.set(tab.id, resultSet);
      const durationMs = performance.now() - started;
      this.results.set(tab.id, {
        columns: resultSet.columns,
        rows,
        done: resultSet.done,
        affectedRows: resultSet.affectedRows,
        durationMs,
        loading: false,
      });
      log.info({
        event: "query.run",
        connectionId: tab.connectionId,
        durationMs: Math.round(durationMs),
        rowCount: rows.length,
      });
      // schema may have changed
      if (resultSet.columns.length === 0)
        await this.refreshExplorer(tab.connectionId);
    } catch (error) {
      const e = error as { message: string; code?: string };
      tab.error = { message: e.message, code: e.code };
      log.info({
        event: "query.failed",
        connectionId: tab.connectionId,
        err: error,
      });
    } finally {
      tab.running = false;
    }
  }

  /** Fetches the next page of the tab's result. */
  async loadMore(tabId = this.activeTabId): Promise<void> {
    if (!tabId) return;
    const view = this.results.get(tabId);
    const resultSet = this.#resultSets.get(tabId);
    if (!view || !resultSet || view.done || view.loading) return;
    this.results.set(tabId, { ...view, loading: true });
    try {
      const rows = await resultSet.fetch(PAGE_SIZE);
      this.results.set(tabId, {
        ...view,
        rows: [...view.rows, ...rows],
        done: resultSet.done,
        loading: false,
      });
    } catch (error) {
      this.results.set(tabId, { ...view, done: true, loading: false });
      this.ui.error((error as Error).message, "Can't read more rows");
    }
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

function quote(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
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

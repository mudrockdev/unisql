/**
 * Saved connection credentials. See "Credentials" in ROADMAP.md.
 *
 * Every value is encrypted with one random 256-bit data key (AES-256-GCM, the connection id bound
 * as associated data) before it reaches either store. The data key itself lives in the OS keyring,
 * in credentials.key when there is no keyring, or wrapped by the master password in credentials.db.
 */
import type { Database } from "bun:sqlite";
import {
  DEFAULT_SCRYPT,
  deriveKey,
  generateDataKey,
  open,
  openText,
  packSealed,
  randomBytes,
  seal,
  unpackSealed,
  type ScryptParams,
} from "./crypto.ts";
import { openDatabase } from "./db.ts";
import { writePrivate } from "./files.ts";
import { log } from "./log.ts";
import type { DataDir } from "./paths.ts";

export type CredentialStore = "keyring" | "local";
/** Field name → secret, for example `{ password: "…" }`. */
export type Credentials = Record<string, string>;

/** The OS keyring, or a fake one in tests. */
export interface Keyring {
  get(name: string): Promise<string | null>;
  set(name: string, value: string): Promise<void>;
  delete(name: string): Promise<boolean>;
}

const SERVICE = "unisql";

/** The OS keyring through `Bun.secrets`, or null when the platform has none available. */
export async function osKeyring(): Promise<Keyring | null> {
  const keyring: Keyring = {
    get: (name) => Bun.secrets.get({ service: SERVICE, name }),
    set: (name, value) => Bun.secrets.set({ service: SERVICE, name, value }),
    delete: (name) => Bun.secrets.delete({ service: SERVICE, name }),
  };
  try {
    await keyring.get("availability-check");
    return keyring;
  } catch {
    return null;
  }
}

export class MemoryKeyring implements Keyring {
  readonly entries = new Map<string, string>();
  async get(name: string) {
    return this.entries.get(name) ?? null;
  }
  async set(name: string, value: string) {
    this.entries.set(name, value);
  }
  async delete(name: string) {
    return this.entries.delete(name);
  }
}

export class VaultLockedError extends Error {
  override name = "VaultLockedError";
  constructor() {
    super("saved credentials are locked: enter the master password");
  }
}

export class KeyringUnavailableError extends Error {
  override name = "KeyringUnavailableError";
  constructor() {
    super("the OS keyring is not available");
  }
}

type KeyLocation = "keyring" | "file" | "master";

const migrations = [
  `CREATE TABLE meta (key TEXT PRIMARY KEY, value ANY NOT NULL) STRICT;
   CREATE TABLE credentials (
     connection_id TEXT PRIMARY KEY,
     nonce BLOB NOT NULL,
     ciphertext BLOB NOT NULL,
     updated_at INTEGER NOT NULL
   ) STRICT;
   -- connections whose credentials are in the OS keyring, which can't be listed
   CREATE TABLE keyring_entries (connection_id TEXT PRIMARY KEY) STRICT;`,
];

export class Vault {
  #dataKey: Uint8Array | null = null;

  private constructor(
    private readonly db: Database,
    private readonly dir: DataDir,
    private readonly keyring: Keyring | null,
    /** Random id of this data directory; namespaces its keyring entries. */
    readonly dirId: string,
  ) {}

  static async open(dir: DataDir, keyring: Keyring | null): Promise<Vault> {
    const db = openDatabase(dir.credentialsDb, migrations);
    db.run("INSERT OR IGNORE INTO meta (key, value) VALUES ('dir_id', ?)", [
      crypto.randomUUID(),
    ]);
    const dirId = db
      .query<{ value: string }, []>(
        "SELECT value FROM meta WHERE key = 'dir_id'",
      )
      .get()!.value;
    return new Vault(db, dir, keyring, dirId);
  }

  get keyringAvailable(): boolean {
    return this.keyring !== null;
  }

  get hasMasterPassword(): boolean {
    return this.#meta("key_location") === "master";
  }

  /** True while a master password is set and hasn't been entered. */
  get locked(): boolean {
    return this.hasMasterPassword && this.#dataKey === null;
  }

  async unlock(password: string): Promise<boolean> {
    if (!this.hasMasterPassword) return true;
    const salt = this.#meta("salt") as Uint8Array;
    const params = JSON.parse(this.#meta("scrypt") as string) as ScryptParams;
    const kek = await deriveKey(password, salt, params);
    try {
      this.#dataKey = await open(
        kek,
        {
          nonce: this.#meta("wrapped_nonce") as Uint8Array,
          ciphertext: this.#meta("wrapped_key") as Uint8Array,
        },
        this.#aad("data-key"),
      );
      log.info({ event: "vault.unlock" });
      return true;
    } catch {
      log.info({ event: "vault.unlock.failed" });
      return false;
    }
  }

  /** Forgets the data key. Only has an effect when a master password is set. */
  lock(): void {
    if (!this.hasMasterPassword || !this.#dataKey) return;
    this.#dataKey.fill(0);
    this.#dataKey = null;
    log.info({ event: "vault.lock" });
  }

  /** Sets or changes the master password. Needs the vault unlocked. */
  async setMasterPassword(
    password: string,
    params: ScryptParams = DEFAULT_SCRYPT,
  ): Promise<void> {
    if (!password) throw new Error("the master password can't be empty");
    const key = await this.#key();
    const previous = this.#meta("key_location") as KeyLocation | null;
    const salt = randomBytes(16);
    const wrapped = await seal(
      await deriveKey(password, salt, params),
      key,
      this.#aad("data-key"),
    );
    this.db.transaction(() => {
      this.#setMeta("salt", salt);
      this.#setMeta("scrypt", JSON.stringify(params));
      this.#setMeta("wrapped_nonce", wrapped.nonce);
      this.#setMeta("wrapped_key", wrapped.ciphertext);
      this.#setMeta("key_location", "master");
    })();
    await this.#forgetStoredKey(previous);
    log.info({ event: "vault.master_password.set" });
  }

  /** Removes the master password; the data key goes back to the keyring or credentials.key. */
  async removeMasterPassword(): Promise<void> {
    if (!this.hasMasterPassword) return;
    const key = await this.#key();
    const location = await this.#storeKey(key);
    this.db.transaction(() => {
      this.db.run(
        "DELETE FROM meta WHERE key IN ('salt', 'scrypt', 'wrapped_nonce', 'wrapped_key')",
      );
      this.#setMeta("key_location", location);
    })();
    log.info({ event: "vault.master_password.removed" });
  }

  /** Deletes every saved credential and the data key. Used when the master password is forgotten. */
  async reset(): Promise<void> {
    const location = this.#meta("key_location") as KeyLocation | null;
    if (this.keyring) {
      for (const { connection_id } of this.db
        .query<{ connection_id: string }, []>(
          "SELECT connection_id FROM keyring_entries",
        )
        .all()) {
        await this.keyring.delete(this.#entryName(connection_id));
      }
    }
    this.db.transaction(() => {
      this.db.run("DELETE FROM credentials");
      this.db.run("DELETE FROM keyring_entries");
      this.db.run("DELETE FROM meta WHERE key != 'dir_id'");
    })();
    await this.#forgetStoredKey(location);
    this.#dataKey?.fill(0);
    this.#dataKey = null;
    log.warn({ event: "vault.reset" });
  }

  async save(
    connectionId: string,
    store: CredentialStore,
    credentials: Credentials,
  ): Promise<void> {
    const sealed = await seal(
      await this.#key(),
      JSON.stringify(credentials),
      this.#aad(`connection/${connectionId}`),
    );
    if (store === "keyring") {
      const keyring = this.#requireKeyring();
      await keyring.set(this.#entryName(connectionId), packSealed(sealed));
      this.db.transaction(() => {
        this.db.run(
          "INSERT OR IGNORE INTO keyring_entries (connection_id) VALUES (?)",
          [connectionId],
        );
        this.db.run("DELETE FROM credentials WHERE connection_id = ?", [
          connectionId,
        ]);
      })();
    } else {
      this.db.run(
        `INSERT INTO credentials (connection_id, nonce, ciphertext, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (connection_id) DO UPDATE SET nonce = excluded.nonce,
           ciphertext = excluded.ciphertext, updated_at = excluded.updated_at`,
        [connectionId, sealed.nonce, sealed.ciphertext, Date.now()],
      );
      await this.#deleteFromKeyring(connectionId);
    }
    log.info({ event: "credentials.saved", connectionId, store });
  }

  async load(
    connectionId: string,
    store: CredentialStore,
  ): Promise<Credentials | null> {
    let packed: { nonce: Uint8Array; ciphertext: Uint8Array } | null;
    if (store === "keyring") {
      const value = await this.#requireKeyring().get(
        this.#entryName(connectionId),
      );
      packed = value ? unpackSealed(value) : null;
    } else {
      packed = this.db
        .query<{ nonce: Uint8Array; ciphertext: Uint8Array }, [string]>(
          "SELECT nonce, ciphertext FROM credentials WHERE connection_id = ?",
        )
        .get(connectionId);
    }
    if (!packed) return null;
    return JSON.parse(
      await openText(
        await this.#key(),
        packed,
        this.#aad(`connection/${connectionId}`),
      ),
    ) as Credentials;
  }

  /** Deletes a connection's credentials from both stores. */
  async delete(connectionId: string): Promise<void> {
    this.db.run("DELETE FROM credentials WHERE connection_id = ?", [
      connectionId,
    ]);
    await this.#deleteFromKeyring(connectionId);
    log.info({ event: "credentials.deleted", connectionId });
  }

  async move(
    connectionId: string,
    from: CredentialStore,
    to: CredentialStore,
  ): Promise<void> {
    if (from === to) return;
    const credentials = await this.load(connectionId, from);
    if (credentials) await this.save(connectionId, to, credentials);
  }

  close(): void {
    this.#dataKey?.fill(0);
    this.#dataKey = null;
    this.db.close();
  }

  // --- internals

  /** The data key, loading or creating it as needed. */
  async #key(): Promise<Uint8Array> {
    if (this.#dataKey) return this.#dataKey;
    const location = this.#meta("key_location") as KeyLocation | null;
    if (location === "master") throw new VaultLockedError();
    if (location === "keyring") {
      const stored = await this.#requireKeyring().get(
        this.#keyringName("data-key"),
      );
      if (!stored)
        throw new Error("the data key is missing from the OS keyring");
      return (this.#dataKey = Uint8Array.fromBase64(stored));
    }
    if (location === "file") {
      const stored = (await Bun.file(this.dir.credentialsKey).text()).trim();
      return (this.#dataKey = Uint8Array.fromBase64(stored));
    }
    const key = generateDataKey();
    this.#setMeta("key_location", await this.#storeKey(key));
    return (this.#dataKey = key);
  }

  /** Puts the data key in the keyring, or credentials.key when there is no keyring. */
  async #storeKey(key: Uint8Array): Promise<KeyLocation> {
    if (this.keyring) {
      await this.keyring.set(this.#keyringName("data-key"), key.toBase64());
      return "keyring";
    }
    await writePrivate(this.dir.credentialsKey, key.toBase64() + "\n");
    log.warn({ event: "vault.key_file", reason: "no OS keyring" });
    return "file";
  }

  async #forgetStoredKey(location: KeyLocation | null): Promise<void> {
    if (location === "keyring" && this.keyring)
      await this.keyring.delete(this.#keyringName("data-key"));
    if (location === "file")
      await Bun.file(this.dir.credentialsKey)
        .delete()
        .catch(() => {});
  }

  async #deleteFromKeyring(connectionId: string): Promise<void> {
    const listed = this.db
      .query<{ n: number }, [string]>(
        "SELECT count(*) AS n FROM keyring_entries WHERE connection_id = ?",
      )
      .get(connectionId)!.n;
    if (!listed) return;
    if (this.keyring) await this.keyring.delete(this.#entryName(connectionId));
    this.db.run("DELETE FROM keyring_entries WHERE connection_id = ?", [
      connectionId,
    ]);
  }

  #requireKeyring(): Keyring {
    if (!this.keyring) throw new KeyringUnavailableError();
    return this.keyring;
  }

  #keyringName(name: string): string {
    return `${this.dirId}/${name}`;
  }

  #entryName(connectionId: string): string {
    return this.#keyringName(`connection/${connectionId}`);
  }

  #aad(purpose: string): string {
    return `unisql:${this.dirId}:${purpose}`;
  }

  #meta(key: string): string | Uint8Array | null {
    return (
      this.db
        .query<{ value: string | Uint8Array }, [string]>(
          "SELECT value FROM meta WHERE key = ?",
        )
        .get(key)?.value ?? null
    );
  }

  #setMeta(key: string, value: string | Uint8Array): void {
    this.db.run(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      [key, value],
    );
  }
}

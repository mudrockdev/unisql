import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { ScryptParams } from "../../src/core/crypto.ts";
import {
  KeyringUnavailableError,
  MemoryKeyring,
  Vault,
  VaultLockedError,
} from "../../src/core/credentials.ts";
import { tempDataDir } from "../helpers.ts";

// cheap scrypt for tests; the default is N = 2^17
const FAST: ScryptParams = { N: 1024, r: 8, p: 1 };

let tmp: ReturnType<typeof tempDataDir>;
let keyring: MemoryKeyring;
beforeEach(() => {
  tmp = tempDataDir();
  keyring = new MemoryKeyring();
});
afterEach(() => tmp.cleanup());

const secret = { password: "hunter2-marker" };

async function rawFilesContain(text: string) {
  for (const path of [tmp.credentialsDb, `${tmp.credentialsDb}-wal`]) {
    const file = Bun.file(path);
    if ((await file.exists()) && Buffer.from(await file.bytes()).includes(text))
      return true;
  }
  return false;
}

test("local store: values are encrypted on disk and round-trip", async () => {
  const vault = await Vault.open(tmp, keyring);
  await vault.save("c1", "local", secret);
  expect(await vault.load("c1", "local")).toEqual(secret);
  expect(await rawFilesContain("hunter2-marker")).toBe(false);
  // the data key went to the keyring, namespaced by the data directory id
  expect([...keyring.entries.keys()]).toEqual([`${vault.dirId}/data-key`]);
  vault.close();
});

test("keyring store: the keyring only ever sees ciphertext", async () => {
  const vault = await Vault.open(tmp, keyring);
  await vault.save("c1", "keyring", secret);
  const stored = keyring.entries.get(`${vault.dirId}/connection/c1`)!;
  expect(stored).toBeString();
  expect(stored).not.toContain("hunter2");
  expect(await vault.load("c1", "keyring")).toEqual(secret);
  vault.close();
});

test("two data directories never share keyring entries", async () => {
  const other = tempDataDir();
  const a = await Vault.open(tmp, keyring);
  const b = await Vault.open(other, keyring);
  await a.save("same-id", "keyring", { password: "a" });
  await b.save("same-id", "keyring", { password: "b" });
  expect(await a.load("same-id", "keyring")).toEqual({ password: "a" });
  expect(await b.load("same-id", "keyring")).toEqual({ password: "b" });
  a.close();
  b.close();
  other.cleanup();
});

test("ciphertext is bound to its connection id", async () => {
  const vault = await Vault.open(tmp, keyring);
  await vault.save("c1", "local", secret);
  vault.close();
  const db = new Database(tmp.credentialsDb);
  db.run("UPDATE credentials SET connection_id = 'c2'");
  db.close();
  const reopened = await Vault.open(tmp, keyring);
  expect(reopened.load("c2", "local")).rejects.toThrow(/decrypt/);
  reopened.close();
});

test("without a keyring the data key goes to credentials.key (0600)", async () => {
  const vault = await Vault.open(tmp, null);
  expect(vault.keyringAvailable).toBe(false);
  await vault.save("c1", "local", secret);
  expect(await Bun.file(tmp.credentialsKey).exists()).toBe(true);
  if (process.platform !== "win32") {
    expect((await Bun.file(tmp.credentialsKey).stat()).mode & 0o777).toBe(
      0o600,
    );
  }
  expect(vault.save("c2", "keyring", secret)).rejects.toThrow(
    KeyringUnavailableError,
  );
  vault.close();
  const reopened = await Vault.open(tmp, null);
  expect(await reopened.load("c1", "local")).toEqual(secret);
  reopened.close();
});

test("master password: set, lock, unlock, change, remove", async () => {
  const vault = await Vault.open(tmp, keyring);
  await vault.save("c1", "local", secret);
  await vault.setMasterPassword("correct horse", FAST);
  expect(vault.hasMasterPassword).toBe(true);
  // the plain data key left the keyring
  expect(keyring.entries.has(`${vault.dirId}/data-key`)).toBe(false);
  vault.close();

  const locked = await Vault.open(tmp, keyring);
  expect(locked.locked).toBe(true);
  expect(locked.load("c1", "local")).rejects.toThrow(VaultLockedError);
  expect(await locked.unlock("wrong")).toBe(false);
  expect(await locked.unlock("correct horse")).toBe(true);
  expect(await locked.load("c1", "local")).toEqual(secret);

  await locked.setMasterPassword("battery staple", FAST);
  locked.lock();
  expect(await locked.unlock("correct horse")).toBe(false);
  expect(await locked.unlock("battery staple")).toBe(true);

  await locked.removeMasterPassword();
  expect(locked.hasMasterPassword).toBe(false);
  locked.close();
  const open = await Vault.open(tmp, keyring);
  expect(open.locked).toBe(false);
  expect(await open.load("c1", "local")).toEqual(secret);
  open.close();
});

test("moving between stores, deleting, and reset", async () => {
  const vault = await Vault.open(tmp, keyring);
  await vault.save("c1", "local", secret);
  await vault.move("c1", "local", "keyring");
  expect(await vault.load("c1", "local")).toBeNull();
  expect(await vault.load("c1", "keyring")).toEqual(secret);

  await vault.save("c2", "local", secret);
  await vault.delete("c1");
  expect(keyring.entries.has(`${vault.dirId}/connection/c1`)).toBe(false);

  await vault.save("c3", "keyring", secret);
  await vault.setMasterPassword("forgotten", FAST);
  await vault.reset();
  expect(vault.hasMasterPassword).toBe(false);
  expect(keyring.entries.size).toBe(0);
  expect(await vault.load("c2", "local")).toBeNull();
  // usable again after a reset, with a new data key
  await vault.save("c4", "local", secret);
  expect(await vault.load("c4", "local")).toEqual(secret);
  vault.close();
});

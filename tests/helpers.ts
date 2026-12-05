import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { dataDir, ensureDataDir, type DataDir } from "../src/core/paths.ts";

/** A fresh data directory in the system temp dir, like `UNISQL_DIR=…` would give. */
export function tempDataDir(): DataDir & { cleanup(): void } {
  const root = mkdtempSync(join(tmpdir(), "unisql-test-"));
  return Object.assign(ensureDataDir(dataDir(root)), {
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  });
}

import { Database } from "bun:sqlite";
import { boot, type Core } from "../src/app/core.ts";
import { MemoryKeyring, type Keyring } from "../src/core/credentials.ts";
import type { UiPort } from "../src/app/state.svelte.ts";

/** A booted core in a temporary data directory, with an in-memory keyring and no log file. */
export async function testCore(keyring: Keyring | null = new MemoryKeyring()) {
  const tmp = tempDataDir();
  const core = await boot({
    root: tmp.root,
    logging: false,
    keyring,
    // no sockets unless a test adds some
    sockets: { postgresDirs: [], mysqlPaths: [] },
  });
  return Object.assign(core, {
    cleanup() {
      core.close();
      tmp.cleanup();
    },
  }) satisfies Core & { cleanup(): void };
}

/** A UiPort that answers prompts from a queue and records everything shown. */
export class FakeUi implements UiPort {
  answers: (string | null)[] = [];
  confirmAnswer = true;
  prompts: string[] = [];
  messages: { kind: string; text: string }[] = [];
  async prompt(message: string) {
    this.prompts.push(message);
    return this.answers.length ? this.answers.shift()! : null;
  }
  async confirm() {
    return this.confirmAnswer;
  }
  info(text: string) {
    this.messages.push({ kind: "info", text });
  }
  success(text: string) {
    this.messages.push({ kind: "success", text });
  }
  error(text: string, title?: string) {
    this.messages.push({
      kind: "error",
      text: title ? `${title}: ${text}` : text,
    });
  }
  get errors() {
    return this.messages.filter((m) => m.kind === "error").map((m) => m.text);
  }
}

/** A SQLite file with a `users` table of `count` rows. */
export function sampleDatabase(path: string, count = 1200): string {
  const db = new Database(path, { create: true });
  db.run(
    "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, note TEXT)",
  );
  db.run("CREATE VIEW user_names AS SELECT name FROM users");
  const insert = db.prepare("INSERT INTO users (name, note) VALUES (?, ?)");
  db.transaction(() => {
    for (let i = 1; i <= count; i++)
      insert.run(`user ${i}`, i % 3 === 0 ? null : `note ${i}`);
  })();
  db.close();
  return path;
}

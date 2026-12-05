/**
 * Everything the UI needs from the core, created once at startup.
 */
import { ConnectionStore } from "../core/connections.ts";
import { osKeyring, Vault, type Keyring } from "../core/credentials.ts";
import { initLogging, log } from "../core/log.ts";
import {
  dataDir,
  ensureDataDir,
  resolveDataDir,
  type DataDir,
} from "../core/paths.ts";
import { parseSize, readSettings, type Settings } from "../core/settings.ts";
import { VERSION } from "../version.ts";

export interface Core {
  dir: DataDir;
  settings: Settings;
  connections: ConnectionStore;
  vault: Vault;
  close(): void;
}

export interface BootOptions {
  root?: string;
  debug?: boolean;
  /** Skip the log file (tests). */
  logging?: boolean;
  /** Override the OS keyring (tests); `null` means no keyring. */
  keyring?: Keyring | null;
}

export async function boot(options: BootOptions = {}): Promise<Core> {
  const dir = ensureDataDir(dataDir(options.root ?? resolveDataDir()));
  const settings = await readSettings(dir.settings);
  if (options.logging !== false) {
    initLogging({
      dir: dir.logs,
      maxSize: parseSize(settings.logging.maxSize),
      debug: options.debug,
    });
  }
  const keyring =
    options.keyring !== undefined ? options.keyring : await osKeyring();
  const vault = await Vault.open(dir, keyring);
  const connections = await ConnectionStore.load(dir.connections);
  log.info({
    event: "app.start",
    version: VERSION,
    platform: process.platform,
    keyring: keyring !== null,
    connections: connections.list().length,
  });
  return {
    dir,
    settings,
    connections,
    vault,
    close() {
      vault.close();
      log.info({ event: "app.exit" });
    },
  };
}

import { homedir } from "os";
import { join, resolve } from "path";
import { ensurePrivateDir } from "./files.ts";

/** Paths inside the data directory. See "Data directory" in ROADMAP.md. */
export interface DataDir {
  root: string;
  settings: string;
  connections: string;
  keybindings: string;
  themes: string;
  queries: string;
  plugins: string;
  credentialsDb: string;
  credentialsKey: string;
  stateDb: string;
  session: string;
  logs: string;
}

/** `$UNISQL_DIR`, else `~/.local/share/unisql` (`%LOCALAPPDATA%\unisql` on Windows). */
export function resolveDataDir(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (env.UNISQL_DIR) return resolve(env.UNISQL_DIR);
  if (platform === "win32") {
    return join(
      env.LOCALAPPDATA || join(homedir(), "AppData", "Local"),
      "unisql",
    );
  }
  return join(env.HOME || homedir(), ".local", "share", "unisql");
}

export function dataDir(root: string): DataDir {
  return {
    root,
    settings: join(root, "settings.json"),
    connections: join(root, "connections.json"),
    keybindings: join(root, "keybindings.json"),
    themes: join(root, "themes"),
    queries: join(root, "queries"),
    plugins: join(root, "plugins"),
    credentialsDb: join(root, "credentials.db"),
    credentialsKey: join(root, "credentials.key"),
    stateDb: join(root, "state.db"),
    session: join(root, "session.json"),
    logs: join(root, "logs"),
  };
}

/** Creates the directory (0700) and its subdirectories if they are missing. */
export function ensureDataDir(dir: DataDir): DataDir {
  for (const path of [dir.root, dir.themes, dir.queries, dir.plugins, dir.logs])
    ensurePrivateDir(path);
  return dir;
}

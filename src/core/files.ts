// fs only for what Bun has no API for: creating a file or directory with a mode
// (Bun.write ignores `mode` as of Bun 1.4.5), rename, and listing sockets (Bun.Glob skips them).
import { closeSync, mkdirSync, openSync, renameSync } from "fs";
import { readdir } from "fs/promises";

/**
 * Names in a directory, sockets included: `Bun.Glob` leaves sockets out (Bun 1.4.5). Empty when
 * the directory can't be read.
 */
export async function listDirectory(path: string): Promise<string[]> {
  try {
    return await readdir(path);
  } catch {
    return [];
  }
}

/** Creates a directory (and parents) with 0700 permissions if it is missing. */
export function ensurePrivateDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
}

/** Creates an empty 0600 file if it doesn't exist yet. Existing files keep their content and mode. */
export function touchPrivate(path: string): void {
  closeSync(openSync(path, "a", 0o600));
}

/**
 * Writes a 0600 file through a temporary file and a rename, so a crash never leaves half a file.
 */
export async function writePrivate(
  path: string,
  data: string | Uint8Array,
): Promise<void> {
  const tmp = `${path}.${process.pid}.tmp`;
  closeSync(openSync(tmp, "w", 0o600));
  try {
    await Bun.write(tmp, data);
    renameSync(tmp, path);
  } catch (error) {
    await Bun.file(tmp)
      .delete()
      .catch(() => {});
    throw error;
  }
}

export class ConfigError extends Error {
  override name = "ConfigError";
}

export interface VersionedFile<T> {
  /** Current version written by this build. */
  version: number;
  /** `migrations[n]` turns a version `n + 1` document into version `n + 2`. */
  migrations: ((doc: any) => any)[];
  defaults: () => T;
  /** Fills in missing fields and checks types; throws ConfigError on bad input. */
  normalize: (doc: any) => T;
}

/**
 * Reads a versioned JSON file, migrating older versions. A missing file gives the defaults.
 * A file written by a newer unisql is refused instead of being misread.
 */
export async function readVersioned<T>(
  path: string,
  spec: VersionedFile<T>,
): Promise<T> {
  const file = Bun.file(path);
  if (!(await file.exists())) return spec.defaults();
  let doc: any;
  try {
    doc = JSON.parse(await file.text());
  } catch {
    throw new ConfigError(`${path} is not valid JSON`);
  }
  if (typeof doc !== "object" || doc === null)
    throw new ConfigError(`${path} is not a JSON object`);
  let version = typeof doc.version === "number" ? doc.version : 1;
  if (version > spec.version) {
    throw new ConfigError(
      `${path} was written by a newer version of unisql (file version ${version}, this build reads up to ${spec.version})`,
    );
  }
  while (version < spec.version) {
    doc = spec.migrations[version - 1]!(doc);
    version++;
  }
  return spec.normalize({ ...doc, version });
}

export function writeVersioned<T extends object>(
  path: string,
  spec: VersionedFile<T>,
  value: T,
): Promise<void> {
  return writePrivate(
    path,
    JSON.stringify({ version: spec.version, ...value }, null, 2) + "\n",
  );
}

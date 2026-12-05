import {
  ConfigError,
  readVersioned,
  writeVersioned,
  type VersionedFile,
} from "./files.ts";

export interface Settings {
  logging: {
    /** Upper limit for the whole logs/ directory: bytes, or a string like "256MB". */
    maxSize: number | string;
  };
  credentials: {
    /** Lock the master password again after this many idle minutes; 0 never locks. */
    lockAfterMinutes: number;
  };
  history: {
    /** Statements kept per connection; older ones are deleted. 0 keeps none. */
    maxEntries: number;
  };
}

export const DEFAULT_LOG_MAX_SIZE = "256MB";

export const settingsFile: VersionedFile<Settings> = {
  version: 1,
  migrations: [],
  defaults: () => ({
    logging: { maxSize: DEFAULT_LOG_MAX_SIZE },
    credentials: { lockAfterMinutes: 15 },
    history: { maxEntries: 5000 },
  }),
  normalize(doc) {
    const defaults = settingsFile.defaults();
    const maxSize = doc.logging?.maxSize ?? defaults.logging.maxSize;
    parseSize(maxSize); // validate
    const lockAfterMinutes =
      doc.credentials?.lockAfterMinutes ??
      defaults.credentials.lockAfterMinutes;
    if (typeof lockAfterMinutes !== "number" || lockAfterMinutes < 0) {
      throw new ConfigError(
        "settings.json: credentials.lockAfterMinutes must be a number ≥ 0",
      );
    }
    const maxEntries = doc.history?.maxEntries ?? defaults.history.maxEntries;
    if (!Number.isInteger(maxEntries) || maxEntries < 0) {
      throw new ConfigError(
        "settings.json: history.maxEntries must be a whole number ≥ 0",
      );
    }
    return {
      logging: { maxSize },
      credentials: { lockAfterMinutes },
      history: { maxEntries },
    };
  },
};

export const readSettings = (path: string) => readVersioned(path, settingsFile);
export const writeSettings = (
  path: string,
  settings: Settings,
): Promise<void> => writeVersioned(path, settingsFile, settings);

const UNITS: Record<string, number> = {
  B: 1,
  KB: 1024,
  MB: 1024 ** 2,
  GB: 1024 ** 3,
};

/** `1048576`, `"512KB"`, `"256MB"`, `"1GB"` → bytes. */
export function parseSize(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0)
    return Math.floor(value);
  if (typeof value === "string") {
    const match = /^\s*(\d+(?:\.\d+)?)\s*(B|KB|MB|GB)?\s*$/i.exec(value);
    if (match) {
      const bytes = Number(match[1]) * UNITS[(match[2] ?? "B").toUpperCase()]!;
      if (bytes > 0) return Math.floor(bytes);
    }
  }
  throw new ConfigError(
    `invalid size ${JSON.stringify(value)}: use bytes or a string like "256MB"`,
  );
}

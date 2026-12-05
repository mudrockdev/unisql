/**
 * Logging. The rule: logs never contain credentials or the user's data (query text, values, engine
 * error messages). Log structured fields, never interpolated strings. See "Logging" in ROADMAP.md.
 */
import { join } from "path";
import pino, { type DestinationStream, type Logger } from "pino";
import { DriverError } from "../drivers/errors.ts";

/** Field names whose values are never written, at any depth pino can match. */
const SENSITIVE = [
  "password",
  "passphrase",
  "token",
  "secret",
  "masterPassword",
  "dataKey",
  "credentials",
  "sql",
  "query",
  "params",
  "value",
  "values",
  "row",
  "rows",
  "url",
];

export function createLogger(stream: DestinationStream, debug = false): Logger {
  return pino(
    {
      level: debug ? "debug" : "info",
      base: { pid: process.pid },
      redact: {
        paths: SENSITIVE.flatMap((k) => [k, `*.${k}`, `*.*.${k}`]),
        censor: "[redacted]",
      },
      serializers: {
        err: (error: unknown) =>
          error instanceof DriverError
            ? { type: error.name, code: error.code }
            : // unisql's own errors: messages are written by us and never include user data
              {
                type: (error as Error)?.name,
                message: (error as Error)?.message,
                stack: (error as Error)?.stack,
              },
      },
    },
    stream,
  );
}

/** The app-wide logger. Disabled until `initLogging` runs (for example in unit tests). */
export let log: Logger = pino({ enabled: false });
let transport: ReturnType<typeof pino.transport> | undefined;

/** pino-roll keeps up to 8 files (`unisql.N.log`) of `maxSize / 8` each: 256 MB by default. */
export function initLogging(options: {
  dir: string;
  maxSize: number;
  debug?: boolean;
}): Logger {
  transport = pino.transport({
    target: "pino-roll",
    options: {
      file: join(options.dir, "unisql"),
      extension: ".log",
      size: `${Math.max(1, Math.floor(options.maxSize / 8 / 1024))}k`,
      limit: { count: 7, removeOtherLogFiles: true },
      mkdir: true,
      mode: 0o600,
    },
  });
  return (log = createLogger(transport, options.debug));
}

/** Waits until the transport has written everything, then disables logging. */
export async function closeLogging(): Promise<void> {
  const t = transport;
  transport = undefined;
  log = pino({ enabled: false });
  if (t) await new Promise((resolve) => t.once("close", resolve).end());
}

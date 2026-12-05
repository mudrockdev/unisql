import { parseArgs } from "util";
import { VERSION } from "./version.ts";

export interface CliOptions {
  debug: boolean;
  /** A connection URL or SQLite file to open right away. */
  target?: string;
}

export type CliResult =
  | { kind: "run"; options: CliOptions }
  | { kind: "exit"; code: number; output: string; stream: "stdout" | "stderr" };

export const HELP = `unisql ${VERSION}
A keyboard-first terminal UI for relational, document and key-value databases.

Usage:
  unisql [options] [url | file]

Arguments:
  url | file       open a connection URL (postgres://, mysql://, redis://, mongodb://, …)
                   or a SQLite file right away

Options:
  -d, --debug      write debug-level logs
  -v, --version    print the version and exit
  -h, --help       print this help and exit

Environment:
  UNISQL_DIR       data directory (default: ~/.local/share/unisql,
                   %LOCALAPPDATA%\\unisql on Windows)
  NO_COLOR         disable colors

Keys:
  ctrl+p           command palette
  ?                all keybindings
`;

export function parseCli(argv: string[]): CliResult {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        debug: { type: "boolean", short: "d" },
        version: { type: "boolean", short: "v" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    return {
      kind: "exit",
      code: 2,
      stream: "stderr",
      output: `unisql: ${(error as Error).message}\nRun "unisql --help" for usage.\n`,
    };
  }
  const { values, positionals } = parsed;
  if (values.help)
    return { kind: "exit", code: 0, stream: "stdout", output: HELP };
  if (values.version)
    return { kind: "exit", code: 0, stream: "stdout", output: `${VERSION}\n` };
  if (positionals.length > 1) {
    return {
      kind: "exit",
      code: 2,
      stream: "stderr",
      output: `unisql: expected at most one url or file, got ${positionals.length}\n`,
    };
  }
  return {
    kind: "run",
    options: { debug: values.debug ?? false, target: positionals[0] },
  };
}

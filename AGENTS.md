# AGENTS.md

unisql is a keyboard-first terminal UI for relational, document and key-value databases, built with
Bun, Svelte 5 and mudui. [ROADMAP.md](ROADMAP.md) is the plan and the source of truth for design
decisions; read the relevant section before changing a subsystem.

## Commands

```sh
bun test            # all tests
bun dev             # run with ./dev-data as the data directory, restarting on changes
bun start           # run the app with your real data directory
bun run format      # format
bun check           # type check
```

The integration suite (`tests/integration/`) runs against real servers. Each engine has a Docker
Compose file with seed data; start it and set the URL from the comment at the top of the file:

```sh
docker compose -f docker-compose-postgres.yaml up -d --wait
UNISQL_TEST_POSTGRES=postgres://unisql:unisql@localhost:15432/unisql bun test tests/integration
```

Engines whose `UNISQL_TEST_*` variable isn't set are skipped. CI runs every tested version.

`bun dev` never touches your real data: it sets `UNISQL_DIR=./dev-data` (git-ignored).

## Bun first

Use Bun's built-in APIs before anything else. Reach for Node's built-in modules or npm packages only when
Bun has no equivalent, and leave a comment saying why.

| Need                       | Use                                                           |
| -------------------------- | ------------------------------------------------------------- |
| Read a file                | `Bun.file(path).text()` / `.json()` / `.bytes()`              |
| Write a file               | `Bun.write(path, data)`; private files via `writePrivate`     |
| Exists, size, stat, delete | `Bun.file(path).exists()` / `.size` / `.stat()` / `.delete()` |
| List a directory           | `new Bun.Glob(pattern).scan({ cwd })`                         |
| Incremental writes         | `Bun.file(...).writer()` (a `FileSink`)                       |
| SQLite                     | `bun:sqlite`                                                  |
| PostgreSQL, MySQL, MariaDB | `Bun.SQL`                                                     |
| Redis, Valkey              | `Bun.RedisClient`                                             |
| OS keyring                 | `Bun.secrets`                                                 |
| Child processes            | `Bun.spawn`                                                   |
| Hashing                    | `Bun.CryptoHasher`, `Bun.hash`                                |
| Encryption                 | Web Crypto (`crypto.subtle`); `crypto` only for `scrypt`      |
| Tests                      | `bun:test`                                                    |
| Type check                 | `bun check` (no `tsc`)                                        |

Known gaps (Bun 1.4.5) where `fs` is still needed. They are wrapped in
[`src/core/files.ts`](src/core/files.ts); use the helpers instead of calling `fs` again:

- `Bun.write` ignores its `mode` option, so a new file gets the default permissions. Create private
  files with `touchPrivate` / `writePrivate` (0600) and directories with `ensurePrivateDir` (0700).
- There is no rename (atomic writes) and no mkdir.
- `Bun.file(path).writer()` truncates. To append, open the file with `fs` in `"a"` mode and
  pass the descriptor to `Bun.file(fd).writer()`.

Import Node's built-in modules by their bare name, never with the `node:` prefix:

```ts
import { join } from "path"; // not "node:path"
import { homedir } from "os"; // not "node:os"
```

New dependencies need a reason Bun can't cover. At 1.0 the only runtime packages are `mongodb`,
`pino`, `pino-roll` (log rotation) and the UI stack (`svelte`, `mudui`). Everything is bundled into the executable, so they go
in `devDependencies`.

## Rules

- **Never log sensitive data.** No credentials, query or command text, parameters, row / document /
  key values, clipboard contents or engine error messages, at any level. Log structured fields
  (`log.info({ event: "connect", connectionId })`), never interpolated strings. Wrap engine errors in
  `DriverError`, whose message is never logged (only its `code`). See "Logging" in ROADMAP.md.
- **Credentials never go into `connections.json`.** They are encrypted by the `Vault`
  (`src/core/credentials.ts`) and stored in the OS keyring or `credentials.db`.
- **Everything lives in the data directory** (`UNISQL_DIR`, else `~/.local/share/unisql`). Don't
  read or write anywhere else. Tests use `tempDataDir()` from `tests/helpers.ts`.
- **unisql's own SQLite databases** go through `openDatabase` (`src/core/db.ts`): migrations are SQL
  strings in the source, versioned with `PRAGMA user_version`. No ORM.
- **Every action is a command** (`src/app/commands.ts`) with an id; keybindings and the palette
  point at commands, never at code. Logic lives in `AppState`, which talks to the user only through
  `UiPort`, so it can be tested without a terminal.
- **Don't name a Svelte variable or prop `state`**: inside that component `$state` would then mean
  a store subscription to it. The app state is `appState`.
- **English only.** No translations, no AI features.

## Layout

```
src/main.ts    entry point: CLI flags, boot, render
src/core/      data directory, config files, local databases, logging, credentials, connections
src/drivers/   the Driver interface (types.ts), the engine catalog and built-in drivers
src/app/       app state and actions (state.svelte.ts), commands, keybindings
src/ui/        Svelte components; they read AppState and call its methods
tests/         bun:test; mirrors src/. UI tests render into mudui's virtual terminal
```

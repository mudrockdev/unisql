# Roadmap

unisql is a keyboard-first terminal UI for relational, document and key-value databases, with
external plugins for adding drivers and features.

This document covers the road to 1.0. Versions before 1.0 may break the files in the data
directory, keybindings and the plugin protocol between minor releases. Every breaking change is
listed in the release notes.

## Goals for 1.0

**Databases supported at 1.0** (all first-party, shipped in the single executable):

| Engine     | Data model | Driver                 | Versions tested |
| ---------- | ---------- | ---------------------- | --------------- |
| PostgreSQL | relational | `Bun.SQL`              | 13 – 18         |
| MySQL      | relational | `Bun.SQL`              | 8.0, 8.4, 9.x   |
| MariaDB    | relational | `Bun.SQL` (MySQL wire) | 10.6, 10.11, 11 |
| SQLite     | relational | `bun:sqlite`           | 3.x (bundled)   |
| Redis      | key-value  | `Bun.RedisClient`      | 7.x, 8.x        |
| Valkey     | key-value  | `Bun.RedisClient`      | 8.x, 9.x        |
| MongoDB    | document   | `mongodb` (bundled)    | 6.0, 7.0, 8.0   |

**Principles**

- **One tool, three data models.** The UI adapts to the model: a table grid for rows, a document view
  for documents, a key browser with type-aware editors for key-value stores. It doesn't force
  documents or keys into a table.
- **Keyboard first, mouse friendly.** Every action can be reached from the keyboard and the command
  palette. Mouse and scroll wheel work where the terminal supports them.
- **Built-in drivers use the plugin interface.** First-party drivers implement the same driver
  interface that plugins implement over the wire. If a plugin can't do something a built-in driver
  can, the interface needs fixing.
- **Plugins in any language.** A plugin is an executable that speaks JSON-RPC 2.0 over stdin/stdout.
  The TypeScript SDK is optional.
- **Safe by default.** Saved credentials are always encrypted, whether they go to the OS keyring or
  the local credential store, and an optional master password protects them further. Destructive
  statements ask for confirmation.
- **Bun first.** Use Bun's built-in APIs before adding a dependency: `Bun.SQL`, `bun:sqlite`,
  `Bun.RedisClient`, `Bun.secrets`, `Bun.file` / `Bun.write`, `Bun.spawn` for plugins, `Bun.Glob`,
  `Bun.CryptoHasher` for plugin checksums, Web Crypto and Bun's `crypto` module for encryption, and
  `bun test`. A package is added only when Bun has nothing equivalent. At 1.0 that is the MongoDB
  driver, pino and pino-roll, and the UI stack (Svelte, mudui).
- **Logs never contain sensitive data.** No credentials, and none of the user's data (see
  [Logging](#logging)).
- **Single binary, no runtime.** Executables for Linux, macOS and Windows, plus the npm package for
  Bun users.

**Non-goals for 1.0:** a GUI, an ORM or migration framework for the user's databases, user/role
administration, cluster management, and visual tools that don't work in a terminal (ER diagrams,
drag-and-drop query builders).

**Not planned at all:** AI features of any kind, and translations. The UI is English only.

## Architecture

```
┌──────────────────────────── UI (Svelte 5 + mudui) ────────────────────────────┐
│ sidebar │ tabs: editor / grid / document view / key view │ status bar         │
└──────────────────────────────────────┬────────────────────────────────────────┘
                                       │ commands, keybindings, events
┌──────────────────────────────────────┴────────────────────────────────────────┐
│ core: connections, sessions, queries, history, settings, credentials, logs    │
└──────────────────────────────────────┬────────────────────────────────────────┘
                                       │ Driver interface (TypeScript)
          ┌────────────────────────────┼─────────────────────────────┐
   built-in drivers           plugin host (RPC adapter)        future in-process
   pg, mysql, mariadb,        spawns plugin executables,       extension points
   sqlite, redis,             JSON-RPC 2.0 over stdio          (themes, exporters)
   valkey, mongodb
```

### Driver interface

The driver interface is split by data model:

- **Common:** `connect`, `ping`, `disconnect`, `cancel`, `capabilities`, `listDatabases`, server info.
- **Relational:** schemas, tables, views, columns, keys, indexes, routines, triggers; `execute` that
  streams results and supports cancellation; DDL helpers; `explain`.
- **Document:** collections, indexes, `find` (filter / projection / sort / skip / limit),
  `aggregate`, insert / update / replace / delete, schema sampling.
- **Key-value:** `scan` (pattern, type, cursor), `type` / `ttl` / `memoryUsage` per key, type-specific
  reads and writes (string, hash, list, set, sorted set, stream, JSON), raw command execution.

Drivers declare **capabilities** (schemas, views, routines, transactions, explain, read-only
enforcement, TLS, SSH, unix sockets, …). The UI shows only what a driver declares.

### Plugin protocol (v1)

- Newline-delimited JSON-RPC 2.0 on stdin/stdout. Plugins log to stderr, and unisql collects it
  into its own log. Plugins must follow the same logging rule as unisql, and the host also replaces
  any credential values it passed to the plugin with `[redacted]` before writing stderr to the log.
- A `plugin.json` manifest gives the id, name, version, kind (`driver`, `theme`, `exporter`,
  `command`), the executable for each platform, the data model, capabilities, connection form fields
  and the protocol version.
- A `handshake` call agrees on the protocol version and capabilities. `$/cancel` cancels a request
  and `$/progress` reports progress on a long request.
- One process per plugin per session, started lazily. The plugin exits when stdin reaches EOF.
  Requests have timeouts. A plugin that crashes is restarted, and its failure stays inside the
  connections that use it.
- Plugins are found in `plugins/` in the [data directory](#data-directory).

### Data directory

Everything unisql stores lives in one directory:

1. `$UNISQL_DIR`, if set. A relative path is resolved from the current directory.
2. Otherwise `$HOME/.local/share/unisql` (`%LOCALAPPDATA%\unisql` on Windows).

```sh
UNISQL_DIR=./unisqldata ./unisql    # try a build without touching your real data
```

The directory is created with `0700` permissions on first start. The test suite gives each test its
own `UNISQL_DIR` in a temporary directory.

```
unisql/
├── settings.json       settings
├── connections.json    saved connections, never with credentials in them
├── keybindings.json    user keybindings
├── themes/             user themes
├── queries/            saved queries and snippets, as .sql files
├── plugins/            installed plugins
├── credentials.db      encrypted credentials (SQLite)
├── credentials.key     data key, only when there is no OS keyring and no master password
├── state.db            query history (SQLite)
├── session.json        open tabs, editor contents and layout
└── logs/               pino log files
```

Settings, connections, keybindings, themes and saved queries are plain files, so they can be edited by
hand, diffed and kept in dotfiles. Credentials and history are separate databases, so clearing
history never touches saved credentials. Files that hold credentials or user data (`credentials.db`,
`credentials.key`, `state.db`, `session.json`) are created with `0600` permissions.

Environment variables all start with `UNISQL_`. Each one is listed in `unisql --help`.

### Credentials

When a connection is saved with credentials (passwords, SSH key passphrases, TLS key passwords),
unisql asks where to keep them:

- **OS keyring** via `Bun.secrets` (macOS Keychain, Secret Service / libsecret, Windows Credential
  Manager).
- **Local credential store**, `credentials.db` in the data directory.

The user can also choose not to save them and be asked on each connect, and can later move a
connection's credentials from one store to the other.

Values are encrypted with a random 256-bit data key before they are written to either store
(AES-256-GCM, a fresh nonce per value, the connection id bound as associated data). Where the data
key lives depends on the master password:

- **Without a master password**, the data key is kept in the OS keyring. If no keyring is
  available it goes in `credentials.key` next to `credentials.db`, and unisql says that this only
  protects against the database file leaking on its own.
- **With a master password** (optional, can be set, changed or removed at any time), the data key is
  wrapped with a key derived from the password with scrypt and stored in `credentials.db`, whichever
  store the credentials themselves are in. unisql asks for the password once per session, and
  can lock again after an idle timeout. Changing it re-wraps the data key, and removing it moves the
  data key back to the keyring (or `credentials.key`). Neither re-encrypts the stored values.

There is no recovery for a forgotten master password. A reset deletes the saved credentials, and
they have to be entered again.

The OS keyring is shared by every data directory, so keyring entries are named after a random id
that each data directory gets when it is created. A test run with `UNISQL_DIR=./unisqldata` never
reads or overwrites the keyring entries of the real data directory.

### Local databases

`credentials.db` and `state.db` use SQLite through `bun:sqlite`. There is no ORM or query builder
(Drizzle and similar were considered): the schema is a few tables, FTS5 tables, triggers and pragmas
need raw SQL anyway, and migrations must work inside the compiled executable without reading files
from disk. `db.query<Row, Params>()` gives typed, cached prepared statements.

- **Opening:** WAL mode, a `busy_timeout` so several unisql instances can share the files, `STRICT`
  tables.
- **Migrations:** an ordered list of SQL strings in the source, applied in one transaction, with the
  version in `PRAGMA user_version`. A database written by a newer unisql is refused with a clear
  error instead of being changed.
- **`credentials.db`:** `meta` (the data directory id, where the data key is, and with a master
  password the wrapped data key, scrypt salt and parameters), `credentials` (connection id, nonce,
  ciphertext of all the connection's secret fields, updated at) and `keyring_entries` (which
  connections are in the OS keyring, since the keyring can't be listed).
- **`state.db`:** `history` (connection id, database, text, started at, duration, row count, error
  code) and an FTS5 index over the text, kept in sync with triggers. CI checks that FTS5 is available
  in `bun:sqlite` on Linux, macOS and Windows; if it isn't on one of them, search falls back to
  `LIKE` there.

**History holds query text,** which the logging rules treat as sensitive. It is the user's own data and
stays on their machine, but:

- the number of entries kept per connection is capped (a setting)
- each connection can turn history off
- a command clears history for one connection or all of them

### Logging

Logs are written with [pino](https://getpino.io) as JSON lines to `logs/` in the
[data directory](#data-directory). The default level is `info`; `--debug` lowers it to `debug`.

- **Size limit:** pino's [pino-roll](https://www.npmjs.com/package/pino-roll) transport keeps up to
  8 files (`unisql.N.log`), each up to 1/8 of the limit, so the log directory stays under **256 MB**
  by default. The limit is the `logging.maxSize` setting.
- **Bundling:** the transport runs in a worker thread that loads pino-roll by name. The executable
  and the npm bundle ship those worker files and point pino at them (`build.ts`).

**Never logged, at any level, including `--debug`:**

- passwords, SSH passphrases, TLS key passwords, tokens, the master password and encryption keys
- connection URLs with their credentials (they are logged with the credentials removed)
- query and command text and their parameters, since literals can hold user data
- row, document and key values, and clipboard contents
- the text of engine error messages, since they can quote data (for example a duplicate key value).
  The error code and class are logged; the full message is only shown in the UI

**What is logged:** events (connect, disconnect, plugin start and exit), the connection id and
driver, timings, row counts, error codes and stack traces from unisql's own code.

**How it's enforced:** log calls take structured fields, never interpolated strings. pino's `redact`
option covers known secret paths as a safety net. In CI, the integration suite runs with marker
values as passwords, query literals and stored data, and fails if any marker shows up in a log
file.

## Milestones

Each milestone ends with a tagged release. A milestone is done when its exit criteria pass in CI.

### 0.1 — Foundations

- [x] App shell: sidebar, tab area, status bar, toasts, dialogs, resize handling
- [x] Command system: every action is a named command, reachable from the command palette
- [x] Keybinding layer with defaults, modes (normal / insert) and a help overlay
- [x] Data directory: `UNISQL_DIR` or `$HOME/.local/share/unisql` (`%LOCALAPPDATA%\unisql` on
      Windows), created with `0700`; versioned config files with migrations
- [x] Local database layer on `bun:sqlite`: open with the standard pragmas, `user_version`
      migrations, refuse databases from newer versions
- [x] Connection manager: create, edit, duplicate, delete, test
- [x] Import connections from URLs (`postgres://`, `mysql://`, `redis://`, `rediss://`,
      `mongodb://`, `mongodb+srv://`, file paths)
- [x] Saved credentials: choose OS keyring or local SQLite store per connection, or don't save and
      ask on each connect; values encrypted in both stores
- [x] Optional master password: set, change, remove, lock on idle; reset flow that clears saved
      credentials
- [x] Move a connection's credentials between the keyring and the local store
- [x] Draft of the `Driver` interface and capability model
- [x] SQLite driver (no server needed, so it's first): open, list tables, run a query, show rows
- [x] Logging with pino and pino-roll: rotation with a 256 MB default limit, `--debug`, redaction, and the CI check
      that logs never contain sensitive data
- [x] `--version`, `--help`
- [x] CI on every push: format check, type check, tests
- [x] Docker Compose files for local testing, one per engine (`docker-compose-postgres.yaml`,
      `docker-compose-valkey.yaml`, …), each with seed data that covers the engine's types and
      objects. A file is added when work on its driver starts, and CI runs the integration suite
      against all of them

**Exit criteria:** open a SQLite file, browse its tables, run `SELECT` and page through the result.
Save a connection's credentials in each store, with and without a master password, restart, and
connect without typing them again.

### 0.2 — Relational core

- [x] PostgreSQL, MySQL and MariaDB drivers
- [x] Schema explorer tree: databases → schemas → tables / views / routines / triggers → columns,
      keys, indexes; lazy loading, filtering, refresh
- [x] Data grid: virtualized rows and columns, streaming and paging, column resize, sort, quick
      filter, NULL / binary / long-text display, cell and row detail view
- [x] Query editor: multi-line editing, SQL syntax highlighting, run statement under cursor / selection /
      all, statement splitting that handles `$$` blocks, `DELIMITER` and comments
- [x] One result tab per statement, with row count, timing and affected rows
- [x] Cancel a running query (PostgreSQL, MySQL, MariaDB; `bun:sqlite` runs a statement
      synchronously, so a SQLite statement can't be interrupted)
- [x] Query history per connection in `state.db`, with full-text search, a size cap, a per-connection
      off switch and a clear command
- [x] Table structure view: columns, types, defaults, keys, indexes, generated DDL

**Exit criteria:** the same explore → query → read workflow works on all four relational engines in
the integration suite.

### 0.3 — Editing and data movement

- [ ] Inline cell editing with a pending-changes buffer: review the SQL, then commit or discard
- [ ] Insert, duplicate and delete rows. Editing needs a primary key or unique key; without one, the
      table is read-only
- [ ] Manual transaction mode: begin / commit / rollback, with the open transaction shown in the
      status bar
- [ ] JSON / JSONB cell viewer and editor (tree and raw)
- [ ] Copy cells, rows or columns as TSV, CSV, JSON, Markdown or `INSERT` statements
- [ ] Export results or whole tables to CSV, JSON, NDJSON and SQL, streamed to disk
- [ ] Import CSV into a table with column mapping
- [ ] Confirmation for `UPDATE` / `DELETE` without `WHERE`, `DROP` and `TRUNCATE`

**Exit criteria:** edit, insert and delete rows on every relational engine, with the changes shown as
SQL before they run.

### 0.4 — Key-value: Redis and Valkey

- [ ] Redis and Valkey drivers: password and ACL users, TLS, choosing a database index
- [ ] Key browser: `SCAN` with pattern and type filters (never `KEYS`), a namespace tree split on a
      configurable delimiter, and counts that load progressively
- [ ] Type-aware views and editors: string (text / JSON / hex), hash, list, set, sorted set, stream,
      and RedisJSON when the module is loaded
- [ ] TTL display and editing, rename, delete, and bulk delete by pattern (with confirmation)
- [ ] Large values: sizes come from `MEMORY USAGE` / `STRLEN` / `*LEN`; collections are read in
      pages with `HSCAN` / `SSCAN` / `ZSCAN` / `LRANGE`
- [ ] Command console with history, completion of command names and pretty-printed RESP3 replies
- [ ] Server panel: `INFO` sections, keyspace, clients, slow log

**Exit criteria:** browse 1M keys on a local server without the UI freezing, and edit every
core data type.

### 0.5 — Documents: MongoDB

- [ ] MongoDB driver: standalone servers, replica sets, `mongodb+srv://`, TLS, auth sources
- [ ] Explorer: databases → collections / views → indexes, with document counts and sizes
- [ ] Document view with three modes: tree, JSON (Extended JSON v2) and a flattened table whose
      columns come from sampling documents
- [ ] Query bar: filter, projection, sort, limit, skip; results stream with paging
- [ ] Aggregation pipeline editor, with the output of each stage previewable
- [ ] Insert, edit, replace and delete documents, keeping BSON types (ObjectId, Date, Decimal128,
      Int64, Binary)
- [ ] Create and drop indexes
- [ ] `explain` output for find and aggregate

**Exit criteria:** query, edit and aggregate on a replica set in the integration suite, and a
document survives an edit round trip with its BSON types intact.

### 0.6 — Plugin system

The plugin system comes after all three data models are in, because the protocol can only be
settled once the interface has been shaped by relational, document and key-value drivers.

- [ ] Protocol v1 specification in `docs/plugins/`, plus a JSON Schema for `plugin.json`
- [ ] Plugin host: discovery, manifest checks, lazy start, handshake, request timeouts, cancellation,
      collecting stderr, restart after a crash
- [ ] Driver plugins appear in the connection form, explorer and editors exactly like built-in
      drivers, including custom connection fields
- [ ] Theme plugins (declarative, no executable)
- [ ] Exporter plugins (new export formats)
- [ ] Command plugins: add commands to the palette that act on the current selection
- [ ] Plugin manager: list, enable, disable, remove, show logs; install from a local folder or a
      release URL, with checksums verified
- [ ] `unisql plugin new` scaffolding for TypeScript; TypeScript SDK package
- [ ] Example driver plugins in two languages other than TypeScript (e.g. Go and Python)
- [ ] Conformance test kit that plugin authors run against their driver

**Exit criteria:** a third-party driver plugin, written without the TypeScript SDK, passes the
conformance kit and is usable from the UI with no special cases in the host.

### 0.7 — Connectivity

- [ ] SSH tunnels: password, key, agent, jump hosts, `~/.ssh/config` host aliases
- [ ] Local → SSH → remote unix socket (OpenSSH stream-local forwarding), for servers that
      only listen on their socket; no database password, as with local sockets
- [ ] TLS options for every network driver: mode, CA, client certificate and key
- [x] Unix sockets for PostgreSQL, MySQL and MariaDB: sockets on this machine are found and
      offered as "(Socket)" engines, which connect without a password (peer / `auth_socket` /
      `unix_socket` authentication); see "Local sockets" in AGENTS.md
- [ ] Unix sockets for Redis and Valkey
- [ ] Connect and query timeouts, keepalive, reconnect after a dropped connection
- [ ] Several open sessions per connection (one per editor tab)
- [ ] Pick the database or schema when connecting, and switch it without reconnecting

**Exit criteria:** every engine connects through an SSH tunnel and through TLS in the integration
suite.

### 0.8 — Productivity

- [ ] Schema-aware autocomplete: keywords, tables, columns, aliases, functions
- [ ] SQL formatter with per-dialect settings
- [ ] Saved queries and snippets, per connection or global, stored as `.sql` files in `queries/`
- [ ] `EXPLAIN` / `EXPLAIN ANALYZE` shown as an indented plan tree with costs, for PostgreSQL, MySQL,
      MariaDB and SQLite
- [ ] Table designer: create and alter tables, columns, indexes and foreign keys, with the DDL shown
      before it runs
- [ ] Open, edit and save `.sql` files; run a file
- [ ] Customizable keybindings in `keybindings.json`, with a preset that uses vim-style motions
- [ ] Themes: dark and light defaults, a 16-color fallback, `NO_COLOR` support
- [ ] Session restore: open tabs, editor contents and layout

**Exit criteria:** on every relational engine, write a query with autocomplete, format it, save it to
`queries/` and run it; after a restart the same tabs and editor contents are back.

### 0.9 — Hardening and release candidates

- [ ] Performance budgets checked in CI: start in under 150 ms, scroll a 1M-row result smoothly,
      browse 1M keys, open a 16 MB document
- [ ] Memory limits for large results and values; truncate them with a way to load the rest
- [ ] Tested in common terminals: Windows Terminal, iTerm2, Terminal.app, kitty, WezTerm, Alacritty,
      GNOME Terminal, tmux and over SSH
- [ ] Error messages: every driver error shows the engine's message and code, plus what to try next
- [ ] Freeze plugin protocol v1 and the `plugin.json` format
- [ ] User guide, keybinding reference, plugin author guide
- [ ] Release candidates published on npm and GitHub; package for Homebrew, AUR, Scoop and winget

**Exit criteria:** every performance budget passes in CI, and a release candidate installs and runs
from each of the listed channels.

### 1.0 — Stable

Released when the 0.9 release candidates have had no blocker bugs for two weeks, and:

- Each feature in the matrix below works on every engine marked for it, and the integration suite
  covers it.
- Plugin protocol v1 is frozen: 1.x releases only make additive changes.
- Everything 1.0 writes to the data directory (config files, `credentials.db`, `state.db`) is read
  by every later 1.x release.

| Feature                | PG  | MySQL | MariaDB | SQLite | Redis | Valkey | MongoDB |
| ---------------------- | :-: | :---: | :-----: | :----: | :---: | :----: | :-----: |
| Explore                |  ✓  |   ✓   |    ✓    |   ✓    |   ✓   |   ✓    |    ✓    |
| Query / command editor |  ✓  |   ✓   |    ✓    |   ✓    |   ✓   |   ✓    |    ✓    |
| Edit data              |  ✓  |   ✓   |    ✓    |   ✓    |   ✓   |   ✓    |    ✓    |
| Export                 |  ✓  |   ✓   |    ✓    |   ✓    |   ✓   |   ✓    |    ✓    |
| Transactions           |  ✓  |   ✓   |    ✓    |   ✓    |   —   |   —    |    —    |
| Explain                |  ✓  |   ✓   |    ✓    |   ✓    |   —   |   —    |    ✓    |
| Schema / index editing |  ✓  |   ✓   |    ✓    |   ✓    |   —   |   —    | indexes |
| SSH tunnel             |  ✓  |   ✓   |    ✓    |   —    |   ✓   |   ✓    |    ✓    |
| TLS                    |  ✓  |   ✓   |    ✓    |   —    |   ✓   |   ✓    |    ✓    |

## After 1.0

Ideas, not commitments. Their order will depend on feedback.

- **More drivers as plugins:** DuckDB, ClickHouse, SQL Server, CockroachDB, libSQL / Turso,
  Cassandra / ScyllaDB, Elasticsearch / OpenSearch, Memcached, etcd, DynamoDB
- **Redis / Valkey:** Cluster and Sentinel, Pub/Sub viewer, `MONITOR` view, Lua script editor
- **MongoDB:** change stream viewer, schema analysis, validation rule editor
- **Plugin registry:** search and install from inside the app, signed releases, update checks
- **Data compare:** diff two tables or query results, generate a sync script
- **Schema compare:** diff two schemas and generate migration DDL
- **Notebooks:** query and Markdown cells saved as a file, with cells that reference each other
- **Headless mode:** `unisql run <connection> <file>` for scripts and CI

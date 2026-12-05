/**
 * Runs the integration suite against database engines in Docker: for each engine, brings its
 * compose file up, runs `bun test tests/integration` with the engine's variables set, and takes
 * the compose file down again, whether the tests passed, failed or were interrupted.
 *
 *   bun test:postgres                 # one engine (also test:mysql, test:mariadb)
 *   bun test:integration              # every engine, one after another
 *   PG_VERSION=13 bun test:postgres   # another tested version (MYSQL_VERSION, MARIADB_VERSION)
 *   bun test:mysql -t "DDL"           # anything after the engines goes to `bun test`
 *
 * In CI (`CI` set), a failed run prints the server's log before the compose file goes down.
 */

export {}; // a module, for top-level await

interface Engine {
  url: [name: string, value: string];
  socket: [name: string, value: string];
}

/** The variables from the comments at the top of each compose file. */
const ENGINES: Record<string, Engine> = {
  postgres: {
    url: [
      "UNISQL_TEST_POSTGRES",
      "postgres://unisql:unisql@localhost:15432/unisql",
    ],
    socket: [
      "UNISQL_TEST_POSTGRES_SOCKET",
      "/tmp/unisql-sockets/postgres/.s.PGSQL.5432",
    ],
  },
  mysql: {
    url: ["UNISQL_TEST_MYSQL", "mysql://unisql:unisql@localhost:13306/unisql"],
    socket: [
      "UNISQL_TEST_MYSQL_SOCKET",
      "/tmp/unisql-sockets/mysql/mysqld.sock",
    ],
  },
  mariadb: {
    url: [
      "UNISQL_TEST_MARIADB",
      "mariadb://unisql:unisql@localhost:13307/unisql",
    ],
    socket: [
      "UNISQL_TEST_MARIADB_SOCKET",
      "/tmp/unisql-sockets/mariadb/mysqld.sock",
    ],
  },
};

const args = process.argv.slice(2);
const names = args.filter((a) => a in ENGINES);
const testArgs = args.filter((a) => !(a in ENGINES));
if (names.length === 0) {
  console.error(
    `usage: bun test-integration.ts <${Object.keys(ENGINES).join("|")}>... [bun test options]`,
  );
  process.exit(2);
}

/** The child running now, so Ctrl+C can stop it before the compose file goes down. */
let current: Bun.Subprocess | null = null;
let interrupted = false;
process.on("SIGINT", () => {
  interrupted = true;
  current?.kill("SIGINT");
});

async function run(
  command: string[],
  env: Record<string, string | undefined> = process.env,
): Promise<number> {
  current = Bun.spawn(command, {
    stdio: ["inherit", "inherit", "inherit"],
    env,
  });
  const code = await current.exited;
  current = null;
  return code;
}

async function testEngine(name: string): Promise<boolean> {
  const engine = ENGINES[name]!;
  const compose = ["docker", "compose", "-f", `docker-compose-${name}.yaml`];
  console.log(`\n── ${name}: starting the server`);
  let passed = false;
  try {
    if ((await run([...compose, "up", "-d", "--wait"])) !== 0) {
      console.error(`── ${name}: the server didn't start`);
      return false;
    }
    if (interrupted) return false;
    // only this engine: drop the variables of the others, if they were exported
    const env: Record<string, string | undefined> = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !key.startsWith("UNISQL_TEST_"),
      ),
    );
    env[engine.url[0]] = engine.url[1];
    // Docker Desktop (macOS, Windows) can't share a unix socket with the host
    if (process.platform === "linux") env[engine.socket[0]] = engine.socket[1];
    console.log(`── ${name}: running the integration suite`);
    passed =
      (await run(["bun", "test", "tests/integration", ...testArgs], env)) === 0;
    if (!passed && process.env.CI) await run([...compose, "logs"]);
    return passed;
  } finally {
    console.log(`── ${name}: stopping the server`);
    await run([...compose, "down"]);
    console.log(`── ${name}: ${passed ? "passed" : "failed"}`);
  }
}

const results: [string, boolean][] = [];
for (const name of names) {
  if (interrupted) break;
  results.push([name, await testEngine(name)]);
}
if (results.length > 1) {
  console.log("");
  for (const [name, passed] of results)
    console.log(`${passed ? "✓" : "✗"} ${name}`);
}
process.exit(
  !interrupted &&
    results.length === names.length &&
    results.every(([, ok]) => ok)
    ? 0
    : 1,
);

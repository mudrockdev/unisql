import { render } from "mudui";
import { boot } from "./app/core.ts";
import type { AppState } from "./app/state.svelte.ts";
import { parseCli } from "./cli.ts";
import { closeLogging, log } from "./core/log.ts";
import App from "./ui/App.svelte";

const cli = parseCli(Bun.argv.slice(2));
if (cli.kind === "exit") {
  (cli.stream === "stdout" ? process.stdout : process.stderr).write(cli.output);
  process.exit(cli.code);
}

let core;
try {
  core = await boot({ debug: cli.options.debug });
} catch (error) {
  // config files, the data directory or a database from a newer version
  console.error(`unisql: ${(error as Error).message}`);
  process.exit(1);
}

let state: AppState | undefined;
const app = render(App, {
  props: {
    core,
    target: cli.options.target,
    onready: (s: AppState) => (state = s),
  },
});

let exitCode = 0;
try {
  await app.waitUntilExit();
} catch (error) {
  log.fatal({ event: "app.crash", err: error });
  console.error(error);
  exitCode = 1;
} finally {
  await state?.disconnectAll();
  core.close();
  await closeLogging();
}
process.exit(exitCode);

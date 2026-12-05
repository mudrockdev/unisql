import { afterAll, expect, test } from "bun:test";
import { join } from "path";
import {
  closeLogging,
  createLogger,
  initLogging,
  log,
} from "../../src/core/log.ts";
import { DriverError } from "../../src/drivers/errors.ts";
import { tempDataDir } from "../helpers.ts";

const tmp = tempDataDir();
afterAll(() => tmp.cleanup());

function capture() {
  const lines: any[] = [];
  const logger = createLogger(
    { write: (chunk: string) => void lines.push(JSON.parse(chunk)) },
    true,
  );
  return { logger, lines };
}

test("secret and user-data fields are redacted at any depth", () => {
  const { logger, lines } = capture();
  logger.info({
    event: "connect",
    password: "hunter2",
    options: { password: "hunter2", host: "db" },
    request: { credentials: { password: "hunter2" } },
    sql: "SELECT 'marker'",
    rows: [["marker"]],
  });
  const text = JSON.stringify(lines);
  expect(text).not.toContain("hunter2");
  expect(text).not.toContain("marker");
  expect(lines[0].options.host).toBe("db");
});

test("driver errors log only their code, never the engine's message", () => {
  const { logger, lines } = capture();
  logger.error({
    err: new DriverError(
      "duplicate key (email)=(someone@example.com)",
      "23505",
    ),
  });
  expect(lines[0].err).toEqual({ type: "DriverError", code: "23505" });
});

test("rolls over at most 8 files (0600) that together stay around maxSize", async () => {
  const maxSize = 64 * 1024; // 8 KB per file
  initLogging({ dir: tmp.logs, maxSize });
  const filler = "x".repeat(200);
  // spread out like a real session: pino-roll rolls once a write has completed
  for (let i = 0; i < 3000; i++) {
    log.info({ event: "test.fill", i, filler });
    if (i % 10 === 0) await Bun.sleep(1);
  }
  log.debug({ event: "test.hidden" });
  await closeLogging();
  await Bun.sleep(100); // old files are deleted asynchronously

  const files: string[] = [];
  let total = 0;
  let text = "";
  for await (const name of new Bun.Glob("*.log").scan({ cwd: tmp.logs })) {
    const file = Bun.file(join(tmp.logs, name));
    files.push(name);
    total += file.size;
    text += await file.text();
    if (process.platform !== "win32")
      expect((await file.stat()).mode & 0o777).toBe(0o600);
  }
  expect(files.length).toBeGreaterThan(1);
  expect(files.length).toBeLessThanOrEqual(8);
  // a file can run past its share by the lines written before the roll completes
  expect(total).toBeLessThanOrEqual(maxSize * 1.25);
  expect(text).toContain('"event":"test.fill","i":2999');
  expect(text).not.toContain("test.hidden");
});

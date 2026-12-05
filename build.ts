/**
 * Builds a single executable for one platform:
 *
 *   bun run build:linux          (x64)
 *   bun run build:windows        (x64)
 *   bun run build:darwin         (arm64, Apple Silicon)
 *   bun run build:darwin x64     (another architecture)
 *
 * or the npm package's CLI, a single JavaScript file that runs on Bun:
 *
 *   bun run build:npm            (dist/unisql.js)
 *
 * Output goes to dist/. Cross-compiling works from any platform.
 */
import { mudui } from "mudui/plugin";
import pkg from "./package.json" with { type: "json" };

const defaults = { windows: "x64", linux: "x64", darwin: "arm64" } as const;
type Platform = keyof typeof defaults;

const [platform, arch] = process.argv.slice(2) as [
  Platform | "npm",
  string | undefined,
];
if (platform !== "npm" && !(platform in defaults)) {
  console.error(
    `usage: bun build.ts <${[...Object.keys(defaults), "npm"].join("|")}> [x64|arm64]`,
  );
  process.exit(1);
}

/**
 * pino's log transport (pino-roll) runs in a worker thread that loads these files by package name.
 * A bundle has no node_modules, so they're shipped with it and pino is pointed at them through
 * `globalThis.__bundlerPathsOverrides`, set in a banner relative to the bundle's own directory.
 */
const workers = {
  "pino-worker": "node_modules/pino/lib/worker.js",
  "thread-stream-worker": "node_modules/thread-stream/lib/worker.js",
  "pino-roll": "node_modules/pino-roll/pino-roll.js",
};
const overrides = (paths: Record<string, string>) =>
  `globalThis.__bundlerPathsOverrides = Object.fromEntries(Object.entries(${JSON.stringify(paths)}).map(([k, v]) => [k, import.meta.dir + "/" + v]));`;

const shared = {
  entrypoints: ["./src/main.ts"],
  // compile .svelte files for the terminal, with Svelte's client runtime
  plugins: [mudui()],
  conditions: ["svelte-custom-renderer"],
  minify: true,
} satisfies Bun.BuildConfig;

let outfile: string;
let result: Bun.BuildOutput;

if (platform === "npm") {
  // everything (mudui, svelte, pino) is bundled, so the package has no runtime dependencies;
  // the log transport's workers go next to it in dist/workers/
  outfile = `dist/${pkg.name}.js`;
  for (const [name, path] of Object.entries(workers)) {
    const built = await Bun.build({
      entrypoints: [`./${path}`],
      target: "bun",
      outdir: "dist/workers",
      naming: `${name}.js`,
      minify: true,
    });
    if (!built.success)
      throw new AggregateError(built.logs, `building ${path} failed`);
  }
  result = await Bun.build({
    ...shared,
    target: "bun",
    outdir: "dist",
    naming: `${pkg.name}.js`,
    banner: `#!/usr/bin/env bun\n${overrides(Object.fromEntries(Object.keys(workers).map((n) => [n, `workers/${n}.js`])))}`,
  });
} else {
  const cpu = arch ?? defaults[platform];
  outfile = `dist/${pkg.name}-${platform}-${cpu}${platform === "windows" ? ".exe" : ""}`;
  result = await Bun.build({
    ...shared,
    // the workers are embedded at their node_modules paths, under the executable's root
    entrypoints: [
      ...shared.entrypoints,
      ...Object.values(workers).map((p) => `./${p}`),
    ],
    naming: "[dir]/[name].[ext]",
    banner: overrides(workers),
    compile: {
      target: `bun-${platform}-${cpu}` as Bun.Build.CompileTarget,
      outfile,
      // the binary runs on its own: don't pick up config files from wherever it's run
      autoloadBunfig: false,
      autoloadPackageJson: false,
      autoloadTsconfig: false,
    },
  });
}

if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}

console.log(`Built ${outfile}`);

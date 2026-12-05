# unisql

A terminal UI for SQL databases, built with [Svelte](https://svelte.dev) and [mudui](https://www.npmjs.com/package/mudui).

## Install

With [Bun](https://bun.sh) 1.4.5 or later:

```sh
bun i -g unisql
```

Without Bun, download a single executable for your platform from the
[releases](https://github.com/mudrockdev/unisql/releases) (checksums in `SHA256SUMS`).

## Development

```sh
bun dev         # run with ./dev-data as the data directory, restarting on changes
bun start       # run
bun test        # test
bun run format  # format the code

bun run build:linux     # single executables in dist/
bun run build:windows
bun run build:darwin    # Apple Silicon; `bun run build:darwin x64` for Intel
bun run build:npm       # the npm package's CLI, dist/unisql.js
```

### Releasing

Set `version` in `package.json` and commit, then:

```sh
bun publish                                 # npm: runs the tests and builds dist/unisql.js first
git tag v0.0.1 && git push origin v0.0.1    # GitHub: executables
```

On a `v*` tag, [`release.yml`](.github/workflows/release.yml) runs the tests and creates a GitHub release
with executables for Linux, macOS and Windows. The tag must match `version` in `package.json`; a tag
with a suffix (`v0.2.0-beta.1`) makes a pre-release.

## License

Copyright (C) 2026 Ufuk Furkan Öztürk

This program is free software: you can redistribute it and/or modify it under the terms of the
GNU General Public License as published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version. See [LICENSE](LICENSE).

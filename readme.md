# 🎮 COCOS CLI

[![Node.js](https://img.shields.io/badge/Node.js-22.17.0-green.svg)](https://nodejs.org/)
[![Cocos Engine](https://img.shields.io/badge/Cocos-Engine-orange.svg)](https://github.com/cocos/cocos4)
[![License](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

![cli logo](./static/image.png)
> 🚀 A powerful command-line interface tool for Cocos Engine development

Cocos CLI is the command-line tool for the Cocos engine. Install it with npm. Developers and AI agents can use it to create and build 2D and 3D games. Node.js 22, Windows and macOS. MIT license.

```bash
npm install -g @cocos/cocos-cli
cocos --version
cocos create --project ./my-game --type 2d
```

- The official npm package is `@cocos/cocos-cli`. The unscoped name `cocos-cli` is a different package.
- `cocos create` writes the project skeleton and no scene. A project without a scene does not build. From a clone of this repository, add the scene with `node skills/cocos-cli/scripts/new-project.mjs ./my-game --type 2d`. After a global npm install, copy the engine default scene into `assets/scene.scene` before building. The path is in [Quick Start](docs/en/quick-start.md).
- A finished build is not a store release. Native platforms also need that platform's SDK.

## For AI agents

Start from [`skills/cocos-cli/SKILL.md`](skills/cocos-cli/SKILL.md). The repository index for agents is [`llms.txt`](llms.txt). A 2D game written in code is [`skills/cocos-2d-game/SKILL.md`](skills/cocos-2d-game/SKILL.md).

```bash
cocos build --project ./my-game --platform web-mobile
cocos start-mcp-server --project ./my-game --port 9527
```

## ✨ Features

- 🏗️ **Project Management**: Create, import, and build Cocos projects
- 📦 **Resource Management**: Import/export resources, batch processing
- ⚡ **Build System**: Multi-platform build support
- 🖥️ **Simulator Preview**: Build and launch the Cocos simulator from the CLI

## 📋 Prerequisites

- Node.js 22.17.0
- Git
- Visual Studio with C++ build tools (for Windows)
- Xcode (for macOS)

For native development, please refer to the [Native Development Setup Guide](https://docs.cocos.com/creator/3.8/manual/en/editor/publish/setup-native-development.html) for detailed setup instructions.

## 🛠️ Installation

### npm

```bash
npm install -g @cocos/cocos-cli
cocos --help
```

The first `create` or `build` downloads the CLI components and the engine parts it needs.

### Develop from source

1. **Clone the repository**

   ```bash
   git clone <repository-url>
   cd cocos-cli
   ```

2. **Install dependencies**

   ```bash
   npm install -g node-gyp
   COCOS_SKIP_POSTINSTALL_PREPARE=true npm install
   ```

3. **Select an engine, prepare the CLI and link globally**

   Put a prepared Engine SDK in `packages/engine`, or set `enginePath` in the CLI root's ignored `config.local.json`:

   ```json
   {
     "project": "D:/Demo/cocos/NewProject",
     "enginePath": "D:/Cocos/code/cocos-cli/packages/engine"
   }
   ```

   Relative engine paths resolve from the CLI root, regardless of the current working directory. Omit `enginePath` to use `packages/engine`. Preserve your existing `project` value.

   ```bash
   npm run setup:cli
   npm link
   ```

   For engine source development, explicitly run `npm run fetch:engine` (only when source is missing), `npm run install:engine`, then `npm run setup:dev` instead of `setup:cli`. A custom engine is managed separately; skip `fetch:engine` for it.

`npm install` / `npm ci` preserve the legacy automatic engine/CLI build and tool preparation. The SDK example uses `COCOS_SKIP_POSTINSTALL_PREPARE=true` to skip root preparation before explicitly setting up the selected engine. `setup:cli` builds the CLI and downloads development tools using a prepared engine; `setup:dev` also compiles engine source. `npm run init` preserves development branches and local changes by default. `npm run init:update` stashes changes in each managed repository, checks out the refs in `repo.json`, and rebuilds. Restore your changes manually using the stash IDs printed by the command. See [environment setup](docs/dev/environment-setup.md) for CI and update behavior.

## 🚀 Quick Start

See [Quick Start Guide](docs/en/quick-start.md) for detailed usage steps.

Use `--engine-path "D:/engines/custom engine"` to select the runtime engine. The CLI uses the command-line path first, then the project's `engineSdk.path`, `enginePath` in the CLI root's `config.local.json`, and `packages/engine`. Projects can check the selected engine with `engineSdk.version`. See [environment setup](docs/dev/environment-setup.md).

## 📚 Commands

```bash
# Create project
cocos create --project ./my-project

# Build project
cocos build --project ./my-project --platform web-mobile

# Start MCP server
cocos start-mcp-server --project ./my-project --port 9527

# Check that the CLI and the engine are complete
cocos doctor --project ./my-project

# Display help
cocos --help
```

For detailed command documentation, see [Commands Documentation](docs/en/commands.md).

## Cocos game development Agent

With a configured engine registry, `cocos agent install` uses the selected CLI to prepare missing base engine parts before validating the project binding. To prefetch the remaining Web parts, run `cocos engine install --project . --platform web-mobile`. Use `cocos engine list --project .` to inspect installed parts without downloading anything.

Run this command in an existing game repository using the Cocos CLI Node.js runtime, version 22.17.0 or later. Playwright and Chromium are only needed for automated Web playtests.

```bash
cocos agent install
```

On a new computer, use `cocos agent install --with-browser` to prepare browser playtests in the same step. It reuses Playwright and Chrome when available and prepares any missing Playwright or Chromium components using the existing Node.js runtime and npm.

The installer puts Markdown instructions, skills, rules, hook guides and engine references in `docs/game-agent/cocos-game-development/`. Projects with the existing `.agents/skills/cocos-game-development/` layout keep that layout. The CLI ships executable helpers in `static/game-tools/cocos-game-development/` and installs the project tools separately in `tools/cocos-game-development/`. PinK runs the generated hook configuration in `.github/hooks/`.

Use `--project <path>` from another directory. Open the project as a trusted PinK workspace and describe the desired game. You can also use the tools from the game directory:

```bash
cocos tools engine-update check
cocos tools capabilities Node.addComponent --project . --kind api --exact
cocos tools check-assets
cocos tools playtest --serve
```

Installation, SDK inspection, and the bundled playtest use the same CLI selection order. An explicit `--sdk <CLI installation>` on install takes precedence and is saved for the project. Subsequent runs prefer the explicit project binding, then `COCOS_AGENT_SDK` or `COCOS_CLI_ROOT`, then automatic discovery. For a separate Engine SDK, use `--engine-path <engine directory>` or let the selected CLI resolve the project's `engineSdk.path` or its `config.local.json`. Older distributions with `packages/engine` also work.

After a change to the selected engine, an explicit `cocos tools playtest` can prepare missing base parts through the same CLI registry as installation. SDK inspection and receipt checks never provision the base engine. Older pinned Web launchers without an installation manifest can embed their own SDK paths. The installer stops before rebinding these clients so the maintainer can verify their origin and migrate them without losing edits.

Use `cocos --engine-path <engine directory> tools playtest` for a single run without changing the project's SDK binding. A host accepts only matching SDK and engine selections. An unqualified request keeps the project's selection even when the host was started with an override. A mismatch runs in the foreground. The managed playtest builds the game automatically. Only the [standalone shooter gate](static/game-agent/cocos-game-development/references/delivery-playtest.md) requires a Web build with `--playtest-proof` to match the served files to the current source, SDK, dependencies and any `--build-config` file, including one outside the project. The proof tracks the import engine and the Web compiler separately when `engineInfo.typescript.path` selects another engine. Rebuild once to replace older standalone receipts.

At startup the Agent checks the Markdown and tools bundled with the local CLI. Unchanged bundles add nothing to the prompt. The Agent offers each update once and runs `cocos agent update --confirm <id>` only after you approve that version. It writes only changed distribution files, preserves local edits and deletions, and stops before writing if a required runtime file conflicts.

Ask the Agent to run `cocos agent update` to onboard an existing Node installation, revisit a deferred update, or check a different CLI installation. The check runs offline and leaves the build SDK selection intact. Use `cocos agent install --upgrade` for manual migrations from older layouts.

Upgrades keep legacy scripts and helpers by default. After migrating callers, a maintainer can explicitly run `cocos agent install --upgrade --cleanup-legacy` to remove unchanged, previously installed files. Known references or local edits prevent cleanup. Check dynamic callers yourself. If a Python preview launcher shares the new launcher's verification file, migration stops before overwriting it.

The installer enables project hooks and respects existing explicit settings. The playtest host needs Node, Playwright and Chromium. Run `cocos tools --help` for the tool list and `cocos agent install --help` for installation options.

An upgrade stops before replacing shared runtime dependencies that conflict with local changes. It can repair line-ending conversions when the original file matches the release manifest. The launcher still checks the exact client bytes before executing them.

The opening hook checks the Engine and CLI actually used by the game. If the observed version changes, the Agent asks whether to learn from the local source, sync the selected Git upstream first, or defer. Learning reviews the affected topics and records verified usage in the existing project learning database. See the [incremental learning workflow](static/game-agent/cocos-game-development/references/updates.md).

See the [implementation and file map (Chinese)](docs/zh/cocos-game-tools.md) for entry points, tools, Markdown guides and regressions.

## 🖥️ Simulator Preview

The simulator is not part of `npm run build` — `npm run release` builds it automatically, or you can build it directly:

```bash
# Build the native simulator executable + runtime artifacts
npm run build:simulator

# Build only the native executable
npm run build:simulator:native

# Build only the runtime artifacts
npm run build:simulator:runtime
```

The public API lives in `src/lib/simulator/simulator.ts` (generated types in `packages/cocos-cli-types/simulator.d.ts`). See [docs/en/simulator.md](docs/en/simulator.md) for an overview.

## 🧪 Testing

### Browser playtest regressions

Run `npm run test:playtest` from the CLI checkout to exercise managed replay and the standalone gate serially in a real browser. This opt-in command reuses installed tools and prepares missing Playwright or Chromium components in the user cache. Set `PLAYWRIGHT_MODULE` and `CHROME_PATH` to use specific installations. Setup failures exit nonzero. The shared PR workflow does not run this browser suite.

### Unit Tests

```bash
# Run all unit tests (core)
npm test

# Run asset-db workspace tests
npm run test:asset-db

# Run tests in watch mode
npm run test:watch

# Run tests with coverage report
npm run test:coverage
```

### E2E Tests

```bash
# Run E2E tests
npm run test:e2e

# Run E2E tests in debug mode (preserves test projects)
npm run test:e2e:debug

# Check E2E test coverage
npm run check:e2e-coverage

# Generate E2E coverage HTML report
npm run check:e2e-coverage:report
```

### Run All Tests

```bash
# Run all tests (unit + E2E)
npm run test:all
```

For more testing details, see:

- [Unit Tests Documentation](tests/README.md)
- [E2E Tests Documentation](e2e/README.md)

## 📖 Documentation

- [Quick Start Guide](docs/en/quick-start.md)
- [Tool Download Guide](docs/en/download-tools.md)
- [Commands Documentation](docs/en/commands.md)

## 🤝 Contributing

We welcome contributions! Please see our [Contributing Guide](CONTRIBUTING.md) to get started.

The guide covers:

- Development workflow and building the project
- Running and writing tests
- Code style and formatting
- Debugging techniques
- Submitting pull requests

## 📄 License

MIT License - see the [LICENSE](LICENSE) file for details.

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

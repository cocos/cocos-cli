# Cocos CLI Commands

`cocos --help` lists every command and `cocos <command> --help` lists the options of one. This page follows what they print.

| Command | Purpose |
| --- | --- |
| [`create`](#cocos-create) | Create a project |
| [`build`](#cocos-build) | Build a project |
| [`make`](#cocos-make) / [`run`](#cocos-run) | Compile and run a built project |
| [`upload`](#cocos-upload) / [`publish`](#cocos-publish) | Upload and publish a built package |
| [`start-mcp-server`](#cocos-start-mcp-server) | Start the MCP server |
| [`doctor`](#cocos-doctor) | Check that the CLI and the engine are complete |
| [`engine`](#cocos-engine) | Show or pre-download engine parts |
| [`agent`](#cocos-agent) | Install or update project guidance, hooks and tools |
| [`tools`](#cocos-tools) | Inspect SDK capabilities, check assets and run Web playtests |
| [`component`](#cocos-component) | Show or pre-download CLI components |

## Available Commands

### `cocos create`

Create a new Cocos project.

```bash
cocos create --project <target-path> [options]
```

- `-j, --project <path>` - Required. Target project directory; the project is created at this path
- `-t, --type <type>` - Project type, `2d` or `3d`. Default: `3d`

```bash
cocos create --project /path/to/MyGame --type 3d
cocos create --project ./My2dGame --type 2d
```

### `cocos build`

Build a Cocos project.

```bash
cocos build --project <project-path> --platform <platform> [options]
```

- `-j, --project <path>` - Required. Cocos project path
- `-p, --platform <platform>` - Required. Target platform, such as `web-desktop`, `web-mobile`, `android`, `ios`
- `-c, --build-config <path>` - Build config file path
- `--ndkPath <path>` - Android NDK path (Android platform)
- `--sdkPath <path>` - Android SDK path (Android platform)

```bash
cocos build --project /path/to/project --platform web-mobile
cocos build --project /path/to/project --platform android --build-config ./build-config.json
```

### `cocos make`

Compile a built native project.

```bash
cocos make --platform <platform> --dest <path>
```

- `-p, --platform <platform>` - Required. Target platform, such as `windows`, `android`, `ios`
- `-d, --dest <path>` - Required. Path of the built project

### `cocos run`

Run a built project.

```bash
cocos run --platform <platform> --dest <path>
```

- `-p, --platform <platform>` - Required. Target platform
- `-d, --dest <path>` - Required. Path of the built project

### `cocos upload`

Upload a built package.

```bash
cocos upload --platform <platform> --dest <path> [options]
```

- `-p, --platform <platform>` - Required. Target platform
- `-d, --dest <path>` - Required. Path of the built project
- `--access-token <token>` - Access token used by the upload API of the target platform

### `cocos publish`

Publish a package that was uploaded earlier.

```bash
cocos publish --platform <platform> --dest <path>
```

- `-p, --platform <platform>` - Required. Target platform
- `-d, --dest <path>` - Required. Path of the built project

### `cocos start-mcp-server`

Start the MCP (Model Context Protocol) server. It is served at `http://localhost:<port>/mcp`.

```bash
cocos start-mcp-server --project <project-path> [options]
```

- `-j, --project <path>` - Required. Cocos project path
- `-p, --port <number>` - Port of the MCP server. Default: `9527`
- `--scene-session-file <path>` - Write the connection details of the shared scene session to this file, for a separate editor process
- `--scene-session-origin <origin>` - Allow an editor WebView with this origin to connect to the shared scene session

```bash
cocos start-mcp-server --project /path/to/project --port 9527
```

### `cocos doctor`

Check the versions of the CLI and the engine and that the files they need are present, without loading the engine.

```bash
cocos doctor [options]
```

- `-j, --project <path>` - Read the engine configuration and the last initialization record of this project
- `--json` - Print one JSON report, for scripts

### `cocos engine`

Show or pre-download engine parts. Normally there is no need to run it: missing parts are downloaded when a project is opened or a platform is built. Use it to prepare a machine that will be offline later. It only applies to an engine directory that cocos-cli assembled from parts; nothing is downloaded into an engine source checkout or a full Engine SDK.

```bash
cocos engine list [options]
cocos engine install [parts...] [options]
```

**Optional Parameters:**

- `-j, --project <path>` - Use the engine this project selects. Only the project's engine setting is read; the project is not opened, migrated or locked
- `--json` - (`list`) Print one JSON report
- `-p, --platform <platform...>` - (`install`) Install what building these platforms needs
- `--all` - (`install`) Install every part the registry publishes for this machine

```bash
cocos engine list
cocos engine install -p android web-mobile
cocos engine install browser-engine
```

The registry is set with the `COCOS_ENGINE_REGISTRY` environment variable or `engineRegistry` in `config.local.json`.

### `cocos component`

Show or pre-download CLI components. It only matters when the command entry was installed from npm: in that setup npm installs just the list of commands, the rest of the code is split into components, and the first run of a command downloads the components it needs. Normally there is no need to run this command; use it to prepare a machine that will be offline later. When the CLI runs from a source checkout or a full CLI SDK it is already complete, and the command only reports that nothing needs to be downloaded.

```bash
cocos component list [options]
cocos component install [components...] [options]
```

- `--json` - (`list`) Print one JSON report
- `-p, --platform <platform...>` - (`install`) Install what building these platforms needs
- `--all` - (`install`) Install every component the registry publishes for this machine

```bash
cocos component list
cocos component install preview
cocos component install -p web-mobile android
```

Installing a component also installs the components it depends on. The registry is set with the `COCOS_CLI_REGISTRY` environment variable; when it is not set, the address the entry package carries is used, or the one recorded by the last install. Components are installed under `~/.cocos/cli`; set `COCOS_CLI_STORE` to put them elsewhere. When `-p` names a platform the registry does not provide, the command fails and installs nothing. While another process is installing into the same directory the command waits for it, for up to 60 minutes; set `COCOS_CLI_LOCK_TIMEOUT_MS` (milliseconds) to change that. How components are divided and packed is described in [SDK packaging](../dev/sdk-packaging.md).

### `cocos agent`

Run from the game root or pass `--project <path>`. See [Develop and playtest a game with Cocos Agent](game-agent.md) for a PinK walkthrough and CLI-only checks.

```bash
cocos agent install [--with-browser] [--sdk <cli-directory>]
cocos agent update
cocos agent update --confirm <id>
```

`install` adds guidance and tools to an existing project. `--sdk` selects the CLI distribution for builds. Use the global `--engine-path` option for a separate engine. `update` checks the local bundle. Use the returned ID only after approving that specific update. For a manual migration, see `cocos agent install --help` and `--upgrade`.

### `cocos tools`

Use `cocos tools --help` for the full list and `cocos tools <command> --help` for arguments.

| Command | Purpose |
| --- | --- |
| `engine-update check` / `engine-update sources` | Check for SDK changes or inspect the selected CLI, engine and declarations. |
| `capabilities` / `mcp` | Look up APIs and features or query a running local MCP backend. |
| `check-assets` | Check staged asset and bundle metadata, nonempty UUIDs and local object references. |
| `check-script` / `check-effect` | Parse TypeScript syntax or compile an Effect with the selected SDK. |
| `playtest` / `playtest --serve` | Run an installed Web plan or start the optional playtest host. |
| `serve-web` / `playtest-gate` | Serve an existing Web build or exercise the standalone shooter checks with a build proof. |

## Global Options

All commands support the following global options:

- `--config <path>` - Specify configuration file path
- `--engine-path <path>` - Select an Engine SDK; overrides the project configuration and the local default
- `--debug` - Enable debug mode
- `--no-interactive` - Disable interactive mode (for CI, interactive mode enabled by default)
- `-V, --version` - Print the version number

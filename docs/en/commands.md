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
- `--scene-worker <auto|eager|lazy>` - When the scene worker process runs (default: `auto`; env: `COCOS_SCENE_WORKER`)
  - `auto` - start it on demand for a text-format project (`sceneFormat: "text"`) that is not shared with an editor; start it with the server otherwise
  - `eager` - always start it with the server and keep it running
  - `lazy` - always start it on the first call that needs it, and stop it when idle
- `--scene-idle-ms <ms>` - Idle time before an on-demand scene worker is stopped; `0` never stops it (default: 180000; maximum: 2147483647; env: `COCOS_SCENE_IDLE_MS`)

An on-demand worker is only stopped when nothing would be lost: no unsaved changes, no undo history, nothing running in the editor and no attached editor client. The scene that was open is reopened by the next call that needs it. Set `COCOS_SCENE_WORKER_EVENT_LOG=<file>` to record every worker fork and exit.

```bash
cocos start-mcp-server --project /path/to/project --port 9527
cocos start-mcp-server --project /path/to/project --scene-worker eager
```

### `cocos doctor`

Check the versions of the CLI and the engine and that the files they need are present, without loading the engine.

```bash
cocos doctor [options]
```

- `-j, --project <path>` - Read the engine configuration and the last initialization record of this project
- `--json` - Print one JSON report, for scripts

If no engine directory was named and the default engine is not installed yet, `doctor` exits 0 and says the engine is downloaded when a project is first opened. It does not download the engine. A named engine path that is missing still fails.

A downloaded engine that is older than the registry default stays in use. `doctor`, `engine list` and the commands that open a project warn that the registry default is newer.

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

If no engine directory was named and the default engine is not installed yet, `engine list` exits 0 when a registry is configured and says the engine is downloaded when a project is first opened. It does not download the engine. Without a registry, or when a named engine path is missing, `engine list` still fails.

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

Installing a component also installs the components it depends on. The registry is set with the `COCOS_CLI_REGISTRY` environment variable; when it is not set, the address the entry package carries is used, or the one recorded by the last install. Components are installed under `~/.cocos/cli`; set `COCOS_CLI_STORE` to put them elsewhere. Each CLI version has a directory of its own; after an upgrade only the components whose content changed are downloaded, the rest come from the archives cached on this machine, and only the version in use and the one used before it are kept. When `-p` names a platform the registry does not provide, the command fails and installs nothing. While another process is installing into the same directory the command waits for it, for up to 60 minutes; set `COCOS_CLI_LOCK_TIMEOUT_MS` (milliseconds) to change that. How components are divided and packed is described in [SDK packaging](../dev/sdk-packaging.md).

## Global Options

All commands support the following global options:

- `--config <path>` - Specify configuration file path
- `--engine-path <path>` - Select an Engine SDK; overrides the project configuration and the local default
- `--debug` - Enable debug mode
- `--no-interactive` - Disable interactive mode (for CI, interactive mode enabled by default)
- `-V, --version` - Print the version number

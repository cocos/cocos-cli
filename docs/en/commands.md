# Cocos CLI Commands

`cocos --help` lists every command and `cocos <command> --help` lists the options of one. This page follows what they print.

| Command | Purpose |
| --- | --- |
| [`create`](#cocos-create) | Create a project |
| [`start-preview-server`](#cocos-start-preview-server) / [`stop-preview-server`](#cocos-stop-preview-server) | Start and stop the preview server, which runs the project in a browser |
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

### `cocos start-preview-server`

Start the preview server, which runs the project in a browser. It prints the `Preview URL` once it is ready and keeps running until it is stopped. It does not open a browser for you.

```bash
cocos start-preview-server --project <project-path> [options]
```

- `-j, --project <path>` - Required. Cocos project path
- `-p, --port <number>` - Port to listen on. Default: `7456`. When that port is taken the next free port is used, so rely on the address that is printed

```bash
cocos start-preview-server --project /path/to/project
cocos start-preview-server --project /path/to/project --port 8080
```

What to know when using it:

- **Picking up changes**: reload the page after changing a script, an image or a scene. Each time the page is opened the server imports what changed under `assets/`, and waits for scripts to compile before it returns the page. The server does not watch files and the page does not reload by itself.
- **Which scene runs**: the start scene from the project settings, or the first scene of the project when none is set. Append `?scene=<uuid or db:// URL>` to the address to choose another one.
- **Stopping**: press Ctrl+C in the terminal that runs it, or run `cocos stop-preview-server` from another terminal. SIGTERM and SIGHUP also stop it cleanly. If shutting down takes longer than 20 seconds the process exits anyway; a second Ctrl+C exits immediately.
- **Differences from a build**: the preview does not show the engine splash screen. It runs an unminified engine with every engine module, not one trimmed to the modules the project selects. To debug engine sources in the browser, download its source maps first with `cocos engine install browser-engine-maps`.
- **One preview server per project**: starting a second one for the same project fails and prints the address and process id of the one that is running. A preview server and an MCP server can run for the same project at the same time.
- **Record of the running server**: its address and process id are kept in `<project>/temp/.cocos-cli-backend/preview-server.json`, which is removed when the server stops. A record left behind by a killed process is ignored on the next start.

### `cocos stop-preview-server`

Stop the preview server that `start-preview-server` is running for a project. The command also succeeds when no preview server is running.

```bash
cocos stop-preview-server --project <project-path>
```

- `-j, --project <path>` - Required. Cocos project path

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

**Partner platforms** (currently `openpaas`): before it builds, makes, runs, uploads or publishes one of these platforms, the component-installed CLI asks the server, with the `cocos login` session, whether this account may build it. The platform package is downloaded only after that.

- The partner id sent with the query comes from the environment variable `COCOS_PARTNER`, which the partner gives to its users. When it is not set, an empty id is sent, the server refuses it, and the build fails with a hint to set the variable.
- Without a login, or with an expired one, the CLI asks you to run `cocos login`.
- When the account does not have the platform enabled, the build fails and the CLI removes the local partner platform packages that are not on the enabled list. On a network or service error the build fails and nothing is removed.

```bash
export COCOS_PARTNER=<partner id>
cocos login
cocos build --project /path/to/project --platform openpaas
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

The MCP server does not preview the project; use `start-preview-server` for that.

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

- `-j, --project <path>` - Use the engine this project selects
- `--json` - (`list`) Print one JSON report
- `-p, --platform <platform...>` - (`install`) Install what building these platforms needs
- `--all` - (`install`) Install every part the registry publishes for this machine

```bash
cocos engine list
cocos engine install -p android web-mobile
cocos engine install browser-engine-maps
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

Installing a component also installs the components it depends on. The registry is set with the `COCOS_CLI_REGISTRY` environment variable. Components are installed under `~/.cocos/cli`; set `COCOS_CLI_STORE` to put them elsewhere. How components are divided and packed is described in [SDK packaging](../dev/sdk-packaging.md).

## Global Options

All commands support the following global options:

- `--config <path>` - Specify configuration file path
- `--engine-path <path>` - Select an Engine SDK; overrides the project configuration and the local default
- `--debug` - Enable debug mode
- `--no-interactive` - Disable interactive mode (for CI, interactive mode enabled by default)
- `-V, --version` - Print the version number

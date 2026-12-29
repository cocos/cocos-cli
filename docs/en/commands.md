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

Upload one existing build directory at a time. The installed platform plugin must provide an upload stage. Uploading does not submit the package for review or publish it.

```bash
cocos upload --platform wechatgame --dest build/wechatgame --upload-version 1.0.0 --upload-private-key-path /secrets/wx.key --upload-robot 2
cocos upload --platform bytedance-mini-game --dest build/bytedance-mini-game --upload-version 1.0.0 --upload-channel 1 --upload-desc "Test"
cocos upload --platform alipay-mini-game --dest build/alipay-mini-game --upload-app-id "$ALIPAY_APP_ID" --upload-identity-key-path /secrets/alipay.json
cocos upload --platform huawei-quick-game --dest build/huawei-quick-game --upload-app-id "$HUAWEI_APP_ID" --upload-credentials-path /secrets/agc.json --upload-chinese-mainland-flag 0
cocos upload --platform taobao-mini-game --dest build/taobao-mini-game --upload-app-id "$TAOBAO_APP_ID" --upload-version 1.0.0 --upload-access-token "$TAOBAO_ACCESS_TOKEN"
```

- WeChat accepts robot IDs 1–30 and defaults to 1. The legacy flags `--desc` and `--private-key-path` remain available. Conflicting alias values cause an error.
- Douyin requires three nonnegative version components and accepts channels 1–24. Reuse a local session or supply both `--upload-email` and `--upload-password`. Process listings may expose credentials. Disable command echoing in CI.
- Alipay can assign the version automatically. Huawei accepts 0 or 1 for the mainland distribution flag.
- Taobao requires an AppID, a three-part numeric version and a CLI token for that game. Each upload uses a temporary configuration that is removed afterward. The plugin leaves the global token untouched. Disable command echoing in CI.
- For token authentication, `--upload-access-token` takes precedence over `--access-token`. The API still accepts the token as argument three and upload options as argument four.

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

## Global Options

All commands support the following global options:

- `--config <path>` - Specify configuration file path
- `--engine-path <path>` - Select an Engine SDK; overrides the project configuration and the local default
- `--debug` - Enable debug mode
- `--no-interactive` - Disable interactive mode (for CI, interactive mode enabled by default)
- `-V, --version` - Print the version number

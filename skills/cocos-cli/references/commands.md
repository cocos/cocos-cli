# What each public cocos command does

Run as `npx cocos <command>` from the directory that has `@cocos/cocos-cli` installed. Global options: `--no-interactive`, `--debug`, `--config <path>`, `--engine-path <path>`. A command downloads the components and engine parts it needs the first time it runs.

This page follows `cocos --help` of `@cocos/cocos-cli` 0.2.0-beta.5.

| Command | What it does | Options | Notes |
|---|---|---|---|
| `create` | Writes the project skeleton: `package.json` and `settings/`. | `-j, --project <dir>` (required), `-t, --type 2d\|3d` (default 3d) | Writes no `assets/` directory and no scene. Use `scripts/new-project.mjs`. The "Next steps" hint it prints does not finish the project. |
| `build` | Builds the project for one platform into `<project>/build/<platform>/`. | `-j, --project <dir>` (required), `-p, --platform <name>`, `-c, --build-config <file>` | Does not fail on TypeScript errors in scripts. The first build compiles the engine and takes minutes. |
| `run` | Opens an existing build in the system browser. | `-p, --platform`, `-d, --dest <build dir>` | |
| `make` | Packs a finished build into the platform package format. | `-p, --platform`, `-d, --dest <build dir>` | Only for platforms that define a make stage. |
| `upload` | Uploads a finished package. | `-p, --platform`, `-d, --dest <build dir>` | Web platforms have no upload stage, so `upload -p web-mobile` fails. |
| `publish` | Publish stage after an upload. | `-p, --platform`, `-d, --dest <build dir>` | Only for platforms that define this stage. |
| `auth` | Signs in through the browser and stores the session in the user's home directory. | `--timeout <seconds>` | Opens the browser and waits. There is no `login` command and no `logout` command in this package. |
| `doctor` | Shows CLI and engine versions, paths and installed parts, without loading the engine. | `-j, --project <dir>`, `--json` | `--json` prints `engine.path` and `cli.path`. |
| `component list` / `component install` | Shows or downloads CLI components. | `--json` on `list`; `-p, --platform` and `--all` on `install` | Optional. Commands download what they need. |
| `engine list` / `engine install` | Shows or downloads engine parts. | `-j, --project <dir>`, `-p, --platform`, `--all`, `--json` on `list` | Optional. |
| `start-mcp-server` | Starts an MCP server for a project. | `-j, --project <dir>` (required), `-p, --port <n>` (default 9527) | Served at `http://localhost:<port>/mcp`. |

## Platforms for `build`

| Platform | What the build needs |
|---|---|
| `web-mobile` | Node.js. Phone-style page. The default choice for a browser game. |
| `web-desktop` | Node.js. Desktop page with a fixed-size frame. |
| `android`, `ios`, `windows`, `mac`, and the other names printed by `cocos build --help` | The platform SDK, in addition to the CLI. |

## Project layout after `scripts/new-project.mjs`

```text
game/
├── assets/                 scene.scene, scripts/*.ts, and a .meta beside each script
├── settings/v2/packages/   project and engine settings
├── library/, temp/         generated caches
├── build/<platform>/       build output
├── package.json
└── tsconfig.json           extends temp/tsconfig.cocos.json after the first build
```

---
name: cocos-cli
description: Create, script, type-check and build Cocos games with the official @cocos/cocos-cli npm package, starting from an empty directory. Use when asked to make a Cocos game or project, add a TypeScript component, build web-mobile or web-desktop, or find out what the public cocos command can do.
compatibility: Node.js 22, npm, network access for the CLI and engine download. macOS or Windows.
license: MIT
---

# Cocos CLI

Paths that start with `scripts/` or `references/` are inside this skill's directory. Run those scripts with `node <this skill's directory>/scripts/<name>.mjs ...`. Paths such as `game/assets/...` are inside the working directory. The scripts need only Node.js.

The published command list has no preview-server command and no `login` command. Check a change by type-checking, building `web-mobile`, and opening the build over HTTP. Sign in with `cocos auth` only when a command asks for it.

## 1. Install the CLI

```bash
node -v
npm init -y
npm install @cocos/cocos-cli
npx cocos --version
```

`node -v` must print `v22`. Install `@cocos/cocos-cli`. The unscoped name `cocos-cli` on the public npm registry is a different package and has no `cocos` command.

The npm package is only the command entry. The first command that needs a component or an engine part downloads it. Later commands reuse that download. Run `cocos` commands as `npx cocos ...` from the directory where the package is installed, and pass `--no-interactive` to `create` and `build`.

## 2. Create a project that builds

Use the script. Do not stop after `cocos create`.

```bash
node scripts/new-project.mjs game --type 2d
```

`cocos create` writes `package.json` and `settings/`, and it writes no `assets/` directory and no scene. A build of that project fails with `startScene("") validation failed`. The script runs `create`, copies the engine's default scene for the type to `game/assets/scene.scene`, and writes `game/tsconfig.json`. The "Next steps: cocos create --project ." line printed by `create` does not add the scene.

The 2D scene has a `Canvas` node. Components attached under that node are drawn by its camera.

## 3. Add game code

Put TypeScript under `game/assets/`, one `@ccclass` component per file:

```ts
import { _decorator, Component } from 'cc';
const { ccclass } = _decorator;

@ccclass('Game')
export class Game extends Component {}
```

A script runs only after its component is attached to a scene node:

```bash
node scripts/attach-script.mjs game assets/scripts/Game.ts
```

The default node is `Canvas`. Attaching writes `Game.ts.meta` the first time. Leave that `.meta` file in place afterwards, because the scene stores its uuid. Do not add components by editing the `.scene` file by hand. For a 2D game, one root component that builds its child nodes in code is enough; see the `cocos-2d-game` skill.

## 4. Type-check, then build

```bash
node scripts/typecheck.mjs game
npx cocos build -j game -p web-mobile --no-interactive
```

`typecheck.mjs` exits 1 when `assets/` has TypeScript errors. The build still succeeds in that case, and the game breaks later, so fix the errors first.

A successful build ends with `Build completed successfully` and writes `game/build/web-mobile/`. The first build downloads the build components and engine parts and takes several minutes. These lines during the build are expected: `Non-assets TypeScript errors`, `Cannot find type definition file for './temp/declarations/...'`, and `Browserslist: caniuse-lite is old`.

Run the build in the foreground and read its output directly. In Windows PowerShell 5.1, redirecting with `2>&1` turns stderr lines into a `NativeCommandError` that looks like a failure. The exit code and the success line are what count.

Open the build over HTTP. A `file://` page does not run it:

```bash
node scripts/serve-build.mjs start game/build/web-mobile
node scripts/serve-build.mjs stop game/build/web-mobile
```

`start` prints `url`, `pid`, `port` and `title`. The title should be `Cocos Creator | <project name>`. Stop every server this script started before finishing. `serve-build.mjs stop` with no folder stops all of them.

## 5. What this package provides

Read `references/commands.md` before using a command that is not covered above.

- `npx cocos --help` lists `auth`, `build`, `component`, `create`, `doctor`, `engine`, `make`, `publish`, `run`, `start-mcp-server` and `upload`.
- `web-mobile` and `web-desktop` build with Node.js alone. `android`, `ios`, `windows`, `mac` and the other native platforms also need that platform's SDK. `cocos build --help` names the platform list.
- `make`, `upload` and `publish` apply only where that platform defines the stage. `upload -p web-mobile` fails because the web platforms have no upload stage.
- `run` opens an existing build in the system browser.
- `start-mcp-server` starts the MCP server for a project.
- `cocos auth` opens a browser sign-in. Use it when a command says the session is missing. The public package has no `cocos login` command.

Diagnose with `npx cocos doctor -j game`, `npx cocos component list` and `npx cocos engine list -j game`. `references/troubleshooting.md` lists the failures seen with this package.

# Cocos CLI Commands

This directory contains all command implementations for Cocos CLI.

## Available Commands

### `cocos create`

Create a new Cocos **project**

**Usage:**

```bash
cocos create --project <target-path> [options]
```

**Required Parameters:**

- `--project <path>` - Target project directory (will be created at this path)

**Optional Parameters:**

- `-t, --type <type>` - Project type (`2d` or `3d`, default: `3d`)

**Examples:**

```bash
cocos create --project /path/to/MyGame --type 3d
cocos create --project ./My2dGame --type 2d
```

### `cocos build`

Build Cocos project

**Usage:**

```bash
cocos build --project <project-path> [options]
```

**Required Parameters:**

- `--project <path>` - Cocos project path

**Optional Parameters:**

- `-p, --platform <platform>` - Target platform (web-desktop, web-mobile, android, ios, etc.)
- `--config <path>` - Specify configuration file path
- `--log-dest <path>` - Specify log file path
- `--skip-check` - Skip option validation
- `--stage <stage>` - Build stage (compile, bundle, etc.)

**Examples:**

```bash
cocos build --project /path/to/project --platform web-mobile
```

### `cocos start-mcp-server`

Start MCP (Model Context Protocol) server

**Usage:**

```bash
cocos start-mcp-server --project <project-path> [options]
```

**Required Parameters:**

- `--project <path>` - Cocos project path

**Optional Parameters:**

- `-p, --port <number>` - MCP server port number (default: 3000)
- `--scene-worker <auto|eager|lazy>` - When the scene worker process runs (default: `auto`; env: `COCOS_SCENE_WORKER`)
  - `auto` - start it on demand for a text-format project (`sceneFormat: "text"`) that is not shared with an editor; start it with the server otherwise
  - `eager` - always start it with the server and keep it running
  - `lazy` - always start it on the first call that needs it, and stop it when idle
- `--scene-idle-ms <ms>` - Idle time before an on-demand scene worker is stopped; `0` never stops it (default: 180000; maximum: 2147483647; env: `COCOS_SCENE_IDLE_MS`)

An on-demand worker is only stopped when nothing would be lost: no unsaved changes, no undo history, nothing running in the editor and no attached editor client. The scene that was open is reopened by the next call that needs it. Set `COCOS_SCENE_WORKER_EVENT_LOG=<file>` to record every worker fork and exit.

**Examples:**

```bash
cocos start-mcp-server --project /path/to/project --port 3000
cocos start-mcp-server --project /path/to/project --scene-worker eager
```

### `cocos wizard`

Start interactive wizard

**Usage:**

```bash
cocos wizard
```

**Description:**
Start interactive wizard to guide you through project setup and operations. Provides a friendly user interface to perform various CLI operations.

**Features:**

- 🏗️ Build project wizard
- 🚀 Start MCP server wizard
- ❓ Help information viewer

**Examples:**

```bash
cocos wizard
```

## Global Options

All commands support the following global options:

- `--config <path>` - Specify configuration file path
- `--debug` - Enable debug mode
- `--no-interactive` - Disable interactive mode (for CI, interactive mode enabled by default)

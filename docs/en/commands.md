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

### `cocos start-preview-server`

Start the preview server, which runs the project in a browser. It prints the `Preview URL` once it is ready and keeps running until it is stopped. It does not open a browser for you.

**Usage:**

```bash
cocos start-preview-server --project <project-path> [options]
```

**Required Parameters:**

- `-j, --project <path>` - Cocos project path

**Optional Parameters:**

- `-p, --port <number>` - Port to listen on (default: `7456`). When that port is taken the next free port is used, so rely on the address that is printed

**Examples:**

```bash
cocos start-preview-server --project /path/to/project
cocos start-preview-server --project /path/to/project --port 8080
```

**Notes:**

- Reload the page after changing a script, an image or a scene. Each time the page is opened the server imports what changed under `assets/`, and waits for scripts to compile before it returns the page. The server does not watch files and the page does not reload by itself.
- The page runs the start scene from the project settings, or the first scene of the project when none is set. Append `?scene=<uuid or db:// URL>` to the address to choose another one.
- Press Ctrl+C to stop it, or run `cocos stop-preview-server` from another terminal. SIGTERM and SIGHUP also stop it cleanly. If shutting down takes longer than 20 seconds the process exits anyway.
- Unlike a build, the preview does not show the engine splash screen, and it runs an unminified engine with every engine module.
- Only one preview server runs per project; starting a second one prints the address and process id of the running one. A preview server and an MCP server can run for the same project at the same time.

### `cocos stop-preview-server`

Stop the preview server that `start-preview-server` is running for a project. The command also succeeds when no preview server is running.

**Usage:**

```bash
cocos stop-preview-server --project <project-path>
```

**Required Parameters:**

- `-j, --project <path>` - Cocos project path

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

**Examples:**

```bash
cocos start-mcp-server --project /path/to/project --port 3000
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

# 🚀 Quick Start Guide

This guide will help you get started with Cocos CLI, from installation to basic usage.

## 🛠️ Installation

### 1. 📋 Prerequisites

- Node.js 22.17.0 or higher

### 2. Install from npm

```bash
npm install -g @cocos/cocos-cli
cocos --version
```

The official package is `@cocos/cocos-cli`. `cocos create` writes no scene. From a clone of this repository, add the scene with the skill script:

```bash
node skills/cocos-cli/scripts/new-project.mjs ./my-game --type 2d
cocos build --project ./my-game --platform web-mobile
```

After a global npm install, `create` the project, read `engine.path` from `cocos doctor --project ./my-game --json`, copy `<engine.path>/editor/assets/default_file_content/scene/2d.scene` to `./my-game/assets/scene.scene`, then build.

### 3. Develop from source

Git is required for a source checkout.

```bash
# Clone repository
git clone <repository-url>
cd cocos-cli

# Install dependencies
COCOS_SKIP_POSTINSTALL_PREPARE=true npm install

# Put a prepared Engine SDK in packages/engine, or configure enginePath
# in config.local.json at the CLI root. Relative paths use that root.
npm run setup:cli

# Link globally
npm link
```

For engine source development, explicitly run `npm run fetch:engine` when source is missing, `npm run install:engine`, then `npm run setup:dev` instead of `setup:cli`. Skip fetching for a custom engine. Default installation preserves automatic compilation; the SDK example explicitly skips root preparation with COCOS_SKIP_POSTINSTALL_PREPARE=true. See [environment setup](../dev/environment-setup.md) for local defaults and CI.

### 4. ✅ Verify Installation

```bash
# Check if command is available
cocos --help
cocos --version
```

## 📚 Basic Usage

### 🏗️ Create Project

```bash
# Create new Cocos project
cocos create --project ./my-game

# Specify project type (default: 3d)
cocos create --project ./my-game --type 2d
```

### ⚡ Build Project

```bash
# Build to Web Mobile platform
cocos build --project ./my-game --platform web-mobile

# Debug mode build
cocos build --project ./my-game --platform web-mobile --debug
```

## 🔌 MCP Server

Start MCP server to support AI tool integration:

```bash
# Start MCP server
cocos start-mcp-server --project ./my-game --port 9527
```

## ⚙️ Common Options

### 🚫 Non-interactive Mode

Use in CI environments or automated scripts:

```bash
cocos --no-interactive build --project ./my-game
```

### 🐛 Debug Mode

Get detailed execution information:

```bash
cocos --debug build --project ./my-game
```

Build heartbeats update panel progress every 10 seconds without appending repeated `Still running: ...` logs by default.
To diagnose a build with no new progress, set the environment variable `COCOS_BUILD_HEARTBEAT_LOG=true`
before starting the process and enable debug mode as shown above. A heartbeat indicates that the process can still
send updates; it does not indicate actual build progress.

## 🔧 Troubleshooting

### ❌ Command Not Found

```bash
# Check global link
npm list -g --depth=0

# Re-link
npm unlink -g cocos-cli
npm link
```

### ❌ Permission Denied (macOS / Linux)

If `cocos` command fails with permission error after `npm link`:

```bash
npm run chmod
```

### ⚠️ Build Errors

```bash
# Clean and rebuild
npm run build:clear
npm run build
```

### 📁 Project Path Issues

- Use absolute paths
- Ensure project directory exists and is accessible
- Check if project contains necessary configuration files

## 🎯 Next Steps

- View [Commands Documentation](src/commands/readme.md) to learn all available commands
- Read [API Documentation](docs/core/ConstantOptions.md) to understand configuration options
- Check [Tool Download Guide](docs/download-tools.md) to learn about development tools

## ❓ Get Help

```bash
# Display help information
cocos --help

# Display help for specific command
cocos build --help
cocos create --help
```

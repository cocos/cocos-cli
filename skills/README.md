# Cocos CLI skills

Agent skills for the official `@cocos/cocos-cli` package. Each directory with a `SKILL.md` is one skill. Paths inside a skill are relative to that skill's directory.

| Skill | Use it for |
|---|---|
| `cocos-cli/` | Install the CLI, create a project that builds, attach a TypeScript component, type-check, build a web game, and see which commands this package provides |
| `cocos-2d-game/` | Write a 2D game in code, starting from `assets/GameRoot.ts` |

The scripts need Node.js 22 and an installed `@cocos/cocos-cli`.

- `cocos-cli/scripts/new-project.mjs <dir> [--type 2d|3d]` runs `cocos create`, then adds the engine's default scene and a root `tsconfig.json`. `cocos create` writes no scene, and a project without a scene cannot be built.
- `cocos-cli/scripts/attach-script.mjs <project> <assets/...ts> [--node Canvas]` attaches a component to a scene node.
- `cocos-cli/scripts/typecheck.mjs <project>` type-checks `assets/`. `cocos build` does not fail on script type errors.
- `cocos-cli/scripts/serve-build.mjs start|stop <build dir>` serves a build folder over HTTP and stops it again.

## Loading the skills

- Cursor: copy the skill directories into `.cursor/skills/`, or open this repository and read `skills/cocos-cli/SKILL.md`.
- Claude Code: copy them into `.claude/skills/`.
- Other agents: start from `skills/cocos-cli/SKILL.md`.

Install the CLI with `npm install @cocos/cocos-cli`. Do not install the unscoped package `cocos-cli`.

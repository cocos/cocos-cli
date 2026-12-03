# Pure CLI Localization build configuration handoff

## Purpose

This branch is a documentation-only handoff for the next engineer or machine. It captures the current investigation, the exact remaining gap, the relevant code paths, the proposed minimal implementation, and the acceptance criteria.

## Code included in this draft

This draft now includes the existing, deliberately partial CLI-side work from the Localization integration branch:

- `cb346d6f` — cherry-pick of `3800dc43` (`[break] refactor: consume generic extension sources and mounts`)
  - Introduces shared extension contribution/source resolution.
  - Moves AssetDB mount discovery and runtime reconciliation toward generic extension sources.
  - Updates Builder extension discovery to consume the same contribution model.
  - Updates scripting database paths and related tests.

This code was carried over as-is from the existing local implementation, with conflicts resolved toward current `upstream/main`. It is a partial handoff, not a claim that the implementation is complete or fully verified.

The companion plugin-side work is tracked as the Localization generic extension mount change (`2dbefd1` in `pink-extensions`) and should be linked from this PR when available.

## Current state

Fetched baseline:

- `upstream/main`
- `72ab192d fix(builder): disable debug mode by default (#1071)`
- Fetched on 2026-12-03

Already completed and merged upstream:

- `65075123 fix: support built-in localization runtime, preview, and builder hooks (#923)`
  - Built-in extension root discovery
  - AssetDB mount and runtime reconcile for Localization
  - Preview entry loading and routing
  - Builtin Builder hook loading
  - Fatal failure semantics for internal Builder hooks
- `8595d1b2 [fix] Skip legacy project Localization mounts and Preview execution (#949)`
  - Legacy project Localization mount and Preview execution are skipped

The work in this handoff is the remaining issue:

> A pure `cocos build` invocation does not assemble the Localization plugin's default `packages["localization-editor"]` build options when the project has Localization enabled but no explicit build config is supplied.

The plugin hook therefore receives no package options and reports a missing configuration error. Programmatic callers that explicitly pass `packages["localization-editor"]` are not affected.

## Required product behavior

For a Localization-enabled project:

1. If the project is disabled or does not define a source language, no Localization package defaults should be injected. The Builder hook should remain inactive/skip.
2. If the project is enabled and the build task has no `packages["localization-editor"]`, inject the plugin-owned default:
   - only the source language selected in `targetLanguageMap`
   - `defaultLanguage` equal to the source language
   - `fallbackLanguage` equal to the source language
3. If the caller explicitly provides `packages["localization-editor"]`, preserve it. Explicit values win, including an explicit `targetLanguageMap: {}` which means Localization is intentionally skipped for this build.
4. Invalid or unreadable project configuration must fail clearly. Do not silently continue with Localization bypassed.
5. Do not duplicate Localization business rules in the CLI. The plugin remains the owner of project settings, source-language discovery, and default option generation.

## Relevant CLI code paths

- `src/commands/build.ts`
  - Reads an optional `--build-config` JSON file.
  - Passes the resulting options object to `CocosAPI.buildProject`.
  - The command currently creates an options object even when no config file is supplied.

- `src/core/builder/index.ts`
  - `createBuildTask(platform, options)` only calls `pluginManager.getOptionsByPlatform(platform)` when `options` is absent.
  - Pure CLI passes an options object, so the current default-options path is not used for this missing-package case.

- `src/core/builder/manager/plugin.ts`
  - Scans builtin extension manifests for `contributions.builder`.
  - Stores extension Builder entry paths and registers them as internal hooks.
  - `getOptionsByPlatform` currently merges only project common/platform options from `builderConfig`.
  - `checkOptions` later applies `defaultsDeep(explicitOptions, defaultOptions)`, so any extension defaults returned from `getOptionsByPlatform` must preserve explicit caller values.

- `src/core/builder/share/builder-config.ts`
  - `builderConfig.projectRoot` is the project root after Builder initialization.
  - This is the context that should be passed to extension configuration providers.

## Relevant plugin code paths

Plugin repository: `pink-extensions`

- `pink-localization-editor/builder/entry.ts`
  - Currently exports only:
    - `throwError`
    - `onAfterInit`
    - `onBeforeBuildAssets`
  - It does not expose default build configuration to the pure CLI path.

- `pink-localization-editor/builder/configurationReader.ts`
  - Owns the relevant project rules:
    - `readBuildLocalLanguage(projectRoot)`
    - `readLocalizationDefaultBuildOptions(projectRoot)`
  - These already implement:
    - `L10nEnable !== true` -> undefined/inactive
    - missing source language -> undefined/inactive
    - enabled + source language -> default target map containing only the source language

- `pink-localization-editor/src/application/buildOptionsApi.ts`
  - Defines `buildConfigurations["localization-editor"]` with:
    - `isApplicable({ projectPath, platform })`
    - `queryDefaultPackageOptions({ projectPath, platform })`
  - This is exposed from the activated extension API, but pure CLI builds do not activate a Preview/extension host, so this path is not available to `cocos build`.

## Recommended minimal design

Use the existing Builder entry as the transport; do not add a new manifest protocol unless the current design proves insufficient.

1. In the plugin Builder entry, export an optional `buildConfigurations` object:
   - key: `localization-editor`
   - `isApplicable`: delegate to `readBuildLocalLanguage`
   - `queryDefaultPackageOptions`: delegate to `readLocalizationDefaultBuildOptions`
   - Reuse the exact functions from `builder/configurationReader.ts`. Do not copy the rules into the CLI.

2. In the CLI PluginManager:
   - Load the same builtin Builder entry modules that are already discovered for hooks.
   - Read an optional `buildConfigurations` export.
   - For each registered configuration:
     - call `isApplicable({ projectPath: builderConfig.projectRoot, platform })`
     - only call `queryDefaultPackageOptions` when applicable
     - insert the returned value under `packages[optionsKey]` only when that key is absent
   - A provider error must propagate.

3. Make the merge happen before `checkOptions` applies its existing `defaultsDeep` merge, so explicit caller options remain authoritative.

4. Keep the provider export optional. Existing builtin extensions without `buildConfigurations` must continue to work unchanged.

## Open implementation questions

- Whether provider discovery should be cached during `PluginManager.init()` or loaded on demand by `getOptionsByPlatform`.
- How to handle two applicable providers returning the same `optionsKey`:
  - preferred: fail with a clear diagnostics message rather than silently choosing one.
- Whether project-local extension Builder entries should also be considered later. This task is scoped to builtin extensions.
- Whether the plugin change should be delivered as a separate plugin PR because `cocos-cli` cannot rely on an unmerged plugin export.

## Acceptance and verification

Minimum regression tests:

- Provider is applicable and its default package options are injected into an otherwise unconfigured build task.
- Explicit `packages["localization-editor"]` values are not overwritten.
- Explicit `targetLanguageMap: {}` remains empty.
- Provider `isApplicable` false produces no injection.
- Provider errors propagate.

Real build verification:

- Enabled Localization project, no `--build-config`:
  - build succeeds
  - only source language is selected by default
  - Runtime JSON, translations, plural data, and referenced media are present
- Disabled Localization project:
  - no package defaults are injected
  - Builder hook remains inactive
- Enabled project with missing/invalid source language:
  - build fails with a non-zero exit code and no false success

Evidence boundaries to record in the final PR:

- Ordinary Node may fail because native modules use a different ABI. Use the Electron/Node runtime matching the installed native modules when necessary.
- Do not claim formal installer, OpenPaaS, every media type, or Runtime language switching is validated unless those paths are actually exercised.
- Do not replace the user's installed PinK plugin while testing.

## Key commands for the next machine

```powershell
git fetch upstream --prune
git fetch origin --prune
git switch codex/pure-cli-l10n-build-config
git status --short --branch
git log -5 --oneline --decorate
```

Inspect the pure CLI path:

```powershell
Get-Content src/commands/build.ts
rg -n "getOptionsByPlatform|checkOptions|defaultsDeep|contributions.builder" src/core/builder
```

Inspect the plugin contract:

```powershell
rg -n "readBuildLocalLanguage|readLocalizationDefaultBuildOptions|buildConfigurations|queryDefaultPackageOptions" pink-localization-editor
```

## Summary

The builtin Localization runtime, Preview, and Builder hook plumbing is already merged. The remaining work is a narrow default-options assembly bridge from the plugin's read-only project configuration API into the pure CLI build task, with explicit caller options taking precedence and all project/configuration errors remaining fatal.
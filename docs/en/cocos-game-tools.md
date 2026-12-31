# Game goals and runtime evidence

Start in the game root. Run `cocos tools profile --guide` to read the shared rules and one version-specific guide. The profile uses Creator metadata or the PinK project marker, never the application's release number. Pass `--engine <source>` to check a local source tree. Creator 2.x and 3.x keep their matching editor for import, preview and build. A profile identifies a development path. Only an actual run identifies the loaded SDK.

## Choose a host

```sh
cocos agent install                        # PinK default
cocos agent install --host codex           # Add Codex project hooks
cocos agent install --host claude          # Add Claude Code project hooks
```

Choose only the host you use. Add `--with-browser` to prepare missing browser tools. Later installations can add another host and upgrades remember the selection. Existing custom hooks are preserved. Review the exact commands with `/hooks` in a trusted local Codex project. Claude Code needs support for command arguments and Node.js 22.17+ on PATH. The host manages planning, model calls and continuation. Cocos runs local checks and returns a short result. If hooks are unavailable, run the CLI directly.

## Freeze the acceptance criteria

For a small change, keep using `cocos tools playtest`. For an agreed milestone, the reviewer writes and checks the intent, inputs, expected state and no-input controls in `settings/game-agent-playtest.json`. The implementer fixes the game without changing these expectations.

On Cocos 4.x, the profile reports `sceneFormat`. Use the matching paths for both `scene` and `extraScenes` in the [JSON scene plan](../../static/game-agent/cocos-game-development/references/web-playtest.md) or [text scene plan](../../static/game-agent/cocos-game-development/variants/text/references/web-playtest.md). Before input, replay checks each page's launch UUID against the starting scene's `.meta`. See `launchScenes` in `browser.json` if a different scene with the same name loads.

```sh
cocos agent goal set
cocos agent goal verify
cocos agent goal status
```

In a chat, the assistant binds the original request using the startup hint and runs verify once. Stop can acknowledge current evidence from this turn. A direct CLI verification needs no chat binding. Verify exits 0 for PASS, 1 for FAIL or 2 for UNVERIFIED. Check the first diagnostic and the evidence path. A completed build alone cannot pass. Status checks the existing result without launching a browser.

One local goal is stored under the ignored `.cocos-agent/game-goal.sqlite3`. Use `pause` and `resume` as needed. Only after the developer accepts a new scope, use `clear <id>` and set a new goal. This prevents accidental plan drift. It does not isolate users with write access or prove requirements missing from the plan. Project-owned preview scripts keep their original workflow. Goal verification requires the managed Web client.

Run `goal verify` and `goal status` in the same terminal environment. If the project playtest host uses different tools or build settings, the caller runs the verification locally and needs access to a browser. Ordinary preview requests can still use the host.

## Add measurable budgets

Merge this optional property into an existing plan. Choose the bounds and thresholds before implementing the change.

```json
{
  "quality": {
    "performance": { "samples": 60, "maxP95Ms": 50 },
    "visual": [{ "region": [0.5, 0.78, 0.4, 0.2], "color": [20, 225, 249], "tolerance": 42, "minRatio": 0.002 }]
  }
}
```

Each explicit performance run samples intervals between advancing Cocos frames after the final action. The region is normalized x, y, width and height from the top left of the final game screenshot with stats hidden. The report retains individual intervals and pixel counts. These checks cover browser frame cadence and specific visual requirements. Device GPU time and artistic quality need separate review.

## Inspect the live editor

```sh
cocos tools headless snapshot --node Canvas/Score
cocos tools headless verify --scene db://assets/Goal.scene --node Canvas/Score --component cc.Label --property string --equals '"Cocos QA"' --asset db://assets/Goal.scene
```

These JSON scene examples use one read-only session on an existing MCP backend. Use `--node / --property name` to read the root name. For an open prefab, pass its URL to `--scene`. The backend must support asset lookup by UUID. A missing backend or required query yields UNVERIFIED. Check persistence by saving and reopening through the editor API.

For text scenes, an attached editor can expose the current scene identity through `cocos tools headless snapshot`. Live node and component queries are unavailable. Read the saved YAML and use `tscene-validate` to check the file. Verify player behavior separately in the Web replay.

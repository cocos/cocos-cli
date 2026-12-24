# Develop and playtest a game with Cocos Agent

Cocos Agent gives your coding assistant project instructions, engine references and CLI tools. PinK manages the conversation and tool calls. You can also use the CLI directly to look up an API, check assets or replay a game.

## Try a round in PinK

Use Node.js 22.17 or later and a Cocos CLI that lists `agent` in `cocos --help`. Run this from an existing game root.

```sh
cocos agent install --with-browser
```

The installer reuses Playwright and Chrome when available and prepares missing Playwright or Chromium components. To skip browser setup, use `cocos agent install`. Neither option requires Python.

For split SDKs, use `cocos tools engine-update sources` to inspect the CLI, engine and declaration paths. The install option `--sdk` takes the CLI directory. The project can select an engine with `engineSdk.path` or pin its version with `engineSdk.version`.

Open the game root as a trusted PinK workspace, allow Chat Hooks and wait for SDK initialization. Start a new chat with a request that describes the player's actions and the expected results.

> Make a 2D game with Hit and Restart buttons. Each hit adds one point. Win on the third hit. A fourth hit must leave the score unchanged. Restart resets the score to zero and lets me score again. Play through the game and show me the results.

On the first engine check, choose whether to review the current SDK now or defer and keep working. The assistant prepares or reuses `settings/game-agent-playtest.json`, binds the relevant steps to this request and runs the playtest. You can leave `bind` to the assistant.

| Question | What to look for |
| --- | --- |
| Did the session use my project instructions? | Check the startup hook output or a `cocos tools engine-update check` call before the first edit. Installed files alone do not establish that the session ran the check. |
| Did the test cover the request? | Look for the third hit, unchanged score on the fourth hit, reset to zero and scoring after restart. Each needs its own observation. |
| Does the evidence match this game? | Check the project and SDK identity, player inputs, observed values and screenshots. Ask for any missing steps to be tested. |

If there is no startup record, check the workspace root, `AGENTS.md`, `.github/hooks/` and `chat.useHooks`. The installer preserves custom instructions and explicit opt-outs. A fresh install places the guide in `docs/game-agent/cocos-game-development/GUIDE.md` and the executable tools in `tools/cocos-game-development/`.

## What to ask for

The assistant reads the topic relevant to the task. For version-sensitive work it can check the selected SDK and look up a specific API or implementation.

| Example request | How to implement and verify it |
| --- | --- |
| Add a level and connect buttons to the score component | Use available CLI or MCP tools to edit scenes, nodes, components and prefabs. Save, reopen and check references. |
| Award points on the hit frame of a Spine attack | Check animation events and interruption handling. Test for early or duplicate scoring and restart. |
| Make only the hit enemy flash white when two enemies share a material | Check material instances and the Effect entry point, compile the `.effect` and compare the two objects on screen. |
| Generate a dynamic mesh, change post-processing or investigate a slow frame | Consult the mesh, render pipeline, GFX/RHI, Worker and Profiler references. Verify device support and collect measurements. |
| Integrate a mini-game platform | Check platform APIs and build settings, then verify in the platform tools and on a target device. |

One session handles routine work. If the rules conflict, a failure recurs or key evidence is missing, the guide suggests a design, specialist or independent QA review where the host supports it.

## Verify from the terminal

Run these commands as needed from the same game root. The first three work independently. The last requires an installed playtest client and a plan for this game.

```sh
cocos tools engine-update sources
cocos tools capabilities Node.addComponent --project . --kind api --exact
cocos tools check-assets
cocos tools playtest
```

`check-assets` reads the Git index. The managed Web playtest builds an isolated copy, sends input in a browser and compares results with a control page. For CLI-only use, follow `.cocos-agent/web-playtest.md` in the game to write the plan. The optional `cocos tools playtest --serve` command starts a persistent host. A single run works without it.

- `status: PASS` means the checks in the plan passed. `reused: true` identifies an existing valid report and screenshots.
- `FAIL` means a check failed. Use `stage`, the first error and the evidence paths to diagnose the failure, then repeat the same checks.
- `UNVERIFIED` means evidence is incomplete. Check the plan, environment and build inputs. `execution: COMPLETED` only confirms that execution produced a report.

Web evidence covers the tested browser environment. Verify PinK's native preview, mini-game devices and native targets separately.

## Keep the project current

- **Engine knowledge** follows the CLI and engine the project uses. When they change, choose to review local changes, sync a designated Git upstream first or defer. The assistant reviews affected topics and can save verified findings in the project knowledge base.
- **Project tools and guidance** ship with the local CLI. `cocos agent update` checks that local bundle without downloading a new CLI. After approval, the assistant applies the incremental update and preserves local edits and deletions. A shared runtime conflict stops the update before any writes.

See the [command reference](commands.md#cocos-agent), [playtest plan format (Chinese)](../../static/game-agent/cocos-game-development/references/web-playtest.md) and [implementation guide (Chinese)](../zh/cocos-game-tools.md).

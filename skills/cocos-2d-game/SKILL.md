---
name: cocos-2d-game
description: Write a complete 2D game for the Cocos engine in TypeScript with code-drawn graphics (Graphics, Label), keyboard and touch input, a fixed-step game loop, HUD and restart. Use when asked to make a 2D web game with Cocos, after or together with the cocos-cli skill.
license: MIT
---

# 2D games in Cocos with code only

Use the `cocos-cli` skill to create the project, attach the script, type-check and build. This skill is the game code. Paths that start with `assets/` or `references/` are inside this skill's directory.

## Approach that works without an editor

1. Create the project with `cocos-cli` (`--type 2d`).
2. Copy `assets/GameRoot.ts` from this skill to `<project>/assets/scripts/GameRoot.ts`. It is a working skeleton: a root component that builds its child nodes in code, draws a grid board with `Graphics`, shows a `Label` HUD, reads arrow keys, WASD and swipes, and advances the rules on a fixed time step.
3. Attach only this component to `Canvas` with `attach-script.mjs <project> assets/scripts/GameRoot.ts`.
4. Replace the placeholder rules with the real game. Split a large game into plain TypeScript modules that export classes or functions. Only the root needs `@ccclass` and attaching. Import a sibling with a relative path and no `.ts` extension: `import { Maze } from './maze';`.
5. After each meaningful change, run `typecheck.mjs`, then `npx cocos build -j <project> -p web-mobile --no-interactive`, and open the build with `serve-build.mjs`.

Drawing everything with `Graphics` avoids image assets, `.meta` files and asset loading.

## Graphics limits

One `Graphics` component can hold only about 65,000 vertices between two `clear()` calls. Past that, this engine version does not split the drawing; it crashes every frame with `RangeError: Invalid typed array length` from its Graphics upload code. Curves become many points, more when they are drawn larger, and a `stroke()` uses several vertices per point. A maze of a few hundred rounded, outlined walls on a tall portrait screen is enough.

- Use one `Graphics` node per layer, as the template does: walls, items, actors, effects. Give each layer its own child node under the root.
- Draw layers that do not change during a level once, in `reset()`. Redraw only the layers that change in `render()`.
- For many shapes, prefer filled `rect`s to rounded or stroked shapes, and small circles to large ones.
- If the error appears anyway, split the biggest layer over more `Graphics` nodes.

## Coordinates

- `Canvas` has (0,0) at the centre, +x right, +y up. The design size is 960x640, but the visible area depends on the screen. The width always fits, so a 16:9 landscape screen shows 960x540 and a portrait phone shows 960 wide and much taller. Read the real area in `onLoad()` with `const size = view.getVisibleSize();` (`import { view } from 'cc'`). Anything placed outside ±size.width/2 and ±size.height/2 is cut off.
- Keep game logic in grid cells with row 0 at the top, then convert: `x = (col - (COLS-1)/2) * CELL`, `y = ((ROWS-1)/2 - row) * CELL`. The template has `cellCenter()`.
- Size the board from the visible area, leaving room for the HUD: `CELL = Math.floor(Math.min((size.width - 40) / COLS, (size.height - 120) / ROWS))`. Place the HUD from the same numbers, for example at `y = size.height / 2 - 40`. Check both a landscape and a portrait window when you can.
- Touch and mouse positions from `event.getUILocation()` are in screen UI space with (0,0) at the bottom-left. For swipes only the difference matters.

## Game loop pattern

- `onLoad()`: build nodes, register input. `start()`: `reset()`. `onDestroy()`: `input.off(...)` for every `input.on(...)`.
- `update(dt)`: accumulate `dt` and run `step()` at a fixed interval for grid movement, or move continuously with `speed * dt`. Do not assume a fixed frame rate.
- Keep an explicit state: `'ready' | 'playing' | 'won' | 'over'`. Show what to press in the HUD for each state, and let any key or tap restart from `won` or `over`.
- Buffer the requested direction and apply it at the next step when the target cell is free.
- Collisions on a grid: compare cells after each step, and also check swapped positions.
- For enemies on a grid, choose at each step among the free neighbour cells, without reversing unless stuck, and prefer the cell that gets closer to a target. A breadth-first search gives the shortest path. Add some randomness so enemies do not move in lockstep.
- Describe levels as string arrays (`'#'` wall, `'.'` item, `' '` empty, letters for spawn points) and parse them in `reset()`. Check that every row has the same length.

## Checklist before calling the game done

- Type-check passes.
- The web-mobile build succeeds.
- In the served build, the game draws on start, responds to arrow keys, WASD and swipes or taps, keeps score, can be won and lost, and restarts, in both a landscape and a portrait window.
- The browser console has no exceptions during a short play.
- Code compiles under the engine's TypeScript settings (`strict` off; decorators on). Avoid Node.js APIs (`fs`, `process`) and DOM access; use `cc` APIs. `console.log` is fine for debugging.

`references/api.md` lists the `cc` APIs used most for this kind of game, with the names in this engine version.

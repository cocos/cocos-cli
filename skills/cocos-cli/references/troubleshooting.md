# Troubleshooting

## `cocos create` finished, and the build fails with `startScene("")`

`create` writes no scene. Run `scripts/new-project.mjs` on that directory. It adds the engine's default scene. `npx cocos doctor -j <project> --json` prints the engine directory as `engine.path`. The scene templates are under `<engine>/editor/assets/default_file_content/scene/`. Copy only the `.scene` file.

## `unknown command 'start-preview-server'` or `unknown command 'login'`

Those names are not commands of `@cocos/cocos-cli` 0.2.0-beta.5. Build with `npx cocos build -j <project> -p web-mobile --no-interactive` and open the build with `scripts/serve-build.mjs`. Sign in with `npx cocos auth` when a command asks for a session.

## The game is blank or broken after a build

- Run `scripts/typecheck.mjs <project>`. The build does not stop on type errors in scripts.
- Confirm the component is attached. `scripts/attach-script.mjs` prints `"attached":"already"` when it is.
- Serve the build folder over HTTP. Opening `index.html` as a file does not run the game.
- A runtime exception in `start()` or `update()` stops that component. Read the browser console.

## Warnings that are expected during `cocos build`

- `Non-assets TypeScript errors detected` with `Cannot find type definition file for './temp/declarations/cc'`: use `scripts/typecheck.mjs` for script errors.
- `Browserslist: caniuse-lite is old`: the build can still succeed.

## `upload` fails for web-mobile or web-desktop

The web platforms have no upload stage.

## `npx cocos` asks to install a package

The current directory has no `@cocos/cocos-cli` in `node_modules`. Install it there, or run the command from the directory that has it.

## Scripts and `.meta` files

The scene refers to a script by the uuid in its `.meta`. If the `.meta` file is deleted, run `scripts/attach-script.mjs` again.

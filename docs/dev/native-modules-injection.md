# Native Packages in PinK and Standalone Node.js

When PinK starts a CLI process, its common process bootstrap redirects `sharp` and `gl` requests to the complete packages bundled with PinK. This includes their JavaScript code, package metadata, dependencies and native binaries. PinK handles Electron compatibility and the ASAR / unpacked layout when it builds the editor.

The CLI does not initialize the host loader or select host `.node` files. The old `COCOS_CLI_GL_NODE` and `COCOS_CLI_SHARP_NODE` patches have been removed. Processes started through PinK inherit the host bootstrap configuration, including descendant CLI processes.

## Release and Development

- The PinK (`--electron`) release skips Electron rebuilds. There is no CLI `npm run rebuild` command or pinned `engines.electron` version.
- The standalone Node.js (`--nodejs`) release still runs `npm run rebuild:node-gyp`, which applies the remaining patches and runs `npm rebuild` for the Node.js runtime used to build the release.
- For local standalone Node.js development, use `npm run rebuild:node-gyp` when native dependencies need rebuilding.
- The remaining `gl` patch contains native-source V8 compatibility fixes; it does not select a host binary.

## Compatibility

Ship this cleanup with the host package loader in [PinK PR #1894](https://github.com/SUD-GLOBAL/PinK/pull/1894). Older PinK versions rely on the removed native binding overrides and must continue using a compatible CLI release until the host is updated.

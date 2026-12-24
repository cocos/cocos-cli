'use strict';

// Opt in to both browser suites without changing a game, its SDK binding or the shared PR workflow.
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { prepareBrowser } = require('../static/game-tools/cocos-game-development/setup.cjs');

const root = path.resolve(__dirname, '..');
try {
    const tools = { chrome: process.env.CHROME_PATH, chromeSource: 'explicit' };
    prepareBrowser(root, tools, {});
    const result = spawnSync(process.execPath, ['--test', '--test-concurrency=1',
        'tests/game-tools-browser.test.cjs',
        'static/game-tools/cocos-game-development/web-playtest/browser-controls.test.cjs',
    ], {
        cwd: root, stdio: 'inherit',
        env: { ...process.env, PLAYWRIGHT_MODULE: tools.playwright, CHROME_PATH: tools.chrome },
    });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
} catch (error) {
    console.error('Cannot run browser playtests:', error.message);
    process.exitCode = 1;
}

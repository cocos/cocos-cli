import {
    join, root, spawnSync, testEnvironment, useAgentInstallFixture,
} from './agent-install-harness';

describe("agent-install-contracts.test", () => {
    useAgentInstallFixture();

    it('passes the standalone Node learning, hook, and Web contracts', () => {
        const bundled = join(root, 'static/game-tools/cocos-game-development');
        const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--test', '--test-concurrency=4',
            join(root, 'tests/game-tools-hooks.test.cjs'), join(root, 'tests/game-tools-sdk-packaging.test.cjs'),
            join(root, 'tests/game-tools-agent-update.test.cjs'),
            join(bundled, 'scripts/test_engine_node.cjs'),
            join(bundled, 'web-playtest/mounts.test.cjs'), join(bundled, 'web-playtest/state.test.cjs'),
            join(bundled, 'web-playtest/browser-controls.test.cjs'),
            join(root, 'tests/game-tools-browser.test.cjs')], {
            cwd: root, env: testEnvironment(), encoding: 'utf8',
        });
        if (result.status !== 0) throw new Error(result.stderr + result.stdout);
    }, process.env.PLAYWRIGHT_MODULE ? 240_000 : 180_000);
});

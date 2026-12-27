import {
    cli, cliWithEnv, copyEngineResolver, createHash, docsDir, existsSync, expectLegacyTools, expectSamePath,
    fx, installedHashes, isAbsolute, join, legacyTools, mkdirSync, observedEngine, readdirSync, readFileSync,
    realpathSync, relative, renameSync, resolve, rmSync, root, run, runNode, seedLegacyInstall, seedLegacyTools,
    sep, setup, spawnSync, testEnvironment, toolDir, unpackedCli, useAgentInstallFixture, webTools, writeEngine,
    writeFileSync,
} from './agent-install-harness';

describe("agent-install-contracts.test", () => {
    useAgentInstallFixture();

    it('passes the standalone Node learning, hook, and Web contracts', () => {
        const bundled = join(root, 'static/game-tools/cocos-game-development');
        const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--test', '--test-concurrency=1',
            join(root, 'tests/game-tools-hooks.test.cjs'), join(root, 'tests/game-tools-sdk-packaging.test.cjs'),
            join(root, 'tests/game-tools-agent-update.test.cjs'),
            join(bundled, 'scripts/test_engine_node.cjs'),
            join(bundled, 'web-playtest/mounts.test.cjs'), join(bundled, 'web-playtest/state.test.cjs'),
            join(bundled, 'web-playtest/client.test.cjs'), join(bundled, 'web-playtest/browser-controls.test.cjs'),
            join(root, 'tests/game-tools-browser.test.cjs')], {
            cwd: root, env: testEnvironment(), encoding: 'utf8',
        });
        if (result.status !== 0) throw new Error(result.stderr + result.stdout);
    }, process.env.PLAYWRIGHT_MODULE ? 240_000 : 120_000);
});

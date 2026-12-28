import { join, root, spawnSync } from './agent-install-harness';

describe("agent-install-web-client.test", () => {
    it('passes the standalone Web playtest client contracts', () => {
        const env = { ...process.env };
        delete env.COCOS_AGENT_SDK;
        delete env.COCOS_CLI_ROOT;
        delete env.COCOS_ENGINE_ROOT;
        const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--test',
            join(root, 'static/game-tools/cocos-game-development/web-playtest/client.test.cjs')], {
            cwd: root, env, encoding: 'utf8',
        });
        if (result.status !== 0) throw new Error(result.stderr + result.stdout);
    }, 600_000);
});

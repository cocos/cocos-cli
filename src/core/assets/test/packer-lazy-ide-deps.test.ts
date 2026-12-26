import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';

describe('packerLazyIdeDeps switch centralized parsing', () => {
    const envKey = 'COCOS_PERF_PACKER_LAZY_IDE_DEPS';
    let savedEnv: string | undefined;

    beforeEach(() => {
        savedEnv = process.env[envKey];
        delete process.env[envKey];
        refreshPerfSwitchCache();
    });

    afterEach(() => {
        if (savedEnv === undefined) delete process.env[envKey];
        else process.env[envKey] = savedEnv;
        refreshPerfSwitchCache();
    });

    it('defaults to false when env unset and caches value until refreshPerfSwitchCache', () => {
        expect(isPerfSwitchEnabled('packerLazyIdeDeps')).toBe(false);
        process.env[envKey] = '1';
        expect(isPerfSwitchEnabled('packerLazyIdeDeps')).toBe(false);
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('packerLazyIdeDeps')).toBe(true);
    });

    it('honors falsy values case-insensitively and truthy values', () => {
        for (const falsy of ['0', 'false', 'off', 'no', 'OFF', 'False', 'NO']) {
            process.env[envKey] = falsy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('packerLazyIdeDeps')).toBe(false);
        }
        for (const truthy of ['1', 'true', 'TRUE', 'yes']) {
            process.env[envKey] = truthy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('packerLazyIdeDeps')).toBe(true);
        }
    });
});

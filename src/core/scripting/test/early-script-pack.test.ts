import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import { PackerDriver } from '../packer-driver';
import scriptManager from '../index';

describe('earlyScriptPack switch and forceBuild bypass', () => {
    const envKey = 'COCOS_PERF_EARLY_SCRIPT_PACK';
    let savedEnv: string | undefined;

    beforeEach(() => {
        savedEnv = process.env[envKey];
        refreshPerfSwitchCache();
    });

    afterEach(() => {
        if (savedEnv === undefined) delete process.env[envKey];
        else process.env[envKey] = savedEnv;
        refreshPerfSwitchCache();
    });

    it('defaults to disabled in implementation commit and honors 0/false/off/no', () => {
        expect(isPerfSwitchEnabled('earlyScriptPack')).toBe(false);
        for (const falsy of ['0', 'false', 'OFF', 'No']) {
            process.env[envKey] = falsy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('earlyScriptPack')).toBe(false);
        }
        process.env[envKey] = '1';
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('earlyScriptPack')).toBe(true);
    });

    function createDriver() {
        const driver: any = Object.create(PackerDriver.prototype);
        driver._logger = { debug: jest.fn() };
        driver._assetChangeQueue = [];
        driver._deferBuilds = true;
        const interopQueue: any[] = [];
        driver._assetDbInterop = {
            onAssetChange: jest.fn((c: any) => interopQueue.push(c)),
            getAssetChangeQueue: jest.fn(() => interopQueue.splice(0, interopQueue.length)),
            resetAssetChangeQueue: jest.fn(),
        };
        driver._startBuild = jest.fn(async () => { driver._assetChangeQueue = []; });
        return driver;
    }

    it('PackerDriver.build stays deferred by default during deferral and builds once when forceBuild=true', async () => {
        const driver = createDriver();
        await driver.build([{ filePath: '/a.ts' } as any], undefined, false);
        expect(driver._startBuild).not.toHaveBeenCalled();
        expect(driver._assetChangeQueue).toHaveLength(1);

        await driver.build([{ filePath: '/a.ts' } as any], undefined, true);
        expect(driver._startBuild).toHaveBeenCalledTimes(1);
        expect(driver._assetChangeQueue).toHaveLength(0);
        // Defer flag itself is not mutated by forceBuild
        expect(driver._deferBuilds).toBe(true);

        // Subsequent normal deferred call still defers
        await driver.build([{ filePath: '/b.ts' } as any], undefined, false);
        expect(driver._startBuild).toHaveBeenCalledTimes(1);
        expect(driver._assetChangeQueue).toHaveLength(1);
    });

    it('scriptManager.compileScripts forwards forceBuild to PackerDriver.build', async () => {
        const fakeDriver = { build: jest.fn().mockResolvedValue(undefined) };
        const spy = jest.spyOn(PackerDriver, 'getInstance').mockReturnValue(fakeDriver as any);
        try {
            const changes = [{ filePath: '/x.ts' } as any];
            await scriptManager.compileScripts(changes, true);
            expect(fakeDriver.build).toHaveBeenNthCalledWith(1, changes, undefined, true);

            await scriptManager.compileScripts(changes);
            expect(fakeDriver.build).toHaveBeenNthCalledWith(2, changes, undefined, false);
        } finally {
            spy.mockRestore();
        }
    });
});

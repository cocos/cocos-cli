import { refreshPerfSwitchCache } from '../../base/perf-switches';
import { PackerDriver } from '../packer-driver';
import scriptManager from '../index';

describe('PackerDriver initial build deferral', () => {
    function createDriver() {
        const driver: any = Object.create(PackerDriver.prototype);
        driver._logger = { debug: jest.fn() };
        driver._assetChangeQueue = [];
        driver._deferBuilds = false;
        const interopQueue: any[] = [];
        driver._assetDbInterop = {
            onAssetChange: jest.fn((c: any) => interopQueue.push(c)),
            getAssetChangeQueue: jest.fn(() => interopQueue.splice(0, interopQueue.length)),
            resetAssetChangeQueue: jest.fn(),
        };
        driver._startBuild = jest.fn().mockResolvedValue(undefined);
        return driver;
    }

    it('accumulates changes without building while deferral is enabled and flushes once when disabled', async () => {
        const driver = createDriver();
        driver.setDeferBuilds(true);
        await driver.build([{ filePath: '/a.ts' }] as any);
        await driver.build([{ filePath: '/b.ts' }] as any);
        expect(driver._assetDbInterop.onAssetChange).toHaveBeenCalledTimes(2);
        expect(driver._assetChangeQueue).toHaveLength(2);
        expect(driver._startBuild).not.toHaveBeenCalled();

        driver.setDeferBuilds(false);
        await driver.build();
        expect(driver._startBuild).toHaveBeenCalledTimes(1);
        expect(driver._assetChangeQueue).toHaveLength(2);
    });

    it('respects COCOS_PERF_SCRIPT_BUILD_DEFER=0 escape hatch', () => {
        const fakeDriver = { setDeferBuilds: jest.fn() };
        const spy = jest.spyOn(PackerDriver, 'getInstance').mockReturnValue(fakeDriver as any);
        const prev = process.env.COCOS_PERF_SCRIPT_BUILD_DEFER;
        try {
            delete process.env.COCOS_PERF_SCRIPT_BUILD_DEFER;
            refreshPerfSwitchCache();
            scriptManager.setInitialScriptBuildDeferral(true);
            expect(fakeDriver.setDeferBuilds).toHaveBeenLastCalledWith(true);

            process.env.COCOS_PERF_SCRIPT_BUILD_DEFER = '0';
            refreshPerfSwitchCache();
            scriptManager.setInitialScriptBuildDeferral(true);
            expect(fakeDriver.setDeferBuilds).toHaveBeenLastCalledWith(false);

            delete process.env.COCOS_PERF_SCRIPT_BUILD_DEFER;
            refreshPerfSwitchCache();
            scriptManager.setInitialScriptBuildDeferral(false);
            expect(fakeDriver.setDeferBuilds).toHaveBeenLastCalledWith(false);
        } finally {
            if (prev === undefined) {
                delete process.env.COCOS_PERF_SCRIPT_BUILD_DEFER;
            } else {
                process.env.COCOS_PERF_SCRIPT_BUILD_DEFER = prev;
            }
            refreshPerfSwitchCache();
            spy.mockRestore();
        }
    });
});

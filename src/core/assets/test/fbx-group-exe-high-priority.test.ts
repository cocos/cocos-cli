import os from 'node:os';
import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import { applyGroupExeHighPriority } from '../asset-handler/assets/utils/fbx-parallel-stack-converter';

describe('fbxGroupExeHighPriority switch and applyGroupExeHighPriority helper', () => {
    const envKey = 'COCOS_PERF_FBX_GROUP_EXE_HIGH_PRIORITY';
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
        jest.restoreAllMocks();
    });

    it('switch defaults to false and honors 0/false/off/no and 1/true', () => {
        expect(isPerfSwitchEnabled('fbxGroupExeHighPriority')).toBe(false);
        for (const falsy of ['0', 'false', 'off', 'no', 'OFF', 'No']) {
            process.env[envKey] = falsy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('fbxGroupExeHighPriority')).toBe(false);
        }
        for (const truthy of ['1', 'true']) {
            process.env[envKey] = truthy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('fbxGroupExeHighPriority')).toBe(true);
        }
    });

    it('does nothing when switch off or pid undefined; applies PRIORITY_HIGH with marker log when switch on', () => {
        const setPrioritySpy = jest.spyOn(os, 'setPriority').mockImplementation(() => {});
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

        applyGroupExeHighPriority(54321);
        expect(setPrioritySpy).not.toHaveBeenCalled();

        process.env[envKey] = '1';
        refreshPerfSwitchCache();
        applyGroupExeHighPriority(undefined);
        expect(setPrioritySpy).not.toHaveBeenCalled();
        expect(logSpy.mock.calls.some(c => String(c[0]).includes('[fbx-group-exe-high-priority] applied'))).toBe(false);

        applyGroupExeHighPriority(54321);
        expect(setPrioritySpy).toHaveBeenCalledTimes(1);
        expect(setPrioritySpy).toHaveBeenCalledWith(54321, os.constants.priority.PRIORITY_HIGH);
        expect(logSpy.mock.calls.some(c => String(c[0]) === '[fbx-group-exe-high-priority] applied pid=54321')).toBe(true);
    });

    it('warns and continues without throwing when os.setPriority throws', () => {
        process.env[envKey] = '1';
        refreshPerfSwitchCache();
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        jest.spyOn(os, 'setPriority').mockImplementation(() => { throw new Error('permission denied mock'); });
        expect(() => applyGroupExeHighPriority(777)).not.toThrow();
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('setPriority HIGH failed on pid 777'));
    });
});

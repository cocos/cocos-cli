import { getMigrationList } from '../migration/register-migration';
import { refreshPerfSwitchCache } from '../../base/perf-switches';

jest.mock('../../../global', () => ({
    GlobalPaths: { enginePath: '/mock/engine' },
}));

jest.mock('../../engine/dynamic-metadata', () => ({
    getEngineRenderConfig: jest.fn(() => ({
        features: {
            base: { label: 'base' },
            spine: {
                options: {
                    'spine-3.8': { default: true },
                    'spine-4.2': { default: false },
                },
            },
        },
    })),
}));

const SWITCH_KEY = 'COCOS_PERF_LEGACY_MODULES_INCLUDE_FIX';

function findEngineMigrate() {
    const target = getMigrationList().find(item => item.sourceScope === 'project' && item.pluginName === 'engine' && item.targetPath === 'engine');
    if (!target) {
        throw new Error('engine migration target not found');
    }
    return target.migrate;
}

describe('engine legacy modules.includeModules migration', () => {
    const savedEnv = process.env[SWITCH_KEY];

    afterEach(() => {
        if (savedEnv === undefined) {
            delete process.env[SWITCH_KEY];
        } else {
            process.env[SWITCH_KEY] = savedEnv;
        }
        refreshPerfSwitchCache();
    });

    it('migrates legacy modules.includeModules with spine group expanded by default (switch on)', async () => {
        delete process.env[SWITCH_KEY];
        refreshPerfSwitchCache();
        const migrate = findEngineMigrate();
        const res = await migrate({
            macroConfig: { CUSTOM_PIPELINE_NAME: 'Deferred' },
            modules: {
                includeModules: ['base', 'spine', 'physics-physx'],
                cache: { spine: { _value: true } },
                flags: { LOAD_SPINE_MANUALLY: false },
            },
        } as Record<string, unknown>);
        expect(res.includeModules).toEqual(['base', 'spine-3.8', 'physics-physx']);
        expect(res.flags).toEqual({ LOAD_SPINE_MANUALLY: false });
        expect(res.macroConfig).toEqual({ CUSTOM_PIPELINE_NAME: 'Deferred' });
    });

    it('respects explicit cache option override and skips disabled groups', async () => {
        process.env[SWITCH_KEY] = '1';
        refreshPerfSwitchCache();
        const migrate = findEngineMigrate();
        const res = await migrate({
            modules: {
                includeModules: ['base', 'spine', 'spine'],
                cache: { spine: { _value: true, _option: 'spine-4.2' } },
            },
        } as Record<string, unknown>);
        expect(res.includeModules).toEqual(['base', 'spine-4.2']);
    });

    it('keeps modules.configs precedence and does not set includeModules when configs exist', async () => {
        process.env[SWITCH_KEY] = 'true';
        refreshPerfSwitchCache();
        const migrate = findEngineMigrate();
        const res = await migrate({
            modules: {
                includeModules: ['base', 'spine'],
                configs: { default: { includeModules: ['base', '3d'], cache: {} } },
            },
        } as Record<string, unknown>);
        expect(res.configs).toEqual({ default: { includeModules: ['base', '3d'] } });
        expect(res.includeModules).toBeUndefined();
    });

    it.each(['0', 'false', 'off', 'no'])('falls back to original migration behavior when switch=%s', async value => {
        process.env[SWITCH_KEY] = value;
        refreshPerfSwitchCache();
        const migrate = findEngineMigrate();
        const res = await migrate({
            macroConfig: { CUSTOM_PIPELINE_NAME: 'Deferred' },
            modules: {
                includeModules: ['base', 'spine'],
                cache: { spine: { _value: true } },
                flags: { LOAD_SPINE_MANUALLY: false },
            },
        } as Record<string, unknown>);
        expect(res.includeModules).toBeUndefined();
        expect(res.flags).toBeUndefined();
        expect(res.macroConfig).toEqual({ CUSTOM_PIPELINE_NAME: 'Deferred' });
    });
});

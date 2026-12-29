import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import { applyTreeToMain } from '../distributed/manager';

describe('distributedIpcLean switch and sync apply equivalence', () => {
    const envKey = 'COCOS_PERF_DISTRIBUTED_IPC_LEAN';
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
        expect(isPerfSwitchEnabled('distributedIpcLean')).toBe(false);
        process.env[envKey] = '1';
        expect(isPerfSwitchEnabled('distributedIpcLean')).toBe(false);
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('distributedIpcLean')).toBe(true);
    });

    it('honors falsy values case-insensitively and truthy values', () => {
        for (const falsy of ['0', 'false', 'off', 'no', 'OFF', 'False', 'NO']) {
            process.env[envKey] = falsy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('distributedIpcLean')).toBe(false);
        }
        for (const truthy of ['1', 'true', 'TRUE', 'yes']) {
            process.env[envKey] = truthy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('distributedIpcLean')).toBe(true);
        }
    });

    it('applyTreeToMain produces identical state in OFF and ON including nested children, subMetas, dataMap and stale removal', async () => {
        const makeNode = () => ({
            uuid: 'root-uuid',
            meta: { name: 'root', subMetas: { stale: { old: true } } },
            imported: false,
            invalid: false,
            versionCode: 1,
            _init: false,
            action: 0,
            importError: null,
            subAssets: {
                stale: { uuid: 'stale-uuid', meta: { name: 'stale' } },
                keep: { uuid: 'keep-uuid', meta: { name: 'old-keep' }, subAssets: {} },
            },
        });
        const data = {
            uuid: 'root-uuid',
            meta: { uuid: '11111111-1111-4111-8111-111111111111', name: 'root-new', importedFrom: 'worker' },
            imported: true,
            invalid: false,
            versionCode: 3,
            init: true,
            action: 2,
            importError: null,
            dataEntry: { raw: [1, 2, 3] },
            children: [
                ['keep', {
                    uuid: 'keep-uuid',
                    meta: { uuid: '22222222-2222-4222-8222-222222222222', name: 'new-keep' },
                    imported: true,
                    invalid: true,
                    versionCode: 2,
                    init: true,
                    action: 1,
                    importError: 'child-error',
                    dataEntry: { child: true },
                    children: [
                        ['leaf', {
                            uuid: 'leaf-uuid',
                            meta: { uuid: '33333333-3333-4333-8333-333333333333', name: 'leaf' },
                            imported: true,
                            invalid: false,
                            versionCode: 1,
                            init: true,
                            action: 0,
                            importError: null,
                            dataEntry: undefined,
                            children: [],
                        }],
                    ],
                }],
            ],
        };

        const runSide = async (val: string) => {
            process.env[envKey] = val;
            refreshPerfSwitchCache();
            const root = makeNode();
            const dataMap: Record<string, unknown> = {};
            await applyTreeToMain({ dataManager: { dataMap, get: () => 0 } }, root as never, JSON.parse(JSON.stringify(data)));
            return JSON.parse(JSON.stringify({
                meta: root.meta,
                imported: root.imported,
                invalid: root.invalid,
                versionCode: root.versionCode,
                init: root._init,
                action: root.action,
                subKeys: Object.keys(root.subAssets).sort(),
                keepSubKeys: Object.keys((root.subAssets.keep as unknown as { subAssets: Record<string, unknown> }).subAssets).sort(),
                keepError: (root.subAssets.keep as unknown as { importError: Error | null }).importError?.message || null,
                dataMap,
            })) as Record<string, unknown>;
        };

        const offState = await runSide('0');
        const onState = await runSide('1');
        expect(onState).toEqual(offState);
        expect(offState.subKeys).toEqual(['keep']);
        expect(offState.keepSubKeys).toEqual(['leaf']);
        expect(offState.keepError).toBe('child-error');
        expect(offState.dataMap).toHaveProperty('root-uuid');
        expect(offState.dataMap).toHaveProperty('keep-uuid');
    });
});

import { refreshPerfSwitchCache } from '../../base/perf-switches';
import { toPathKey, refreshPathKeyMemoEnvCache } from '../../../../packages/asset-db/source/libs/path-identity';
import {
    rememberOperationContext,
    peekOperationContext,
    takeOperationContext,
    resetOperationContexts,
} from '../../../../packages/asset-db/source/libs/filesystem';

describe('asset-db hot path memo and prune throttle switches', () => {
    afterEach(() => {
        delete process.env.COCOS_PERF_PATH_KEY_MEMO;
        refreshPerfSwitchCache(); refreshPathKeyMemoEnvCache();
        delete process.env.COCOS_PERF_ASSET_CONTEXT_PRUNE_THROTTLE;
        refreshPerfSwitchCache(); refreshPathKeyMemoEnvCache();
        resetOperationContexts();
    });

    it('toPathKey memo produces identical keys to uncached computation', () => {
        const samples = ['/a/b/c.ts', '/a/b/c.ts/', '/a//b/../c.png', 'db://assets/a', 'relative/path', '/中文/文件 名.gltf'];
        process.env.COCOS_PERF_PATH_KEY_MEMO = '0';
        refreshPerfSwitchCache(); refreshPathKeyMemoEnvCache();
        const expected = samples.map(toPathKey);
        process.env.COCOS_PERF_PATH_KEY_MEMO = '1';
        refreshPerfSwitchCache(); refreshPathKeyMemoEnvCache();
        const actual = samples.map(v => [toPathKey(v), toPathKey(v)]).map(pair => { expect(pair[0]).toBe(pair[1]); return pair[0]; });
        expect(actual).toEqual(expected);
    });

    it('throttled prune never returns expired context on peek or take and keeps fresh ones', () => {
        process.env.COCOS_PERF_ASSET_CONTEXT_PRUNE_THROTTLE = '1';
        refreshPerfSwitchCache(); refreshPathKeyMemoEnvCache();
        resetOperationContexts();
        const now = Date.now();
        rememberOperationContext({ opId: 'fresh', kind: 'write', origin: 'api', source: '/x/fresh', paths: ['/x/fresh'], timestamp: now } as any);
        // Expired entry (timestamp > 30s old); lastContextPruneAt was set by recent remember above so full sweep is throttled.
        rememberOperationContext({ opId: 'old', kind: 'write', origin: 'api', source: '/x/old', paths: ['/x/old'], timestamp: now - 40_000 } as any);

        expect(peekOperationContext('/x/old')).toBeUndefined();
        expect(takeOperationContext('/x/old')).toBeUndefined();
        expect(peekOperationContext('/x/fresh')?.opId).toBe('fresh');
        expect(takeOperationContext('/x/fresh')?.opId).toBe('fresh');
        expect(peekOperationContext('/x/fresh')).toBeUndefined();
    });
});

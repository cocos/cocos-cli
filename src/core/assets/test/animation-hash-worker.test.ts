import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import {
    computeAnimationClipHashInWorker,
    buildAnimationHashPayload,
    disposeAnimationHashWorkerPool,
    getAnimationHashWorkerCountForTest,
} from '../asset-handler/assets/utils/animation-hash-worker-pool';
import { computeExoticClipHash } from '../asset-handler/assets/utils/animation-hash-worker';

// 独立参考实现：逐字按引擎公式写一遍（用于交叉核对 worker 内 computeExoticClipHash）
function refFloats(values: ArrayLike<number> & { map: (cb: (v: number) => number) => { join: (sep: string) => string } }): string {
    return values.map((v: number) => Number.parseFloat(v.toPrecision(2))).join(' ');
}

function refTrack(times: Float32Array | number[] | null, values: Float32Array | number[] | null): string {
    if (times === null || values === null) return '';
    return `times: ${refFloats(times as never)}; values: false ${refFloats(values as never)}`;
}

function refMurmur(input: string, seed: number): number {
    let l = input.length, h = seed ^ l, i = 0;
    while (l >= 4) {
        let k = (input.charCodeAt(i) & 0xff) | ((input.charCodeAt(i + 1) & 0xff) << 8) | ((input.charCodeAt(i + 2) & 0xff) << 16) | ((input.charCodeAt(i + 3) & 0xff) << 24);
        i += 3;
        k = Math.imul(k, 0x5bd1e995);
        k ^= k >>> 24;
        k = Math.imul(k, 0x5bd1e995);
        h = (Math.imul(h, 0x5bd1e995) ^ k) | 0;
        l -= 4; ++i;
    }
    const rem = l;
    if (rem === 3) h ^= (input.charCodeAt(i + 2) & 0xff) << 16;
    if (rem >= 2) h ^= (input.charCodeAt(i + 1) & 0xff) << 8;
    if (rem >= 1) { h ^= input.charCodeAt(i) & 0xff; h = Math.imul(h, 0x5bd1e995); }
    h ^= h >>> 13; h = Math.imul(h, 0x5bd1e995); h ^= h >>> 15;
    return h >>> 0;
}

function makeTrack(n: number, seed: number) {
    const times = new Float32Array(n);
    const values = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
        times[i] = Math.sin(seed + i * 0.37) * 10 + i * 0.033;
        for (let j = 0; j < 3; j++) values[i * 3 + j] = Math.cos(seed * 3 + i * 1.7 + j) * (j === 0 ? 0 : 1.5);
    }
    return {
        times,
        values: { _isQuantized: false, _values: values },
        _positionExtra: null,
    };
}

function makeFakeClip() {
    const pos = makeTrack(200, 1);
    const scale = makeTrack(120, 2);
    const rot = makeTrack(80, 3);
    const nodes = [
        { _path: 'root/骨骼Root', _position: { times: pos.times, values: pos.values }, _scale: { times: scale.times, values: scale.values }, _rotation: { times: rot.times, values: rot.values } },
        { _path: 'root/arm/left', _position: null, _scale: null, _rotation: null },
        { _path: 'root/arm/right', _position: { times: pos.times, values: pos.values }, _scale: null, _rotation: { times: rot.times, values: rot.values } },
    ];
    const clip = {
        _hash: 0 as number,
        _exoticAnimation: { _nodeAnimations: nodes },
        _testNodes: { nodes },
    };
    return clip;
}

function expectedHashOf(nodes: Array<{ _path: string; _position: unknown; _scale: unknown; _rotation: unknown }>): number {
    const parts = nodes.map(n => {
        const t = (tr: unknown) => {
            if (!tr) return '';
            const rec = tr as { times: Float32Array; values: { _values: Float32Array } };
            return refTrack(rec.times, rec.values._values);
        };
        return `${n._path}\n${t(n._position)}${t(n._scale)}${t(n._rotation)}`;
    });
    return refMurmur('Exotic:' + parts.join('\n'), 666);
}

describe('animationHashWorkers', () => {
    const key = 'COCOS_PERF_ANIMATION_HASH_WORKERS';
    let saved: string | undefined;

    beforeEach(() => {
        saved = process.env[key];
        refreshPerfSwitchCache();
    });

    afterEach(async () => {
        if (saved === undefined) delete process.env[key];
        else process.env[key] = saved;
        refreshPerfSwitchCache();
        await disposeAnimationHashWorkerPool();
        expect(getAnimationHashWorkerCountForTest()).toBe(0);
    });

    it('defaults to enabled and matches central falsy parsing', () => {
        const cases: Array<string | undefined> = [undefined, '', '0', 'false', 'off', 'no', ' OFF ', '1', 'true'];
        for (const raw of cases) {
            if (raw === undefined) delete process.env[key];
            else process.env[key] = raw;
            refreshPerfSwitchCache();
            const exp = raw === undefined || raw === '' ? true : !['0', 'false', 'off', 'no'].includes(raw.trim().toLowerCase());
            expect(isPerfSwitchEnabled('animationHashWorkers')).toBe(exp);
        }
    });

    it('computes identical hash in worker to independent reference formula without detaching buffers, and reuses pool', async () => {
        process.env[key] = '1';
        refreshPerfSwitchCache();
        const clip1 = makeFakeClip();
        const originalByteLength = clip1._testNodes.nodes[0]._position!.times.byteLength;
        const refHash = expectedHashOf(clip1._testNodes.nodes as never);

        const results = await Promise.all([
            computeAnimationClipHashInWorker(clip1),
            computeAnimationClipHashInWorker(makeFakeClip()),
            computeAnimationClipHashInWorker(makeFakeClip()),
        ]);
        expect(results).toEqual([true, true, true]);
        expect(clip1._hash).toBe(refHash);
        const freshPayload = buildAnimationHashPayload(makeFakeClip())!;
        expect(clip1._hash).toBe(computeExoticClipHash(freshPayload));
        // main thread buffers must remain intact (structured clone, not transfer)
        expect(clip1._testNodes.nodes[0]._position!.times.byteLength).toBe(originalByteLength);

        // second call sees cached _hash -> returns true without worker
        const cached = await computeAnimationClipHashInWorker(clip1);
        expect(cached).toBe(true);
        expect(getAnimationHashWorkerCountForTest()).toBeGreaterThan(0);
        expect(getAnimationHashWorkerCountForTest()).toBeLessThanOrEqual(2);
    }, 30000);

    it('returns false for unsupported shapes and when switch is off (caller falls back to original getter)', async () => {
        process.env[key] = '0';
        refreshPerfSwitchCache();
        const offClip = makeFakeClip();
        expect(await computeAnimationClipHashInWorker(offClip)).toBe(false);
        expect(offClip._hash).toBe(0);
        expect(getAnimationHashWorkerCountForTest()).toBe(0);

        process.env[key] = '1';
        refreshPerfSwitchCache();
        const quantClip = makeFakeClip();
        quantClip._testNodes.nodes[0]._position!.values._isQuantized = true as never;
        quantClip._exoticAnimation._nodeAnimations[0]._position = quantClip._testNodes.nodes[0]._position as never;
        expect(await computeAnimationClipHashInWorker(quantClip)).toBe(false);
        expect(quantClip._hash).toBe(0);

        const plainNoExotic = { _hash: 0 };
        expect(await computeAnimationClipHashInWorker(plainNoExotic)).toBe(false);
    }, 30000);
});

import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import { encodeCCONBinaryParts } from '../asset-handler/assets/utils/ccon-encode-worker';
import { serializeForLibrary, serializeForLibraryAsync } from '../asset-handler/assets/utils/serialize-library';

jest.mock('cc', () => ({ AnimationClip: class MockAnimationClip {} }), { virtual: true });
jest.mock('cc/editor/serialization', () => {
    // 独立参考实现：直接用 notepackEncode + 手写拼接（不引用 worker 的 encodeCCONBinaryParts），交叉验证 worker 与池链路
    const { notepackEncode } = require('../asset-handler/assets/utils/notepack-encode-core') as typeof import('../asset-handler/assets/utils/notepack-encode-core');
    function refEncodeCCONBinary(ccon: { document: unknown; chunks: Uint8Array[] }): Uint8Array {
        const jsonBytes = new Uint8Array(notepackEncode(ccon.document));
        let total = 16 + jsonBytes.byteLength;
        for (const ch of ccon.chunks) {
            const rem = total % 8;
            if (rem !== 0) total += 8 - rem;
            total += 4 + ch.byteLength;
        }
        const out = new Uint8Array(total);
        const dv = new DataView(out.buffer);
        dv.setUint32(0, 0x4E4F4343, true);
        dv.setUint32(4, 2, true);
        dv.setUint32(8, total, true);
        dv.setUint32(12, jsonBytes.byteLength, true);
        out.set(jsonBytes, 16);
        let pos = 16 + jsonBytes.byteLength;
        for (const ch of ccon.chunks) {
            if (pos % 8 !== 0) pos += 8 - (pos % 8);
            dv.setUint32(pos, ch.byteLength, true);
            pos += 4;
            out.set(ch, pos);
            pos += ch.byteLength;
        }
        return out;
    }
    return {
        CCON: class MockCCON {
            constructor(private _doc: unknown, private _chunks: Uint8Array[]) {}
            get document() { return this._doc; }
            get chunks() { return this._chunks; }
        },
        encodeCCONBinary: refEncodeCCONBinary,
    };
}, { virtual: true });

const switchKey = 'COCOS_PERF_CCON_ENCODE_WORKERS';
const poolRuntime = require('../asset-handler/assets/utils/ccon-encode-worker-pool') as typeof import('../asset-handler/assets/utils/ccon-encode-worker-pool');
const mockCc = jest.requireMock('cc') as { AnimationClip: new () => Record<string, unknown> };
const mockSer = jest.requireMock('cc/editor/serialization') as {
    CCON: new (doc: unknown, chunks: Uint8Array[]) => { document: unknown; chunks: Uint8Array[] };
    encodeCCONBinary: (c: { document: unknown; chunks: Uint8Array[] }) => Uint8Array;
};

function makeRichPayload(seed: number) {
    const chunks: Uint8Array[] = [];
    for (let i = 0; i < 4; i++) {
        const len = [(seed * 7 + i) % 23, 1, 0, 64][i];
        const slab = new Uint8Array(len + 3);
        for (let j = 0; j < slab.length; j++) slab[j] = (i * 31 + j * 17 + seed) & 0xff;
        chunks.push(slab.subarray(1, 1 + len));
    }
    const document = {
        version: 2,
        text: `中文🎬emoji\u0000控制字符-${seed}-` + 'a'.repeat([0, 31, 32, 255, 256][seed % 5]),
        longStr: '长'.repeat(256 + seed),
        nums: [0, 1, 127, 128, 255, 256, 65535, 65536, 0xffffffff, 0x100000000, -1, -31, -32, -128, -129, -32768, -32769, -2147483648, 0.1, -0.5, 1.5e300, -1.25e-10],
        bools: [true, false, null, undefined],
        nested: Array.from({ length: 20 }, (_, i) => ({ idx: i, path: `node/${i}/pos`, val: (i * seed) % 7 })),
        when: new Date(1700000000123),
        undefField: undefined,
    };
    return { document, chunks };
}

describe('cconEncodeWorkers CCON binary worker pool', () => {
    let savedEnv: string | undefined;
    let savedEditorExtends: unknown;
    let warnSpy: jest.SpyInstance;

    beforeEach(() => {
        savedEnv = process.env[switchKey];
        savedEditorExtends = (global as any).EditorExtends;
        warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    });

    afterEach(async () => {
        await poolRuntime.disposeCconEncodeWorkerPool();
        jest.restoreAllMocks();
        if (savedEnv === undefined) delete process.env[switchKey];
        else process.env[switchKey] = savedEnv;
        refreshPerfSwitchCache();
        (global as any).EditorExtends = savedEditorExtends;
    });

    it('is defaultEnabled: false after Wave 50 main A/B and honors falsy env values', () => {
        delete process.env[switchKey];
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('cconEncodeWorkers')).toBe(false);
        for (const falsy of ['0', 'false', 'off', 'no', ' OFF ']) {
            process.env[switchKey] = falsy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('cconEncodeWorkers')).toBe(false);
        }
    });

    it('encodeCCONBinaryParts matches reference CCON layout across boundary fixtures', () => {
        for (let seed = 1; seed <= 10; seed++) {
            const { document, chunks } = makeRichPayload(seed);
            const got = encodeCCONBinaryParts(document, chunks);
            const ref = mockSer.encodeCCONBinary(new mockSer.CCON(document, chunks));
            expect(Buffer.compare(Buffer.from(got.buffer, got.byteOffset, got.byteLength), Buffer.from(ref))).toBe(0);
        }
    });

    it('worker pool encodes many payloads concurrently with byte-identical output and uses real workers', async () => {
        const jobs = Array.from({ length: 24 }, (_, i) => {
            const { document, chunks } = makeRichPayload(i + 100);
            return poolRuntime.encodeCconBinaryInWorkers({ document, chunks }).then(got => ({ got, document, chunks }));
        });
        const results = await Promise.all(jobs);
        expect(poolRuntime.getCconEncodeWorkerCountForTest()).toBeGreaterThan(0);
        for (const r of results) {
            const ref = mockSer.encodeCCONBinary(new mockSer.CCON(r.document, r.chunks));
            expect(Buffer.from(r.got.buffer, r.got.byteOffset, r.got.byteLength).equals(Buffer.from(ref))).toBe(true);
        }
    });

    it('serializeForLibraryAsync ON matches OFF and sync serializeForLibrary byte-for-byte on AnimationClip instance', async () => {
        const anim = new mockCc.AnimationClip();
        const { document, chunks } = makeRichPayload(77);
        const fakeCcon = new mockSer.CCON(document, chunks);
        (global as any).EditorExtends = {
            serialize: jest.fn(() => fakeCcon),
            serializeCompiled: jest.fn(() => fakeCcon),
        };

        process.env[switchKey] = '0';
        refreshPerfSwitchCache();
        const off = await serializeForLibraryAsync(anim);
        const sync = serializeForLibrary(anim);

        process.env[switchKey] = '1';
        refreshPerfSwitchCache();
        const on = await serializeForLibraryAsync(anim);

        expect(on.extension).toBe('.bin');
        expect(off.extension).toBe('.bin');
        expect(poolRuntime.getCconEncodeWorkerCountForTest()).toBeGreaterThan(0);
        expect(Buffer.from((on.data as Uint8Array))).toEqual(Buffer.from((off.data as Uint8Array)));
        expect(Buffer.from((on.data as Uint8Array))).toEqual(Buffer.from((sync.data as Uint8Array)));
        expect(Buffer.from((on.data as Uint8Array))).toEqual(Buffer.from(mockSer.encodeCCONBinary(fakeCcon)));
    });

    it('falls back to local encodeCCONBinary with console.warn when worker rejects', async () => {
        const anim = new mockCc.AnimationClip();
        const { document, chunks } = makeRichPayload(88);
        const fakeCcon = new mockSer.CCON(document, chunks);
        (global as any).EditorExtends = { serialize: jest.fn(() => fakeCcon) };
        process.env[switchKey] = '0';
        refreshPerfSwitchCache();
        const off = await serializeForLibraryAsync(anim);

        process.env[switchKey] = '1';
        refreshPerfSwitchCache();
        const spy = jest.spyOn(poolRuntime, 'encodeCconBinaryInWorkers').mockRejectedValueOnce(new Error('simulated-worker-failure'));
        const onFallback = await serializeForLibraryAsync(anim);
        expect(spy).toHaveBeenCalledTimes(1);
        expect(warnSpy).toHaveBeenCalled();
        expect(Buffer.from(onFallback.data as Uint8Array)).toEqual(Buffer.from(off.data as Uint8Array));
    });
});

import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import { disposeShaderTypeCheckPool, getShaderTypeCheckPoolStats } from '../effect-compiler/shader-type-check-pool';
import { resetEffectBuildTurnGateForTest, runSyncInIsolatedTurn, shouldYieldEffectBuild } from '../effect-compiler/effect-build-turn-gate';

jest.mock('../effect-compiler/offline-mappings', () => {
    const typeMap: Record<string | number, string | number> = {};
    const strList = ['bool', 'bvec2', 'bvec3', 'bvec4', 'int', 'ivec2', 'ivec3', 'ivec4', 'uint', 'uvec2', 'uvec3', 'uvec4', 'float', 'vec2', 'vec3', 'vec4', 'mat2', 'mat3', 'mat4', 'mat2x3', 'mat3x2', 'mat4x3', 'mat3x4', 'mat4x2'];
    strList.forEach((s, i) => { typeMap[i] = s; typeMap[s] = i; });
    typeMap[41] = 'sampler2D';
    typeMap['sampler2D'] = 41;
    const sizeByName: Record<string, number> = {
        bool: 4, bvec2: 8, bvec3: 12, bvec4: 16, int: 4, ivec2: 8, ivec3: 12, ivec4: 16,
        uint: 4, uvec2: 8, uvec3: 12, uvec4: 16, float: 4, vec2: 8, vec3: 12, vec4: 16,
        mat2: 32, mat3: 48, mat4: 64, mat2x3: 32, mat3x2: 32, mat4x3: 48, mat3x4: 48, mat4x2: 48,
    };
    const nameOf = (t: string | number) => (typeof t === 'number' ? String(typeMap[t] || 'float') : t);
    return {
        typeMap,
        getShaderStage: (n: string) => ({ vertex: 1, fragment: 2, compute: 4 } as Record<string, number>)[n] || 1,
        isSampler: (t: string | number) => nameOf(t).startsWith('sampler'),
        isPaddedMatrix: (t: string | number) => nameOf(t).startsWith('mat'),
        GetTypeSize: (t: string | number) => sizeByName[nameOf(t)] || 4,
        getMemoryAccessFlag: () => 0,
        SetIndex: { GLOBAL: 0, MATERIAL: 1, LOCAL: 2 },
        formatMap: { float: 1, vec2: 2, vec3: 3, vec4: 4 },
        getFormat: () => 1,
        isNormalized: () => false,
        murmurhash2_32_gc: (s: string) => {
            let h = 2166136261;
            for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619) >>> 0;
            return h;
        },
        effectStructure: {
            $techniques: [{ $passes: [{ depthStencilState: {}, rasterizerState: {}, blendState: { targets: [{}] }, properties: { any: { sampler: {}, editor: {} } }, migrations: { properties: { any: {} }, macros: { any: {} } }, embeddedMacros: {} }] }],
        },
        passParams: {},
        SamplerInfo: function () { /* mock */ },
        Sampler: { computeHash: () => 0 },
        RenderPriority: { DEFAULT: 0, MIN: -32768, MAX: 32767 },
    };
});

const { buildEffect, buildEffectWithLinkPool, options } = require('../effect-compiler');

const makeValidEffect = (tag: string) => `
CCEffect %{
  techniques:
  - passes:
    - vert: vert-${tag}
      frag: frag-${tag}
}%
CCProgram vert-${tag} %{
  precision highp float;
  attribute vec3 a_position;
  varying vec2 vUV;
  void main() {
    vUV = a_position.xy * 0.5 + 0.5;
    gl_Position = vec4(a_position.xy, 0.0, 1.0);
  }
}%
CCProgram frag-${tag} %{
  precision mediump float;
  varying vec2 vUV;
  void main() {
    gl_FragColor = vec4(vUV, 0.0, 1.0);
  }
}%
`;

const BAD_LINK_EFFECT = `
CCEffect %{
  techniques:
  - passes:
    - vert: vBadT
      frag: fBadT
}%
CCProgram vBadT %{
  precision highp float;
  attribute vec3 a_position;
  varying vec3 vMismatchT;
  void main() {
    vMismatchT = vec3(1.0);
    gl_Position = vec4(a_position, 1.0);
  }
}%
CCProgram fBadT %{
  precision mediump float;
  varying vec4 vMismatchT;
  void main() {
    gl_FragColor = vMismatchT;
  }
}%
`;

describe('effectBuildTurnYield (Wave 103)', () => {
    const key = 'COCOS_PERF_EFFECT_BUILD_YIELD';
    let savedEnv: string | undefined;
    let savedThrowOnWarning: boolean;

    beforeEach(() => {
        savedEnv = process.env[key];
        savedThrowOnWarning = options.throwOnWarning;
        options.throwOnWarning = true;
        resetEffectBuildTurnGateForTest();
        refreshPerfSwitchCache();
    });

    afterEach(async () => {
        if (savedEnv === undefined) delete process.env[key];
        else process.env[key] = savedEnv;
        options.throwOnWarning = savedThrowOnWarning;
        refreshPerfSwitchCache();
        resetEffectBuildTurnGateForTest();
        disposeShaderTypeCheckPool();
        await new Promise((r) => setTimeout(r, 50));
    });

    afterAll(() => {
        disposeShaderTypeCheckPool();
        resetEffectBuildTurnGateForTest();
    });

    it('limits the platform default to startup and respects explicit overrides', () => {
        delete process.env[key];
        refreshPerfSwitchCache();
        const platformDefault = process.platform === 'darwin' && process.arch === 'arm64';
        expect(isPerfSwitchEnabled('effectBuildTurnYield')).toBe(platformDefault);
        expect(shouldYieldEffectBuild(true)).toBe(platformDefault);
        expect(shouldYieldEffectBuild(false)).toBe(false);
        for (const v of ['0', 'false', 'off', 'no']) {
            process.env[key] = v;
            refreshPerfSwitchCache();
            expect(shouldYieldEffectBuild(true)).toBe(false);
            expect(shouldYieldEffectBuild(false)).toBe(false);
        }
        for (const v of ['1', 'true', 'on', 'yes']) {
            process.env[key] = v;
            refreshPerfSwitchCache();
            expect(shouldYieldEffectBuild(true)).toBe(true);
            expect(shouldYieldEffectBuild(false)).toBe(true);
        }
    });

    it('serializes sync tasks and yields a full macrotask + timer turn between consecutive tasks', async () => {
        const events: string[] = [];
        let active = 0;
        let maxActive = 0;

        const tasks = [0, 1, 2].map((i) => runSyncInIsolatedTurn(() => {
            active++;
            maxActive = Math.max(maxActive, active);
            events.push(`start:${i}`);
            const until = Date.now() + 6;
            while (Date.now() < until) { /* simulate sync buildEffect CPU burst */ }
            active--;
            events.push(`end:${i}`);
            return i * 10;
        }));

        setTimeout(() => { events.push('timer-fired'); }, 0);

        const results = await Promise.all(tasks);
        expect(results).toEqual([0, 10, 20]);
        expect(maxActive).toBe(1);
        for (let i = 1; i < 3; i++) {
            expect(events.indexOf(`start:${i}`)).toBeGreaterThan(events.indexOf(`end:${i - 1}`));
        }
        const timerIdx = events.indexOf('timer-fired');
        expect(timerIdx).toBeGreaterThan(events.indexOf('end:0'));
        expect(timerIdx).toBeLessThan(events.indexOf('start:2'));
    });

    it('overlaps phase-2 async waits outside the gate while phase-1 sync tasks stay serial', async () => {
        const events: string[] = [];
        await Promise.all([0, 1, 2].map((i) =>
            runSyncInIsolatedTurn(() => {
                events.push(`sync:${i}`);
                return i;
            }).then(async (v) => {
                events.push(`async-begin:${i}`);
                await new Promise((r) => setTimeout(r, 25));
                events.push(`async-end:${i}`);
                return v;
            }),
        ));
        expect(events.indexOf('async-end:0')).toBeGreaterThan(events.indexOf('sync:2'));
        expect(events.indexOf('async-end:1')).toBeGreaterThan(events.indexOf('sync:2'));
    });

    it('propagates task errors to caller, warns on chain continuation, and keeps later tasks running', async () => {
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const failed = runSyncInIsolatedTurn(() => {
                throw new Error('boom-sync');
            });
            await expect(failed).rejects.toThrow('boom-sync');
            const after = await runSyncInIsolatedTurn(() => 'ok-after-error');
            expect(after).toBe('ok-after-error');
            expect(warnSpy).toHaveBeenCalledWith(
                '[effect-build-turn-gate] sync task rejected, releasing turn queue for subsequent tasks:',
                expect.any(Error),
            );
        } finally {
            warnSpy.mockRestore();
        }
    });

    it('buildEffectWithLinkPool with turn gate and prepareSync matches sync buildEffect byte-for-byte and overlaps pool jobs', async () => {
        const c1 = makeValidEffect('gateOne');
        const c2 = makeValidEffect('gateTwo');
        const c3 = makeValidEffect('gateThree');
        const s1 = JSON.stringify(buildEffect('g1', c1));
        const s2 = JSON.stringify(buildEffect('g2', c2));
        const s3 = JSON.stringify(buildEffect('g3', c3));

        const before = getShaderTypeCheckPoolStats();
        const prepareOrder: string[] = [];
        const runSyncInTurn = <T,>(task: () => T): Promise<T> => runSyncInIsolatedTurn(task);

        const [r1, r2, r3] = await Promise.all([
            buildEffectWithLinkPool('g1', c1, {
                prepareSync: () => { prepareOrder.push('g1'); },
                runSyncInTurn,
            }),
            buildEffectWithLinkPool('g2', c2, {
                prepareSync: () => { prepareOrder.push('g2'); },
                runSyncInTurn,
            }),
            buildEffectWithLinkPool('g3', c3, {
                prepareSync: () => { prepareOrder.push('g3'); },
                runSyncInTurn,
            }),
        ]);
        const after = getShaderTypeCheckPoolStats();
        expect(after.completedChildJobs - before.completedChildJobs).toBe(3);
        expect(after.inlineFallbacks).toBe(before.inlineFallbacks);
        expect(JSON.stringify(r1)).toBe(s1);
        expect(JSON.stringify(r2)).toBe(s2);
        expect(JSON.stringify(r3)).toBe(s3);
        expect(prepareOrder).toEqual(['g1', 'g2', 'g3']);
    }, 60000);

    it('propagates buildEffect errors identically with syncHooks and leaves gate and pool usable', async () => {
        let e0: string | undefined;
        try {
            buildEffect('bad-gate', BAD_LINK_EFFECT);
        } catch (e) {
            e0 = String(e);
        }
        expect(e0).toContain('EFX2407');

        let e1: string | undefined;
        try {
            await buildEffectWithLinkPool('bad-gate', BAD_LINK_EFFECT, { runSyncInTurn: runSyncInIsolatedTurn });
        } catch (e) {
            e1 = String(e);
        }
        expect(e1).toBe(e0);

        const good = makeValidEffect('afterBad');
        const expected = JSON.stringify(buildEffect('after-bad', good));
        const got = await buildEffectWithLinkPool('after-bad', good, { runSyncInTurn: runSyncInIsolatedTurn });
        expect(JSON.stringify(got)).toBe(expected);
    }, 60000);
});

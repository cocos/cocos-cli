import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import { buildShaderPoolNodeOptions, disposeShaderTypeCheckPool, getShaderTypeCheckPoolStats } from '../effect-compiler/shader-type-check-pool';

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
    - vert: vert-${tag}
      frag: frag2-${tag}
}%
CCProgram vert-${tag} %{
  precision highp float;
  attribute vec3 a_position;
  uniform Block${tag} {
      vec2 uScale;
      float uExtra;
  };
  varying vec2 vUV;
  void main() {
    gl_Position = vec4(a_position.xy * uScale + vec2(uExtra, 0.0), 0.0, 1.0);
    vUV = a_position.xy * 0.5 + 0.5;
  }
}%
CCProgram frag-${tag} %{
  precision mediump float;
  varying vec2 vUV;
  uniform FragBlock${tag} {
      vec4 uColor;
  };
  void main() {
    gl_FragColor = vec4(vUV, 0.0, 1.0) * uColor;
  }
}%
CCProgram frag2-${tag} %{
  precision mediump float;
  varying vec2 vUV;
  uniform FragBlock2${tag} {
      float uPower;
  };
  void main() {
    gl_FragColor = vec4(vUV.x * uPower, vUV.y, 0.5, 1.0);
  }
}%
`;

const BAD_LINK_EFFECT = `
CCEffect %{
  techniques:
  - passes:
    - vert: vBad
      frag: fBad
}%
CCProgram vBad %{
  precision highp float;
  attribute vec3 a_position;
  varying vec3 vMismatch;
  void main() {
    vMismatch = vec3(1.0);
    gl_Position = vec4(a_position, 1.0);
  }
}%
CCProgram fBad %{
  precision mediump float;
  varying vec4 vMismatch;
  void main() {
    gl_FragColor = vMismatch;
  }
}%
`;

describe('effect link child pool', () => {
    const key = 'COCOS_PERF_EFFECT_LINK_CHILD_POOL';
    let savedEnv: string | undefined;
    let savedThrowOnWarning: boolean;

    beforeEach(() => {
        savedEnv = process.env[key];
        savedThrowOnWarning = options.throwOnWarning;
        refreshPerfSwitchCache();
    });

    afterEach(async () => {
        if (savedEnv === undefined) delete process.env[key];
        else process.env[key] = savedEnv;
        options.throwOnWarning = savedThrowOnWarning;
        refreshPerfSwitchCache();
        disposeShaderTypeCheckPool();
        await new Promise(r => setTimeout(r, 100));
    });

    afterAll(async () => {
        disposeShaderTypeCheckPool();
        await new Promise(r => setTimeout(r, 100));
    });

    it('defaults to enabled and obeys falsy env values', () => {
        delete process.env[key];
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('effectLinkChildPool')).toBe(true);
        for (const v of ['0', 'false', 'off', 'no']) {
            process.env[key] = v;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('effectLinkChildPool')).toBe(false);
        }
    });

    it('valid multi-pass effect output matches sync buildEffect byte-for-byte via real child workers', async () => {
        options.throwOnWarning = true;
        const content = makeValidEffect('alpha');

        process.env[key] = '0';
        refreshPerfSwitchCache();
        const serial = buildEffect('pool-good', content);

        process.env[key] = '1';
        refreshPerfSwitchCache();
        const before = getShaderTypeCheckPoolStats();
        const pooled = await buildEffectWithLinkPool('pool-good', content);
        const after = getShaderTypeCheckPoolStats();

        expect(after.completedChildJobs - before.completedChildJobs).toBe(2);
        expect(after.inlineFallbacks).toBe(before.inlineFallbacks);
        expect(after.liveChildren).toBeGreaterThan(0);
        expect(JSON.stringify(pooled)).toBe(JSON.stringify(serial));

        disposeShaderTypeCheckPool();
        expect(getShaderTypeCheckPoolStats().liveChildren).toBe(0);
    }, 60000);

    it('isolates concurrent pooled caller batches without cross-talk', async () => {
        options.throwOnWarning = true;
        const c1 = makeValidEffect('one');
        const c2 = makeValidEffect('two');
        const c3 = makeValidEffect('three');

        process.env[key] = '0';
        refreshPerfSwitchCache();
        const s1 = JSON.stringify(buildEffect('c1', c1));
        const s2 = JSON.stringify(buildEffect('c2', c2));
        const s3 = JSON.stringify(buildEffect('c3', c3));

        process.env[key] = '1';
        refreshPerfSwitchCache();
        const before = getShaderTypeCheckPoolStats();
        const [r1, r2, r3] = await Promise.all([
            buildEffectWithLinkPool('c1', c1),
            buildEffectWithLinkPool('c2', c2),
            buildEffectWithLinkPool('c3', c3),
        ]);
        const after = getShaderTypeCheckPoolStats();
        expect(after.completedChildJobs - before.completedChildJobs).toBe(6);
        expect(after.inlineFallbacks).toBe(before.inlineFallbacks);
        expect(JSON.stringify(r1)).toBe(s1);
        expect(JSON.stringify(r2)).toBe(s2);
        expect(JSON.stringify(r3)).toBe(s3);
    }, 60000);

    it('falls back inline on link failure with identical EFX2407 error and keeps pool usable afterwards', async () => {
        options.throwOnWarning = true;
        let e0: string | undefined;
        try {
            buildEffect('bad-sync', BAD_LINK_EFFECT);
        } catch (e) {
            e0 = String(e);
        }
        expect(e0).toContain('EFX2407');

        process.env[key] = '1';
        refreshPerfSwitchCache();
        const before = getShaderTypeCheckPoolStats();
        let e1: string | undefined;
        try {
            await buildEffectWithLinkPool('bad-sync', BAD_LINK_EFFECT);
        } catch (e) {
            e1 = String(e);
        }
        const after = getShaderTypeCheckPoolStats();
        expect(after.completedChildJobs - before.completedChildJobs).toBe(1);
        expect(after.inlineFallbacks).toBe(before.inlineFallbacks);
        expect(e1).toBe(e0);

        const okAfter = await buildEffectWithLinkPool('good-after', makeValidEffect('omega'));
        expect(okAfter.shaders.length).toBe(2);
        disposeShaderTypeCheckPool();
        expect(getShaderTypeCheckPoolStats().liveChildren).toBe(0);
    }, 60000);
});

describe('buildShaderPoolNodeOptions', () => {
    it('preserves host bootstrap --import hooks while setting pool heap limit', () => {
        const hostNodeOptions = '--import=file:///C:/PinK/app/out/bootstrap-cocos.pink.js --max-old-space-size=8192';
        const result = buildShaderPoolNodeOptions(hostNodeOptions);
        expect(result).toContain('--import=file:///C:/PinK/app/out/bootstrap-cocos.pink.js');
        expect(result).toContain('--max-old-space-size=1024');
        expect(result).not.toContain('--max-old-space-size=8192');
    });

    it('keeps non-heap NODE_OPTIONS flags intact', () => {
        expect(buildShaderPoolNodeOptions('--enable-source-maps')).toBe('--enable-source-maps --max-old-space-size=1024');
    });

    it('handles undefined or blank NODE_OPTIONS without producing leading spaces', () => {
        expect(buildShaderPoolNodeOptions(undefined)).toBe('--max-old-space-size=1024');
        expect(buildShaderPoolNodeOptions('   ')).toBe('--max-old-space-size=1024');
    });
});

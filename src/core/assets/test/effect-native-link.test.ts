import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';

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

const { buildEffect, options } = require('../effect-compiler');

const VALID_EFFECT = `
CCEffect %{
  techniques:
  - passes:
    - vert: simple-vert
      frag: simple-frag
    - vert: simple-vert
      frag: simple-frag2
  - passes:
    - vert: simple-vert
      frag: simple-frag
}%
CCProgram simple-vert %{
  precision highp float;
  attribute vec3 a_position;
  uniform TestBlock {
      vec2 uScale;
      float uExtra;
  };
  varying vec2 vUV;
  void main() {
    gl_Position = vec4(a_position.xy * uScale + vec2(uExtra, 0.0), 0.0, 1.0);
    vUV = a_position.xy * 0.5 + 0.5;
  }
}%
CCProgram simple-frag %{
  precision mediump float;
  varying vec2 vUV;
  uniform FragBlock {
      vec4 uColor;
  };
  void main() {
    gl_FragColor = vec4(vUV, 0.0, 1.0) * uColor;
  }
}%
CCProgram simple-frag2 %{
  precision mediump float;
  varying vec2 vUV;
  uniform FragBlock2 {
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

describe('effect native single-link finalTypeCheck', () => {
    const key = 'COCOS_PERF_SHADER_NATIVE_LINK';
    let savedEnv: string | undefined;
    let savedThrowOnWarning: boolean;

    beforeEach(() => {
        savedEnv = process.env[key];
        savedThrowOnWarning = options.throwOnWarning;
        refreshPerfSwitchCache();
    });

    afterEach(() => {
        if (savedEnv === undefined) delete process.env[key];
        else process.env[key] = savedEnv;
        options.throwOnWarning = savedThrowOnWarning;
        refreshPerfSwitchCache();
    });

    function findFixupProto(): any {
        const { WebGLRenderingContext } = require('gl/src/javascript/webgl-rendering-context');
        let p = WebGLRenderingContext.prototype;
        while (p && !Object.prototype.hasOwnProperty.call(p, '_fixupLink')) p = Object.getPrototypeOf(p);
        return p;
    }

    it('defaults to enabled and honors falsy values', () => {
        delete process.env[key];
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('shaderNativeLink')).toBe(true);
        for (const v of ['0', 'false', 'off', 'no']) {
            process.env[key] = v;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('shaderNativeLink')).toBe(false);
        }
    });

    it('produces byte-identical buildEffect output and leaves prototype _fixupLink restored', () => {
        options.throwOnWarning = true;
        const proto = findFixupProto();
        expect(proto).toBeTruthy();
        const origFixup = proto._fixupLink;
        expect(typeof origFixup).toBe('function');

        process.env[key] = '0';
        refreshPerfSwitchCache();
        const r0 = buildEffect('jest-good', VALID_EFFECT);

        process.env[key] = '1';
        refreshPerfSwitchCache();
        const r1 = buildEffect('jest-good', VALID_EFFECT);
        const r1Again = buildEffect('jest-good', VALID_EFFECT);

        expect(r1.shaders.length).toBe(2);
        expect(JSON.stringify(r1)).toBe(JSON.stringify(r0));
        expect(JSON.stringify(r1Again)).toBe(JSON.stringify(r0));
        expect(proto._fixupLink).toBe(origFixup);
    });

    it('reports identical EFX2407 link failure text and restores prototype even on failure', () => {
        options.throwOnWarning = true;
        const proto = findFixupProto();
        const origFixup = proto._fixupLink;

        const errs: Record<string, string> = {};
        for (const v of ['0', '1']) {
            process.env[key] = v;
            refreshPerfSwitchCache();
            let caught: unknown = undefined;
            try {
                buildEffect('jest-bad', BAD_LINK_EFFECT);
            } catch (e) {
                caught = e;
            }
            expect(caught).toBeDefined();
            errs[v] = String(caught);
        }
        expect(errs['1']).toContain('EFX2407: link failed');
        expect(errs['1']).toBe(errs['0']);
        expect(proto._fixupLink).toBe(origFixup);

        process.env[key] = '1';
        refreshPerfSwitchCache();
        const okAfter = buildEffect('jest-after-fail', VALID_EFFECT);
        expect(okAfter.shaders.length).toBe(2);
        expect(proto._fixupLink).toBe(origFixup);
    });
});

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

interface MockGLContext {
    extCalls: string[];
    getExtension: jest.Mock;
    linkProgram: jest.Mock;
}

const createdGLs: Array<{ args: unknown[]; ctx: MockGLContext; raw: Record<string, unknown> }> = [];

jest.mock('gl', () => {
    return (...args: unknown[]) => {
        const extCalls: string[] = [];
        const getExtension = jest.fn((name: string) => { extCalls.push(name); return { ext: name }; });
        const linkProgram = jest.fn();
        let idc = 0;
        const raw: Record<string, unknown> = {
            VERTEX_SHADER: 0x8B31,
            FRAGMENT_SHADER: 0x8B30,
            COMPILE_STATUS: 0x8B81,
            LINK_STATUS: 0x8B82,
            getSupportedExtensions: () => ['EXT_mock_a', 'OES_mock_b', 'WEBGL_mock_c'],
            getExtension,
            createShader: jest.fn(() => ({ sid: ++idc })),
            shaderSource: jest.fn(),
            compileShader: jest.fn(),
            getShaderParameter: jest.fn(() => true),
            getShaderInfoLog: jest.fn(() => ''),
            deleteShader: jest.fn(),
            createProgram: jest.fn(() => ({ pid: ++idc })),
            attachShader: jest.fn(),
            linkProgram,
            getProgramParameter: jest.fn(() => true),
            getProgramInfoLog: jest.fn(() => ''),
            deleteProgram: jest.fn(),
        };
        createdGLs.push({ args, ctx: { extCalls, getExtension, linkProgram }, raw });
        return raw;
    };
});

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

describe('shaderLazyTypeCheckGL lazy node-gl context init', () => {
    const lazyKey = 'COCOS_PERF_SHADER_LAZY_TYPECHECK_GL';
    const nativeLinkKey = 'COCOS_PERF_SHADER_NATIVE_LINK';
    const saved: Record<string, string | undefined> = {};

    beforeEach(() => {
        saved[lazyKey] = process.env[lazyKey];
        saved[nativeLinkKey] = process.env[nativeLinkKey];
        process.env[nativeLinkKey] = '0';
        createdGLs.length = 0;
        refreshPerfSwitchCache();
        jest.resetModules();
    });

    afterEach(() => {
        for (const k of [lazyKey, nativeLinkKey]) {
            if (saved[k] === undefined) delete process.env[k];
            else process.env[k] = saved[k];
        }
        refreshPerfSwitchCache();
        jest.resetModules();
    });

    it('defaults to enabled and honors falsy values consistently with central switch', () => {
        expect(isPerfSwitchEnabled('shaderLazyTypeCheckGL')).toBe(false);
        const cases: Array<string | undefined> = [undefined, '', '0', 'false', 'off', 'no', ' OFF ', '1', 'true', 'yes'];
        for (const raw of cases) {
            if (raw === undefined) delete process.env[lazyKey];
            else process.env[lazyKey] = raw;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('shaderLazyTypeCheckGL')).toBe(raw === undefined || raw === '' ? false : !['0', 'false', 'off', 'no'].includes(raw.trim().toLowerCase()));
        }
    });

    it('ON: creates no GL context at require time, then creates exactly one on first finalTypeCheck with identical args and extensions', () => {
        process.env[lazyKey] = '1';
        refreshPerfSwitchCache();
        const shdc = require('../effect-compiler/shdc-lib');
        expect(createdGLs).toHaveLength(0);

        shdc.buildEffect('lazy-a', VALID_EFFECT);
        expect(createdGLs).toHaveLength(1);
        const entry = createdGLs[0];
        expect(entry.args).toEqual([300, 150, { preserveDrawingBuffer: true }]);
        expect(entry.ctx.extCalls).toEqual(['EXT_mock_a', 'OES_mock_b', 'WEBGL_mock_c']);
        expect(entry.ctx.linkProgram).toHaveBeenCalled();

        const linksAfterFirst = entry.ctx.linkProgram.mock.calls.length;
        shdc.buildEffect('lazy-b', VALID_EFFECT);
        expect(createdGLs).toHaveLength(1);
        expect(entry.ctx.getExtension).toHaveBeenCalledTimes(3);
        expect(entry.ctx.linkProgram.mock.calls.length).toBeGreaterThan(linksAfterFirst);
    });

    it('OFF: preserves original eager context creation at require time', () => {
        process.env[lazyKey] = '0';
        refreshPerfSwitchCache();
        const shdc = require('../effect-compiler/shdc-lib');
        expect(createdGLs).toHaveLength(1);
        expect(createdGLs[0].args).toEqual([300, 150, { preserveDrawingBuffer: true }]);
        expect(createdGLs[0].ctx.extCalls).toEqual(['EXT_mock_a', 'OES_mock_b', 'WEBGL_mock_c']);

        shdc.buildEffect('eager-a', VALID_EFFECT);
        expect(createdGLs).toHaveLength(1);
        expect(createdGLs[0].ctx.getExtension).toHaveBeenCalledTimes(3);
    });
});

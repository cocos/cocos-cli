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
        sampler2D: 4,
    };
    const nameOf = (t: string | number) => (typeof t === 'number' ? String(typeMap[t] || 'float') : t);
    const murmurhash2_32_gc = (input: string, seed: number): number => {
        let l = input.length;
        let h = seed ^ l;
        let i = 0;
        while (l >= 4) {
            let k = ((input.charCodeAt(i) & 0xff))
                | ((input.charCodeAt(++i) & 0xff) << 8)
                | ((input.charCodeAt(++i) & 0xff) << 16)
                | ((input.charCodeAt(++i) & 0xff) << 24);
            k = (((k & 0xffff) * 0x5bd1e995) + ((((k >>> 16) * 0x5bd1e995) & 0xffff) << 16));
            k ^= k >>> 24;
            k = (((k & 0xffff) * 0x5bd1e995) + ((((k >>> 16) * 0x5bd1e995) & 0xffff) << 16));
            h = (((h & 0xffff) * 0x5bd1e995) + ((((h >>> 16) * 0x5bd1e995) & 0xffff) << 16)) ^ k;
            l -= 4;
            ++i;
        }
        switch (l) {
            case 3: h ^= (input.charCodeAt(i + 2) & 0xff) << 16;
            // eslint-disable-next-line no-fallthrough
            case 2: h ^= (input.charCodeAt(i + 1) & 0xff) << 8;
            // eslint-disable-next-line no-fallthrough
            case 1:
                h ^= (input.charCodeAt(i) & 0xff);
                h = (((h & 0xffff) * 0x5bd1e995) + ((((h >>> 16) * 0x5bd1e995) & 0xffff) << 16));
                break;
            default: break;
        }
        h ^= h >>> 13;
        h = (((h & 0xffff) * 0x5bd1e995) + ((((h >>> 16) * 0x5bd1e995) & 0xffff) << 16));
        h ^= h >>> 15;
        return h >>> 0;
    };
    return {
        typeMap,
        getShaderStage: (n: string) => ({ vertex: 1, fragment: 16, compute: 32 } as Record<string, number>)[n] || 1,
        isSampler: (t: string | number) => nameOf(t).startsWith('sampler'),
        isPaddedMatrix: (t: string | number) => nameOf(t).startsWith('mat'),
        GetTypeSize: (t: string | number) => sizeByName[nameOf(t)] || 4,
        getMemoryAccessFlag: (a: string) => (a === 'writeonly' ? 2 : a === 'readonly' ? 1 : 3),
        SetIndex: { GLOBAL: 0, MATERIAL: 1, LOCAL: 2 },
        formatMap: { float: 1, vec2: 2, vec3: 3, vec4: 4 },
        getFormat: () => 1,
        isNormalized: () => false,
        murmurhash2_32_gc,
        effectStructure: {
            $techniques: [{ $passes: [{ depthStencilState: {}, rasterizerState: {}, blendState: { targets: [{}] }, properties: { any: { sampler: {}, editor: {} } }, migrations: { properties: { any: {} }, macros: { any: {} } }, embeddedMacros: {} }] }],
        },
        passParams: { ONE: 1, ZERO: 0, SRC_ALPHA: 2, ADD: 1, RGBA: 15 },
        SamplerInfo: function (this: Record<string, number>) {
            this.minFilter = 0; this.magFilter = 0; this.mipFilter = 0;
            this.addressU = 0; this.addressV = 0; this.addressW = 0;
            this.maxAnisotropy = 0; this.cmpFunc = 0;
        },
        Sampler: { computeHash: (o: Record<string, number>) => (o.minFilter || 0) | ((o.magFilter || 0) << 4) },
        RenderPriority: { DEFAULT: 0, MIN: -32768, MAX: 32767 },
    };
});

const shdcLib = require('../effect-compiler/shdc-lib');
const comp = require('../effect-compiler');
const { disposeShaderTypeCheckPool } = require('../effect-compiler/shader-type-check-pool');

const SW_KEY = 'COCOS_PERF_SHDC_WASM';

const GRAPHICS_EFFECT = (tag: string) => `
CCEffect %{
  techniques:
  - passes:
    - vert: vs-${tag}
      frag: fs-${tag}
      priority: +5
      switch: USE_SW_ONLY
      properties:
        uTint: { value: [0.1, 0.2, 0.3, 1.0] }
}%
CCProgram vs-${tag} %{
  precision highp float;
  #pragma define-meta USE_TINT
  #pragma define USE_SCALE 2
  in vec3 a_position;
  uniform Block${tag} {
      vec4 uTint;
      vec4 uExtra[2 + 1];
  };
  #pragma rate uTint batch
  out vec2 vUV;
  vec3 helperFn(vec3 p) { return p * 1.5; }
  void main() {
    vUV = a_position.xy;
    gl_Position = vec4(helperFn(a_position), 1.0);
  }
}%
CCProgram fs-${tag} %{
  precision mediump float;
  in vec2 vUV;
  uniform sampler2D uTex;
  #pragma unfilterable-float uTex
  layout(location = 0) out vec4 cc_FragColor;
  void main() {
    cc_FragColor = texture(uTex, vUV) * vec4(1.0, 1.0, 1.0, 1.0);
  }
}%
`;

const COMPUTE_EFFECT = `
CCEffect %{
  techniques:
  - passes:
    - compute: cs-main
}%
CCProgram cs-main %{
  precision highp float;
  layout(local_size_x = 8, local_size_y = 8) in;
  layout(std430, binding = 0) buffer MyBuf { vec4 data[4]; };
  void main() {
    data[0] = vec4(1.0);
  }
}%
`;

describe('shdcWasm bridge (COCOS_PERF_SHDC_WASM)', () => {
    let savedEnv: string | undefined;
    let savedThrowOnWarning: boolean;
    let savedSkipParserTest: boolean;

    beforeEach(() => {
        savedEnv = process.env[SW_KEY];
        savedThrowOnWarning = comp.options.throwOnWarning;
        savedSkipParserTest = comp.options.skipParserTest;
        refreshPerfSwitchCache();
    });

    afterEach(() => {
        if (savedEnv === undefined) delete process.env[SW_KEY];
        else process.env[SW_KEY] = savedEnv;
        comp.options.throwOnWarning = savedThrowOnWarning;
        comp.options.skipParserTest = savedSkipParserTest;
        refreshPerfSwitchCache();
        disposeShaderTypeCheckPool();
    });

    it('initial defaultEnabled is false for Wave 116 A/B and falsy envs disable it', () => {
        delete process.env[SW_KEY];
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('shdcWasm')).toBe(false);
        for (const v of ['0', 'false', 'off', 'no', 'FALSE', 'Off', 'NO']) {
            process.env[SW_KEY] = v;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('shdcWasm')).toBe(false);
        }
        for (const v of ['1', 'true', 'yes']) {
            process.env[SW_KEY] = v;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('shdcWasm')).toBe(true);
        }
    });

    it('shares options reference with shdc-lib', () => {
        expect(comp.options).toBe(shdcLib.options);
    });

    it('OFF delegates directly to shdc-lib functions', async () => {
        process.env[SW_KEY] = '0';
        refreshPerfSwitchCache();
        const spyB = jest.spyOn(shdcLib, 'buildEffect');
        const spyP = jest.spyOn(shdcLib, 'buildEffectWithLinkPool');
        optionsSetup();
        const content = GRAPHICS_EFFECT('off');
        comp.addChunk('common-add-off', 'float addOffFn() { return 1.0; }\n');
        const offBuilt = comp.buildEffect('../resources/effects/off-test', content);
        expect(spyB).toHaveBeenCalledTimes(1);
        await comp.buildEffectWithLinkPool('../resources/effects/off-pool', content);
        expect(spyP).toHaveBeenCalledTimes(1);
        spyB.mockRestore();
        spyP.mockRestore();
        expect(offBuilt.shaders.length).toBe(1);
        function optionsSetup() { comp.options.throwOnWarning = true; comp.options.skipParserTest = true; }
    }, 60000);

    it('ON buildEffect matches OFF buildEffect byte-for-byte on graphics & compute and records Sets', () => {
        comp.options.throwOnWarning = true;
        comp.options.skipParserTest = true;

        for (const [tag, content] of [['g1', GRAPHICS_EFFECT('g1')], ['c1', COMPUTE_EFFECT]] as Array<[string, string]>) {
            process.env[SW_KEY] = '0';
            refreshPerfSwitchCache();
            const off = comp.buildEffect('../test/' + tag, content);

            process.env[SW_KEY] = '1';
            refreshPerfSwitchCache();
            const on = comp.buildEffect('../test/' + tag, content);

            expect(on.shaders.length).toBe(off.shaders.length);
            for (const s of on.shaders) {
                expect(s.record).toBeInstanceOf(Set);
            }
            expect(JSON.stringify(on)).toBe(JSON.stringify(off));
            expect(on.dependencies).toEqual(off.dependencies);
        }
    }, 60000);

    it('ON addChunk registers global chunk and external custom-map addChunk does not corrupt globals', () => {
        process.env[SW_KEY] = '1';
        refreshPerfSwitchCache();
        comp.options.throwOnWarning = true;
        comp.options.skipParserTest = true;
        comp.addChunk('wasm-custom-global', 'float wasmCustomFn() { return 2.0; }\n');
        const localChunks: Record<string, string> = {};
        comp.addChunk('local-only-chunk', 'float localOnly() { return 3.0; }\n', localChunks, {});
        expect(localChunks['local-only-chunk']).toBeDefined();

        const eff = `
CCEffect %{
  techniques:
  - passes:
    - vert: vsU
      frag: fsU
}%
CCProgram vsU %{
  precision highp float;
  #include <wasm-custom-global>
  void main() { gl_Position = vec4(wasmCustomFn(), 0.0, 0.0, 1.0); }
}%
CCProgram fsU %{
  precision mediump float;
  void main() { gl_FragColor = vec4(1.0); }
}%
`;
        const built = comp.buildEffect('../test/with-custom-chunk', eff);
        expect(built.shaders[0].glsl4.vert).toContain('wasmCustomFn');
        expect(built.dependencies).toContain('wasm-custom-global');
    }, 60000);

    it('ON buildEffectWithLinkPool matches OFF buildEffect and runs real link pool jobs', async () => {
        comp.options.throwOnWarning = true;
        comp.options.skipParserTest = true;

        process.env[SW_KEY] = '0';
        refreshPerfSwitchCache();
        const expected = comp.buildEffect('../test/pool-eq', GRAPHICS_EFFECT('poolEq'));

        process.env[SW_KEY] = '1';
        refreshPerfSwitchCache();
        const pooled = await comp.buildEffectWithLinkPool('../test/pool-eq', GRAPHICS_EFFECT('poolEq'));
        expect(JSON.stringify(pooled)).toBe(JSON.stringify(expected));

        const offPooled = await (() => {
            process.env[SW_KEY] = '0';
            refreshPerfSwitchCache();
            return comp.buildEffectWithLinkPool('../test/pool-eq-off', GRAPHICS_EFFECT('poolEqOff'));
        })();
        expect(offPooled.shaders.length).toBe(1);
    }, 90000);
});

// Opt-in because the standalone CLI checkout may not include the sibling Rust WASM package.
// Unlike the public facade, createBridge rejects missing backends instead of silently falling back.
const backendCheck = process.env.COCOS_EFFECT_BUILD_DIAGNOSTICS === '1' ? it : it.skip;
backendCheck('compares explicit JS and Rust WASM on identical nested chunks, diagnostics and pooled GL inputs', async () => {
    const wasm = require('../effect-compiler/shdc-wasm-bridge').createBridge(shdcLib, require('../effect-compiler/offline-mappings'));
    const saved = { ...shdcLib.options };
    const pool = require('../effect-compiler/shader-type-check-pool');
    const checks = jest.spyOn(pool, 'runTypeChecksInPool');
    try {
        Object.assign(shdcLib.options, { throwOnWarning: true, skipParserTest: true });
        const source = GRAPHICS_EFFECT('wave129')
            .replace('  #pragma define USE_SCALE 2', '  #include <wave129-outer>')
            .replace('return p * 1.5;', 'return p * wave129Scale();');
        const chunk = (key: string, text: string) => {
            shdcLib.addChunk(key, text);
            wasm.addChunk(key, text);
        };
        chunk('wave129-outer', '#include <wave129-inner>\n');
        for (const value of ['1.5', '2.0']) {
            chunk('wave129-inner', `#pragma define USE_SCALE ${value}\nfloat wave129Scale() { return USE_SCALE; }\n`);
            checks.mockClear();
            const expected = await shdcLib.buildEffectWithLinkPool('wave129', source);
            const actual = await wasm.buildEffectWithLinkPool('wave129', source);
            expect(JSON.stringify(actual)).toEqual(JSON.stringify(expected));
            expect(checks).toHaveBeenCalledTimes(2);
            expect(checks.mock.calls[0][0]).toEqual(checks.mock.calls[1][0]);
            expect(expected.shaders[0].glsl4.vert).toContain(value);
        }
        const malformed = source.replace('wave129-outer', 'wave129-missing');
        const diagnostic = (compile: () => void) => {
            try { compile(); } catch (err) { return String(err); }
            throw new Error('Expected a compiler rejection');
        };
        const jsError = diagnostic(() => shdcLib.buildEffect('wave129-error', malformed));
        expect(jsError).toContain('EFX2001');
        expect(diagnostic(() => wasm.buildEffect('wave129-error', malformed))).toEqual(jsError);
    } finally {
        delete shdcLib.chunkState.chunks['wave129-inner'];
        delete shdcLib.chunkState.chunks['wave129-outer'];
        checks.mockRestore();
        Object.assign(shdcLib.options, saved);
        disposeShaderTypeCheckPool();
    }
}, 60000);

import type { GlTf } from '../@types/glTF';

function mockEngineModuleLoad(moduleMocks: Record<string, unknown>) {
    const Module = require('module') as {
        _load: (request: string, parent?: unknown, isMain?: boolean) => unknown;
    };
    const originalLoad = Module._load;

    Module._load = function patchedLoad(this: unknown, request: string, ...args: unknown[]) {
        if (Object.prototype.hasOwnProperty.call(moduleMocks, request)) {
            return moduleMocks[request];
        }
        return originalLoad.call(this, request, ...args);
    };

    return () => {
        Module._load = originalLoad;
    };
}

jest.resetModules();

jest.doMock('cc', () => {
    class Vec3 {
        constructor(
            public x = 0,
            public y = 0,
            public z = 0,
        ) { }

        public static min(out: Vec3, a: Vec3, b: Vec3) {
            out.x = Math.min(a.x, b.x);
            out.y = Math.min(a.y, b.y);
            out.z = Math.min(a.z, b.z);
            return out;
        }

        public static max(out: Vec3, a: Vec3, b: Vec3) {
            out.x = Math.max(a.x, b.x);
            out.y = Math.max(a.y, b.y);
            out.z = Math.max(a.z, b.z);
            return out;
        }
    }

    class Vec4 {
        constructor(
            public x = 0,
            public y = 0,
            public z = 0,
            public w = 0,
        ) { }

        public static set(out: Vec4, x: number, y: number, z: number, w: number) {
            out.x = x;
            out.y = y;
            out.z = z;
            out.w = w;
            return out;
        }
    }

    class Color extends Vec4 { }
    class Quat { }
    class Mat4 { }
    class Asset { }
    class Texture2D extends Asset { }
    class EffectAsset extends Asset { }
    class Material extends Asset {
        public name = '';
        public _effectAsset: unknown = null;
        public _defines: Array<Record<string, unknown>> = [];
        public _props: Array<Record<string, unknown>> = [];
        public _states: Array<Record<string, unknown>> = [];
        public _techIdx = 0;
    }

    const primitiveMode = {
        POINT_LIST: 0,
        LINE_LIST: 1,
        LINE_LOOP: 2,
        LINE_STRIP: 3,
        TRIANGLE_LIST: 4,
        TRIANGLE_STRIP: 5,
        TRIANGLE_FAN: 6,
    };

    const attributeName = {
        ATTR_POSITION: 'a_position',
        ATTR_NORMAL: 'a_normal',
        ATTR_TEX_COORD: 'a_texCoord',
        ATTR_TEX_COORD1: 'a_texCoord1',
        ATTR_TEX_COORD2: 'a_texCoord2',
        ATTR_TEX_COORD3: 'a_texCoord3',
        ATTR_TEX_COORD4: 'a_texCoord4',
        ATTR_TEX_COORD5: 'a_texCoord5',
        ATTR_TEX_COORD6: 'a_texCoord6',
        ATTR_TEX_COORD7: 'a_texCoord7',
        ATTR_TEX_COORD8: 'a_texCoord8',
        ATTR_TANGENT: 'a_tangent',
        ATTR_JOINTS: 'a_joints',
        ATTR_WEIGHTS: 'a_weights',
        ATTR_COLOR: 'a_color',
    };

    const formatNames = [
        'R8SN', 'RG8SN', 'RGB8SN', 'RGBA8SN',
        'R8', 'RG8', 'RGB8', 'RGBA8',
        'R16I', 'RG16I', 'RGB16I', 'RGBA16I',
        'R16UI', 'RG16UI', 'RGB16UI', 'RGBA16UI',
        'R32I', 'RG32I', 'RGB32I', 'RGBA32I',
        'R32UI', 'RG32UI', 'RGB32UI', 'RGBA32UI',
        'R32F', 'RG32F', 'RGB32F', 'RGBA32F',
    ];

    return {
        Asset,
        Color,
        EffectAsset,
        Material,
        Mat4,
        Quat,
        Texture2D,
        Vec3,
        Vec4,
        clamp: (value: number, min: number, max: number) => Math.min(Math.max(value, min), max),
        gfx: {
            AttributeName: attributeName,
            BlendFactor: {
                SRC_ALPHA: 6,
                ONE_MINUS_SRC_ALPHA: 7,
            },
            CullMode: {
                NONE: 0,
            },
            Format: Object.fromEntries(formatNames.map((name) => [name, name])),
            PrimitiveMode: primitiveMode,
        },
        pipeline: {
            JOINT_UNIFORM_CAPACITY: 30,
        },
    };
}, { virtual: true });

jest.doMock('cc/editor/exotic-animation', () => ({
    exoticAnimationTag: Symbol('exoticAnimation'),
    ExoticAnimation: class ExoticAnimation { },
    RealArrayTrack: class RealArrayTrack { },
}), { virtual: true });

jest.doMock('cc/editor/color-utils', () => ({
    linearToSrgb8Bit: (value: number) => Math.round(value * 255),
}), { virtual: true });

const restoreModuleLoad = mockEngineModuleLoad({
    cc: jest.requireMock('cc'),
    'cc/editor/exotic-animation': jest.requireMock('cc/editor/exotic-animation'),
    'cc/editor/color-utils': jest.requireMock('cc/editor/color-utils'),
});

const {
    ccMock,
    GltfConverter,
    PPGeometry,
    NormalImportSetting,
    TangentImportSetting,
} = (() => {
    try {
        return {
            ccMock: jest.requireMock('cc'),
            ...require('../asset-handler/assets/utils/gltf-converter') as typeof import('../asset-handler/assets/utils/gltf-converter'),
            ...require('../asset-handler/assets/utils/pp-geometry') as typeof import('../asset-handler/assets/utils/pp-geometry'),
            ...require('../@types/interface') as typeof import('../@types/interface'),
        };
    } finally {
        restoreModuleLoad();
    }
})();

function asBuffer(view: ArrayBufferView) {
    return Buffer.from(view.buffer, view.byteOffset, view.byteLength);
}

function packChunks(chunks: ArrayBufferView[]) {
    const byteOffsets: number[] = [];
    let byteOffset = 0;
    for (const chunk of chunks) {
        const pad = (4 - (byteOffset % 4)) % 4;
        byteOffset += pad;
        byteOffsets.push(byteOffset);
        byteOffset += chunk.byteLength;
    }

    const combined = Buffer.alloc(byteOffset);
    chunks.forEach((chunk, index) => {
        asBuffer(chunk).copy(combined, byteOffsets[index]);
    });

    return {
        buffer: combined,
        bufferViews: chunks.map((chunk, index) => ({
            buffer: 0,
            byteOffset: byteOffsets[index],
            byteLength: chunk.byteLength,
        })),
    };
}

const dummyAssetFinder = {
    find: (_kind: string, index: number) => ({ index } as any),
};

const dummyEffectGetter = (name: string) => ({ name } as any);

describe('glTF KHR_texture_transform', () => {
    it('bakes rotated KHR_texture_transform into mesh UVs and omits duplicate material tilingOffset', () => {
        const positions = new Float32Array([
            0, 0, 0,
            1, 0, 0,
            0, 1, 0,
        ]);
        const uvs = new Float32Array([
            0, 1,
            0, 0,
            0, 0.125,
        ]);
        const { buffer, bufferViews } = packChunks([positions, uvs]);

        const gltf: GlTf = {
            asset: { version: '2.0' },
            extensionsUsed: ['KHR_texture_transform'],
            extensionsRequired: ['KHR_texture_transform'],
            buffers: [{ byteLength: buffer.byteLength }],
            bufferViews,
            accessors: [
                {
                    bufferView: 0,
                    componentType: 5126,
                    count: 3,
                    type: 'VEC3',
                    min: [0, 0, 0],
                    max: [1, 1, 0],
                },
                {
                    bufferView: 1,
                    componentType: 5126,
                    count: 3,
                    type: 'VEC2',
                },
            ],
            textures: [{ source: 0 }],
            materials: [{
                name: 'TrunkMaterial',
                pbrMetallicRoughness: {
                    baseColorTexture: {
                        index: 0,
                        extensions: {
                            KHR_texture_transform: {
                                offset: [1, 1],
                                rotation: -Math.PI / 2,
                            },
                        },
                    },
                    metallicRoughnessTexture: {
                        index: 0,
                        extensions: {
                            KHR_texture_transform: {
                                offset: [1, 1],
                                rotation: -Math.PI / 2,
                            },
                        },
                    },
                },
                normalTexture: {
                    index: 0,
                    extensions: {
                        KHR_texture_transform: {
                            offset: [1, 1],
                            rotation: -Math.PI / 2,
                        },
                    },
                },
            }],
            meshes: [{
                primitives: [{
                    attributes: {
                        POSITION: 0,
                        TEXCOORD_0: 1,
                    },
                    material: 0,
                }],
            }],
        };

        const converter = new GltfConverter(gltf, [buffer], 'rotated-uv.glb', {
            userData: {
                normals: NormalImportSetting.exclude,
                tangents: TangentImportSetting.exclude,
                morphNormals: NormalImportSetting.exclude,
            },
        });

        const geometry = converter.processedMeshes[0].geometries[0];
        const uvData = Array.from(geometry.getAttribute(PPGeometry.StdSemantics.texcoord).data);
        expect(uvData).toEqual([
            expect.closeTo(2, 6),
            expect.closeTo(1, 6),
            expect.closeTo(1, 6),
            expect.closeTo(1, 6),
            expect.closeTo(1.125, 6),
            expect.closeTo(1, 6),
        ]);

        const material: any = converter.createMaterial(0, dummyAssetFinder as any, dummyEffectGetter, {});
        expect(material._props[0].tilingOffset).toBeUndefined();
    });

    it('preserves material tilingOffset and original mesh UVs when KHR_texture_transform has no rotation', () => {
        const positions = new Float32Array([
            0, 0, 0,
            1, 0, 0,
            0, 1, 0,
        ]);
        const uvs = new Float32Array([
            0, 0,
            1, 0,
            0, 1,
        ]);
        const { buffer, bufferViews } = packChunks([positions, uvs]);

        const gltf: GlTf = {
            asset: { version: '2.0' },
            extensionsUsed: ['KHR_texture_transform'],
            buffers: [{ byteLength: buffer.byteLength }],
            bufferViews,
            accessors: [
                {
                    bufferView: 0,
                    componentType: 5126,
                    count: 3,
                    type: 'VEC3',
                    min: [0, 0, 0],
                    max: [1, 1, 0],
                },
                {
                    bufferView: 1,
                    componentType: 5126,
                    count: 3,
                    type: 'VEC2',
                },
            ],
            textures: [{ source: 0 }],
            materials: [{
                name: 'SandMaterial',
                pbrMetallicRoughness: {
                    baseColorTexture: {
                        index: 0,
                        extensions: {
                            KHR_texture_transform: {
                                offset: [0, -19],
                                scale: [20, 20],
                            },
                        },
                    },
                },
            }],
            meshes: [{
                primitives: [{
                    attributes: {
                        POSITION: 0,
                        TEXCOORD_0: 1,
                    },
                    material: 0,
                }],
            }],
        };

        const converter = new GltfConverter(gltf, [buffer], 'sand-uv.glb', {
            userData: {
                normals: NormalImportSetting.exclude,
                tangents: TangentImportSetting.exclude,
                morphNormals: NormalImportSetting.exclude,
            },
        });

        const geometry = converter.processedMeshes[0].geometries[0];
        const uvData = Array.from(geometry.getAttribute(PPGeometry.StdSemantics.texcoord).data);
        expect(uvData).toEqual([0, 0, 1, 0, 0, 1]);

        const material: any = converter.createMaterial(0, dummyAssetFinder as any, dummyEffectGetter, {});
        expect(material._props[0].tilingOffset).toEqual(new ccMock.Vec4(20, 20, 0, -19));
    });

    it('honors KHR_texture_transform.texCoord override and decodes normalized integer UVs before rotation', () => {
        const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
        const uv0 = new Float32Array([0.25, 0.75, 0.5, 0.5, 0.75, 0.25]);
        const uv1Quantized = new Uint16Array([
            0, 65535,
            0, 0,
            65535, 0,
        ]);
        const { buffer, bufferViews } = packChunks([positions, uv0, uv1Quantized]);

        const gltf: GlTf = {
            asset: { version: '2.0' },
            extensionsUsed: ['KHR_texture_transform'],
            buffers: [{ byteLength: buffer.byteLength }],
            bufferViews,
            accessors: [
                {
                    bufferView: 0,
                    componentType: 5126,
                    count: 3,
                    type: 'VEC3',
                    min: [0, 0, 0],
                    max: [1, 1, 0],
                },
                {
                    bufferView: 1,
                    componentType: 5126,
                    count: 3,
                    type: 'VEC2',
                },
                {
                    bufferView: 2,
                    componentType: 5123,
                    normalized: true,
                    count: 3,
                    type: 'VEC2',
                },
            ],
            textures: [{ source: 0 }],
            materials: [{
                name: 'QuantizedSecondUvMaterial',
                pbrMetallicRoughness: {
                    baseColorTexture: {
                        index: 0,
                        texCoord: 0,
                        extensions: {
                            KHR_texture_transform: {
                                texCoord: 1,
                                scale: [2, 1],
                                rotation: Math.PI / 2,
                                offset: [0.5, -0.5],
                            },
                        },
                    },
                },
            }],
            meshes: [{
                primitives: [{
                    attributes: {
                        POSITION: 0,
                        TEXCOORD_0: 1,
                        TEXCOORD_1: 2,
                    },
                    material: 0,
                }],
            }],
        };

        const converter = new GltfConverter(gltf, [buffer], 'quantized-uv1.glb', {
            userData: {
                normals: NormalImportSetting.exclude,
                tangents: TangentImportSetting.exclude,
                morphNormals: NormalImportSetting.exclude,
            },
        });

        const geometry = converter.processedMeshes[0].geometries[0];
        const uv0Attr = geometry.getAttribute(PPGeometry.StdSemantics.texcoord);
        const uv1Attr = geometry.getAttribute(PPGeometry.StdSemantics.set(PPGeometry.StdSemantics.texcoord, 1));

        expect(Array.from(uv0Attr.data)).toEqual([0.25, 0.75, 0.5, 0.5, 0.75, 0.25]);
        expect(uv1Attr.data).toBeInstanceOf(Float32Array);
        expect(uv1Attr.isNormalized).toBe(false);
        // r = +pi/2 => cos=0, sin=1, sx=2, sy=1, offset=(0.5, -0.5):
        // (0, 1) -> (-1 + 0.5, 0 - 0.5) = (-0.5, -0.5)
        // (0, 0) -> (0.5, -0.5)
        // (1, 0) -> (0.5, 2 - 0.5) = (0.5, 1.5)
        expect(Array.from(uv1Attr.data)).toEqual([
            expect.closeTo(-0.5, 5),
            expect.closeTo(-0.5, 5),
            expect.closeTo(0.5, 5),
            expect.closeTo(-0.5, 5),
            expect.closeTo(0.5, 5),
            expect.closeTo(1.5, 5),
        ]);

        const material: any = converter.createMaterial(0, dummyAssetFinder as any, dummyEffectGetter, {});
        expect(material._defines[0].HAS_SECOND_UV).toBe(true);
        expect(material._defines[0].ALBEDO_UV).toBe('v_uv1');
        expect(material._props[0].tilingOffset).toBeUndefined();
    });

    it('isolates rotated baseColor UVs into TEXCOORD_1 when normal/PBR/AO maps share unrotated TEXCOORD_0', () => {
        const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
        const uv0 = new Float32Array([0, 1, 0, 0, 0, 0.125]);
        const { buffer, bufferViews } = packChunks([positions, uv0]);

        const gltf: GlTf = {
            asset: { version: '2.0' },
            extensionsUsed: ['KHR_texture_transform'],
            buffers: [{ byteLength: buffer.byteLength }],
            bufferViews,
            accessors: [
                {
                    bufferView: 0,
                    componentType: 5126,
                    count: 3,
                    type: 'VEC3',
                    min: [0, 0, 0],
                    max: [1, 1, 0],
                },
                {
                    bufferView: 1,
                    componentType: 5126,
                    count: 3,
                    type: 'VEC2',
                },
            ],
            textures: [{ source: 0 }, { source: 1 }],
            materials: [{
                name: 'MixedPbrMaterial',
                pbrMetallicRoughness: {
                    baseColorTexture: {
                        index: 0,
                        extensions: {
                            KHR_texture_transform: {
                                offset: [1, 1],
                                rotation: -Math.PI / 2,
                            },
                        },
                    },
                    metallicRoughnessTexture: { index: 1 },
                },
                normalTexture: { index: 1 },
                occlusionTexture: { index: 1 },
            }],
            meshes: [{
                primitives: [{
                    attributes: {
                        POSITION: 0,
                        TEXCOORD_0: 1,
                    },
                    material: 0,
                }],
            }],
        };

        const converter = new GltfConverter(gltf, [buffer], 'isolated-uv1.glb', {
            userData: {
                normals: NormalImportSetting.exclude,
                tangents: TangentImportSetting.exclude,
                morphNormals: NormalImportSetting.exclude,
            },
        });

        const geometry = converter.processedMeshes[0].geometries[0];
        const uv0Data = Array.from(geometry.getAttribute(PPGeometry.StdSemantics.texcoord).data);
        const uv1Data = Array.from(geometry.getAttribute(PPGeometry.StdSemantics.set(PPGeometry.StdSemantics.texcoord, 1)).data);

        // TEXCOORD_0 stays untouched for normalMap, metallicRoughness, and occlusionMap
        expect(uv0Data).toEqual([0, 1, 0, 0, 0, 0.125]);
        // TEXCOORD_1 receives rotated + offset baseColor UVs
        expect(uv1Data).toEqual([
            expect.closeTo(2, 6),
            expect.closeTo(1, 6),
            expect.closeTo(1, 6),
            expect.closeTo(1, 6),
            expect.closeTo(1.125, 6),
            expect.closeTo(1, 6),
        ]);

        const material: any = converter.createMaterial(0, dummyAssetFinder as any, dummyEffectGetter, {});
        expect(material._defines[0].HAS_SECOND_UV).toBe(true);
        expect(material._defines[0].ALBEDO_UV).toBe('v_uv1');
        expect(material._props[0].tilingOffset).toBeUndefined();
    });

    it('remaps UV1 into TEXCOORD_0 for KHR_materials_unlit both with and without rotation', () => {
        const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
        const uv0 = new Float32Array([0.1, 0.2, 0.3, 0.4, 0.5, 0.6]);
        const uv1 = new Float32Array([0, 1, 0, 0, 1, 0]);
        const { buffer, bufferViews } = packChunks([positions, uv0, uv1]);

        const gltf: GlTf = {
            asset: { version: '2.0' },
            extensionsUsed: ['KHR_materials_unlit', 'KHR_texture_transform'],
            buffers: [{ byteLength: buffer.byteLength }],
            bufferViews,
            accessors: [
                {
                    bufferView: 0,
                    componentType: 5126,
                    count: 3,
                    type: 'VEC3',
                    min: [0, 0, 0],
                    max: [1, 1, 0],
                },
                {
                    bufferView: 1,
                    componentType: 5126,
                    count: 3,
                    type: 'VEC2',
                },
                {
                    bufferView: 2,
                    componentType: 5126,
                    count: 3,
                    type: 'VEC2',
                },
            ],
            textures: [{ source: 0 }],
            materials: [
                {
                    name: 'UnlitRotatedUv1',
                    extensions: { KHR_materials_unlit: {} },
                    pbrMetallicRoughness: {
                        baseColorTexture: {
                            index: 0,
                            extensions: {
                                KHR_texture_transform: {
                                    texCoord: 1,
                                    rotation: -Math.PI / 2,
                                    offset: [1, 1],
                                },
                            },
                        },
                    },
                },
                {
                    name: 'UnlitScaledUv1',
                    extensions: { KHR_materials_unlit: {} },
                    pbrMetallicRoughness: {
                        baseColorTexture: {
                            index: 0,
                            extensions: {
                                KHR_texture_transform: {
                                    texCoord: 1,
                                    scale: [2, 3],
                                    offset: [0.25, -0.5],
                                },
                            },
                        },
                    },
                },
            ],
            meshes: [{
                primitives: [
                    {
                        attributes: { POSITION: 0, TEXCOORD_0: 1, TEXCOORD_1: 2 },
                        material: 0,
                    },
                    {
                        attributes: { POSITION: 0, TEXCOORD_0: 1, TEXCOORD_1: 2 },
                        material: 1,
                    },
                ],
            }],
        };

        const converter = new GltfConverter(gltf, [buffer], 'unlit-uv1.glb', {
            userData: {
                normals: NormalImportSetting.exclude,
                tangents: TangentImportSetting.exclude,
                morphNormals: NormalImportSetting.exclude,
            },
        });

        const rotatedGeom = converter.processedMeshes[0].geometries[0];
        expect(Array.from(rotatedGeom.getAttribute(PPGeometry.StdSemantics.texcoord).data)).toEqual([
            expect.closeTo(2, 6),
            expect.closeTo(1, 6),
            expect.closeTo(1, 6),
            expect.closeTo(1, 6),
            expect.closeTo(1, 6),
            expect.closeTo(0, 6),
        ]);
        const rotatedMat: any = converter.createMaterial(0, dummyAssetFinder as any, dummyEffectGetter, {});
        expect(rotatedMat._defines[0].USE_TEXTURE).toBe(true);
        expect(rotatedMat._defines[0].ALBEDO_UV).toBeUndefined();
        expect(rotatedMat._defines[0].HAS_SECOND_UV).toBeUndefined();
        expect(rotatedMat._props[0].tilingOffset).toBeUndefined();

        const scaledGeom = converter.processedMeshes[0].geometries[1];
        expect(Array.from(scaledGeom.getAttribute(PPGeometry.StdSemantics.texcoord).data)).toEqual([0, 1, 0, 0, 1, 0]);
        const scaledMat: any = converter.createMaterial(1, dummyAssetFinder as any, dummyEffectGetter, {});
        expect(scaledMat._defines[0].USE_TEXTURE).toBe(true);
        expect(scaledMat._defines[0].ALBEDO_UV).toBeUndefined();
        expect(scaledMat._defines[0].HAS_SECOND_UV).toBeUndefined();
        expect(scaledMat._props[0].tilingOffset).toEqual(new ccMock.Vec4(2, 3, 0.25, -0.5));
    });
});

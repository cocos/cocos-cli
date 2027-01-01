import 'reflect-metadata';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { COMMON_STATUS } from '../src/api/base/schema-base';
import {
    SchemaLightmapBakeInfo,
    SchemaLightmapBakeOptions,
    SchemaLightProbeBakeOptions,
    SchemaLightProbeSettings,
} from '../src/api/scene/lightfx-bake-schema';
import { toolRegistry } from '../src/api/decorator/decorator';

const probeBake = jest.fn(); const lightmapBake = jest.fn(); const queryLightmapBakeInfo = jest.fn(); const queryLightProbeSettings = jest.fn();
const probeCancel = jest.fn(); const lightmapCancel = jest.fn();
jest.mock('../src/core/scene', () => ({ Scene: { LightProbeBake: { querySettings: (...args: unknown[]) => queryLightProbeSettings(...args), bake: (...args: unknown[]) => probeBake(...args), clearBake: jest.fn(), cancel: () => probeCancel() }, LightmapBake: { bake: (...args: unknown[]) => lightmapBake(...args), queryBakeInfo: (...args: unknown[]) => queryLightmapBakeInfo(...args), clearBake: jest.fn(), cancel: () => lightmapCancel() } } }));
import { LightFXBakeApi } from '../src/api/scene/lightfx-bake';

describe('LightFX bake API', () => {
    beforeEach(() => { probeBake.mockReset(); lightmapBake.mockReset(); queryLightmapBakeInfo.mockReset(); queryLightProbeSettings.mockReset(); probeCancel.mockReset(); lightmapCancel.mockReset(); });
    it('exposes the typed light-probe settings read as an MCP tool', async () => {
        const number = (value: number) => ({ value, type: 'Number', readonly: false });
        const boolean = (value: boolean) => ({ value, type: 'Boolean', readonly: true });
        const data = {
            giScale: number(2), giSamples: number(1024), bounces: number(2), reduceRinging: number(0.02),
            showWireframe: boolean(true), showConvex: boolean(false), lightProbeSphereVolume: number(3),
        };
        expect(SchemaLightProbeSettings.parse(data)).toEqual(data);
        expect(SchemaLightProbeSettings.safeParse({ ...data, giScale: boolean(true) }).success).toBe(false);
        expect(SchemaLightProbeSettings.safeParse({ ...data, showWireframe: number(1) }).success).toBe(false);
        const tool = toolRegistry.get('scene-query-light-probe-settings');
        expect(tool?.meta.methodName).toBe('queryLightProbeSettings');
        queryLightProbeSettings.mockResolvedValue(data);
        await expect(new LightFXBakeApi().queryLightProbeSettings()).resolves.toEqual({ code: COMMON_STATUS.SUCCESS, data });
        expect(queryLightProbeSettings).toHaveBeenCalledWith();
        expect(probeBake).not.toHaveBeenCalled();
        expect(lightmapBake).not.toHaveBeenCalled();
    });
    it('registers probe, lightmap and shared cancellation MCP tools', () => {
        expect(toolRegistry.get('scene-bake-light-probes')?.meta.methodName).toBe('bakeLightProbes');
        expect(toolRegistry.get('scene-clear-light-probes')?.meta.methodName).toBe('clearLightProbes');
        expect(toolRegistry.get('scene-bake-lightmap')?.meta.methodName).toBe('bakeLightmap');
        expect(toolRegistry.get('scene-query-lightmap-bake-info')?.meta.methodName).toBe('queryLightmapBakeInfo');
        expect(toolRegistry.get('scene-clear-lightmap')?.meta.methodName).toBe('clearLightmap');
        expect(toolRegistry.get('scene-cancel-lightfx-bake')?.meta.methodName).toBe('cancel');
    });
    it('reports an unavailable scene from the settings read without starting a bake', async () => {
        queryLightProbeSettings.mockRejectedValue(new Error('No scene is currently open.'));
        await expect(new LightFXBakeApi().queryLightProbeSettings()).resolves.toEqual({ code: COMMON_STATUS.FAIL, reason: 'No scene is currently open.' });
        expect(probeBake).not.toHaveBeenCalled();
    });
    it.each([true, false])('tries Lightmap cancel only when Probe did not cancel (probe=%s)', async cancelled => {
        const probe = { cancelled, target: cancelled ? 'light-probe' : null };
        const lightmap = { cancelled: true, target: 'lightmap' };
        probeCancel.mockResolvedValue(probe);
        lightmapCancel.mockResolvedValue(lightmap);
        await expect(new LightFXBakeApi().cancel()).resolves.toEqual({ code: COMMON_STATUS.SUCCESS, data: cancelled ? probe : lightmap });
        expect(lightmapCancel).toHaveBeenCalledTimes(cancelled ? 0 : 1);
    });
    it('does not cancel another type after an uncertain cancellation error', async () => {
        probeCancel.mockRejectedValue(new Error('Disconnected'));
        await expect(new LightFXBakeApi().cancel()).resolves.toEqual({ code: COMMON_STATUS.FAIL, reason: 'Disconnected' });
        expect(lightmapCancel).not.toHaveBeenCalled();
    });
    it('validates all Creator light-probe panel parameters', () => {
        const options = {
            giScale: 8, giSamples: 4096, bounces: 1, reduceRinging: 0.02,
            showWireframe: true, showConvex: false, lightProbeSphereVolume: 2,
        };
        expect(SchemaLightProbeBakeOptions.parse(options)).toEqual(options);
        expect(() => SchemaLightProbeBakeOptions.parse({ giSamples: 1 })).toThrow();
        expect(() => SchemaLightProbeBakeOptions.parse({ bounces: 5 })).toThrow();
        expect(() => SchemaLightProbeBakeOptions.parse({ reduceRinging: 0.051 })).toThrow();
        expect(() => SchemaLightProbeBakeOptions.parse({ lightProbeSphereVolume: 101 })).toThrow();
    });
    it('validates all Creator lightmap calculation parameters', () => {
        const options = { msaa: 4 as const, resolution: 1024, filter: true, highp: false, giScale: 1, giSamples: 25, giPathLength: 4, aoLevel: 0, aoStrength: .5, aoRadius: 1, aoColor: [136, 136, 136, 255] as [number, number, number, number], threads: 4 };
        expect(SchemaLightmapBakeOptions.parse(options)).toEqual(options);
        expect(() => SchemaLightmapBakeOptions.parse({ resolution: 4096 })).toThrow();
        expect(() => SchemaLightmapBakeOptions.parse({ giPathLength: 5 })).toThrow();
        expect(() => SchemaLightmapBakeOptions.parse({ aoLevel: 3 })).toThrow();
    });
    it('accepts an RGB or RGBA AO color and exports it as a uniform number array', () => {
        for (const aoColor of [[136, 136, 136], [136, 136, 136, 255]]) {
            expect(SchemaLightmapBakeOptions.parse({ aoColor })).toEqual({ aoColor });
        }
        for (const aoColor of [[136, 136], [136, 136, 136, 255, 0], [136, 136, 256], [-1, 136, 136], [136, 136, 136, null], null]) {
            expect(SchemaLightmapBakeOptions.safeParse({ aoColor }).success).toBe(false);
        }
        expect(SchemaLightmapBakeOptions.parse({})).toEqual({});
        const jsonSchema = zodToJsonSchema(SchemaLightmapBakeOptions, { target: 'jsonSchema7', $refStrategy: 'none' }) as any;
        expect(jsonSchema.properties.aoColor).toEqual({ type: 'array', items: { type: 'number', minimum: 0, maximum: 255 }, minItems: 3, maxItems: 4 });
    });
    it('rejects overflowing Lightmap GI samples without restricting probe samples', () => {
        expect(SchemaLightmapBakeOptions.parse({ giSamples: 2590 })).toEqual({ giSamples: 2590 });
        for (const giSamples of [2591, 65535, 65536, 0, -1, 25.5, NaN, Infinity]) {
            expect(SchemaLightmapBakeOptions.safeParse({ giSamples }).success).toBe(false);
        }
        expect(SchemaLightProbeBakeOptions.parse({ giSamples: 65535 })).toEqual({ giSamples: 65535 });
    });
    it('forwards probe bake and wraps success', async () => { const data = { sceneUrl: 'db://assets/a.scene', probeCount: 4, giScale: 1, giSamples: 64, bounces: 1, reduceRinging: 0, showWireframe: true, showConvex: false, lightProbeSphereVolume: 1, durationMs: 10 }; probeBake.mockResolvedValue(data); await expect(new LightFXBakeApi().bakeLightProbes({ saveScene: true })).resolves.toEqual({ code: COMMON_STATUS.SUCCESS, data }); expect(probeBake).toHaveBeenCalledWith({ saveScene: true }); });
    it('wraps LightFX failure', async () => { lightmapBake.mockRejectedValue(new Error('LightFX failed')); await expect(new LightFXBakeApi().bakeLightmap({})).resolves.toEqual({ code: COMMON_STATUS.FAIL, reason: 'LightFX failed' }); });
    it('queries the current lightmap bake information', async () => {
        const data = {
            sceneUrl: 'db://assets/Lightmap.scene', baked: true, meshCount: 1, terrainCount: 0,
            highp: false, stationaryMainLight: false,
            textures: [{
                uuid: 'texture-uuid', url: 'db://assets/Lightmap/lightmap/LFX_Mesh_0000.png',
                filename: 'LFX_Mesh_0000.png', size: 1024, createdAt: 1, modifiedAt: 2,
            }],
            missingTextureUuids: [],
        };
        expect(SchemaLightmapBakeInfo.parse(data)).toEqual(data);
        queryLightmapBakeInfo.mockResolvedValue(data);
        await expect(new LightFXBakeApi().queryLightmapBakeInfo())
            .resolves.toEqual({ code: COMMON_STATUS.SUCCESS, data });
        expect(queryLightmapBakeInfo).toHaveBeenCalledTimes(1);
    });
});

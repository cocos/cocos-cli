import 'reflect-metadata';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GlobalPaths } from '../../../global';
import { TestGlobalEnv } from '../../../tests/global-env';
import { tsceneToSceneJson } from '../../tscene/decode';

const executable = join(GlobalPaths.staticDir, 'tools/lightmap-tools', process.platform === 'win32' ? 'LightFX.exe' : 'LightFX');
const nativeTest = existsSync(executable) ? it : it.skip;

// The built-in box already has a second UV channel. Loading the group builds its probe data and tetrahedrons.
const source = `format: tscene

.:
  name: Bake

Sun:
  DirectionalLight: {}

Box:
  # Keep this author's note when patching bake results.
  MeshRenderer:
    mesh: db://internal/primitives.fbx@box.mesh
    materials: [db://internal/default_materials/standard-material.mtl]
    bakeSettings:
      bakeable: true
      castShadow: true
      receiveShadow: true
      bakeToLightProbe: true
      lightmapSize: 64
  LightProbeGroup:
    probes:
      - [-5, -5, -5]
      - [-5, -5, 5]
      - [-5, 5, -5]
      - [-5, 5, 5]
      - [5, -5, -5]
      - [5, -5, 5]
      - [5, 5, -5]
      - [5, 5, 5]
`;

nativeTest('bakes a lightmap and eight light probes into a text scene with real LightFX', async () => {
    const original = { ...TestGlobalEnv };
    const project = realpathSync.native(mkdtempSync(join(tmpdir(), 'cocos-lightfx-text-')));
    const assets = join(project, 'assets');
    const scenePath = 'db://assets/Bake.tscene';
    const scene = join(assets, 'Bake.tscene');
    let opened = false;
    try {
        mkdirSync(assets);
        mkdirSync(join(project, 'settings'));
        copyFileSync(join(original.projectRoot, 'package.json'), join(project, 'package.json'));
        const config = JSON.parse(readFileSync(join(original.projectRoot, 'settings/cocos.config.json'), 'utf8'));
        writeFileSync(join(project, 'settings/cocos.config.json'), JSON.stringify({ ...config, sceneFormat: 'text' }));
        Object.assign(TestGlobalEnv, { projectRoot: project, libraryPath: join(project, 'library'), testRoot: join(assets, '__test__') });
        const { globalSetup } = await import('../../test/global-setup');
        await globalSetup();
        opened = true;
        const { assetManager } = await import('../../assets');
        const { loadSceneI18n } = await import('../index');
        const { LightFXBakeApi } = await import('../../../api/scene/lightfx-bake');
        await loadSceneI18n();
        await assetManager.createAsset({ target: scenePath, content: source });
        const api = new LightFXBakeApi();
        const lightmap = await api.bakeLightmap({
            scenePath, resolution: 128, msaa: 1, giSamples: 1, giPathLength: 1, threads: 1, timeoutMs: 90_000,
        });
        expect(lightmap).toMatchObject({ code: 200, data: { sceneUrl: scenePath, meshCount: 1 } });
        expect(lightmap.data!.sourceChange?.changedFieldCount).toBeGreaterThan(0);
        expect(lightmap.data!.textureUrls).toHaveLength(1);
        const [textureUrl] = lightmap.data!.textureUrls;
        const png = readFileSync(assetManager.queryAssetInfo(textureUrl)!.file);
        expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');

        const probes = await api.bakeLightProbes({ scenePath, giSamples: 64, bounces: 1, timeoutMs: 90_000 });
        expect(probes).toMatchObject({ code: 200, data: { sceneUrl: scenePath, probeCount: 8 } });
        expect(probes.data!.sourceChange?.changedFieldCount).toBeGreaterThan(0);
        const saved = readFileSync(scene, 'utf8');
        expect(saved).toContain("# Keep this author's note");
        const decoded = tsceneToSceneJson(saved, { kind: 'scene' });
        if (!decoded.ok) throw new Error(JSON.stringify(decoded.diagnostics));
        const vertices = decoded.objects.filter(o => o.__type__ === 'cc.Vertex');
        expect(vertices).toHaveLength(8);
        for (const vertex of vertices) expect(vertex.coefficients).toHaveLength(9);
        expect(decoded.objects.some(o => o.__type__ === 'cc.Tetrahedron')).toBe(true);

        // A fresh tool session must resolve the published texture after both patches.
        await expect(api.queryLightmapBakeInfo({ scenePath })).resolves.toMatchObject({
            code: 200, data: { baked: true, meshCount: 1, missingTextureUuids: [], textures: [{ url: textureUrl }] },
        });
    } finally {
        try {
            if (opened) {
                const { projectManager } = await import('../../project-manager');
                await projectManager.close();
            }
        } finally {
            Object.assign(TestGlobalEnv, original);
            rmSync(project, { recursive: true, force: true });
        }
    }
}, 360_000);

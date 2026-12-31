import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { toolRegistry } from '../src/api/decorator/decorator';
import { assetManager } from '../src/core/assets';
import { Rpc } from '../src/core/scene/main-process/rpc';
import * as ownedSession from '../src/core/scene/session/owned-session';
import { McpMiddleware } from '../src/mcp/mcp.middleware';
import { z } from 'zod';
import {
    EDITOR_PREVIEW_TOOLS, LIVE_SCENE_AUTHORING_TOOLS, listedParamSchema, resolveMcpFormatMode, shouldExposeDecoratorTool, TEXT_SCENE_FILE_TOOLS,
} from '../src/mcp/project-mode';
import { createTsceneMcpTools } from '../src/mcp/tscene-tools';

const EXPECTED_HIDDEN_SCENE_AUTHORING_TOOLS = new Set([
    'scene-open',
    'scene-close',
    'scene-save',
    'scene-create',
    'scene-reload',
    'scene-serialize-nodes',
    'scene-create-nodes-by-serialized-data',
    'scene-create-node-by-type',
    'scene-create-node-by-asset',
    'scene-delete-node',
    'scene-update-node',
    'scene-query-node',
    'scene-add-component',
    'scene-delete-component',
    'scene-query-component',
    'scene-set-component-property',
    'create-prefab-from-node',
    'apply-prefab-changes',
    'revert-prefab',
    'unpack-prefab',
    'is-prefab-instance',
]);

const EXPECTED_RETAINED_SCENE_RUNTIME_TOOLS = new Set([
    'scene-query-current',
    'scene-query-all-component',
    'scene-regenerate-polygon-2d-points',
    'scene-recalculate-lod-group-bounds',
    'scene-insert-lod',
    'scene-erase-lod',
    'scene-query-lod-group-relative-height',
    'reference-image-query',
    'reference-image-add',
    'reference-image-delete',
    'reference-image-select',
    'reference-image-clear-binding',
    'reference-image-set-visible',
    'reference-image-refresh',
    'reference-image-set-parameters',
    'particle-query-play-info',
    'particle-set-play-speed',
    'particle-play',
    'particle-pause',
    'particle-stop',
    'particle-restart',
    'scene-start-reflection-probe-bake',
    'scene-query-reflection-probe-bake',
    'scene-cancel-reflection-probe-bake',
    'scene-bake-reflection-probe',
    'scene-bake-reflection-probes',
    'scene-clear-reflection-probes',
    'scene-query-light-probe-settings',
    'scene-bake-light-probes',
    'scene-clear-light-probes',
    'scene-bake-lightmap',
    'scene-query-lightmap-bake-info',
    'scene-clear-lightmap',
    'scene-cancel-lightfx-bake',
]);

function makeProject(setup: (dir: string) => void): string {
    const dir = mkdtempSync(join(tmpdir(), 'cocos-mcp-mode-test-'));
    mkdirSync(join(dir, 'assets'), { recursive: true });
    mkdirSync(join(dir, 'settings'), { recursive: true });
    setup(dir);
    return dir;
}

describe('MCP format-mode isolation and tscene-* tools', () => {
    const tempDirs: string[] = [];
    const registeredMocks: string[] = [];

    const seededHidden = [
        'scene-add-component',
        'scene-create-node-by-type',
        'scene-open',
        'scene-save',
        'create-prefab-from-node',
    ];
    const seededRetainedRuntime = [
        'scene-bake-lightmap',
        'scene-bake-reflection-probe',
        'scene-insert-lod',
        'scene-regenerate-polygon-2d-points',
    ];
    const seededPreview = ['scene-query-current', 'particle-play', 'reference-image-query', 'scene-query-lod-group-relative-height'];
    const seededNonScene = ['assets-query-asset-info', 'builder-build'];

    beforeAll(() => {
        for (const name of [...seededHidden, ...seededPreview, ...seededRetainedRuntime, ...seededNonScene]) {
            if (!toolRegistry.has(name)) {
                toolRegistry.set(name, {
                    target: {},
                    meta: {
                        toolName: name,
                        methodName: name,
                        description: `Mock ${name}`,
                        paramSchemas: [],
                    },
                });
                registeredMocks.push(name);
            }
        }
    });

    afterAll(() => {
        for (const name of registeredMocks) {
            toolRegistry.delete(name);
        }
    });

    afterEach(() => {
        jest.restoreAllMocks();
        while (tempDirs.length > 0) {
            rmSync(tempDirs.pop()!, { recursive: true, force: true });
        }
    });

    test('text-mode project hides live scene authoring tools, retains runtime utilities, and exposes only tscene-validate', () => {
        const textProject = makeProject((dir) => {
            writeFileSync(join(dir, 'settings/cocos.config.json'), JSON.stringify({ sceneFormat: 'text' }), 'utf8');
        });
        tempDirs.push(textProject);

        const middleware = new McpMiddleware(textProject);
        expect(middleware.getFormatMode()).toBe('text');

        const customNames = createTsceneMcpTools(textProject).map((t) => t.name).sort();
        expect(customNames).toEqual(['tscene-convert', 'tscene-validate']);

        const tools = new Set(middleware.getExposedToolNames());
        expect(tools.has('tscene-validate')).toBe(true);
        expect(tools.has('tscene-convert')).toBe(false);

        // Seeded live scene authoring tools MUST be hidden in text mode
        for (const authoringTool of seededHidden) {
            expect(toolRegistry.has(authoringTool)).toBe(true);
            expect(tools.has(authoringTool)).toBe(false);
        }

        // Nothing to preview without an editor
        for (const previewTool of seededPreview) expect(tools.has(previewTool)).toBe(false);
        const attached = jest.spyOn(ownedSession, 'hasAttachedSceneEditor').mockReturnValue(true);
        const withEditor = middleware.getExposedToolNames();
        for (const previewTool of seededPreview) expect(withEditor).toContain(previewTool);
        attached.mockReturnValue(false);
        expect(middleware.getExposedToolNames()).not.toContain('scene-query-current');
        jest.spyOn(Rpc, 'hasCustomProvider').mockReturnValue(true);
        expect(middleware.getExposedToolNames()).toContain('scene-query-current');

        // Seeded runtime utilities under src/api/scene/ and non-scene tools MUST stay exposed
        for (const keptTool of [...seededRetainedRuntime, ...seededNonScene]) {
            expect(toolRegistry.has(keptTool)).toBe(true);
            expect(tools.has(keptTool)).toBe(true);
        }
    });

    test('JSON project retains live scene tools and does not expose tscene-* tools', () => {
        const jsonProject = makeProject((dir) => {
            writeFileSync(
                join(dir, 'assets/Main.scene'),
                JSON.stringify([{ __type__: 'cc.SceneAsset', _name: 'Main', scene: { __id__: 1 } }, { __type__: 'cc.Scene', _name: 'Main', _children: [] }]),
                'utf8',
            );
        });
        tempDirs.push(jsonProject);

        const middleware = new McpMiddleware(jsonProject);
        expect(middleware.getFormatMode()).toBe('json');

        const tools = new Set(middleware.getExposedToolNames());
        for (const toolName of [...seededHidden, ...seededPreview, ...seededRetainedRuntime, ...seededNonScene]) {
            expect(tools.has(toolName)).toBe(true);
        }

        expect(tools.has('tscene-validate')).toBe(false);
        expect(tools.has('tscene-convert')).toBe(false);
    });

    test('defaults unconfigured project to json mode even if .tscene exists (config-first)', () => {
        const autoProject = makeProject((dir) => {
            writeFileSync(join(dir, 'assets/Auto.tscene'), 'format: tscene\n\n.:\n  name: Auto\n', 'utf8');
        });
        tempDirs.push(autoProject);

        expect(resolveMcpFormatMode(autoProject)).toBe('json');
        expect(shouldExposeDecoratorTool('scene-add-component', 'text')).toBe(false);
        expect(shouldExposeDecoratorTool('scene-add-component', 'json')).toBe(true);
        expect(shouldExposeDecoratorTool('scene-bake-lightmap', 'text')).toBe(true);
        expect(shouldExposeDecoratorTool('scene-query-current', 'text')).toBe(false);
        expect(shouldExposeDecoratorTool('scene-query-all-component', 'text')).toBe(true);
    });

    test('preview tools need an attached editor in text projects and are always available in JSON projects', () => {
        for (const tool of EDITOR_PREVIEW_TOOLS) {
            expect(shouldExposeDecoratorTool(tool, 'text')).toBe(false);
            expect(shouldExposeDecoratorTool(tool, 'text', true)).toBe(true);
            expect(shouldExposeDecoratorTool(tool, 'json')).toBe(true);
        }
    });

    test('scene file tools list a required scenePath in text projects and their previous parameters in JSON projects', () => {
        const schema = z.object({ path: z.string(), record: z.boolean().optional(), scenePath: z.string().optional() }).describe('Options');
        const text = listedParamSchema('scene-insert-lod', schema, 'text') as z.ZodObject<z.ZodRawShape>;
        expect(Object.keys(text.shape).sort()).toEqual(['path', 'scenePath']);
        expect(text.shape.scenePath.isOptional()).toBe(false);
        expect(Object.keys((listedParamSchema('scene-insert-lod', schema, 'json') as typeof text).shape)).toEqual(['path', 'record']);
        expect(listedParamSchema('scene-query-light-probe-settings', z.object({ scenePath: z.string().optional() }).optional(), 'json')).toBeUndefined();
        expect(listedParamSchema('assets-query-asset-info', schema, 'text')).toBe(schema);
        for (const tool of Object.keys(TEXT_SCENE_FILE_TOOLS)) expect(EXPECTED_RETAINED_SCENE_RUNTIME_TOOLS.has(tool)).toBe(true);
    });

    test('tools/call validates the currently listed text schema and keeps live parameters in JSON mode', async () => {
        const textProject = makeProject(dir => writeFileSync(join(dir, 'settings/cocos.config.json'), '{"sceneFormat":"text"}'));
        tempDirs.push(textProject);
        const name = 'scene-insert-lod';
        const original = toolRegistry.get(name)!;
        const execute = jest.fn(async () => ({ code: 200 }));
        const schema = z.object({
            path: z.string(), scenePath: z.string().optional(), record: z.boolean().optional(),
            saveScene: z.boolean().default(true),
        });
        toolRegistry.set(name, {
            target: { execute },
            meta: { ...original.meta, methodName: 'execute', paramSchemas: [{ index: 0, name: 'options', schema }] },
        });
        let project: string | undefined;
        const middleware = new McpMiddleware(() => project);
        const server = (middleware as unknown as { server: McpServer }).server;
        const client = new Client({ name: 'schema-projection', version: '1.0.0' });
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        const call = (options: object) => client.callTool({ name, arguments: { options } });
        try {
            await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
            project = textProject;
            const listed = (await client.listTools()).tools.find(tool => tool.name === name)!;
            expect(listed.inputSchema.properties?.options).toMatchObject({ required: ['path', 'scenePath'] });
            const path = 'Root/cc.LODGroup';
            const options = { path, scenePath: 'db://assets/Main.tscene' };
            await expect(call({ path })).rejects.toThrow('scenePath');
            await expect(call({ ...options, record: false })).rejects.toThrow('record');
            await expect(call({ ...options, saveScene: false })).rejects.toThrow('saveScene');
            expect(execute).not.toHaveBeenCalled();
            await call(options);
            expect(execute).toHaveBeenLastCalledWith(options);
            project = undefined;
            await call({ path, record: false });
            expect(execute).toHaveBeenLastCalledWith({ path, record: false, saveScene: true });
        } finally {
            toolRegistry.set(name, original);
            await client.close();
            await server.close();
        }
    });

    test('tools/call distinguishes disabled tscene tools and preserves validation status semantics', async () => {
        const project = makeProject(dir => writeFileSync(join(dir, 'settings/cocos.config.json'), '{"sceneFormat":"text"}'));
        tempDirs.push(project);
        const middleware = new McpMiddleware(project);
        const validate = middleware['customTools'].find(tool => tool.name === 'tscene-validate')!;
        const handler = jest.spyOn(validate, 'handler');
        const server = middleware['server'];
        const client = new Client({ name: 'tscene-tool-results', version: '1.0.0' });
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        const call = (name: string) => client.callTool({ name, arguments: {} });
        const convertDisabled = {
            isError: true,
            structuredContent: { result: { reason: 'Tool "tscene-convert" is not available over MCP.' } },
        };
        try {
            await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
            for (const status of ['valid', 'invalid', 'incomplete', 'error']) {
                handler.mockResolvedValueOnce({ status });
                await expect(call('tscene-validate')).resolves.toMatchObject({
                    isError: status === 'error',
                    structuredContent: { result: { status } },
                });
            }
            await expect(call('tscene-convert')).resolves.toMatchObject(convertDisabled);

            writeFileSync(join(project, 'settings/cocos.config.json'), '{"sceneFormat":"json"}');
            await expect(call('tscene-convert')).resolves.toMatchObject(convertDisabled);
            await expect(call('tscene-validate')).resolves.toMatchObject({
                isError: true,
                structuredContent: { result: { reason: 'Tool "tscene-validate" is only available in text scene format mode.' } },
            });
        } finally {
            await client.close();
            await server.close();
        }
    });

    test('tscene-validate and tscene-convert work end-to-end and switch middleware mode on whole-project text->json migration', async () => {
        const project = makeProject((dir) => {
            writeFileSync(join(dir, 'settings/cocos.config.json'), JSON.stringify({ sceneFormat: 'text' }, null, 2), 'utf8');
            writeFileSync(
                join(dir, 'assets/Main.tscene'),
                'format: tscene\n\n.:\n  name: Main\n\nMain Camera:\n  Camera:\n    projection: PERSPECTIVE\n',
                'utf8',
            );
            writeFileSync(
                join(dir, 'assets/Main.tscene.meta'),
                JSON.stringify({ ver: '1.1.50', importer: 'scene', uuid: '8f9f621e-600f-4ec4-b854-dfdbaa77e54b', userData: {} }),
                'utf8',
            );
        });
        tempDirs.push(project);

        const refreshSpy = jest.spyOn(assetManager, 'refreshAsset').mockResolvedValue(undefined as never);
        const middleware = new McpMiddleware(project);
        const tools = new Map(createTsceneMcpTools(project).map((t) => [t.name, t]));

        expect(middleware.getFormatMode()).toBe('text');
        expect(new Set(middleware.getExposedToolNames()).has('scene-open')).toBe(false);

        const validated = await tools.get('tscene-validate')!.handler({});
        expect(validated.status).toBe('valid');

        // Single-file preview without `to` infers json, returns converted text, and does NOT refresh AssetDB
        const preview = await tools.get('tscene-convert')!.handler({ target: 'assets/Main.tscene' });
        expect(preview.status).toBe('ok');
        expect(typeof preview.text).toBe('string');
        expect(JSON.parse(preview.text as string)[0].__type__).toBe('cc.SceneAsset');
        expect(refreshSpy).not.toHaveBeenCalled();

        // Omitted target without inPlace fails clearly instead of mutating
        const noTargetNoInPlace = await tools.get('tscene-convert')!.handler({ to: 'json' });
        expect(noTargetNoInPlace.status).toBe('error');
        expect(refreshSpy).not.toHaveBeenCalled();

        // Whole-project in-place switch back to JSON updates files, config, and same middleware instance's mode
        const migrated = await tools.get('tscene-convert')!.handler({ to: 'json', inPlace: true });
        expect(migrated.status).toBe('ok');
        expect(existsSync(join(project, 'assets/Main.scene'))).toBe(true);
        expect(existsSync(join(project, 'assets/Main.tscene'))).toBe(false);
        expect(refreshSpy).toHaveBeenCalledTimes(1);

        expect(middleware.getFormatMode()).toBe('json');
        const exposedAfter = new Set(middleware.getExposedToolNames());
        expect(exposedAfter.has('scene-open')).toBe(true);
        expect(exposedAfter.has('scene-add-component')).toBe(true);
        expect(exposedAfter.has('tscene-validate')).toBe(false);
        expect(exposedAfter.has('tscene-convert')).toBe(false);
    });

    test('src/api/scene/ tools partition cleanly into LIVE_SCENE_AUTHORING_TOOLS and retained runtime utilities', () => {
        const sceneApiDir = resolve(__dirname, '../src/api/scene');
        const discovered = new Set<string>();
        for (const entry of readdirSync(sceneApiDir)) {
            if (!entry.endsWith('.ts')) continue;
            const source = readFileSync(join(sceneApiDir, entry), 'utf8');
            for (const line of source.split(/\r?\n/)) {
                if (/^\s*\/\//.test(line)) continue;
                const match = /@tool\(['"]([^'"]+)['"]\)/.exec(line);
                if (match) discovered.add(match[1]);
            }
        }

        expect(new Set(LIVE_SCENE_AUTHORING_TOOLS)).toEqual(EXPECTED_HIDDEN_SCENE_AUTHORING_TOOLS);
        const overlap = [...EXPECTED_HIDDEN_SCENE_AUTHORING_TOOLS].filter((name) =>
            EXPECTED_RETAINED_SCENE_RUNTIME_TOOLS.has(name),
        );
        expect(overlap).toEqual([]);

        const expectedAll = new Set([
            ...EXPECTED_HIDDEN_SCENE_AUTHORING_TOOLS,
            ...EXPECTED_RETAINED_SCENE_RUNTIME_TOOLS,
        ]);
        expect(discovered).toEqual(expectedAll);
    });

    test('McpMiddleware accepts a dynamic projectPath getter and switches exposed/callable tscene-validate tools lazily', async () => {
        const textProject = makeProject((dir) => {
            writeFileSync(join(dir, 'settings/cocos.config.json'), JSON.stringify({ sceneFormat: 'text' }, null, 2), 'utf8');
            writeFileSync(
                join(dir, 'assets/Main.tscene'),
                'format: tscene\n\n.:\n  name: Main\n\nMain Camera:\n  Camera:\n    projection: PERSPECTIVE\n',
                'utf8',
            );
            writeFileSync(
                join(dir, 'assets/Main.tscene.meta'),
                JSON.stringify({ ver: '1.1.50', importer: 'scene', uuid: '8f9f621e-600f-4ec4-b854-dfdbaa77e54b', userData: {} }),
                'utf8',
            );
        });
        const jsonProject = makeProject((dir) => {
            writeFileSync(join(dir, 'settings/cocos.config.json'), JSON.stringify({ sceneFormat: 'json' }, null, 2), 'utf8');
        });
        tempDirs.push(textProject, jsonProject);

        let currentPath: string | undefined = undefined;
        const middleware = new McpMiddleware(() => currentPath);
        const server = (middleware as unknown as { server: McpServer }).server;
        const client = new Client({ name: 'dynamic-mcp-mode-test', version: '1.0.0' });
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

        try {
            // 1) Initially unset: defaults to json mode, tscene-validate hidden and rejected on direct call
            expect(middleware.getFormatMode()).toBe('json');
            expect(middleware.getExposedToolNames()).not.toContain('tscene-validate');
            expect(middleware.getExposedToolNames()).toContain('scene-open');
            const unsetCall = await client.callTool({ name: 'tscene-validate', arguments: {} });
            expect(unsetCall.isError).toBe(true);

            // 2) Switch to text project: exposes tscene-validate, hides live authoring tools, and validates live project
            currentPath = textProject;
            expect(middleware.getFormatMode()).toBe('text');
            const listedInText = new Set((await client.listTools()).tools.map((t) => t.name));
            expect(listedInText.has('tscene-validate')).toBe(true);
            for (const authoringTool of seededHidden) {
                expect(listedInText.has(authoringTool)).toBe(false);
            }
            const validCall = await client.callTool({ name: 'tscene-validate', arguments: {} });
            expect(validCall.isError).toBe(false);
            expect((validCall.structuredContent as any)?.result?.status).toBe('valid');

            // 3) Switch to json project: hides tscene-validate, restores live authoring tools, and rejects direct call
            currentPath = jsonProject;
            expect(middleware.getFormatMode()).toBe('json');
            const listedInJson = new Set((await client.listTools()).tools.map((t) => t.name));
            expect(listedInJson.has('tscene-validate')).toBe(false);
            for (const authoringTool of seededHidden) {
                expect(listedInJson.has(authoringTool)).toBe(true);
            }
            const jsonCall = await client.callTool({ name: 'tscene-validate', arguments: {} });
            expect(jsonCall.isError).toBe(true);
        } finally {
            await client.close();
            await server.close();
        }
    });
});

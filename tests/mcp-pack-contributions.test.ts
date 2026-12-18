import { z } from 'zod';

const mockTools = new Map<string, { schema: Record<string, z.ZodTypeAny>; callback: (args: any, extra: any) => Promise<any> }>();
const mockResources: string[] = [];
const mockBuild = jest.fn(async (..._args: unknown[]) => ({ code: 200, data: null }));

jest.mock('@modelcontextprotocol/sdk/server/mcp.js', () => ({
    McpServer: jest.fn().mockImplementation(() => ({
        tool: jest.fn((name: string, _description: string, schema: Record<string, z.ZodTypeAny>, callback: any) => {
            mockTools.set(name, { schema, callback });
        }),
        resource: jest.fn((name: string) => { mockResources.push(name); }),
        connect: jest.fn(),
        server: { setRequestHandler: jest.fn() },
    })),
    ResourceTemplate: jest.fn(),
}));

jest.mock('../src/api/decorator/decorator', () => {
    const { z: zod } = jest.requireActual('zod');
    return {
        toolRegistry: new Map([
            ['builder-build', {
                target: { build: (...args: unknown[]) => mockBuild(...args) },
                meta: {
                    toolName: 'builder-build',
                    description: 'Build',
                    methodName: 'build',
                    paramSchemas: [
                        { index: 0, name: 'platform', schema: zod.string().describe('Platform') },
                        { index: 1, name: 'options', schema: zod.object({ debug: zod.boolean() }).strict() },
                    ],
                },
            }],
        ]),
    };
});

jest.mock('../src/mcp/resources', () => ({
    ResourceManager: jest.fn().mockImplementation(() => ({
        loadAllResources: jest.fn(() => [{ name: 'docs-index', uri: 'cocos://docs/index', title: 'Docs', mimeType: 'text/markdown' }]),
    })),
}));

jest.mock('../src/core/assets', () => ({ assetManager: { queryAssetInfos: jest.fn(() => []) } }));

import { McpMiddleware } from '../src/mcp/mcp.middleware';

describe('McpMiddleware pack contributions', () => {
    beforeAll(() => {
        jest.spyOn(console, 'debug').mockImplementation(() => undefined);
        new McpMiddleware();
    });

    afterAll(() => { jest.restoreAllMocks(); });

    it('registers resources contributed by packs after the built-in documents', () => {
        expect(mockResources).toEqual(['docs-index', 'project-assets-by-type']);
    });

    it('lets the builder pack relax the registered options schema of builder-build', () => {
        const { schema } = mockTools.get('builder-build')!;
        // 原本是只接受 debug 的严格对象；构建包把它换成放行任意字段，执行前再校验
        expect(schema.options.safeParse({ anything: 1 }).success).toBe(true);
        expect(schema.options.safeParse(undefined).success).toBe(true);
        expect(schema.platform.description).toContain('web-desktop');
    });

    it('lets the builder pack complete the options before the tool runs', async () => {
        const { callback } = mockTools.get('builder-build')!;
        await callback({ platform: 'web-desktop', options: { sourceMaps: 'true' } }, { requestId: 1, signal: new AbortController().signal, sendNotification: jest.fn(), sendRequest: jest.fn() });
        expect(mockBuild).toHaveBeenCalledTimes(1);
        const [platform, options] = mockBuild.mock.calls[0] as [string, Record<string, unknown>];
        expect(platform).toBe('web-desktop');
        expect(options.platform).toBe('web-desktop');
        expect(options.sourceMaps).toBe(true);
    });
});

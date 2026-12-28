import { setupMCPTestEnvironment, teardownMCPTestEnvironment, MCPTestContext, E2E_TIMEOUTS } from '../../helpers/test-utils';

describe('MCP Builder API web-mobile', () => {
    let context: MCPTestContext;

    beforeAll(async () => {
        // Builds need a fresh engine process, independent of scene editing tests.
        context = await setupMCPTestEnvironment(undefined, 'mcp-e2e-builder-mobile');
    });

    afterAll(async () => {
        // 注意：不关闭共享的 MCP 服务器，由全局 teardown 统一清理
        await teardownMCPTestEnvironment(context);
    });

    describe('builder-build', () => {
        test('should build web-mobile project', async () => {
            const result = await context.mcpClient.callTool('builder-build', {
                platform: 'web-mobile',
                options: {
                    outputName: 'web-mobile',
                    debug: true,
                    buildPath: 'project://build',
                    useCacheConfig: {
                        autoAtlas: false,
                        textureCompress: false,
                        serializeData: false,
                    }
                },
            });

            expect(result.reason).toBe(undefined);
            expect(result.code).toBe(200);
            expect(result.data).toBeDefined();
            if (result.data) {
                expect(result.data.code).toBe(0);
                expect(result.data.dest).toBe('project://build/web-mobile');
            }
        }, E2E_TIMEOUTS.BUILD_OPERATION);
    });

    describe('builder-query-default-build-config', () => {
        test('should query web-mobile default config', async () => {
            const result = await context.mcpClient.callTool('builder-query-default-build-config', {
                platform: 'web-mobile',
            });
            expect(result.reason).toBe(undefined);
            expect(result.code).toBe(200);
            expect(result.data).toBeDefined();

            if (result.data) {
                expect(result.data.platform).toBe('web-mobile');

                // web-mobile 应该有相同的基本配置
                expect(result.data).toHaveProperty('debug');
                expect(result.data).toHaveProperty('md5Cache');
            }
        });
    });
});

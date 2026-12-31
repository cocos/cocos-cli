import type { IMiddlewareContribution } from '../server/interfaces';
import { Request, Response } from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { toolRegistry } from '../api/decorator/decorator';
import { z } from 'zod';
import * as pkgJson from '../../package.json';
import { join } from 'path';
import { ResourceManager } from './resources';
import { HTTP_STATUS } from '../api/base/schema-base';
import type { McpContribution } from './contribution';
import { loadPackContributions, requirePackModule } from '../core/packs';
import type { HttpStatusCode } from '../api/base/schema-base';
import stripAnsi from 'strip-ansi';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import {
    completeMcpToolCallContext,
    runWithMcpToolCallContext,
} from './tool-call-context';
import type { McpRequestHeaders } from './tool-call-context';
import { type ProjectFormatMode } from '../core/tscene/format-registry';
import {
    describeTool, EDITOR_PREVIEW_TOOLS, listedParamSchema, resolveMcpFormatMode, shouldExposeDecoratorTool, shouldExposeTsceneCustomTool,
} from './project-mode';
import {
    createTsceneMcpTools,
    type CustomMcpToolDefinition,
    TEXT_MODE_INSTRUCTIONS,
} from './tscene-tools';

export function isToolErrorCode(code: unknown): boolean {
    return typeof code === 'number' && code >= 500 && code < 600;
}

/** An editor drives the scene itself, so its view is there for the preview tools to act on. */
function hasHostEditor(): boolean {
    try {
        return requirePackModule<typeof import('../core/scene/session/owned-session')>('scene', 'core/scene/session/owned-session').hasAttachedSceneEditor()
            || requirePackModule<typeof import('../core/scene/main-process/rpc')>('scene', 'core/scene/main-process/rpc').Rpc.hasCustomProvider();
    } catch {
        return false;
    }
}

interface McpToolHandlerExtra {
    requestInfo?: {
        headers?: McpRequestHeaders;
    };
}

function withMcpToolCallContext<T>(
    callback: (args: any) => Promise<T>,
): (args: any, extra: McpToolHandlerExtra) => Promise<T> {
    return async (args, extra) => runWithMcpToolCallContext(extra.requestInfo?.headers, async () => {
        try {
            return await callback(args);
        } finally {
            try {
                await completeMcpToolCallContext();
            } catch {
                // Do not log finalization error details or request metadata, which may contain
                // sensitive information. A finalization failure must not replace the tool result.
                console.error('[MCP] Tool-call finalization failed.');
            }
        }
    });
}

export class McpMiddleware {
    private server: McpServer;
    private resourceManager: ResourceManager;
    /** 各包提供的资源和工具钩子 */
    private contributions: McpContribution[];
    private readonly projectPathProvider: () => string | undefined;
    private readonly customTools: CustomMcpToolDefinition[];

    constructor(projectPath?: string | (() => string | undefined)) {
        this.projectPathProvider = typeof projectPath === 'function' ? projectPath : () => projectPath;
        const initialFormatMode = resolveMcpFormatMode(this.getProjectPath());
        this.customTools = createTsceneMcpTools(() => this.getProjectPath());
        this.contributions = loadPackContributions<new () => McpContribution>('mcp').map(({ contribution: Contribution }) => new Contribution());
        // 创建 MCP server
        this.server = new McpServer({
            name: 'cocos-cli',
            version: pkgJson.version || '0.0.0',
        }, {
            capabilities: {
                resources: {
                    subscribe: true,
                    listChanged: true,
                    templates: true
                },
                tools: {
                    listChanged: true,
                },
                // 日志能力（调试用）
                logging: {},
            },
            ...(initialFormatMode === 'text' ? { instructions: TEXT_MODE_INSTRUCTIONS } : {}),
        });

        // 初始化资源管理器
        const docsPath = join(__dirname, '../../docs');
        this.resourceManager = new ResourceManager(docsPath);

        // 注册资源和工具
        this.registerDecoratorTools();
        this.registerResourcesList();
        for (const contribution of this.contributions) contribution.registerResources?.(this.server);
    }

    private getProjectPath(): string | undefined {
        const current = this.projectPathProvider();
        return typeof current === 'string' && current.trim().length > 0 ? current : undefined;
    }

    public getFormatMode(): ProjectFormatMode {
        return resolveMcpFormatMode(this.getProjectPath());
    }

    private exposes(toolName: string, mode: ProjectFormatMode): boolean {
        return shouldExposeDecoratorTool(toolName, mode, mode === 'text' && EDITOR_PREVIEW_TOOLS.has(toolName) && hasHostEditor());
    }

    public getExposedToolNames(): string[] {
        const mode = this.getFormatMode();
        const decoratorNames = Array.from(toolRegistry.keys()).filter((toolName) =>
            this.exposes(toolName, mode),
        );
        const customNames = this.customTools
            .filter((tool) => shouldExposeTsceneCustomTool(tool.name, mode))
            .map((tool) => tool.name);
        return [...decoratorNames, ...customNames];
    }

    private registerResourcesList() {
        // 使用资源管理器加载所有资源
        const resources = this.resourceManager.loadAllResources();

        // 批量注册资源
        resources.forEach((resource) => {
            this.server.resource(resource.name, resource.uri, {
                title: resource.title,
                mimeType: resource.mimeType
            }, async (_uri: URL, extra) => {
                // 根据客户端地区选择语言
                const preferredLanguage = this.resourceManager.detectClientLanguage(extra);

                // 动态读取文件内容
                const textContent = this.resourceManager.readFileContent(resource, preferredLanguage);

                return {
                    contents: [{
                        uri: resource.uri,
                        text: textContent,
                        mimeType: resource.mimeType
                    }]
                };
            });
        });
    }

    /**
     * 注册 mcp tools
     */
    private registerDecoratorTools() {
        Array.from(toolRegistry.entries()).forEach(([toolName, { target, meta }]) => {
            try {
                // --- 步骤 A: 构建 Zod Shape ---
                const inputSchemaFields: Record<string, z.ZodTypeAny> = {};
                const textParams = new Map<number, z.ZodTypeAny>();
                meta.paramSchemas
                    .sort((a, b) => a.index - b.index)
                    .forEach(param => {
                        if (param.name) {
                            for (const contribution of this.contributions) contribution.onRegisterParam?.(toolName, param, inputSchemaFields);
                            if (!inputSchemaFields[param.name]) {
                                const text = listedParamSchema(toolName, param.schema, 'text');
                                if (text && text !== param.schema) {
                                    // One server can switch projects. Resolve the SDK validator at invocation time.
                                    textParams.set(param.index, text);
                                    inputSchemaFields[param.name] = z.lazy(() => this.getFormatMode() === 'text' ? text : param.schema);
                                } else {
                                    inputSchemaFields[param.name] = param.schema;
                                }
                            }
                        }
                    });
                
                // --- 步骤 B: 注册工具 ---
                // 使用 this.server.tool 注册，传入 Zod Shape 以便 SDK 进行验证
                this.server.tool(
                    toolName,
                    meta.description || `Tool: ${toolName}`,
                    inputSchemaFields,
                    withMcpToolCallContext(async (args) => {
                        const mode = this.getFormatMode();
                        if (!this.exposes(toolName, mode)) {
                            const errorResult: { code: HttpStatusCode; reason: string } = {
                                code: HTTP_STATUS.BAD_REQUEST,
                                reason: `Tool "${toolName}" is not available in ${mode} scene format mode.`,
                            };
                            return {
                                content: [{ type: 'text' as const, text: JSON.stringify({ result: errorResult }, null, 2) }],
                                structuredContent: { result: errorResult },
                                isError: true,
                            };
                        }
                        // args 已经是验证过的参数对象 (对于 builder-build.options 是 any)
                        try {
                            for (const contribution of this.contributions) contribution.onBeforeExecute?.(toolName, args);
                            // 这里的 prepareMethodArguments 主要是为了按顺序排列参数给 apply 使用
                            // 注意：args 是对象，prepareMethodArguments 需要处理对象
                            const methodArgs = this.prepareMethodArguments(meta, args, toolName, mode === 'text' ? textParams : undefined);
                            const result = await this.callToolMethod(target, meta, methodArgs);

                            const schema = mode === 'text' ? meta.textReturnSchema ?? meta.returnSchema : meta.returnSchema;
                            const formattedResult = this.formatToolResult(schema, result);

                            let structuredContent: any;
                            if (schema) {
                                try {
                                    const validatedResult = schema.parse(result);
                                    structuredContent = { result: validatedResult };
                                } catch {
                                    structuredContent = { result: result };
                                }
                            } else {
                                structuredContent = { result: result };
                            }
                             console.debug(`call ${toolName} with args:${methodArgs.toString()} result: ${formattedResult}`);
                             return {
                                content: [{ type: 'text' as const, text: formattedResult }],
                                structuredContent: structuredContent,
                                isError: isToolErrorCode(result?.code)
                             };

                        } catch (error) {
                             const errorMessage = error instanceof Error ? error.message : String(error);
                             const errorStack = error instanceof Error ? error.stack : undefined;

                             let detailedReason = `Tool execution failed (${toolName}): ${errorMessage}`;
                             if (errorStack && process.env.NODE_ENV === 'development') {
                                 detailedReason += `\n\nStack trace:\n${errorStack}`;
                             }
                             detailedReason += `\n\nParameters passed:\n${JSON.stringify(args, null, 2)}`;

                             console.error(`[MCP] ${detailedReason}`);

                             const errorResult: { code: HttpStatusCode; data?: any; reason?: string } = {
                                 code: HTTP_STATUS.INTERNAL_SERVER_ERROR,
                                 data: undefined,
                                 reason: detailedReason,
                             };

                             const formattedResult = JSON.stringify({ result: errorResult }, null, 2);
                             return {
                                 content: [{ type: 'text' as const, text: formattedResult }],
                                 structuredContent: { result: errorResult },
                                 isError: true
                             };
                        }
                    })
                );
            } catch (error) {
                console.error(`Failed to register tool ${toolName}:`, error);
            }
        });

        for (const customTool of this.customTools) {
            this.server.tool(
                customTool.name,
                customTool.description,
                customTool.inputSchema,
                withMcpToolCallContext(async (args) => {
                    const currentProjectPath = this.getProjectPath();
                    const modeBefore = this.getFormatMode();
                    if (!currentProjectPath || !shouldExposeTsceneCustomTool(customTool.name, modeBefore)) {
                        const errorResult: { code: HttpStatusCode; reason: string } = {
                            code: HTTP_STATUS.BAD_REQUEST,
                            reason: !currentProjectPath
                                ? `Tool "${customTool.name}" requires an active Cocos project.`
                                : shouldExposeTsceneCustomTool(customTool.name, 'text')
                                    ? `Tool "${customTool.name}" is only available in text scene format mode.`
                                    : `Tool "${customTool.name}" is not available over MCP.`,
                        };
                        return {
                            content: [{ type: 'text' as const, text: JSON.stringify({ result: errorResult }, null, 2) }],
                            structuredContent: { result: errorResult },
                            isError: true,
                        };
                    }
                    try {
                        const result = await customTool.handler(args ?? {});
                        if (this.getFormatMode() !== modeBefore && typeof (this.server as any).sendToolListChanged === 'function') {
                            try { (this.server as any).sendToolListChanged(); } catch { /* ignore */ }
                        }
                        const formattedResult = JSON.stringify({ result }, null, 2);
                        const isError = result?.status === 'error' || result?.ok === false;
                        return {
                            content: [{ type: 'text' as const, text: formattedResult }],
                            structuredContent: { result },
                            isError,
                        };
                    } catch (error) {
                        const errorMessage = error instanceof Error ? error.message : String(error);
                        const errorResult: { code: HttpStatusCode; reason: string } = {
                            code: HTTP_STATUS.INTERNAL_SERVER_ERROR,
                            reason: `Tool execution failed (${customTool.name}): ${errorMessage}`,
                        };
                        return {
                            content: [{ type: 'text' as const, text: JSON.stringify({ result: errorResult }, null, 2) }],
                            structuredContent: { result: errorResult },
                            isError: true,
                        };
                    }
                }),
            );
        }

        // --- 步骤 C: 覆盖 tools/list 处理程序 ---
        // 为了支持 Gemini (不支持 $ref)，我们需要手动生成并返回 Gemini 兼容的 JSON Schema
        this.server.server.setRequestHandler(ListToolsRequestSchema, async () => {
            const mode = this.getFormatMode();
            const decoratorTools = Array.from(toolRegistry.entries())
                .filter(([toolName]) => this.exposes(toolName, mode))
                .map(([toolName, { meta }]) => {
                const inputSchemaFields: Record<string, z.ZodTypeAny> = {};
                meta.paramSchemas
                    .sort((a, b) => a.index - b.index)
                    .forEach(param => {
                        const schema = param.name ? listedParamSchema(toolName, param.schema, mode) : undefined;
                        if (param.name && schema) {
                            inputSchemaFields[param.name] = schema;
                        }
                    });
                
                const fullInputZodSchema = z.object(inputSchemaFields);
                const geminiInputSchema = this.zodToJSONSchema7(fullInputZodSchema);

                // 构建输出 schema
                const schema = mode === 'text' ? meta.textReturnSchema ?? meta.returnSchema : meta.returnSchema;
                const outputSchemaFields = { result: schema ?? z.any() };
                const fullOutputZodSchema = z.object(outputSchemaFields);
                const geminiOutputSchema = this.zodToJSONSchema7(fullOutputZodSchema);

                return {
                    name: toolName,
                    title: meta.title || toolName,
                    description: describeTool(toolName, meta.description || `Tool: ${toolName}`, mode),
                    inputSchema: geminiInputSchema,
                    outputSchema: geminiOutputSchema
                };
            });

            const customToolSchemas = this.customTools
                .filter((customTool) => shouldExposeTsceneCustomTool(customTool.name, mode))
                .map((customTool) => ({
                    name: customTool.name,
                    title: customTool.title,
                    description: customTool.description,
                    inputSchema: this.zodToJSONSchema7(z.object(customTool.inputSchema)),
                    outputSchema: this.zodToJSONSchema7(z.object({ result: customTool.outputSchema })),
                }));

            return { tools: [...decoratorTools, ...customToolSchemas] };
        });
    }

    /**
     * 准备方法参数
     */
    private prepareMethodArguments(meta: any, args: any, toolName: string, textParams?: ReadonlyMap<number, z.ZodTypeAny>): any[] {
        if (!meta.paramSchemas || meta.paramSchemas.length === 0) {
            return [];
        }

        const methodArgs: any[] = [];
        const sortedParams = meta.paramSchemas.sort((a: any, b: any) => a.index - b.index);

        for (const param of sortedParams) {
            const paramName = param.name || `param${param.index}`;
            const value = args[paramName];

            // Do not reapply live defaults or fall back to raw input for a projected parameter.
            const projected = textParams?.get(param.index);
            if (projected) {
                methodArgs[param.index] = projected.parse(value);
                continue;
            }

            try {
                // 使用 Zod schema 验证和转换参数
                const validatedValue = param.schema.parse(value);
                methodArgs[param.index] = validatedValue;
            } catch (error) {
                // 尝试处理 Gemini 传回的 string 类型数字 (针对 numeric enum)
                if (typeof value === 'string' && !isNaN(Number(value))) {
                    try {
                        const numValue = Number(value);
                        const validatedValue = param.schema.parse(numValue);
                        methodArgs[param.index] = validatedValue;
                        continue;
                    } catch (innerError) {
                        // 忽略内部错误，继续抛出原始错误
                    }
                }
                
                console.error(`Parameter validation failed for ${paramName}:`, error);
                
                for (const contribution of this.contributions) contribution.onValidationFailed?.(toolName, paramName, error);

                // 使用原始值
                methodArgs[param.index] = value;
            }
        }

        return methodArgs;
    }

    /**
     * 调用工具方法
     */
    private async callToolMethod(target: any, meta: any, args: any[]): Promise<any> {
        // 获取或创建实例
        const instance = await this.getToolInstance(target);

        // 获取方法
        const method = instance[meta.methodName];
        if (typeof method !== 'function') {
            throw new Error(`Method ${String(meta.methodName)} not found on instance`);
        }

        // 调用方法
        return await method.apply(instance, args);
    }

    /**
     * 获取工具实例
     */
    private async getToolInstance(target: any): Promise<any> {
        // 如果 target 已经是实例，直接返回
        if (typeof target === 'object' && target !== null) {
            return target;
        }

        throw new Error('Unable to create tool instance');
    }

    /**
     * 格式化工具结果
     */
    private formatToolResult(schema: z.ZodTypeAny | undefined, result: any): string {
        // 构建符合 schema 的结果结构，用 result 字段包装
        if (schema) {
            // 验证结果是否符合预期的 schema
            try {
                if (result.reason) {
                    result.reason = stripAnsi(result.reason);
                }
                const validatedResult = schema.parse(result);
                return JSON.stringify({ result: validatedResult }, null, 2);
            } catch (error) {
                throw new Error(`Tool result validation failed: ${error instanceof Error ? error.message : String(error)}`);
            }
        }

        return JSON.stringify({ result: result }, null, 2);
    }

    private async handleMcpRequest(req: Request, res: Response): Promise<void> {
        try {
            // 为每个请求创建新的传输层以防止请求 ID 冲突
            const transport = new StreamableHTTPServerTransport({
                sessionIdGenerator: undefined,
                enableJsonResponse: true
            });

            res.on('close', () => {
                transport.close();
            });

            await this.server.connect(transport);
            await transport.handleRequest(req, res, req.body);
        } catch (error) {
            console.error('MCP request handling error:', error);
            res.status(500).json({ error: 'Internal server error' });
        }
    }

    private async handleSseRequest(req: Request, res: Response): Promise<void> {
        // SSE is not supported. Return 405 Method Not Allowed to indicate that POST should be used instead.
        res.status(405).set('Allow', 'POST').send('Method Not Allowed');
    }

    public getMiddlewareContribution(): IMiddlewareContribution {
        return {
            get: [
                {
                    url: '/mcp',
                    handler: this.handleSseRequest.bind(this)
                }
            ],
            post: [
                {
                    url: '/mcp',
                    handler: this.handleMcpRequest.bind(this)
                }
            ]
        };
    }
    /**
     * 将 Zod Schema 转换为兼容性高的 jsonSchema7 格式
     */
    private zodToJSONSchema7(zodObj: z.ZodTypeAny): any {
        return zodToJsonSchema(zodObj, {
            target: 'jsonSchema7',
            $refStrategy: 'none',
        }) as any;
    }
}

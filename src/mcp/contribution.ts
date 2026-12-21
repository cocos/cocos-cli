import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

/**
 * 一个包给 MCP 服务提供的内容。
 * 包在 core/packs/packs.json 的 mcp 里列出模块，模块默认导出实现这个接口的类，
 * MCP 服务创建时每个类实例化一次。工具本身仍由 @tool 装饰器登记。
 */
export interface McpContribution {
    /** 登记这个包提供的资源 */
    registerResources?(server: McpServer): void;
    /** 登记工具的某个参数之前调用，可以改写它的校验规则 */
    onRegisterParam?(toolName: string, param: any, inputSchemaFields: Record<string, any>): void;
    /** 执行工具之前调用，可以改写参数 */
    onBeforeExecute?(toolName: string, args: any): void;
    /** 某个参数校验失败时调用；抛出错误可以中止这次调用 */
    onValidationFailed?(toolName: string, paramName: string, error: any): void;
}

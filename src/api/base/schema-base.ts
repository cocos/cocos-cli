import z from 'zod';
import { isSaveConflictError, SAVE_CONFLICT } from '../../core/tscene/errors';

// ===== HTTP Status Code Constants Definition ===== // HTTP 状态码常量定义

// Success Status Codes (2xx) // 成功状态码 (2xx)
export const HTTP_STATUS = {
    // 2xx Success
    OK: 200,                    // Request Successful // 请求成功
    CREATED: 201,               // Resource Created Successfully // 资源创建成功
    ACCEPTED: 202,              // Request Accepted, Processing Not Completed // 请求已接受，但处理未完成
    NO_CONTENT: 204,            // Request Successful, No Content Returned // 请求成功，但无内容返回

    // 3xx Redirection
    NOT_MODIFIED: 304,          // Resource Not Modified // 资源未修改

    // 4xx Client Error
    BAD_REQUEST: 400,           // Invalid Request Parameters // 请求参数错误
    UNAUTHORIZED: 401,          // Unauthorized // 未授权
    FORBIDDEN: 403,             // Forbidden // 禁止访问
    NOT_FOUND: 404,             // Resource Not Found // 资源不存在
    METHOD_NOT_ALLOWED: 405,    // Method Not Allowed // 方法不允许
    CONFLICT: 409,              // Resource Conflict // 资源冲突
    UNPROCESSABLE_ENTITY: 422,  // Request Format Correct, Semantic Error // 请求格式正确，但语义错误
    TOO_MANY_REQUESTS: 429,     // Too Many Requests // 请求过于频繁

    // 5xx Server Error
    INTERNAL_SERVER_ERROR: 500, // Internal Server Error // 服务器内部错误
    NOT_IMPLEMENTED: 501,       // Not Implemented // 功能未实现
    BAD_GATEWAY: 502,           // Bad Gateway // 网关错误
    SERVICE_UNAVAILABLE: 503,   // Service Unavailable // 服务不可用
    GATEWAY_TIMEOUT: 504,       // Gateway Timeout // 网关超时
} as const;

export const COMMON_STATUS = {
    SUCCESS: HTTP_STATUS.OK,
    BAD_REQUEST: HTTP_STATUS.BAD_REQUEST,
    NOT_FOUND: HTTP_STATUS.NOT_FOUND,
    FAIL: HTTP_STATUS.INTERNAL_SERVER_ERROR,
} as const;

// Export Status Code Types // 导出状态码的类型
export type HttpStatusCode = typeof HTTP_STATUS[keyof typeof HTTP_STATUS];
export type CommonStatus = typeof COMMON_STATUS[keyof typeof COMMON_STATUS];

// Create Zod Enum Type to Restrict code Field Values // 创建 Zod 枚举类型来限制 code 字段的值
export const HttpStatusCodeSchema = z.union([
    z.literal(HTTP_STATUS.OK),
    // z.literal(HTTP_STATUS.CREATED),
    // z.literal(HTTP_STATUS.ACCEPTED),
    // z.literal(HTTP_STATUS.NO_CONTENT),
    // z.literal(HTTP_STATUS.NOT_MODIFIED),
    z.literal(HTTP_STATUS.BAD_REQUEST),
    // z.literal(HTTP_STATUS.UNAUTHORIZED),
    // z.literal(HTTP_STATUS.FORBIDDEN),
    z.literal(HTTP_STATUS.NOT_FOUND),
    // z.literal(HTTP_STATUS.METHOD_NOT_ALLOWED),
    // z.literal(HTTP_STATUS.CONFLICT),
    // z.literal(HTTP_STATUS.UNPROCESSABLE_ENTITY),
    // z.literal(HTTP_STATUS.TOO_MANY_REQUESTS),
    z.literal(HTTP_STATUS.INTERNAL_SERVER_ERROR),
    // z.literal(HTTP_STATUS.NOT_IMPLEMENTED),
    // z.literal(HTTP_STATUS.BAD_GATEWAY),
    // z.literal(HTTP_STATUS.SERVICE_UNAVAILABLE),
    // z.literal(HTTP_STATUS.GATEWAY_TIMEOUT),
]);

export function getCommonErrorStatus(error: unknown): CommonStatus {
    const code = typeof error === 'object' && error !== null && 'code' in error
        ? String((error as { code?: unknown }).code)
        : '';
    const message = error instanceof Error ? error.message : String(error);

    if (/resolve_error|_module_not_found|module not found/i.test(message)) {
        return COMMON_STATUS.BAD_REQUEST;
    }

    if (code === 'INVALID_ASSET_REFERENCE' || /invalid asset reference/i.test(message)) {
        return COMMON_STATUS.BAD_REQUEST;
    }

    if (
        code === 'ENOENT'
        || code === String(HTTP_STATUS.NOT_FOUND)
        || /ENOENT|no such file or directory|not found|not exist|cannot find|can not find|can not be found|dependent asset is missing|无法找到资源/i.test(message)
        || /(?:asset fetch failed\s*\(|status(?: code)?[: ]+|HTTP\s*)404\b/i.test(message)
    ) {
        return COMMON_STATUS.NOT_FOUND;
    }

    if (/parameter error|filename cannot be empty|invalid url|invalid .*content|unsafe file path|extension mismatch|cannot resolve|already exists|multiple \(\d+\) occurrences found|no replacement was performed|did not appear verbatim|file is not changed/i.test(message)) {
        return COMMON_STATUS.BAD_REQUEST;
    }

    return COMMON_STATUS.FAIL;
}

export function getCommonErrorCode(error: unknown): string | undefined {
    if (isSaveConflictError(error)) {
        return SAVE_CONFLICT;
    }
    if (typeof error === 'object' && error !== null && 'code' in error) {
        const code = (error as { code?: unknown }).code;
        if (typeof code === 'string' && code.length > 0) {
            return code;
        }
    }
    return undefined;
}

// ===== CommonResult Definition ===== // CommonResult 定义

export function createCommonResult<T extends z.ZodTypeAny>(dataSchema: T) {
    return z.object({
        code: HttpStatusCodeSchema.describe('200 indicates success, other values indicate failure'), // 200 表示成功，其他值表示失败
        data: z.union([dataSchema, z.undefined()]).describe('When successful, the data field returns the result'), // 当成功的时候，data 字段返回的是结果
        reason: z.union([z.string(), z.undefined()]).describe('When failed, the reason field provides error information'), // 当失败的时候 reason 的字段提示错误信息
        errorCode: z.string().optional().describe('Optional structured error code (e.g. SAVE_CONFLICT)'),
    });
}

// Type Inference Helper // 类型推导辅助
export type CommonResultType<T> = {
    code: CommonStatus;
    data?: T;
    reason?: string; // When failed, the reason field provides error information // 当失败的时候，需要带上 reason 的字段提示错误信息
    errorCode?: string;
};

/**
 * Project Path // 项目路径
 */
export const SchemaProjectPath = z.string().min(1).describe('Absolute path to the Cocos Creator project, must point to the project root directory containing the project.json file'); // Cocos Creator 项目的绝对路径，必须指向包含 project.json 文件的项目根目录

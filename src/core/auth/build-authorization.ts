/**
 * 合作平台构建授权（方案 2）：构建某个合作平台之前，带着本机的登录身份问服务器这个 partner 当前开通了哪些平台。
 *
 * - 没登录：引导登录，不删包。
 * - 开通了这个平台：照常构建。
 * - 没开通（返回的名单里没有，或名单为空）：构建失败，并删掉本机这个 partner 下不在名单里的平台包。
 * - 登录过期、网络或服务异常：得不出结论，构建失败但不删包。
 *
 * 只有按组件下载的 CLI（独立 CLI 和它的 MCP）走门禁；完整的 SDK（含 PinK 宿主）不走。
 * 删包只是清理本机产物，真正的放行由服务器决定，绕过本地代码不在这套机制的防护范围内。
 */
import { cliInstall, removePlatformPackage, type CliInstall } from '../../entry/components';
import { partnerOf, partnerPlatforms } from '../../entry/partners';
import { defaultSessionFile, readSession, resolveApiUrl, type TokenSession } from './oauth';

const BUILD_AUTHORIZATION_PATH = '/api/cli/platform/build-authorization';

/** 没登录。引导用户登录，不删包 */
export class LoginRequiredError extends Error {
    constructor(command: string) {
        super(`You are not signed in. Run: ${command} login`);
        this.name = 'LoginRequiredError';
    }
}

/** 登录过期（HTTP 401）。引导重新登录，不删包 */
export class SessionExpiredError extends Error {
    constructor(command: string) {
        super(`Your login has expired. Run: ${command} login`);
        this.name = 'SessionExpiredError';
    }
}

/** 得不到授权结论（网络、5xx、返回体异常）。不删包 */
export class AuthorizationUnavailableError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'AuthorizationUnavailableError';
    }
}

/** 服务器没有开通这个平台。构建失败 */
export class BuildNotAuthorizedError extends Error {
    constructor(platform: string) {
        super(`Platform ${platform} is not enabled for this account, or its access has been closed.`);
        this.name = 'BuildNotAuthorizedError';
    }
}

export interface BuildAuthorization {
    /** 这个 partner 当前允许构建的平台名单 */
    platforms: string[];
}

interface QueryOptions {
    apiBase?: string;
    session?: TokenSession;
    fetchImpl?: typeof fetch;
}

/** 向服务器查询某个 partner 允许构建哪些平台。得不到明确结论时抛错 */
export async function queryBuildAuthorization(partner: string, command: string, options: QueryOptions = {}): Promise<BuildAuthorization> {
    const session = options.session ?? readSession(defaultSessionFile());
    if (!session) throw new LoginRequiredError(command);
    const fetchImpl = options.fetchImpl ?? fetch;
    const apiBase = (options.apiBase ?? resolveApiUrl()).replace(/\/$/, '');
    let response: Response;
    try {
        response = await fetchImpl(`${apiBase}${BUILD_AUTHORIZATION_PATH}`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-sud-at': session.access_token,
                // 换票接口用的是 '1'；构建授权接口按 TAPD 3216 的约定，上线前和服务端再核对一次取值。
                'x-sud-encrypt-request': '1',
            },
            body: JSON.stringify({ partner }),
        });
    } catch (error) {
        throw new AuthorizationUnavailableError(`Could not reach the authorization service: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (response.status === 401) throw new SessionExpiredError(command);
    if (!response.ok) throw new AuthorizationUnavailableError(`Authorization service returned HTTP ${response.status}.`);
    let body: { ret_code?: number; data?: { platforms?: unknown } };
    try {
        body = await response.json() as typeof body;
    } catch {
        throw new AuthorizationUnavailableError('Authorization response was not valid JSON.');
    }
    if (body.ret_code !== 0) throw new AuthorizationUnavailableError(`Authorization service returned ret_code ${body.ret_code}.`);
    const list = body.data?.platforms;
    const platforms = Array.isArray(list) ? list.filter((item): item is string => typeof item === 'string') : [];
    return { platforms };
}

/**
 * 构建一个平台之前调用。合作平台走授权；允许就返回，拒绝就删掉对应的本机包并抛错。非合作平台和完整的 SDK 直接返回。
 */
export async function authorizePartnerBuild(platform: string, install: CliInstall = cliInstall(), options: QueryOptions = {}): Promise<void> {
    const partner = partnerOf(platform);
    if (!partner) return;
    if (!install.managed) return;
    const { platforms } = await queryBuildAuthorization(partner, install.command, options);
    const allowed = new Set(platforms);
    // 把这个 partner 下已经不在名单里的平台包清掉（名单为空就清掉全部）
    for (const owned of partnerPlatforms(partner)) {
        if (!allowed.has(owned)) removePlatformPackage(owned, install);
    }
    if (!allowed.has(platform)) throw new BuildNotAuthorizedError(platform);
}

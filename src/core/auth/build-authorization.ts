/**
 * 合作平台构建授权（方案 2）：构建某个合作平台之前，带着本机的登录身份问服务器这个账号在某个 partner 下开通了哪些平台。
 * partner 取自环境变量 COCOS_PARTNER，没设置就传空字符串。
 *
 * - 有登录态就带上令牌；没有也照样查询，服务器目前不校验身份。
 * - 开通了这个平台：照常构建。
 * - 没开通（返回的名单里没有，或名单为空）：构建失败，并删掉本机不在名单里的合作平台包。
 *   没设置 COCOS_PARTNER 时只让构建失败、提示设置，不删包：这时的空名单不是服务器对这个账号的结论。
 * - 登录过期、网络或服务异常：得不出结论，构建失败但不删包。
 *
 * 只有按组件下载的 CLI（独立 CLI 和它的 MCP）走门禁；完整的 SDK（含 PinK 宿主）不走。
 * 删包只是清理本机产物，真正的放行由服务器决定，绕过本地代码不在这套机制的防护范围内。
 */
import { cliInstall, removePlatformPackage, type CliInstall } from '../../entry/components';
import { isPartnerPlatform, PARTNER_ENV, PARTNER_PLATFORMS, resolvePartner } from '../../entry/partners';
import { defaultSessionFile, readSession, resolveApiUrl, type TokenSession } from './oauth';

const BUILD_AUTHORIZATION_PATH = '/api/cli/support-platforms';

/** 登录过期（HTTP 401）。引导重新登录，不删包 */
export class SessionExpiredError extends Error {
    constructor(command: string) {
        super(`Your login has expired. Run: ${command} login`);
        this.name = 'SessionExpiredError';
    }
}

/** 得不到授权结论（网络、接口不存在、服务异常、返回体异常）。不删包。reason 是给用户看的具体原因 */
export class AuthorizationUnavailableError extends Error {
    constructor(readonly reason: string, platform?: string) {
        super(`Build authorization${platform ? ` for ${platform}` : ''} failed: ${reason}`);
        this.name = 'AuthorizationUnavailableError';
    }
}

/** 服务器没有开通这个平台。构建失败 */
export class BuildNotAuthorizedError extends Error {
    constructor(platform: string, partner: string) {
        super(partner
            ? `Platform ${platform} is not enabled for this account, or its access has been closed.`
            : `Platform ${platform} is not enabled for this account. ${PARTNER_ENV} is not set; set it to your partner id and build again.`);
        this.name = 'BuildNotAuthorizedError';
    }
}

export interface BuildAuthorization {
    /** 这个账号在这个 partner 下允许构建的平台名单 */
    platforms: string[];
}

interface QueryOptions {
    apiBase?: string;
    session?: TokenSession;
    fetchImpl?: typeof fetch;
    env?: NodeJS.ProcessEnv;
}

/** 向服务器查询某个 partner 允许构建哪些平台。得不到明确结论时抛错 */
export async function queryBuildAuthorization(partner: string, command: string, options: QueryOptions = {}): Promise<BuildAuthorization> {
    const session = 'session' in options ? options.session : readSession(defaultSessionFile());
    const fetchImpl = options.fetchImpl ?? fetch;
    const apiBase = (options.apiBase ?? resolveApiUrl()).replace(/\/$/, '');
    let response: Response;
    try {
        response = await fetchImpl(`${apiBase}${BUILD_AUTHORIZATION_PATH}?partner=${encodeURIComponent(partner)}`, {
            method: 'GET',
            headers: session ? { 'x-sud-at': session.access_token } : {},
        });
    } catch (error) {
        throw new AuthorizationUnavailableError(`could not reach ${apiBase} (${error instanceof Error ? error.message : String(error)}). Check your network.`);
    }
    if (response.status === 401) throw new SessionExpiredError(command);
    if (response.status === 403) throw new AuthorizationUnavailableError(`${apiBase} refused this account (HTTP 403).`);
    if (response.status === 404) {
        throw new AuthorizationUnavailableError(`${apiBase} does not offer build authorization yet (HTTP 404). If you set COCOS_API_URL, check that it points to the right service.`);
    }
    if (!response.ok) throw new AuthorizationUnavailableError(`the authorization service at ${apiBase} is not working (HTTP ${response.status}). Try again later.`);
    let body: { ret_code?: number; ret_msg?: string; data?: { platforms?: unknown } };
    try {
        body = await response.json() as typeof body;
    } catch {
        throw new AuthorizationUnavailableError(`the authorization service at ${apiBase} sent a response that is not JSON.`);
    }
    if (body.ret_code !== 0) {
        throw new AuthorizationUnavailableError(`the authorization service rejected the request (ret_code ${body.ret_code}${body.ret_msg ? `: ${body.ret_msg}` : ''}).`);
    }
    const list = body.data?.platforms;
    // 服务器返回的是展示用的大小写（如 OpenPaaS），平台 id 一律小写
    const platforms = Array.isArray(list) ? list.filter((item): item is string => typeof item === 'string').map(item => item.toLowerCase()) : [];
    return { platforms };
}

/**
 * 构建一个平台之前调用。合作平台走授权；允许就返回，拒绝就删掉对应的本机包并抛错。非合作平台和完整的 SDK 直接返回。
 */
export async function authorizePartnerBuild(platform: string, install: CliInstall = cliInstall(), options: QueryOptions = {}): Promise<void> {
    if (!isPartnerPlatform(platform)) return;
    if (!install.managed) return;
    const partner = resolvePartner(options.env);
    let platforms: string[];
    try {
        ({ platforms } = await queryBuildAuthorization(partner, install.command, options));
    } catch (error) {
        if (!(error instanceof AuthorizationUnavailableError)) throw error;
        // 服务器多半不认空的 partner，报出来的是"服务异常"，要让用户知道该设什么
        const hint = partner ? '' : ` ${PARTNER_ENV} is not set; set it to your partner id and build again.`;
        throw new AuthorizationUnavailableError(`${error.reason}${hint}`, platform);
    }
    const allowed = new Set(platforms);
    if (partner) {
        // 已经不在名单里的合作平台包清掉（名单为空就清掉全部）
        for (const owned of PARTNER_PLATFORMS) {
            if (!allowed.has(owned)) removePlatformPackage(owned, install);
        }
    }
    if (!allowed.has(platform)) throw new BuildNotAuthorizedError(platform, partner);
}

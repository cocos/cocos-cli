/**
 * 合作平台名单：这些构建目标在真正构建前要向服务器确认授权，没开通就不让构建、并删掉本机的平台包。
 *
 * 放在入口层（npm 只装入口时也在），运行时的构建授权和入口的按需下载都从这里认哪些平台是合作平台，避免两处各记一份。
 * 授权查询带的合作方不写在代码里，由使用方通过环境变量 COCOS_PARTNER 给出；没设置就传空字符串。
 */
export const PARTNER_PLATFORMS: readonly string[] = ['openpaas'];

/** 给出合作方标识的环境变量 */
export const PARTNER_ENV = 'COCOS_PARTNER';

/** 这个构建平台是不是要走授权的合作平台 */
export function isPartnerPlatform(platform: string): boolean {
    return PARTNER_PLATFORMS.includes(platform);
}

/** 授权查询用的合作方标识。没设置时是空字符串 */
export function resolvePartner(env: NodeJS.ProcessEnv = process.env): string {
    return (env[PARTNER_ENV] ?? '').trim();
}

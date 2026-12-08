/**
 * 合作平台名单：这些构建目标在真正构建前要向服务器确认授权，没开通就不让构建、并删掉本机的平台包。
 *
 * 放在入口层（npm 只装入口时也在），运行时的构建授权和入口的按需下载都从这里认哪些平台是合作平台，避免两处各记一份。
 * 键是构建平台名，值是它归属的 partner。
 */
export const PARTNER_PLATFORMS: Record<string, string> = {
    openpaas: 'opengame',
};

/** 这个构建平台属于哪个 partner。不是合作平台就返回 undefined */
export function partnerOf(platform: string): string | undefined {
    return Object.hasOwn(PARTNER_PLATFORMS, platform) ? PARTNER_PLATFORMS[platform] : undefined;
}

/** 这个 partner 名下的所有合作平台 */
export function partnerPlatforms(partner: string): string[] {
    return Object.keys(PARTNER_PLATFORMS).filter(platform => PARTNER_PLATFORMS[platform] === partner);
}

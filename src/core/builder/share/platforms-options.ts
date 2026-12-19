import type { TUploadOptions } from '../../../api/builder/schema';
import { Platform } from '../@types';
import type { OverwriteCommonOption } from '../@types/protected';

export const NATIVE_PLATFORM: Platform[] = [
    'android',
    'google-play',
    'ios',
    'windows',
    'mac',
    'ohos',
    'harmonyos-next',
];

// 支持的平台数组，顺序将会影响界面的平台排序
export const PLATFORMS: string[] = [
    ...NATIVE_PLATFORM,

    'web-desktop',
    'web-mobile',
];

export const overwriteCommonOptions: OverwriteCommonOption[] = [
    'buildPath',
    'server',
    'sourceMaps',
    'server',
    'polyfills',
    'name',
    'mainBundleIsRemote',
    'experimentalEraseModules',
    'buildStageGroup',
];

export function getUploadStageOptions(platform: string, accessToken?: string, uploadOptions?: TUploadOptions) {
    if (!accessToken && !uploadOptions) {
        return { packages: undefined };
    }

    const { version, desc, privateKeyPath } = uploadOptions ?? {};
    const packageOptions = {
        ...(accessToken && { accessToken }),
        ...(version !== undefined && { version }),
        ...(desc !== undefined && { desc }),
        ...(privateKeyPath !== undefined && { privateKeyPath }),
    };
    return { packages: { [platform]: packageOptions } };
}

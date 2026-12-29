import type { TUploadOptions } from '../../../api/builder/schema';
import { parseUploadOptions } from './upload-options';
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
    const options = parseUploadOptions(platform, uploadOptions ?? {});
    const packageOptions: Record<string, unknown> = {};
    if (accessToken) {
        if (platform === 'taobao-mini-game') {
            Object.defineProperty(packageOptions, 'accessToken', { value: accessToken });
        } else {
            packageOptions.accessToken = accessToken;
        }
    }
    for (const [key, value] of Object.entries(options)) {
        if (value !== undefined) {
            if (key === 'email' || key === 'password') {
                // Runtime-only login fields must not be copied into JSON or task logs.
                Object.defineProperty(packageOptions, key, { value, enumerable: false });
            } else {
                packageOptions[key] = value;
            }
        }
    }
    return { packages: Object.getOwnPropertyNames(packageOptions).length ? { [platform]: packageOptions } : undefined };
}

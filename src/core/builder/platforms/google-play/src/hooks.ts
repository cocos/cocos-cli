'use strict';

import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'path';
import { resolveAndroidFilePath } from '../../native-common/file-path';
import { IBuildResult, IGooglePlayInternalBuildOptions } from './type';
import { BuilderCache, IBuilder } from '../../../@types/protected';
import { checkAndroidAPILevels, generateAndroidOptions } from './utils';
import * as nativeCommonHook from '../../native-common/hooks';
import { GlobalPaths } from '../../../../../global';
import { getCustomIconInfo } from './custom-icon';

// export const onBeforeBuild = nativeCommonHook.onBeforeBuild;
export const onAfterBundleDataTask = nativeCommonHook.onAfterBundleDataTask;
export const onAfterCompressSettings = nativeCommonHook.onAfterCompressSettings;
export const onBeforeMake = nativeCommonHook.onBeforeMake;
export const make = nativeCommonHook.make;
export const run = nativeCommonHook.run;
export const throwError = true;

export async function onBeforeBuild(this: IBuilder, options: IGooglePlayInternalBuildOptions, result: IBuildResult, _cache: BuilderCache) {
    await  nativeCommonHook.onBeforeBuild.call(this, options);
}
export async function onAfterBuild(this: IBuilder, options: IGooglePlayInternalBuildOptions, result: IBuildResult, _cache: BuilderCache) {
    await nativeCommonHook.onAfterBuild.call(this, options, result);
}

async function resolveKeystorePath(value: string, projectRoot: string) {
    const path = resolveAndroidFilePath(value, projectRoot);
    if (!value?.startsWith('project://')) return path;

    // Check the real target as well, since a project link can point outside the project.
    const target = await realpath(path);
    const local = relative(await realpath(projectRoot), target);
    if (local === '..' || local.startsWith('..' + sep) || isAbsolute(local)) {
        throw new Error(`Keystore escapes the project: ${value}`);
    }
    if (!(await stat(target)).isFile()) {
        throw new Error(`Expected a keystore file: ${value}`);
    }
    return target;
}

export async function onAfterInit(this: IBuilder, options: IGooglePlayInternalBuildOptions, result: IBuildResult, _cache: BuilderCache) {
    await nativeCommonHook.onAfterInit.call(this, options, result);
    // 没有pink传递andrdoid配置时，直接使用默认的android配置
    const googlePlay = await generateAndroidOptions(options);
    options.packages['google-play'] = googlePlay;
    const renderBackEnd = googlePlay.renderBackEnd;

    const res = await checkAndroidAPILevels(googlePlay.apiLevel, options);
    if (!res.valid) {
        console.error(res.message);
        if (typeof res.fixedValue === 'number') {
            googlePlay.apiLevel = res.fixedValue;
        }
    }

    const params = options.cocosParams;
    const signing = googlePlay.useDebugKeystore ? {
        keystorePath: join(GlobalPaths.staticDir, 'tools/keystore/debug.keystore'),
        keystoreAlias: 'debug_keystore',
        keystorePassword: '123456',
        keystoreAliasPassword: '123456',
    } : {
        keystorePath: await resolveKeystorePath(googlePlay.keystorePath, result.paths.projectRoot),
    };
    Object.assign(params.platformParams, googlePlay, signing);

    if (renderBackEnd) {
        Object.keys(renderBackEnd).forEach((backend) => {
            params.cMakeConfig[`CC_USE_${backend.toUpperCase()}`] = renderBackEnd[backend as 'gles2' | 'gles3' | 'vulkan'];
        });
    }

    params.cMakeConfig.CC_ENABLE_SWAPPY = !!googlePlay.swappy;
    params.cMakeConfig.USE_ADPF = !!googlePlay.adpf;

    if (!options.includeModules.includes('vendor-google')) {
        options.includeModules.push('vendor-google');
    }
    if (googlePlay.googleBilling) {
        params.cMakeConfig.USE_GOOGLE_BILLING = true;
    }
    if (googlePlay.playGames) {
        params.cMakeConfig.USE_GOOGLE_PLAY_GAMES = true;
    }

    params.platformParams.customIconInfo = getCustomIconInfo(params.projDir, googlePlay.customIcon, options.outputName);
}

export async function onAfterBundleInit(options: IGooglePlayInternalBuildOptions) {
    await nativeCommonHook.onAfterBundleInit(options);
    const renderBackEnd = options.packages['google-play'].renderBackEnd;

    options.assetSerializeOptions!['cc.EffectAsset'].glsl1 = renderBackEnd.gles2 ?? true;
    options.assetSerializeOptions!['cc.EffectAsset'].glsl3 = renderBackEnd.gles3 ?? true;
    options.assetSerializeOptions!['cc.EffectAsset'].glsl4 = renderBackEnd.vulkan ?? true;
}

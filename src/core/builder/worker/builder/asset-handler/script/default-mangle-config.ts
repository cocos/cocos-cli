import type * as ccBuild from '@cocos/ccbuild';
import { constants, copyFile, link, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pathExists, writeJson } from 'fs-extra';
import { getDocUrl } from '../../../../../base/utils/url';

export function mangleConfigPath(project: string): string {
    return join(project, 'engine-mangle-config.json');
}

// Prefer atomic publication. An editor or another builder creating the
// configuration between the initial check and publication always wins.
export async function ensureMangleConfig(project: string): Promise<void> {
    const file = mangleConfigPath(project);
    if (await pathExists(file)) return;
    const staging = await mkdtemp(join(project, '.mangle-'));
    const temporary = join(staging, 'default.json');
    try {
        await writeJson(temporary, {
            ...defaultMangleConfig,
            __doc_url__: getDocUrl('advanced-topics/mangle-properties.html'),
        }, { spaces: 2 });
        await link(temporary, file).catch((error: NodeJS.ErrnoException) => {
            // Some project volumes (e.g. exFAT) cannot create hard links.
            if (!['EPERM', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code ?? '')) throw error;
            return copyFile(temporary, file, constants.COPYFILE_EXCL);
        });
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    } finally {
        await rm(staging, { recursive: true, force: true });
    }
}

export type MangleConfigPlatformType = Exclude<ccBuild.StatsQuery.ConstantManager.PlatformType, 'WEB_MOBILE' | 'WEB_DESKTOP' | 'BAIDU' | 'WEB_EDITOR' | 'COCOSPLAY' | 'QTT' | 'LINKSURE' | 'NATIVE_EDITOR' | 'TAOBAO' | 'WECHAT_MINI_PROGRAM' | 'INVALID_PLATFORM'> | 'COMMON' | 'MINIGAME';

export interface IMangleConfigValue {
    extends?: MangleConfigPlatformType;
    mangleProtected?: boolean;
    mangleList?: string[];
    dontMangleList?: string[];
}

export const defaultMangleConfig: Record<MangleConfigPlatformType, IMangleConfigValue> & { __doc_url__?: string } = {
    __doc_url__: '',
    COMMON: {
        mangleProtected: false,
        mangleList: [
            'UITransform._sortSiblings',
            'UITransform._cleanChangeMap',
            'Node._findComponents',
            'Node._findChildComponent',
            'Node._findChildComponents',
            'Node.idGenerator',
            'Node._stacks',
            'Node._stackId',
            'Node._setScene',
            'EffectAsset._layoutValid',
            'EffectAsset._effects',
            'ReflectionProbe.DEFAULT_CUBE_SIZE',
            'ReflectionProbe.DEFAULT_PLANER_SIZE',
            'WebGLDeviceManager.setInstance',
            'WebGL2DeviceManager.setInstance',
        ],
        dontMangleList: [
            'Component',
        ],
    },
    NODEJS: {
        extends: 'COMMON',
        mangleList: [],
        dontMangleList: [],
    },
    HTML5: {
        extends: 'COMMON',
        mangleList: [],
        dontMangleList: [],
    },
    NATIVE: {
        extends: 'COMMON',
        mangleList: [],
        dontMangleList: [],
    },
    MINIGAME: {
        extends: 'COMMON',
        mangleList: [],
        dontMangleList: [],
    },
    WECHAT: {
        extends: 'MINIGAME',
        mangleList: [],
        dontMangleList: [],
    },
    BYTEDANCE: {
        extends: 'MINIGAME',
        mangleList: [],
        dontMangleList: [],
    },
    ALIPAY: {
        extends: 'MINIGAME',
        mangleList: [],
        dontMangleList: [],
    },
    TAOBAO_MINIGAME: {
        extends: 'MINIGAME',
        mangleList: [],
        dontMangleList: [],
    },
    OPPO: {
        extends: 'MINIGAME',
        mangleList: [],
        dontMangleList: [],
    },
    VIVO: {
        extends: 'MINIGAME',
        mangleList: [],
        dontMangleList: [],
    },
    HUAWEI: {
        extends: 'MINIGAME',
        mangleList: [],
        dontMangleList: [],
    },
    HONOR: {
        extends: 'MINIGAME',
        mangleList: [],
        dontMangleList: [],
    },
    COCOS_RUNTIME: {
        extends: 'MINIGAME',
        mangleList: [],
        dontMangleList: [],
    },
    SUD: {
        extends: 'MINIGAME',
        mangleList: [],
        dontMangleList: [],
    },
    SUDV2: {
        extends: 'MINIGAME',
        mangleList: [],
        dontMangleList: [],
    },
    ANDROID: {
        extends: 'NATIVE',
        mangleList: [],
        dontMangleList: [],
    },
    WINDOWS: {
        extends: 'NATIVE',
        mangleList: [],
        dontMangleList: [],
    },
    IOS: {
        extends: 'NATIVE',
        mangleList: [],
        dontMangleList: [],
    },
    MAC: {
        extends: 'NATIVE',
        mangleList: [],
        dontMangleList: [],
    },
    OHOS: {
        extends: 'NATIVE',
        mangleList: [],
        dontMangleList: [],
    },
    OPEN_HARMONY: {
        extends: 'NATIVE',
        mangleList: [],
        dontMangleList: [],
    },
    LINUX: {
        extends: 'NATIVE',
        mangleList: [],
        dontMangleList: [],
    },
};

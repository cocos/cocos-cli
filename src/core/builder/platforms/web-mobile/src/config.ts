'use strict';

import { join } from 'path';
import { IPlatformBuildPluginConfig } from '../../../@types/protected';
import { GlobalPaths } from '../../../../../global';

const PLATFORM = 'web-mobile';


const config: IPlatformBuildPluginConfig = {
    displayName: 'i18n:web-mobile.title',
    platformType: 'HTML5',
    doc: 'editor/publish/publish-web.html',
    hooks: './src/hooks',
    textureCompressConfig: {
        platformType: 'web',
        support: {
            rgb: [
                'etc2_rgb',
                'etc1_rgb',
                'pvrtc_4bits_rgb',
                'pvrtc_2bits_rgb',
                'astc_4x4',
                'astc_5x5',
                'astc_6x6',
                'astc_8x8',
                'astc_10x5',
                'astc_10x10',
                'astc_12x12',
            ],
            rgba: [
                'etc2_rgba',
                'etc1_rgb_a',
                'pvrtc_4bits_rgb_a',
                'pvrtc_4bits_rgba',
                'pvrtc_2bits_rgb_a',
                'pvrtc_2bits_rgba',
                'astc_4x4',
                'astc_5x5',
                'astc_6x6',
                'astc_8x8',
                'astc_10x5',
                'astc_10x10',
                'astc_12x12',
            ],
        },
    },
    assetBundleConfig: {
        supportedCompressionTypes: ['none', 'merge_dep', 'merge_all_json'],
        platformType: 'web',
    },
    commonOptions: {
        debug: {
            default: false,
        },
        buildScriptTargets: {
            hidden: false,
            default: '',
        },
        // 与 Editor 一致：显示内置服务器开关，地址由公共构建流程生成。
        useBuiltinServer: {
            hidden: false,
        },
        polyfills: {
            default: {
                asyncFunctions: true,
            },
            hidden: false
        },
        nativeCodeBundleMode: {
            default: 'both',
            hidden: false
        },
        overwriteProjectSettings: {
            default: {
                includeModules: {
                    'gfx-webgl2': 'on',
                },
            },
        },
    },
    options: {
        useWebGPU: {
            label: 'WEBGPU',
            type: 'boolean',
            default: false,
            description: 'i18n:web-mobile.tips.webgpu',
            experiment: true,
        },
        orientation: {
            label: 'i18n:web-mobile.options.orientation',
            default: 'auto',
            type: 'enum',
            items: ['auto', 'landscape', 'portrait'],
        },
        embedWebDebugger: {
            label: 'i18n:web-mobile.options.web_debugger',
            type: 'boolean',
            default: false,
        },
    },
    buildTemplateConfig: {
        get templates() {
            return [{ path: join(GlobalPaths.enginePath, `templates/${PLATFORM}/index.ejs`), destUrl: 'index.ejs' }];
        },
        version: '1.0.0',
    },
    customBuildStages: [{
        hook: 'run',
        name: 'run',
        requiredBuildOptions: false,
        displayName: 'i18n:web-mobile.run.label',
    }],
};

export default config;

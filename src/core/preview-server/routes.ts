/**
 * 预览服务自己的路由：预览页面，以及页面运行游戏时要取的 settings、bundle 配置、资源文件和场景。
 * 引擎、脚本、SystemJS 这些和场景编辑器共用的资源由 preview 包的路由提供（见 pack.ts）。
 */
import type { Request, Response, NextFunction } from 'express';
import { existsSync } from 'fs';
import { readFile } from 'fs/promises';
import { basename, isAbsolute, join, relative } from 'path';
import { GlobalPaths } from '../../global';
import { getCachedPreviewSettings, PreviewNotReadyError } from '../preview/settings';
import { syncProject } from './sync';

const pageRoot = () => join(GlobalPaths.workspace, 'static', 'preview');
const escapeHtml = (text: string) => text.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);

/** 请求里指定的启动场景（uuid 或 db:// 地址），没指定就是工程的默认场景 */
const requestedScene = (req: Request) => typeof req.query.scene === 'string' ? req.query.scene : '';

let libraryDirs: string[] | undefined;
/**
 * 导入后的资源在各个资源库的 library 目录里，按 <uuid 前两位>/<uuid>.<扩展名> 存放，
 * 同一个相对路径只会在其中一个库里，所以请求地址里的 bundle 名用不上。
 */
async function findLibraryFile(tail: string): Promise<string | undefined> {
    if (!libraryDirs) {
        const { assetDBManager } = await import('../assets');
        libraryDirs = [...new Set(Object.values(assetDBManager.assetDBInfo).map(info => info.library).filter(Boolean))];
    }
    // 子资源名里有 @，目录名里可能有要转义的字符，磁盘上是按段转义之后的名字
    const encoded = tail.replace(/[^\\/@]+/g, encodeURIComponent);
    for (const directory of libraryDirs) {
        const file = join(directory, encoded);
        const within = relative(directory, file);
        if (within.startsWith('..') || isAbsolute(within)) continue;
        if (existsSync(file)) return file;
    }
    return undefined;
}

const BUNDLE_FILE = /^\/(?:remote|assets)\/[^/]+\/(?:import|native)\/(.*)/;
const BUNDLE_CONFIG = /^\/(?:remote|assets)\/([^/]+)\/(?:config|cc\.config)\.json$/;
const BUNDLE_INDEX = /^\/(?:remote|assets)\/([^/]+)\/index\.js$/;
const SCENE = /^\/scene\/(.+)\.json$/;

export const previewServerRoutes = [
    {
        // 预览页面。每次打开都先把磁盘上的改动导入，所以改完文件刷新页面就是新的
        url: '/',
        async handler(req: Request, res: Response, next: NextFunction) {
            try {
                await syncProject();
                const { default: scripting } = await import('../scripting');
                const page = await readFile(join(pageRoot(), 'index.html'), 'utf8');
                res.set('Cache-Control', 'no-store');
                res.status(200).send(page.replace('{{title}}', escapeHtml(basename(scripting.projectPath))));
            } catch (error) {
                next(error);
            }
        },
    },
    {
        url: '/preview/boot.js',
        async handler(_req: Request, res: Response) {
            res.set('Cache-Control', 'no-store');
            // CLI 装在用户目录下时路径可能含点目录；Express 默认忽略 dotfiles，不写 allow 会 404
            res.sendFile(join(pageRoot(), 'boot.js'), { dotfiles: 'allow' });
        },
    },
    {
        // 运行游戏用的 settings。资源库还没完全就绪时回 503，页面过一会儿重试
        url: '/preview/settings.json',
        async handler(req: Request, res: Response, next: NextFunction) {
            res.set('Cache-Control', 'no-store');
            try {
                const { settings } = await getCachedPreviewSettings(requestedScene(req));
                res.status(200).json(settings);
            } catch (error) {
                if (error instanceof PreviewNotReadyError) {
                    res.set('Retry-After', '1');
                    res.status(503).json({ error: error.message });
                    return;
                }
                next(error);
            }
        },
    },
    {
        // bundle 里的资源文件
        url: BUNDLE_FILE,
        async handler(req: Request, res: Response, next: NextFunction) {
            try {
                const file = await findLibraryFile(req.path.match(BUNDLE_FILE)![1]);
                if (!file) return next();
                res.set('Cache-Control', 'no-store');
                res.sendFile(file, { dotfiles: 'allow' });
            } catch (error) {
                next(error);
            }
        },
    },
    {
        url: BUNDLE_CONFIG,
        async handler(req: Request, res: Response, next: NextFunction) {
            try {
                const name = req.path.match(BUNDLE_CONFIG)![1];
                const { bundleConfigs } = await getCachedPreviewSettings();
                const config = bundleConfigs.find(item => item.name === name);
                if (!config) return next();
                res.set('Cache-Control', 'no-store');
                res.status(200).json(config);
            } catch (error) {
                next(error);
            }
        },
    },
    {
        // bundle 的脚本入口。预览时脚本从 import map 加载，这里只要给一个空模块
        url: BUNDLE_INDEX,
        async handler(req: Request, res: Response, next: NextFunction) {
            try {
                const name = req.path.match(BUNDLE_INDEX)![1];
                const { bundleConfigs } = await getCachedPreviewSettings();
                if (!bundleConfigs.find(item => item.name === name)) return next();
                res.type('application/javascript').send(
                    `System.register("virtual:///prerequisite-imports/${name}", [], function () {` +
                    ' "use strict"; return { setters: [], execute: function () {} }; });');
            } catch (error) {
                next(error);
            }
        },
    },
    {
        // 场景导入后的 JSON，按 uuid 或 db:// 地址取
        url: SCENE,
        async handler(req: Request, res: Response, next: NextFunction) {
            try {
                let scene = req.path.match(SCENE)![1];
                try { scene = decodeURIComponent(scene); } catch { /* 不是转义过的，按原样用 */ }
                const { assetManager } = await import('../assets');
                const file = assetManager.queryAssetInfo(scene)?.library?.['.json'];
                if (!file || !existsSync(file)) return next();
                res.set('Cache-Control', 'no-store');
                res.sendFile(file, { dotfiles: 'allow' });
            } catch (error) {
                next(error);
            }
        },
    },
];

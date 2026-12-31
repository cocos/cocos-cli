import type { Request, Response, NextFunction } from 'express';
import type { IGetPostConfig, IMiddlewareContribution } from '../../../../server/interfaces';
import { scriptingRoutes } from './scripting-routes';
import { sceneResourceRoutes } from './scene-routes';

// Keep outside sceneResourceRoutes so HostModules / published scene DTS do not grow a new union member.
const previewBootGuards: IGetPostConfig[] = [
    {
        // PinK 0.0.2.4 在 launchScene 为空时仍会请求 /scene/.json；明确拒绝，避免落到模糊 404。
        url: /^\/scene\/(.*)\.json$/,
        async handler(req: Request, res: Response, next?: NextFunction) {
            const match = req.path.match(/^\/scene\/(.*)\.json$/);
            const sceneId = match?.[1] ?? '';
            if (!sceneId) {
                res.set('Cache-Control', 'no-store');
                res.status(400).json({
                    error: 'Empty launch scene. Configure a start scene outside custom Asset Bundles, or pass an explicit scene override.',
                });
                return;
            }
            next?.();
        },
    },
];

/** Register on an existing project server before generic asset routes. Does not initialize a project or Worker. */
export const sceneRuntimeResources = {
    get: [...previewBootGuards, ...sceneResourceRoutes, ...scriptingRoutes],
} as IMiddlewareContribution;
export {
    invalidatePreviewSettings, getCachedSceneEditorSettings, PreviewNotReadyError, PreviewStartSceneError,
    type PreviewStartSceneErrorCode, type PreviewSettingsOptions,
} from './settings';

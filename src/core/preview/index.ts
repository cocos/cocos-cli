/**
 * 浏览器里跑起工程要用的资源：引擎、工程脚本、SystemJS、import map，以及运行游戏用的 settings。
 * 预览页面和场景编辑视图都从这里取；这里不带页面，也不启动工程。
 */
import type { IMiddlewareContribution } from '../../server/interfaces';
import { scriptingRoutes } from './scripting-routes';

/** 挂到已经启动的工程 HTTP 服务上，要排在范围更宽的资源路由前面 */
export const previewResources = {
    get: [...scriptingRoutes],
} as IMiddlewareContribution;
export { getCachedPreviewSettings, getCachedSceneEditorSettings, invalidatePreviewSettings, PreviewNotReadyError } from './settings';

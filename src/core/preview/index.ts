/**
 * 浏览器里跑起工程要用的资源：引擎、工程脚本、SystemJS、import map，以及运行游戏用的 settings。
 * 独立游戏预览只挂 gamePreviewScriptingRoutes；场景编辑视图走 scene 包自己的完整 scriptingRoutes。
 * 这里不带页面，也不启动工程。
 */
import type { IMiddlewareContribution } from '../../server/interfaces';
import { gamePreviewScriptingRoutes } from './scripting-routes';

/** 挂到 start-preview-server 的工程 HTTP 服务上，要排在范围更宽的资源路由前面 */
export const previewResources = {
    get: [...gamePreviewScriptingRoutes],
} as IMiddlewareContribution;
export { getCachedPreviewSettings, getCachedSceneEditorSettings, invalidatePreviewSettings, PreviewNotReadyError } from './settings';

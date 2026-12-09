import type { PackEntry } from '../packs';
import type { IMiddlewareContribution } from '../../server/interfaces';

const pack: PackEntry = {
    // 把预览页面和它要取的资源挂到已经启动的 HTTP 服务上。
    // previewResources 是游戏预览专用路由，不含 scene-runtime /scripting/scene 编辑器模块。
    async start() {
        const { middlewareService } = await import('../../server/middleware');
        const { previewServerRoutes } = await import('./routes');
        const { previewResources } = await import('../preview');
        // 先注册的先匹配：预览服务自己的路由要排在 preview 包那些范围很宽的路由前面
        middlewareService.register('PreviewServer', { get: [...previewServerRoutes, ...previewResources.get!] } as IMiddlewareContribution);
    },
};

export default pack;

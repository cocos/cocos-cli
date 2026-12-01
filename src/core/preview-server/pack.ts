import type { PackEntry } from '../packs';
import type { IMiddlewareContribution } from '../../server/interfaces';

const pack: PackEntry = {
    // 把预览页面和它要取的资源挂到已经启动的 HTTP 服务上
    async start() {
        const { middlewareService } = await import('../../server/middleware');
        const { previewServerRoutes } = await import('./routes');
        const { sceneRuntimeResources } = await import('../scene/runtime/resources');
        // 先注册的先匹配：预览服务自己的路由要排在 preview 包那些范围很宽的路由前面
        middlewareService.register('PreviewServer', { get: [...previewServerRoutes, ...sceneRuntimeResources.get!] } as IMiddlewareContribution);
    },
};

export default pack;

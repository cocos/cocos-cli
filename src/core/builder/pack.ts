import type { PackEntry } from '../packs';

const pack: PackEntry = {
    // 构建配置和平台注册由 build-core 在这之前完成，这里只挂上访问构建产物的路由
    async start() {
        const { registerBuildMiddleware } = await import('./index');
        registerBuildMiddleware();
    },
};

export default pack;

import type { PackEntry } from '../packs';

const pack: PackEntry = {
    // 启动以及初始化资源数据库
    async start() {
        const { initAssetDB, startAssetDB } = await import('./index');
        await initAssetDB();
        await startAssetDB();
    },

    async stop() {
        const { stopAssetDB } = await import('./index');
        await stopAssetDB();
    },
};

export default pack;

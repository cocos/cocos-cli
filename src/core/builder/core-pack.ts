import type { PackEntry } from '../packs';

/** 启动参数。不给 platforms 时注册所有平台 */
export interface BuildCorePackOptions {
    platforms?: string[];
}

const pack: PackEntry = {
    async start({ options }) {
        const { initBuildCore } = await import('./core');
        await initBuildCore((options as BuildCorePackOptions).platforms);
    },
};

export default pack;

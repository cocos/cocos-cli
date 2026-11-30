import type { PackEntry } from '../packs';

/** 启动参数。不给 platforms 时注册所有平台 */
export interface BuilderPackOptions {
    platforms?: string[];
}

const pack: PackEntry = {
    async start({ options }) {
        const { init } = await import('./index');
        await init((options as BuilderPackOptions).platforms);
    },
};

export default pack;

import type { PackEntry } from '../core/packs';

const pack: PackEntry = {
    async stop() {
        const mcp = await import('../lib/mcp/mcp');
        await mcp.unregister();
    },
};

export default pack;

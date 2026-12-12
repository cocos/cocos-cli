import type { PackEntry } from '../packs';
import { GlobalPaths } from '../../global';

const pack: PackEntry = {
    async start({ projectPath }) {
        const { initEngine } = await import('./index');
        await initEngine(GlobalPaths.enginePath, projectPath);
        console.log('initEngine success');
    },
};

export default pack;

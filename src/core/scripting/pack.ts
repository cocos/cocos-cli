import type { PackEntry } from '../packs';
import { GlobalPaths } from '../../global';

const pack: PackEntry = {
    // 要在导入资源之前初始化，才能正常导入编译脚本
    async start({ projectPath }) {
        const { Engine } = await import('../engine');
        const { default: scripting } = await import('./index');
        await scripting.initialize(projectPath, GlobalPaths.enginePath, Engine.getConfig().includeModules);

        const { createProgrammingFacet } = await import('./programming/FacetInstance');
        await createProgrammingFacet(Engine.getInfo().typescript.path, scripting.projectPath, Engine.getConfig().includeModules);
    },

    async stop() {
        const { default: scripting } = await import('./index');
        await scripting.close();
    },
};

export default pack;

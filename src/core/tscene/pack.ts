import type { PackEntry } from '../packs';
import { GlobalPaths } from '../../global';

const pack: PackEntry = {
    // A text-format project needs the built-in class metadata and the format defaults before its assets are imported.
    async start({ projectPath }) {
        const { resolveFreshProjectFormatMode } = await import('./format-registry');
        if (resolveFreshProjectFormatMode(projectPath) !== 'text') return;
        const { MetadataProvider } = await import('../metadata');
        await MetadataProvider.prepare({
            projectPath,
            enginePath: GlobalPaths.enginePath,
        }).catch((error) => {
            console.warn('[Metadata] Builtin manifest preparation warning:', error instanceof Error ? error.message : String(error));
        });
        const { prepareFormatDefaults } = await import('./defaults');
        await prepareFormatDefaults({
            projectPath,
            enginePath: GlobalPaths.enginePath,
        }).catch((error) => {
            console.warn('[Metadata] Text scene defaults preparation warning:', error instanceof Error ? error.message : String(error));
        });
    },
};

export default pack;

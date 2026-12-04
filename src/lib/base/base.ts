import utils from '../../core/base/utils';
import { configureExtensionSources, type ExtensionSource } from '../../core/extension-contributions';

export type { ExtensionSource } from '../../core/extension-contributions';

export async function init(projectPath: string, options?: { extensionSources?: readonly ExtensionSource[] }): Promise<void> {
    configureExtensionSources(projectPath, options?.extensionSources);
    utils.Path.register('project', {
        label: '项目',
        path: projectPath,
    });
}


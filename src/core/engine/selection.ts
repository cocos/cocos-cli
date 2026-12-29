import { resolve, relative } from 'path';
import { activateEngine, EngineSelection, getEnginePathOverride, GlobalPaths } from '../../global';

export interface EngineSdkConfiguration {
    path?: string;
    version?: string;
}

const { resolveEngineSelection } = require('../../../workflow/engine-path') as {
    resolveEngineSelection: (root: string, options: { explicitPath?: string; projectRoot?: string; projectConfig?: EngineSdkConfiguration }) => EngineSelection;
};

const { checkEngineCompatibility, describePolicy, readPolicy } = require('../../../workflow/engine-compatibility');
const warned = new Set<string>();

function checkSelection(selection: EngineSelection) {
    const result = checkEngineCompatibility(selection, GlobalPaths.workspace);
    if (result.experimental && !warned.has(selection.path)) {
        console.warn(`[Engine compatibility] Experimental successor engine ${selection.version} at ${selection.path}. Supported: ${describePolicy(readPolicy(GlobalPaths.workspace))}`);
        warned.add(selection.path);
    }
    return activateEngine(selection);
}

export function selectEnginePath(enginePath: string) {
    return checkSelection(resolveEngineSelection(GlobalPaths.workspace, { explicitPath: enginePath }));
}

export interface SelectProjectEngineOptions {
    /**
     * 只读工程里的引擎设置：不打开工程配置，因此不会迁移旧配置、不会建 settings/profile，
     * 也不需要持有工程的占用锁。给只为了预先下载引擎的命令用。
     */
    readOnly?: boolean;
    /**
     * 是否在后台查询登记处的默认引擎。短命令应关掉，否则未完成的请求会拖住进程退出。
     * `doctor` 和 `engine list` 会自己做这次检查。
     */
    notice?: boolean;
}

/** Prepare the project's settings and select the process engine before loading it. */
export async function selectProjectEngine(projectPath?: string, enginePath?: string, options: SelectProjectEngineOptions = {}) {
    const projectRoot = projectPath === undefined ? undefined : resolve(projectPath);
    let projectConfig: EngineSdkConfiguration | undefined;
    if (projectRoot && options.readOnly) {
        const { projectEngineSettings } = require('../../../workflow/engine-diagnostics') as {
            projectEngineSettings(projectRoot: string): EngineSdkConfiguration | undefined;
        };
        projectConfig = projectEngineSettings(projectRoot);
    } else if (projectRoot) {
        const { configurationManager, configurationRegistry } = await import('../configuration');
        await configurationManager.initialize(projectRoot);
        if (relative(resolve(projectRoot, 'settings/cocos.config.json'), await configurationManager.getConfigPath()) !== '') {
            throw new Error('A different project is already initialized in this process; start a new process.');
        }
        const instance = configurationRegistry.getInstances().engineSdk ?? await configurationRegistry.register('engineSdk', { defaults: {} });
        projectConfig = instance.getAll('project');
    }
    const request = { explicitPath: enginePath ?? getEnginePathOverride(), projectRoot, projectConfig };
    // 引擎目录里还没有引擎、又配置了下载源时，先装好基础分包
    const { prepareEngine } = await import('./parts');
    await prepareEngine(request);
    const selection = checkSelection(resolveEngineSelection(GlobalPaths.workspace, request));
    const { newerDefaultEngine, engineUpdateMessage } = require('../../../workflow/engine-update') as {
        newerDefaultEngine(root: string, options: {
            engine: EngineSelection; projectRoot?: string; projectConfig?: EngineSdkConfiguration; explicitPath?: string; defaultRegistry?: string; timeoutMs?: number;
        }): Promise<{ current: string; available: string } | null>;
        engineUpdateMessage(current: string, available: string): string;
    };
    if (options.notice !== false) {
        const { cliInstall } = await import('../../entry/components');
        // 引擎已经能用。登记处慢或连不上时，打开工程不能等这次提示。
        // 没结束的请求会拖住 create 这类短命令退出，所以后台检查只等几秒。
        void newerDefaultEngine(GlobalPaths.workspace, {
            engine: selection, projectRoot, projectConfig, explicitPath: request.explicitPath, defaultRegistry: cliInstall().engineRegistry,
            timeoutMs: 3000,
        }).then(update => {
            if (update && !warned.has(`update:${selection.path}`)) {
                console.warn(engineUpdateMessage(update.current, update.available));
                warned.add(`update:${selection.path}`);
            }
        }).catch(() => undefined);
    }
    return selection;
}

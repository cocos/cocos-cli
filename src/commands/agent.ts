import { resolve } from 'node:path';
import { BaseCommand } from './base';
import { getEnginePathOverride } from '../global';
import { gameSdkArgs, runGameTool } from './tools';

interface InstallOptions {
    project: string;
    sdk?: string;
    host?: string;
    node?: string;
    playwright?: string;
    chrome?: string;
    upgrade?: boolean;
    cleanupLegacy?: boolean;
    useProjectPreview?: boolean;
    withBrowser?: boolean;
}

export class AgentCommand extends BaseCommand {
    register(): void {
        const agent = this.program.command('agent')
            .description('Manage the project Cocos game development Agent');
        agent.command('goal')
            .description('Freeze a game acceptance plan, track its status or verify the current game')
            .helpOption(false).allowUnknownOption().argument('[args...]')
            .action((args: string[]) => {
                const engine = getEnginePathOverride();
                if (engine) args.push('--engine-path', engine);
                runGameTool('scripts/game-goal.cjs', args);
            });
        agent.command('update')
            .description('Check the local Agent bundle or apply the exact update approved by the developer')
            .option('-j, --project <path>', 'Game project directory', '.')
            .option('--confirm <id>', 'Apply the reviewed bundle shown by the startup check')
            .action((options: { project: string; confirm?: string }) => {
                const args = ['--project', resolve(options.project)];
                if (options.confirm !== undefined) args.push('--confirm', options.confirm);
                runGameTool('scripts/agent-update.cjs', args);
            });
        agent.command('install')
            .description('Install the bundled Agent, PinK hooks and Web playtest into an existing game')
            .option('-j, --project <path>', 'Game project directory', '.')
            .option('--host <host>', 'Register project hooks for pink (default), codex or claude')
            .option('--sdk <path>', 'Use the cocos-cli installation at this path for preview builds')
            .option('--node <executable>', 'Override the Node executable for Web builds')
            .option('--playwright <module>', 'Playwright module name or absolute module path')
            .option('--chrome <executable>', 'Chromium executable for Web playtests')
            .option('--use-project-preview', 'Register the existing project-owned JavaScript bench-preview client')
            .option('--with-browser', 'Provision Playwright and Chromium on this computer when missing')
            .option('--upgrade', 'Update distributed files while preserving local customizations')
            .option('--cleanup-legacy', 'With --upgrade, remove unmodified legacy tools after migrating their callers')
            .action((options: InstallOptions) => {
                const args = [resolve(options.project), ...gameSdkArgs(options.sdk)];
                if (options.host !== undefined) args.push('--host', options.host);
                if (options.node) args.push('--node', options.node);
                if (options.playwright) args.push('--playwright', options.playwright);
                if (options.chrome) args.push('--chrome', options.chrome);
                if (options.upgrade) args.push('--upgrade');
                if (options.cleanupLegacy) args.push('--cleanup-legacy');
                if (options.withBrowser) args.push('--with-browser');
                if (options.useProjectPreview) args.push('--use-project-preview');

                runGameTool('setup.cjs', args);
            });
    }
}

export default AgentCommand;

import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { BaseCommand } from './base';
import { getEnginePathOverride, GlobalPaths } from '../global';
import { runGameTool } from './tools';

interface InstallOptions {
    project: string;
    sdk?: string;
    node?: string;
    playwright?: string;
    chrome?: string;
    upgrade?: boolean;
    useProjectPreview?: boolean;
    withBrowser?: boolean;
}

export class AgentCommand extends BaseCommand {
    register(): void {
        const sdk = GlobalPaths.workspace;
        this.program.command('agent')
            .description('Manage the project Cocos game development Agent')
            .command('install')
            .description('Install the bundled Agent, PinK hooks and Web playtest into an existing game')
            .option('-j, --project <path>', 'Game project directory', '.')
            .option('--sdk <path>', 'Use the cocos-cli installation at this path for preview builds')
            .option('--node <executable>', 'Override the Node executable for Web builds')
            .option('--playwright <module>', 'Playwright module name or absolute module path')
            .option('--chrome <executable>', 'Chromium executable for Web playtests')
            .option('--use-project-preview', 'Register the existing project-owned JavaScript bench-preview client')
            .option('--with-browser', 'Provision Playwright and Chromium on this computer when missing')
            .option('--upgrade', 'Update distributed files while preserving local customizations')
            .action((options: InstallOptions) => {
                const args = [resolve(options.project)];
                if (options.node) args.push('--node', options.node);
                if (options.sdk) {
                    args.push('--sdk', resolve(options.sdk));
                } else if (existsSync(join(sdk, 'dist/cli.js'))) {
                    args.push('--default-sdk', sdk);
                }
                const engine = getEnginePathOverride();
                if (engine) args.push('--engine', engine);
                if (options.playwright) args.push('--playwright', options.playwright);
                if (options.chrome) args.push('--chrome', options.chrome);
                if (options.upgrade) args.push('--upgrade');
                if (options.withBrowser) args.push('--with-browser');
                if (options.useProjectPreview) args.push('--use-project-preview');

                runGameTool('setup.cjs', args);
            });
    }
}

export default AgentCommand;

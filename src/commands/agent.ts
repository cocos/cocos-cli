import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { BaseCommand } from './base';
import { getEnginePathOverride, GlobalPaths } from '../global';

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
            .option('--use-project-preview', 'Register the existing project-owned bench-preview.py as the playtest client')
            .option('--with-browser', 'Provision Playwright and Chromium on this computer when missing')
            .option('--upgrade', 'Update distributed files while preserving local customizations')
            .action((options: InstallOptions) => {
                const args = ['-E', '-s', '-B', join(sdk, 'static/game-agent/setup.py'),
                    resolve(options.project)];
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

                const pathKey = Object.keys(process.env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH';
                const path = [dirname(process.execPath), process.env[pathKey]].filter(Boolean).join(delimiter);
                const env = { ...process.env, [pathKey]: path };
                const launchers = process.platform === 'win32' ? [['py', '-3'], ['python']] : [['python3']];
                for (const [executable, ...prefix] of launchers) {
                    const result = spawnSync(executable, [...prefix, ...args], { stdio: 'inherit', env });
                    if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') continue;
                    if (result.error) console.error(result.error.message);
                    process.exitCode = result.status ?? 1;
                    return;
                }
                console.error('Python 3.9 or later is required to install and run the Cocos game development Agent.');
                process.exitCode = 1;
            });
    }
}

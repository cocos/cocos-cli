import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { BaseCommand } from './base';
import { getEnginePathOverride, GlobalPaths } from '../global';

export function gameToolPath(path: string): string {
    return join(GlobalPaths.workspace, 'static/game-tools/cocos-game-development', path);
}

// Installation and inspection share the same fallback even when there is no cocos shim on PATH.
export function gameSdkArgs(sdk?: string, engineOption: '--engine' | '--engine-path' = '--engine'): string[] {
    const args: string[] = [];
    const engine = getEnginePathOverride();
    if (sdk) args.push('--sdk', resolve(sdk));
    else if ((engine && engineOption === '--engine-path') || existsSync(join(GlobalPaths.workspace, 'dist/cli.js'))) {
        args.push('--default-sdk', GlobalPaths.workspace);
    }
    if (engine) args.push(engineOption, engine);
    return args;
}

export function runGameTool(path: string, args: string[]): void {
    const pathKey = Object.keys(process.env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH';
    const searchPath = [dirname(process.execPath), process.env[pathKey]].filter(Boolean).join(delimiter);
    const env = { ...process.env, [pathKey]: searchPath };
    const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', gameToolPath(path), ...args],
        { stdio: 'inherit', env });
    if (result.error) console.error(result.error.message);
    process.exitCode = result.status ?? (result.signal === 'SIGINT' ? 130 : 1);
}

const commands = [
    ['profile', 'game-profile.cjs', 'Identify the game version and the applicable knowledge and build path'],
    ['headless', 'headless.cjs', 'Inspect and verify a live Cocos editor backend without a GUI'],
    ['engine-update', 'engine-update.cjs', 'Check the project SDK and manage incremental engine knowledge'],
    ['capabilities', 'capabilities.cjs', 'Query the capabilities of the installed engine and CLI'],
    ['check-assets', 'check-assets.cjs', 'Validate staged Cocos assets and their metadata'],
    ['check-script', 'check-script.cjs', 'Check TypeScript with the selected Cocos compiler'],
    ['check-effect', 'check-effect.cjs', 'Compile a Cocos Effect with the selected SDK'],
    ['mcp', 'cocos-mcp.cjs', 'Inspect and call tools exposed by a local Cocos MCP backend'],
    ['playtest-gate', 'playtest-gate.cjs', 'Replay a project Web playtest and report its result'],
    ['serve-web', 'serve-web.cjs', 'Serve an existing Web build on the local loopback interface'],
] as const;

export class ToolsCommand extends BaseCommand {
    register(): void {
        const tools = this.program.command('tools').description('Run Cocos development and verification tools');
        for (const [name, script, description] of commands) {
            tools.command(name).description(description).helpOption(false).allowUnknownOption()
                .argument('[args...]')
                .action((args: string[]) => {
                    if (name === 'profile') {
                        args = [...gameSdkArgs(), ...args];
                    } else if (name === 'engine-update' || name === 'capabilities') {
                        args = [...gameSdkArgs(undefined, '--engine-path'), ...args];
                    }
                    if (name === 'playtest-gate') {
                        const engine = getEnginePathOverride();
                        if (this.program.opts().config) args.push('--config', this.program.opts().config);
                        if (engine) args.push('--engine-path', engine);
                    }
                    runGameTool(`scripts/${script}`, args);
                });
        }
        tools.command('playtest').description('Run, serve, or bind an installed project playtest').helpOption(false)
            .allowUnknownOption().argument('[args...]').action((args: string[]) => {
                if (args[0] === 'bind') {
                    runGameTool('web-playtest/request-hook.cjs', args);
                } else if (args.length === 0 || (args.length === 1 && args[0] === '--serve')) {
                    const engine = getEnginePathOverride();
                    runGameTool('hooks/pink-project-preview.cjs', engine ? ['--engine-path', engine, ...args] : args);
                } else {
                    console.log('Usage: cocos tools playtest [--serve | bind <request> <requirement...>]');
                    if (!['--help', '-h'].includes(args[0])) process.exitCode = 2;
                }
            });
    }
}

export default ToolsCommand;

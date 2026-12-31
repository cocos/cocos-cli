import { Command } from 'commander';
import type { BaseCommand } from './base';
import { loadPackContributions } from '../core/packs';

/**
 * 组出 cocos 命令：全局选项，加上本机已有的各个包提供的命令。只注册，不解析命令行。
 * owners 记下每个顶层命令是哪个包提供的，生成入口用的命令清单（workflow/generate-command-manifest.js）时要用。
 */
export function createProgram(): { program: Command; owners: Map<Command, string> } {
    const program = new Command();

    // 全局配置
    program
        .name('cocos')
        .description('Cocos CLI tool for project management and building')
        .version(require('../../package.json').version)
        .option('--debug', 'Enable debug mode')
        .option('--no-interactive', 'Disable interactive mode (for CI)')
        .option('--config <path>', 'Specify config file path')
        .option('--engine-path <path>', 'Select an Engine SDK (overrides project and local defaults)');

    // 全局错误处理。子命令在创建时继承这个设置，所以要在注册命令之前
    program.exitOverride();
    if (process.env.COCOS_CLI_ERROR_FORMAT === 'json') program.configureOutput({ writeErr: () => {} });

    // 注册各包提供的命令
    const owners = new Map<Command, string>();
    for (const { pack, contribution: PackCommand } of loadPackContributions<new (program: Command) => BaseCommand>('commands')) {
        const known = new Set(program.commands);
        new PackCommand(program).register();
        for (const added of program.commands) if (!known.has(added)) owners.set(added, pack);
    }

    program.configureHelp({
        sortSubcommands: true,
        subcommandTerm: (cmd) => cmd.name()
    });
    return { program, owners };
}

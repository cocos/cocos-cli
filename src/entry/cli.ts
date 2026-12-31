#!/usr/bin/env node
/**
 * cocos 命令的入口，npm 装的就是它。
 *
 * 完整的 CLI（源码目录、整包 SDK）里它直接把命令交给运行时。
 * 只装了入口时，它按 commands.json 认命令和参数：帮助、版本不下载任何东西；
 * 真要执行一个命令时，先把这个命令所在的组件、以及 --platform 指的平台组件装好，再把同一份命令行交给装好的运行时。
 */
import { reportStartupFailure } from './startup-error';
import { Command } from 'commander';
import { readFileSync } from 'fs';
import { join } from 'path';
import ComponentCommand from './command';
import { cliInstall, componentsFor, ensureComponents, recordInstall, type CliInstall } from './components';

interface OptionManifest {
    flags: string;
    description: string;
    defaultValue?: unknown;
    mandatory?: boolean;
}

interface CommandManifest {
    name: string;
    /** 提供这个命令的能力包 */
    pack: string;
    description: string;
    aliases: string[];
    allowUnknownOption?: boolean;
    helpOption?: boolean;
    /** 命令名后面的参数写法，例如 "[parts...]" */
    arguments: string;
    options: OptionManifest[];
    commands: CommandManifest[];
}

interface ProgramManifest {
    program: { name: string; description: string; options: OptionManifest[] };
    commands: CommandManifest[];
}

/** 命令清单在编译之后由 workflow/generate-command-manifest.js 从命令类里生成，放在入口代码旁边 */
function readManifest(): ProgramManifest {
    return JSON.parse(readFileSync(join(__dirname, 'commands.json'), 'utf8'));
}

/**
 * 把这条命令交给运行时：加载它的命令行模块，它会解析并执行 process.argv。
 * 运行时在哪个目录要到这时才知道，所以不是静态引用。
 */
function runRuntime(install: CliInstall): void {
    require(join(install.root, 'dist', 'cli.js'));
}

function addOptions(command: Command, options: readonly OptionManifest[]): void {
    for (const option of options) {
        if (option.mandatory) command.requiredOption(option.flags, option.description, option.defaultValue as string | undefined);
        else command.option(option.flags, option.description, option.defaultValue as string | undefined);
    }
}

function addCommand(parent: Command, spec: CommandManifest): void {
    const command = parent.command(spec.arguments ? `${spec.name} ${spec.arguments}` : spec.name).description(spec.description);
    if (spec.aliases.length) command.aliases(spec.aliases);
    // Some tools parse their own options and provide their own help in the runtime.
    if (spec.allowUnknownOption) command.allowUnknownOption();
    if (spec.helpOption === false) command.helpOption(false);
    addOptions(command, spec.options);
    if (spec.commands.length) {
        for (const child of spec.commands) addCommand(command, child);
        return;
    }
    // 必须指定目标平台的命令（构建、生成、运行……）要用到这个平台的组件
    const targetsPlatform = spec.options.some(option => option.mandatory && /--platform </.test(option.flags));
    command.action(async () => {
        const platform: unknown = targetsPlatform ? command.opts().platform : undefined;
        await ensureComponents(await componentsFor([spec.pack], typeof platform === 'string' ? [platform] : []));
        await recordInstall();
        runRuntime(cliInstall());
    });
}

async function main(): Promise<void> {
    const install = cliInstall();
    if (!install.managed) {
        runRuntime(install);
        return;
    }
    const manifest = readManifest();
    const program = new Command();
    if (process.env.COCOS_CLI_ERROR_FORMAT === 'json') {
        program.exitOverride().configureOutput({ writeErr: () => {} });
    }
    program.name(install.command).description(manifest.program.description).version(install.cliVersion);
    addOptions(program, manifest.program.options);
    program.configureHelp({ sortSubcommands: true, subcommandTerm: command => command.name() });
    // 组件管理的命令在入口里，不用下载
    new ComponentCommand(program).register();
    for (const spec of manifest.commands) {
        if (spec.pack !== 'entry') addCommand(program, spec);
    }
    if (!process.argv.slice(2).length) {
        program.outputHelp();
        return;
    }
    await program.parseAsync(process.argv);
}

main().catch(error => {
    if (error?.exitCode === 0) return;
    if (!reportStartupFailure(error)) console.error('Error:', error instanceof Error ? error.message : error);
    process.exit(1);
});

import chalk from 'chalk';
import { resolve } from 'path';
import { BaseCommand } from './base';
import { GlobalPaths } from '../global';
import { cliInstall } from '../entry/components';

/**
 * 查看、预先下载引擎分包。
 * 平时不需要执行：打开工程、构建某个平台时缺的分包会自动下载。给不能在使用时联网的机器提前装好用。
 */
export class EngineCommand extends BaseCommand {
    register(): void {
        const engine = this.program.command('engine')
            .description('Show or download the parts of the engine in use');

        engine.command('list')
            .description('Show which engine parts are installed, without downloading anything')
            .option('-j, --project <path>', 'Use the engine this project selects')
            .option('--json', 'Print one JSON report for automation')
            .action(async (options: { project?: string; json?: boolean }) => {
                const { diagnose, projectEngineSettings } = require('../../workflow/engine-diagnostics');
                const { newerDefaultEngine, engineUpdateMessage } = require('../../workflow/engine-update');
                const explicitPath = this.program.opts().enginePath;
                const report = diagnose(GlobalPaths.workspace, {
                    projectRoot: options.project, explicitPath, defaultRegistry: cliInstall().engineRegistry,
                });
                if (report.engine) {
                    let projectConfig;
                    try { projectConfig = options.project ? projectEngineSettings(options.project) : undefined; }
                    catch { projectConfig = undefined; }
                    const update = await newerDefaultEngine(GlobalPaths.workspace, {
                        engine: report.engine, projectRoot: options.project, projectConfig, explicitPath,
                        defaultRegistry: cliInstall().engineRegistry,
                    });
                    if (update) {
                        report.engineUpdate = { current: update.current, available: update.available };
                        report.warnings.push(engineUpdateMessage(update.current, update.available));
                    }
                }
                // 引擎在、但没能读出分包的状态：这是错误，不能当成“完整的引擎”
                // 还没装默认引擎、并且已经配置了下载源时，列表成功返回：引擎会在第一次打开工程时下载
                // 没有下载源时 report.ok 仍是 false，列表失败：这时打开工程也不会下载
                const pending = !report.engine && !!report.enginePending && !!report.ok;
                const failed = !!report.partsError || (!report.engine && !pending);
                if (options.json) {
                    console.log(JSON.stringify({
                        engine: report.engine, enginePending: !!report.enginePending, engineUpdate: report.engineUpdate ?? null,
                        parts: report.parts, partsError: report.partsError, warnings: report.warnings,
                        errors: report.partsError ? [report.partsError] : report.engine || pending ? [] : report.errors,
                    }, null, 2));
                } else if (!report.engine) {
                    const messages = pending ? report.warnings : [...report.errors, ...report.warnings];
                    if (pending && !messages.length) console.log('No engine is installed yet. It is downloaded when a project is first opened.');
                    else for (const message of messages) console.log(message);
                } else if (report.partsError) {
                    console.log(`Engine: ${report.engine.version} (${report.engine.path})`);
                    console.log(`Cannot inspect the engine parts: ${report.partsError}`);
                    for (const warning of report.warnings) console.log(`Warning: ${warning}`);
                } else {
                    console.log(`Engine: ${report.engine.version} (${report.engine.path})`);
                    if (!report.parts) {
                        console.log('This engine directory is used as a whole; nothing is downloaded into it.');
                    } else {
                        console.log(`Registry: ${report.parts.registry ?? 'not configured'}`);
                        for (const name of report.parts.installed) console.log(`  ${chalk.green('installed')}      ${name}`);
                        for (const name of report.parts.notInstalled) console.log(`  ${chalk.gray('not installed')}  ${name}`);
                    }
                    for (const warning of report.warnings) console.log(`Warning: ${warning}`);
                }
                process.exitCode = failed ? 1 : 0;
            });

        engine.command('install [parts...]')
            .description('Download engine parts ahead of use; without arguments, only the parts every project needs')
            .option('-j, --project <path>', 'Use the engine this project selects')
            .option('-p, --platform <platform...>', 'Install what building these target platforms needs')
            .option('--all', 'Install every part published for this machine')
            .action(async (parts: string[], options: { project?: string; platform?: string[]; all?: boolean }) => {
                try {
                    const { selectProjectEngine } = await import('../core/engine/selection');
                    // 引擎还没装的话，这一步会先装好基础分包。只读工程里的引擎设置：
                    // 不打开工程配置，不迁移旧配置，也不碰工程的占用锁
                    const selection = await selectProjectEngine(options.project ? resolve(options.project) : undefined, undefined, { readOnly: true, notice: false });
                    const { describeEngineParts, enginePartsCatalog, enginePartsForPlatform, ensureEngineParts } = await import('../core/engine/parts');
                    console.log(`Engine: ${selection.version} (${selection.path})`);
                    if (!describeEngineParts(selection.path).managed) {
                        console.log('This engine directory is used as a whole; nothing is downloaded into it.');
                        return;
                    }
                    const catalog = enginePartsCatalog();
                    const names = options.all ? Object.keys(catalog.parts) : [...parts, ...(options.platform ?? []).flatMap(enginePartsForPlatform)];
                    const requested = [...new Set(names.length ? names : catalog.base)];
                    const installed = await ensureEngineParts(requested, { ifAvailable: !!options.all });
                    console.log(installed.length
                        ? chalk.green(`✓ Installed engine parts: ${installed.join(', ')}`)
                        : `Nothing to install: ${options.all ? 'every engine part published for this machine is' : `${requested.join(', ')} and the parts they need are`} already in place.`);
                } catch (error) {
                    console.error(chalk.red('Failed to install engine parts:'), error instanceof Error ? error.message : error);
                    process.exit(1);
                }
            });
    }
}

export default EngineCommand;

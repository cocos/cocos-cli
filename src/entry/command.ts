import type { Command } from 'commander';
import { availableComponents, cliInstall, componentsFor, describeComponents, describeOtherClients, ensureComponents, unprovidedPlatforms } from './components';
import { megabytes } from './store';

/**
 * 查看、预先下载 CLI 组件。
 * 平时不需要执行：执行哪个命令，缺的组件会自动下载。给不能在使用时联网的机器提前装好用。
 */
export class ComponentCommand {
    constructor(private program: Command) {}

    register(): void {
        const component = this.program.command('component')
            .description('Show or download the components of this CLI');

        component.command('list')
            .description('Show which CLI components are installed, without downloading any of them')
            .option('--json', 'Print one JSON report for automation')
            .action(async (options: { json?: boolean }) => {
                try {
                    const report = await describeComponents();
                    if (options.json) {
                        console.log(JSON.stringify(report, null, 2));
                        return;
                    }
                    console.log(`CLI: ${report.cliVersion} (${report.root})`);
                    if (!report.managed) {
                        console.log('This CLI is a complete install; no components are downloaded into it.');
                        return;
                    }
                    console.log(`Registry: ${report.registry ?? 'not configured'}`);
                    console.log(`Client: ${report.partner}`);
                    const width = Math.max(...report.components.map(item => item.name.length));
                    for (const item of report.components) {
                        const size = item.bytes === undefined ? 'not published for this machine' : megabytes(item.bytes);
                        const state = item.outdated ? 'outdated     ' : item.installed ? 'installed    ' : 'not installed';
                        console.log(`  ${state}  ${item.name.padEnd(width)}  ${size.padStart(9)}  ${item.title}`);
                    }
                    if (report.components.some(item => item.outdated)) {
                        console.log(`Outdated: the registry has a newer release of that platform package. Run: ${cliInstall().command} component install <component>`);
                    }
                } catch (error) {
                    console.error('Failed to list CLI components:', error instanceof Error ? error.message : error);
                    process.exitCode = 1;
                }
            });

        component.command('install [components...]')
            .description('Download CLI components ahead of use, together with the components they need; brings installed platform packages up to the registry\'s current release')
            .option('-p, --platform <platform...>', 'Install what building these target platforms needs')
            .option('--all', 'Install every component published for this machine')
            .action(async (components: string[], options: { platform?: string[]; all?: boolean }) => {
                try {
                    const install = cliInstall();
                    console.log(`CLI: ${install.cliVersion} (${install.root})`);
                    if (!install.managed) {
                        console.log('This CLI is a complete install; no components are downloaded into it.');
                        return;
                    }
                    // 写错的、下载源没有的平台要说出来：和别的平台写在一起时不能当作没看见，否则准备离线机器的人到构建时才发现
                    const { unknown, provided, otherClients } = options.all
                        ? { unknown: [], provided: [], otherClients: [] } : await unprovidedPlatforms(options.platform ?? []);
                    if (unknown.length) {
                        console.error(`The registry has no CLI component for the target platform${unknown.length > 1 ? 's' : ''} ${unknown.join(', ')}. Nothing was installed. `
                            + (provided.length ? `Platforms it provides: ${provided.join(', ')}.` : 'It provides no target platform.')
                            + (otherClients.length ? ` ${describeOtherClients(otherClients, install)}` : ''));
                        process.exitCode = 1;
                        return;
                    }
                    const requested = options.all
                        ? await availableComponents()
                        : [...new Set([...components, ...await componentsFor([], options.platform ?? [])])];
                    if (!requested.length) {
                        console.error(options.all
                            ? `The registry publishes no CLI component that can be installed on this machine. See: ${install.command} component list`
                            : `Name the components or target platforms to install, or pass --all. See: ${install.command} component list`);
                        process.exitCode = 1;
                        return;
                    }
                    // 明确要求安装时，装着的加密平台包也换成下载源现在登记的那一份
                    const installed = await ensureComponents(requested, install, { update: true });
                    console.log(installed.length
                        ? `Installed CLI components: ${installed.join(', ')}`
                        : `Nothing to install: ${options.all ? 'every CLI component published for this machine is' : `${requested.join(', ')} and the components they need are`} already in place.`);
                } catch (error) {
                    console.error('Failed to install CLI components:', error instanceof Error ? error.message : error);
                    process.exitCode = 1;
                }
            });
    }
}

export default ComponentCommand;

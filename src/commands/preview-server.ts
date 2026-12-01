import chalk from 'chalk';
import { BaseCommand } from './base';
import { cliInstall } from '../entry/components';

/** 收到停止的要求后，最多等这么久让工程正常关闭，超过就直接退出 */
const SHUTDOWN_TIMEOUT_MS = 20000;

/**
 * 预览服务的两个命令：start-preview-server 启动并一直运行，stop-preview-server 从别的终端把它停掉。
 * 启动的只是服务，不会打开浏览器；预览页面的地址在启动完成后打印出来。
 */
export class PreviewServerCommand extends BaseCommand {
    register(): void {
        this.program
            .command('start-preview-server')
            .description('Start a server that runs the project in a browser; it keeps running until it is stopped')
            .requiredOption('-j, --project <path>', 'Path to the Cocos project (required)')
            .option('-p, --port <number>', 'Port to listen on; the next free port is used when this one is taken', '7456')
            .action(async (options: { project: string; port: string }) => {
                const project = this.validateProjectPath(options.project);
                const port = Number(options.port);
                if (!Number.isInteger(port) || port < 1 || port > 65535) {
                    console.error(chalk.red('Error: Invalid port number. Port must be between 1 and 65535.'));
                    process.exit(1);
                }
                try {
                    await this.start(project, port);
                } catch (error) {
                    console.error(chalk.red('Failed to start the preview server'));
                    console.error(error);
                    process.exit(1);
                }
            });

        this.program
            .command('stop-preview-server')
            .description('Stop the preview server that start-preview-server is running for a project')
            .requiredOption('-j, --project <path>', 'Path to the Cocos project (required)')
            .action(async (options: { project: string }) => {
                const project = this.validateProjectPath(options.project);
                try {
                    const { findPreviewServer } = await import('../core/preview-server/instance');
                    const running = await findPreviewServer(project);
                    if (!running) {
                        console.log('No preview server is running for this project.');
                        process.exit(0);
                    }
                    const { stopProjectBackend } = await import('../core/project-backend/client');
                    await stopProjectBackend(running);
                    console.log(chalk.green(`✓ Preview server stopped (${running.previewUrl ?? running.url}, pid ${running.pid})`));
                    process.exit(0);
                } catch (error) {
                    console.error(chalk.red('Failed to stop the preview server:'), error instanceof Error ? error.message : error);
                    process.exit(1);
                }
            });
    }

    private async start(project: string, port: number): Promise<void> {
        const command = cliInstall().command;
        const { findPreviewServer, recordPreviewServer, forgetPreviewServer } = await import('../core/preview-server/instance');
        const running = await findPreviewServer(project);
        if (running) {
            console.error(chalk.red(`A preview server is already running for this project: ${running.previewUrl ?? running.url} (pid ${running.pid})`));
            console.error(`Stop it first: ${command} stop-preview-server --project ${JSON.stringify(project)}`);
            process.exit(1);
        }

        const { default: Launcher } = await import('../core/launcher');
        const launcher = new Launcher(project);
        const { currentProjectOwnership } = await import('../core/project-backend/ownership');
        let stopping: Promise<void> | undefined;
        // 关工程、关 HTTP 服务、删掉留在工程里的记录，然后退出。多次要求停止只做一次
        const stop = (reason: string) => stopping ??= (async () => {
            console.log(`Stopping the preview server (${reason})...`);
            const deadline = setTimeout(() => {
                console.error(chalk.red(`The preview server did not shut down within ${SHUTDOWN_TIMEOUT_MS / 1000} seconds; exiting anyway.`));
                process.exit(1);
            }, SHUTDOWN_TIMEOUT_MS);
            deadline.unref();
            let code = 0;
            // 关工程的时候会放掉这个进程的身份，先取出来，后面删记录要核对
            const lease = await currentProjectOwnership().catch(() => undefined);
            try {
                await launcher.close();
            } catch (error) {
                console.error(chalk.red('The preview server did not shut down cleanly:'), error);
                code = 1;
            }
            if (lease) await forgetPreviewServer(lease.descriptor).catch(() => undefined);
            console.log('Preview server stopped.');
            process.exit(code);
        })();
        // 启动要一阵子，这期间按 Ctrl+C 也要把已经启动的部分关掉。
        // 处理函数要一直挂着：依赖里的 signal-exit 发现没有别的处理函数时会把信号重新发给自己，关到一半进程就没了
        let signals = 0;
        for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
            process.on(signal, () => {
                if (++signals > 1) {
                    console.error(chalk.red('Stopped before the preview server finished shutting down.'));
                    process.exit(1);
                }
                void stop(signal);
            });
        }

        try {
            await launcher.startup(port, { packs: ['preview-server'] });
        } catch (error) {
            if (!stopping) throw error;
        }
        if (stopping) return stopping;
        const { getServerUrl } = await import('../server');
        const lease = (await currentProjectOwnership())!;
        const previewUrl = getServerUrl();
        // stop-preview-server 走控制端口要求关闭，和按 Ctrl+C 走同一条路
        lease.onShutdown(() => stop('stop-preview-server'));
        await lease.publish({ previewUrl });
        await recordPreviewServer(lease.descriptor);

        console.log(chalk.green('✓ Preview server started'));
        console.log(`${chalk.blueBright('Preview URL: ')}${chalk.underline.cyan(previewUrl)}`);
        console.log(chalk.gray('Reload the page to pick up changes made to the project.'));
        console.log(chalk.yellow(`Press Ctrl+C to stop, or run: ${command} stop-preview-server --project ${JSON.stringify(project)}`));
    }
}

export default PreviewServerCommand;

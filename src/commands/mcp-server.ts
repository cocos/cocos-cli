import { reportStartupFailure, withStartupCode } from '../entry/startup-error';
import chalk from 'chalk';
import { BaseCommand, CommandUtils } from './base';
import { startServer } from '../mcp/start-server';
import { importPackModule } from '../core/packs';

/**
 * MCP Server 命令类
 */
export class McpServerCommand extends BaseCommand {
    register(): void {
        this.program
            .command('start-mcp-server')
            .description('Start MCP (Model Context Protocol) server for Cocos project')
            .requiredOption('-j, --project <path>', 'Path to the Cocos project (required)')
            .option('-p, --port <number>', 'Port number for the MCP server', '9527')
            .option('--scene-session-file <path>', 'Write a shared scene connection descriptor for a separate editor process')
            .option('--scene-session-origin <origin>', 'Allow this editor WebView origin to connect to the shared scene session')
            .option('--scene-worker <mode>', 'Scene worker policy: auto (default) starts it on demand for text-format projects and with the server otherwise; eager always starts it with the server; lazy always starts it on demand. Env: COCOS_SCENE_WORKER')
            .option('--scene-idle-ms <ms>', 'Idle time before an on-demand scene worker is stopped; 0 never stops it. Default: 180000. Maximum: 2147483647. Env: COCOS_SCENE_IDLE_MS')
            .action(async (options: any) => {
                try {
                    const resolvedPath = this.validateProjectPath(options.project);
                    const port = Number(options.port);

                    // 验证端口号
                    if (!/^\d+$/.test(options.port) || port < 1 || port > 65535) {
                        const message = 'Invalid port number. Port must be between 1 and 65535.';
                        if (!reportStartupFailure({ code: 'INVALID_PORT', message })) console.error(chalk.red('Error: ' + message));
                        process.exit(1);
                    }

                    // Validate the policy before importing the project.
                    const { parseSceneWorkerPolicyInput } = await importPackModule<typeof import('../core/scene/main-process/lifecycle')>('scene', 'core/scene/main-process/lifecycle');
                    try {
                        parseSceneWorkerPolicyInput({ mode: options.sceneWorker, idleMs: options.sceneIdleMs });
                    } catch (error) {
                        if (!reportStartupFailure(withStartupCode(error, 'INVALID_SCENE_WORKER_POLICY'))) {
                            console.error(chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`));
                        }
                        process.exit(1);
                    }

                    CommandUtils.showMcpServerInfo(resolvedPath, port);
                    // 启动 MCP 服务器
                    await startServer(resolvedPath, port, {
                        sceneSessionFile: options.sceneSessionFile,
                        sceneSessionOrigin: options.sceneSessionOrigin,
                        sceneWorker: options.sceneWorker,
                        sceneIdleMs: options.sceneIdleMs,
                    });

                    // 保持进程运行
                    process.stdin.resume();
                } catch (error) {
                    if (!reportStartupFailure(error)) {
                        console.error(chalk.red('Failed to start MCP server'));
                        console.error(error);
                    }
                    process.exit(1);
                }
            });
    }
}

export default McpServerCommand;

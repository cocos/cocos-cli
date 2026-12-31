import { reportStartupFailure } from '../entry/startup-error';
import { Command } from 'commander';
import { join, resolve } from 'path';
import { existsSync, readFileSync } from 'fs';
import chalk from 'chalk';

/**
 * 命令基类
 */
export abstract class BaseCommand {
    protected program: Command;

    constructor(program: Command) {
        this.program = program;
    }

    /**
     * 注册命令
     */
    abstract register(): void;

    /**
     * 验证项目路径
     */
    protected validateProjectPath(projectPath: string): string {
        const resolvedPath = resolve(projectPath);
        if (!existsSync(resolvedPath)) {
            const message = `Project path does not exist: ${resolvedPath}`;
            if (!reportStartupFailure({ code: 'PROJECT_NOT_FOUND', message, path: resolvedPath })) console.error(chalk.red('Error: ' + message));
            process.exit(1);
        }

        // 检查是否是有效的 Cocos 项目
        const packageJsonPath = join(resolvedPath, 'package.json');
        if (!existsSync(packageJsonPath)) {
            const message = `Not a valid Cocos project: ${resolvedPath}`;
            if (!reportStartupFailure({ code: 'PROJECT_INVALID', message, path: resolvedPath })) {
                console.error(chalk.red('Error: ' + message));
                console.error(chalk.yellow('Expected to find package.json in the project directory.'));
            }
            process.exit(1);
        }

        return resolvedPath;
    }

    protected readLocalConfigProject(): string | undefined {
        const configPath = resolve('config.local.json');
        if (!existsSync(configPath)) return undefined;
        try {
            const config = JSON.parse(readFileSync(configPath, 'utf-8'));
            return config.project;
        } catch {
            console.warn(chalk.yellow('Warning: Failed to parse config.local.json'));
            return undefined;
        }
    }

    /**
     * 获取全局选项
     */
    protected getGlobalOptions(): any {
        // TODO 需要修改为全局的配置系统
        return this.program.opts();
    }
}

/**
 * 命令工具函数
 */
export class CommandUtils {
    /**
     * 显示构建信息
     */
    static showBuildInfo(projectPath: string, platform: string): void {
        console.log(chalk.blue('Building project...'));
        console.log(chalk.gray(`Project: ${projectPath}`));
        console.log(chalk.gray(`Platform: ${platform}`));
    }

    /**
     * 显示 MCP 服务器信息
     */
    static showMcpServerInfo(projectPath: string, port: number): void {
        console.log(chalk.blue('MCP Server Configuration'));
        console.log(chalk.blue('========================'));
        console.log(chalk.gray(`Project: ${projectPath}`));
        console.log(chalk.gray(`Port: ${port}`));
        console.log('');
    }
}

/**
 * 命令模块导出
 */

import { BuildCommand } from './build';
import { McpServerCommand } from './mcp-server';
import { CreateCommand } from './create';
import { MakeCommand } from './make';
import { RunCommand } from './run';
import { UploadCommand } from './upload';
import { PublishCommand } from './publish';
import { ValidateCommand } from './validate';
import { SceneCommand } from './scene';

export { BaseCommand, CommandUtils } from './base';
export { BuildCommand } from './build';
export { McpServerCommand } from './mcp-server';
export { CreateCommand } from './create';
export { MakeCommand } from './make';
export { RunCommand } from './run';
export { UploadCommand } from './upload';
export { PublishCommand } from './publish';
export { ValidateCommand } from './validate';
export { SceneCommand } from './scene';

/**
 * 所有命令类的类型
 */
export type CommandClass =
    | BuildCommand
    | McpServerCommand
    | CreateCommand
    | MakeCommand
    | RunCommand
    | UploadCommand
    | PublishCommand
    | ValidateCommand
    | SceneCommand;

/**
 * 命令注册器
 */
export class CommandRegistry {
    private commands: CommandClass[] = [];

    /**
     * 注册命令
     */
    register(command: CommandClass): void {
        this.commands.push(command);
    }

    /**
     * 注册所有命令
     */
    registerAll(): void {
        this.commands.forEach(command => command.register());
    }

    /**
     * 获取所有命令
     */
    getAllCommands(): CommandClass[] {
        return [...this.commands];
    }
}

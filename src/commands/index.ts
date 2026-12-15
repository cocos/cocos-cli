/**
 * 命令模块导出
 */

import type { BaseCommand } from './base';

export { BaseCommand, CommandUtils } from './base';

/**
 * 所有命令类的类型。具体的命令由各个包提供，见 core/packs/packs.json 里的 commands
 */
export type CommandClass = BaseCommand;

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

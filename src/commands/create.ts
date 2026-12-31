import chalk from 'chalk';
import { resolve } from 'path';
import { existsSync } from 'fs';
import { BaseCommand } from './base';
import { ProjectType } from '../core/project/@types/public';

/**
 * Create 命令类
 */
export class CreateCommand extends BaseCommand {
    register(): void {
        this.program
            .command('create')
            .description('Create a new Cocos project')
            .requiredOption('-j, --project <path>', 'Target directory to create the project (required)')
            .option('-t, --type <type>', 'Project type (2d or 3d)', '3d')
            .option('--scene-format <format>', 'Scene/prefab format (text or json; default: json; COCOS_PROJECT_SCENE_FORMAT=text also selects text)')
            .action(async (options: any) => {
                try {
                    const targetPath = resolve(options.project);
                    const type = (options.type === '2d' ? '2d' : '3d');
                    const rawFormat = typeof options.sceneFormat === 'string' ? options.sceneFormat.trim().toLowerCase() : undefined;
                    if (rawFormat !== undefined && rawFormat !== 'text' && rawFormat !== 'json') {
                        console.error(chalk.red(`Invalid --scene-format "${options.sceneFormat}": expected "text" or "json".`));
                        process.exit(1);
                    }
                    const sceneFormat = rawFormat as 'text' | 'json' | undefined;

                    console.log(chalk.blue('Creating project...'));
                    console.log(chalk.gray(`Path: ${targetPath}`));
                    console.log(chalk.gray(`Type: ${type}`));
                    if (sceneFormat) {
                        console.log(chalk.gray(`Scene format: ${sceneFormat}`));
                    }

                    // 如果目标路径已存在，仅提示，不强制失败（交由底层处理器决定）
                    if (existsSync(targetPath)) {
                        console.log(chalk.yellow('Warning: target path already exists, will try to create inside it.'));
                    }

                    const { CocosAPI } = await import('../api/index');
                    const ok = await CocosAPI.createProject(targetPath, type as ProjectType, sceneFormat);
                    if (ok) {
                        console.log(chalk.green('✓ Project created successfully!'));
                        console.log(chalk.gray('Next steps:'));
                        console.log(`  cd ${targetPath}`);
                        console.log('  cocos create --project .');
                    } else {
                        console.error(chalk.red('✗ Failed to create project.'));
                        process.exit(1);
                    }
                } catch (error) {
                    console.error(chalk.red('Failed to create project:'), error);
                    process.exit(1);
                }
            });
    }
}



export default CreateCommand;

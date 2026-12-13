import chalk from 'chalk';
import { resolve } from 'node:path';
import { resolveEngineIdentity } from '../core/metadata';
import { prepareFormatDefaults } from '../core/tscene/defaults';
import { convertAssets, ConvertFormat } from '../core/tscene/convert';
import { BaseCommand } from './base';

export class SceneCommand extends BaseCommand {
    register(): void {
        const sceneCmd = this.program
            .command('scene')
            .alias('tscene')
            .description('Convert scene and prefab assets between text (.tscene/.tprefab) and JSON (.scene/.prefab)');

        sceneCmd
            .command('convert [target]')
            .description('Convert scene/prefab assets between text (.tscene/.tprefab) and JSON (.scene/.prefab)')
            .option('-j, --project <path>', 'Project path (defaults to current working directory)')
            .option('--to <format>', 'Target format: text or json')
            .option('--out <path>', 'Output file or directory')
            .option('--in-place', 'Convert files in place preserving .meta UUIDs', false)
            .option('--dry-run', 'Preview conversion without writing changes', false)
            .option('--quantize', 'Round floating-point transform values during whole-project migration', false)
            .option('--json', 'Output machine-readable JSON', false)
            .action(async (
                target: string | undefined,
                options: {
                    project?: string;
                    to?: string;
                    out?: string;
                    inPlace?: boolean;
                    dryRun?: boolean;
                    quantize?: boolean;
                    json?: boolean;
                },
            ) => {
                const rawProject = options.project ?? this.readLocalConfigProject() ?? process.cwd();
                const projectPath = this.validateProjectPath(rawProject);
                const globalOpts = this.getGlobalOptions();
                const enginePath = globalOpts.enginePath
                    ? resolve(globalOpts.enginePath)
                    : resolveEngineIdentity({ projectPath }).enginePath;

                if (options.to && options.to !== 'text' && options.to !== 'json') {
                    const msg = `--to must be "text" or "json", got ${JSON.stringify(options.to)}`;
                    if (options.json) console.log(JSON.stringify({ status: 'error', message: msg }, null, 2));
                    else console.error(chalk.red(msg));
                    process.exit(1);
                }

                if (options.inPlace && options.out) {
                    const msg = '--out and --in-place are mutually exclusive';
                    if (options.json) console.log(JSON.stringify({ status: 'error', message: msg }, null, 2));
                    else console.error(chalk.red(msg));
                    process.exit(1);
                }

                try {
                    await prepareFormatDefaults({ projectPath, enginePath });
                } catch (error) {
                    const msg = error instanceof Error ? error.message : String(error);
                    if (options.json) console.log(JSON.stringify({ status: 'error', message: msg }, null, 2));
                    else console.error(chalk.red(msg));
                    process.exit(1);
                }

                const result = convertAssets(
                    { projectPath, enginePath },
                    {
                        target,
                        out: options.out,
                        to: options.to as ConvertFormat | undefined,
                        inPlace: Boolean(options.inPlace),
                        dryRun: Boolean(options.dryRun),
                        quantize: Boolean(options.quantize),
                    },
                );

                if (options.json) {
                    console.log(JSON.stringify(result, null, 2));
                } else if (result.text !== undefined && !options.out) {
                    process.stdout.write(result.text);
                } else if (result.status === 'error' || result.status === 'not-found') {
                    console.error(chalk.red(`Error: ${result.message ?? 'Conversion failed'}`));
                    for (const f of result.files) {
                        if (f.status === 'error') console.error(chalk.red(`  ${f.from}: ${f.message}`));
                    }
                } else {
                    const suffix = options.dryRun ? ' (dry-run)' : '';
                    console.log(chalk.green(`Converted ${result.files.length} file(s)${suffix} [${result.status}]`));
                    for (const f of result.files) {
                        console.log(chalk.gray(`  ${f.from} -> ${f.to ?? '(stdout)'} [${f.status}]`));
                    }
                }

                if (result.status === 'error' || result.status === 'not-found') process.exit(1);
            });
    }
}

export default SceneCommand;

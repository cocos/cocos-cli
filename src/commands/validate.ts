import chalk from 'chalk';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { resolveEngineIdentity } from '../core/metadata';
import { prepareFormatDefaults } from '../core/tscene/defaults';
import { validate, validateStrict, ValidationResult } from '../core/tscene/validation';
import { BaseCommand } from './base';

function printValidationText(result: ValidationResult): void {
    if (result.status === 'error') {
        console.error(chalk.red(`Error: ${result.message}`));
        if (result.files?.length) {
            for (const f of result.files) console.error(chalk.gray(`  - ${f}`));
        }
        return;
    }

    for (const file of result.files) {
        for (const diag of file.diagnostics) {
            const loc = diag.line !== null && diag.column !== null ? `:${diag.line}:${diag.column}` : '';
            const tag = diag.severity === 'error' ? chalk.red(diag.code) : chalk.yellow(diag.code);
            const ptr = diag.pointer ? chalk.gray(` (${diag.pointer})`) : '';
            console.log(`${tag} ${file.file}${loc}${ptr} ${diag.message}${diag.fixable ? ' (fixable)' : ''}`);
            if (diag.candidates?.length) {
                console.log(chalk.gray(`     candidates: ${diag.candidates.join(', ')}`));
            }
        }
    }

    const { files, errors, warnings, incomplete } = result.summary;
    const summaryLine = `Validated ${files} file(s): ${errors} error(s), ${warnings} warning(s)${incomplete ? `, ${incomplete} incomplete` : ''} [${result.status}]`;
    if (result.status === 'invalid') console.error(chalk.red(summaryLine));
    else if (result.status === 'incomplete') console.log(chalk.yellow(summaryLine));
    else console.log(chalk.green(summaryLine));

    if (result.status === 'incomplete') {
        for (const file of result.files) {
            for (const item of file.coverage.unchecked) {
                console.log(chalk.gray(`  unchecked (${file.file} / ${item.rule}): ${item.reason}`));
            }
        }
    }

    if (result.fixes && result.fixes.length > 0) {
        console.log(chalk.cyan(`Applied ${result.fixes.length} fix(es).`));
    }
}

export class ValidateCommand extends BaseCommand {
    register(): void {
        this.program
            .command('validate [files...]')
            .description('Validate .tscene/.tprefab/.scene/.prefab/.mtl/.anim files without booting the engine')
            .option('-j, --project <path>', 'Project path (defaults to current working directory)')
            .option('--fix', 'Apply deterministic fixes (including anchoring .meta aliases)', false)
            .option('--strict', 'Prepare engine metadata and escalate unresolved user script unknowns', false)
            .option('--require-complete', 'Exit with code 2 when overall validation status is incomplete', false)
            .option('--json', 'Output machine-readable JSON', false)
            .action(async (files: string[], options: { project?: string; fix?: boolean; strict?: boolean; requireComplete?: boolean; json?: boolean }) => {
                const rawProject = options.project ?? this.readLocalConfigProject() ?? process.cwd();
                const projectPath = this.validateProjectPath(rawProject);
                const globalOpts = this.getGlobalOptions();
                const enginePath = globalOpts.enginePath
                    ? resolve(globalOpts.enginePath)
                    : resolveEngineIdentity({ projectPath }).enginePath;

                const validateOpts = {
                    projectPath,
                    enginePath: existsSync(enginePath) ? enginePath : undefined,
                    files: files.length > 0 ? files : undefined,
                    fix: Boolean(options.fix),
                };

                try {
                    await prepareFormatDefaults({ projectPath, enginePath: validateOpts.enginePath });
                } catch (error) {
                    const msg = error instanceof Error ? error.message : String(error);
                    if (options.json) console.log(JSON.stringify({ status: 'error', message: msg }, null, 2));
                    else console.error(chalk.red(msg));
                    process.exit(1);
                }

                const result = options.strict ? await validateStrict(validateOpts) : validate(validateOpts);

                if (options.json) {
                    console.log(JSON.stringify(result, null, 2));
                } else {
                    printValidationText(result);
                }

                if (result.status === 'error' || result.status === 'invalid') {
                    process.exit(1);
                }
                if (options.requireComplete && result.status === 'incomplete') {
                    process.exit(2);
                }
            });
    }
}

export default ValidateCommand;

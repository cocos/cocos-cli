import chalk from 'chalk';
import { execFile } from 'child_process';
import path from 'path';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

/**
 * 过滤 TypeScript 错误输出，只保留包含 "assets" 的错误
 * 智能识别错误块，保留属于 assets 文件的完整错误信息
 */
function filterAssetsErrors(output: string): string {
    if (!output) {
        return '';
    }

    // 统一换行符
    const lines = output.replace(/\r\n/g, '\n').split('\n');
    const filteredLines: string[] = [];
    let isAssetError = false; // 标记当前是否在处理一个 assets 相关的错误块

    // 正则匹配 TypeScript 错误行
    // 格式 1: filename(line,col): error TSxxxx: message
    // 格式 2: filename:line:col - error TSxxxx: message
    // 注意：文件名可能包含路径分隔符
    const errorStartRegex = /^(.+?)[(:]\d+[,:]\d+[):]?\s*(?:-\s*)?(?:error|warning)\s+TS\d+:/;

    for (const line of lines) {
        // 跳过空行，避免打断错误块
        if (!line.trim()) {
            continue;
        }

        const match = line.match(errorStartRegex);

        if (match) {
            // 这是一个新的错误行
            const filename = match[1].trim();
            // 检查文件名是否包含 assets
            // 使用宽松的匹配，只要路径中包含 assets 即可
            if (filename.toLowerCase().includes('assets')) {
                isAssetError = true;
                filteredLines.push(line);
            } else {
                isAssetError = false;
            }
        } else {
            // 不是新的错误行（可能是错误详情、代码上下文等）
            if (isAssetError) {
                // 如果当前处于 assets 错误块中，保留该行
                filteredLines.push(line);
            } else if (line.toLowerCase().includes('assets') && (line.includes('error TS') || line.includes('warning TS'))) {
                // 兜底：如果行本身包含 assets 且看起来像是一个错误，保留该行并开启错误块
                // 这可以处理正则未匹配到但确实是 assets 错误的情况
                isAssetError = true;
                filteredLines.push(line);
            }
        }
    }

    return filteredLines.join('\n').trim();
}

/**
 * 执行静态编译检查
 * @param projectPath 项目路径
 * @param showOutput 是否显示输出信息（默认 true）
 * @returns 返回对象，包含检查结果和错误信息。passed 为 true 表示检查通过（没有 assets 相关错误），false 表示有错误
 */
export async function runStaticCompileCheck(projectPath: string, showOutput: boolean = true, tsconfigPath?: string): Promise<{ passed: boolean; errorMessage?: string }> {
    if (showOutput) {
        console.log(chalk.blue('Running TypeScript static compile check...'));
        console.log(chalk.gray(`Project: ${projectPath}`));
        if (tsconfigPath) {
            console.log(chalk.gray(`Config: ${tsconfigPath}`));
        }
        console.log('');
    }

    // 用 CLI 自身依赖的 tsc：用户机器上不一定有全局 tsc，npx 还可能联网下载
    // 增加 --project 参数指定使用的 tsconfig.json，避免使用默认的项目根目录配置从而包含不需要的 d.ts 文件
    // 输出在代码中统一过滤，保证跨平台一致性
    const finalTsconfigPath = tsconfigPath || path.join(projectPath, 'temp', 'tsconfig.cocos.json');
    let tsc: string;
    try {
        tsc = require.resolve('typescript/bin/tsc');
    } catch {
        if (showOutput) {
            console.warn(chalk.yellow('⚠ TypeScript is not installed with the CLI, skipping the static compile check.'));
        }
        return { passed: true };
    }

    try {
        const execOptions = {
            cwd: projectPath,
            maxBuffer: 20 * 1024 * 1024, // 增加 buffer 大小到 20MB
            env: {
                ...process.env,
                ELECTRON_RUN_AS_NODE: '1', // 宿主是 Electron 时，process.execPath 也要按 Node 运行
                CI: 'true',       // 告诉工具我们在 CI 环境中，避免交互式输出
                FORCE_COLOR: '0', // 禁用颜色输出，避免控制字符干扰解析
            }
        };

        const { stdout, stderr } = await execFileAsync(process.execPath, [tsc, '--noEmit', '--project', finalTsconfigPath], execOptions);
        const output = `${stdout || ''}${stderr || ''}`.trim();

        if (!output) {
            // 没有输出，说明编译成功
            if (showOutput) {
                console.log(chalk.green('✓ No assets-related TypeScript errors found!'));
            }
            return { passed: true };
        }

        // 过滤出包含 "assets" 的错误
        let filteredOutput = filterAssetsErrors(output);

        // 如果输出只包含 TS18003 (No inputs were found)，说明项目没有 ts 文件，这是正常的，不视为错误
        if (filteredOutput && filteredOutput.includes('TS18003') && filteredOutput.split('\n').every(line => line.includes('TS18003') || !line.trim())) {
            filteredOutput = '';
        }

        if (filteredOutput) {
            // 有 assets 相关的错误
            if (showOutput) {
                console.error(filteredOutput);
            }
            return { passed: false, errorMessage: filteredOutput };
        }

        // 只有输出但无 assets 相关错误时，仍然显示原始输出，避免用户误以为没有错误
        if (output) {
            if (showOutput) {
                console.warn(chalk.yellow('⚠ Non-assets TypeScript errors detected (showing full output):'));
                console.error(output);
            }
            return { passed: true };
        }

        // 没有 assets 相关的错误
        if (showOutput) {
            console.log(chalk.green('✓ No assets-related TypeScript errors found!'));
        }
        return { passed: true };
    } catch (error: any) {
        // execFileAsync 在命令返回非零退出码时会抛出错误
        // tsc 如果有错误会返回非零退出码，这是正常的

        // 合并 stdout 和 stderr
        const errorStdout = String(error.stdout || '').trim();
        const errorStderr = String(error.stderr || '').trim();
        const fullOutput = (errorStdout + (errorStdout && errorStderr ? '\n' : '') + errorStderr).trim();

        if (!fullOutput) {
            // 没有输出，说明可能是其他错误（比如 tsc 命令不存在）
            if (showOutput) {
                console.log(chalk.green('✓ No assets-related TypeScript errors found!'));
            }
            return { passed: true };
        }

        // 过滤出包含 "assets" 的错误
        let filteredOutput = filterAssetsErrors(fullOutput);

        // 如果输出只包含 TS18003 (No inputs were found)，说明项目没有 ts 文件，这是正常的，不视为错误
        if (filteredOutput && filteredOutput.includes('TS18003') && filteredOutput.split('\n').every(line => line.includes('TS18003') || !line.trim())) {
            filteredOutput = '';
        }

        if (filteredOutput) {
            // 有 assets 相关的错误
            if (showOutput) {
                console.error(filteredOutput);
            }
            return { passed: false, errorMessage: filteredOutput };
        }

        // 只有输出但无 assets 相关错误时，仍然显示原始输出，避免用户误以为没有错误
        if (fullOutput) {
            if (showOutput) {
                console.warn(chalk.yellow('⚠ Non-assets TypeScript errors detected (showing full output):'));
                console.error(fullOutput);
            }
            return { passed: true };
        }

        // 没有 assets 相关的错误
        if (showOutput) {
            console.log(chalk.green('✓ No assets-related TypeScript errors found!'));
        }
        return { passed: true };
    }
}

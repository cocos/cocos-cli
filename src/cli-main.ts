/**
 * CLI 运行主体（被 src/cli.ts 与自包含 bundle 的 cli 角色入口共同复用）。
 * 前置 heap/uv/compile-cache 引导由 src/cli.ts 统一执行，这里不再重复挂载。
 */
import { initSentry } from './core/base/sentry';
initSentry();

import { createProgram } from './commands/program';
import { config } from './display/config';
import { setEnginePathOverride } from './global';

const { program } = createProgram();

program.hook('preAction', () => {
    setEnginePathOverride(program.opts().enginePath);
});

// 解析命令行参数
try {
    program.parse();

    // 设置交互模式
    const interactiveMode = !program.getOptionValue('noInteractive');
    config.setInteractiveMode(interactiveMode);

} catch (error: any) {
    // 如果是帮助显示或版本显示错误，正常退出
    if (error.code === 'commander.helpDisplayed' || error.code === 'commander.version') {
        process.exit(0);
    }

    // Commander.js 参数错误（如缺少 requiredOption）
    if (error.code === 'commander.missingMandatoryOptionValue' ||
        error.code === 'commander.missingArgument' ||
        error.exitCode) {
        console.error(error.message);
        process.exit(error.exitCode || 1);
    }

    // 其他错误
    console.error('Error:', error.message || error);
    process.exit(1);
}

// 如果没有提供命令，显示帮助
if (!process.argv.slice(2).length) {
    program.outputHelp();
    process.exit(0);
}

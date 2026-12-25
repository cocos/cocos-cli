#!/usr/bin/env node
require('./core/base/perf-compile-cache').enablePerfCompileCache();
require('./core/base/uv-pool-bootstrap').applyUvPoolBootstrap();
require('./core/base/heap-size-bootstrap').applyMaxOldSpaceSizeBootstrap();
require('./core/base/cjs-bundle-bootstrap').installCjsBundleBootstrap();
/**
 * 运行时的命令行：加载这个模块就解析并执行 process.argv 里的命令。
 * 用户执行的 cocos 是 src/entry/cli.ts，它把命令要用的组件装好之后加载这个模块。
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

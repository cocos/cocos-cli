const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const { browserAssets, buildRuntime } = require('./build-scene-runtime');

const root = path.resolve(__dirname, '..');

// Rollup 使用正斜杠，TypeScript 在 Windows 下可能传入反斜杠
function inputPath(file) {
    return path.resolve(file).replace(/\.d\.ts$/, '.js');
}

// 完整构建后再替换目录，打包失败时已打开的编辑器仍能使用上一版
function publish(staging, output) {
    const previous = staging + '-previous';
    const hasPrevious = fs.existsSync(output);
    if (hasPrevious) fs.renameSync(output, previous);
    try {
        fs.renameSync(staging, output);
    } catch (error) {
        if (hasPrevious) fs.renameSync(previous, output);
        throw error;
    }
    if (hasPrevious) fs.rmSync(previous, { recursive: true, force: true });
}

function watchRuntime(host, output, build = buildRuntime) {
    let inputs;
    let pending = true;
    let ready = false;
    let building = false;

    // 首次启动即使 TypeScript 已是最新也要重建，分支切换可能留下旧的浏览器包
    async function rebuild() {
        if (building) return;
        while (ready && pending) {
            building = true;
            pending = false;
            let staging;
            try {
                staging = fs.mkdtempSync(output + '-');
                const files = await build(staging);
                // 构建期间再次编译时舍弃中间版本，避免发布混合产物
                if (pending || !ready) {
                    pending = true;
                    continue;
                }
                publish(staging, output);
                inputs = new Set(files.map(inputPath));
                console.log('[Watch] Scene runtime ready:', output);
            } catch (error) {
                // 失败后依赖图可能不完整，下次编译成功时重新收集
                inputs = undefined;
                console.error('[Watch] Scene runtime build failed:', error);
            } finally {
                building = false;
                if (staging) fs.rmSync(staging, { recursive: true, force: true });
            }
        }
    }

    const write = host.writeFile;
    host.writeFile = (file, ...args) => {
        write(file, ...args);
        if (inputs?.has(inputPath(file)) || (building && file.endsWith('.js'))) {
            pending = true;
        }
    };

    // TypeScript 只在本轮编译结束时给出错误数
    const report = host.onWatchStatusChange;
    host.onWatchStatusChange = (diagnostic, newline, options, errors) => {
        report(diagnostic, newline, options, errors);
        if (errors === undefined) return;
        ready = errors === 0;
        if (!inputs) pending = true;
        return rebuild();
    };

    // 这些文件由打包脚本直接复制，tsconfig 排除了它们
    for (const name of browserAssets) {
        const file = path.join(root, 'src/core/scene/runtime/browser-assets', name);
        host.watchFile(file, () => {
            pending = true;
            return rebuild();
        });
    }
}

function main() {
    const args = ts.parseCommandLine(process.argv.slice(2));
    if (args.errors.length) {
        for (const error of args.errors) console.error(ts.flattenDiagnosticMessageText(error.messageText, '\n'));
        process.exitCode = 1;
        return;
    }
    const host = ts.createWatchCompilerHost(
        path.join(root, 'tsconfig.json'),
        { incremental: true, ...args.options },
        ts.sys,
    );
    host.watchOptionsToExtend = args.watchOptions;
    watchRuntime(host, path.join(root, 'dist/scene-runtime'));
    ts.createWatchProgram(host);
}

module.exports = { watchRuntime };
if (require.main === module) main();

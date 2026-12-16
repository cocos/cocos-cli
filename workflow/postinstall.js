// SDK and compatibility jobs prepare their selected engine explicitly.
if (process.env.COCOS_SKIP_POSTINSTALL_PREPARE === 'true') {
    console.log('Dependencies installed. Skipping automatic preparation (COCOS_SKIP_POSTINSTALL_PREPARE=true).');
    return;
}

const readline = require('readline');
const utils = require('./utils');

if (!utils.hasDevelopmentEnvironment()) {
    prepareSdkEngine().catch(error => { console.error(error); process.exitCode = 1; });
    return;
}

async function prepareSdkEngine() {
    const fs = require('node:fs');
    const path = require('node:path');
    const { resolveConfiguredEnginePath } = require('./engine-path');
    const root = path.resolve(__dirname, '..');
    const engine = resolveConfiguredEnginePath(root);
    if (!engine || fs.existsSync(path.join(engine, 'engine-sdk.json'))) return;
    if (!fs.existsSync(path.join(engine, 'cc.config.json'))) {
        throw new Error(`Engine source not found at ${engine}. Set enginePath to a Cocos engine source directory.`);
    }

    const { installEngine } = require('./install-engine');
    await installEngine({ root, enginePath: engine, prepareNativeExternal: true });
    await utils.runCommand(process.execPath, [
        '--max-old-space-size=8192', path.join(__dirname, 'compiler-engine.js'), '--engine-path', engine,
    ], { cwd: root, shell: false });
}

/**
 * 询问用户是否强制更新全部模块
 * @returns {Promise<boolean>}
 */
function askForForceUpdate() {
    return new Promise((resolve) => {
        const rl = readline.createInterface({
            input: process.stdin,
            output: process.stdout
        });

        // 设置3秒超时，默认强制更新
        const timeout = setTimeout(() => {
            rl.close();
            console.log('\n3秒内未响应，默认强制更新');
            resolve(true);
        }, 3000);

        rl.question('是否强制更新？(y/n) [3秒后默认强制更新]: ', (answer) => {
            clearTimeout(timeout);
            rl.close();
            const shouldForce = answer.toLowerCase() === 'y' || answer.toLowerCase() === 'yes' || answer.toLowerCase() === '';
            resolve(shouldForce);
        });
    });
}

async function mockNpmModules() {
    // 检查是否通过 npm i --force 调用，或者设置了环境变量
    const isNpmForce = Boolean(process.env['FORCE_UPDATE']);

    let forceUpdate;
    if (isNpmForce) {
        forceUpdate = true;
        console.log('检测到 --force 参数，跳过询问，直接强制更新');
    } else {
        forceUpdate = await askForForceUpdate();
    }

    const forceFlag = forceUpdate ? '--force' : '';

    console.log(`开始构建${forceUpdate ? ' (强制更新)' : ''}...`);
    // compiler engine
    await utils.runCommand('node', ['--max-old-space-size=8192', './workflow/compiler-engine.js', forceFlag].filter(Boolean));
    // build cc module
    await utils.runCommand('node', ['./workflow/build-cc-module.js', forceFlag].filter(Boolean));
    // generate i18n types
    await utils.runCommand('node', ['./workflow/generate-i18n-types.js', forceFlag].filter(Boolean));
    // The internal asset import uses the same native tools as project imports.
    const minimalFlag = process.env.MINIMAL_DOWNLOAD_TOOLS ? '--minimal' : '';
    await utils.runCommand('node', ['./workflow/download-tools.js', forceFlag, minimalFlag].filter(Boolean));
    // CI setup runs an explicit build after installation and tool downloads.
    // Keep local installation behavior unless that caller explicitly defers it.
    if (process.env.COCOS_SKIP_POSTINSTALL_BUILD === 'true') {
        console.log('跳过 postinstall 中的 CLI 构建，交由后续显式构建步骤执行');
    } else {
        await utils.runCommand('node', ['./workflow/build-ts.js', forceFlag].filter(Boolean));
    }
}

mockNpmModules().then(() => {
    console.log('\n🎉所有模块构建完成！\n');
});

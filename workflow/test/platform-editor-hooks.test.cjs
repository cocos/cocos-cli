const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const esbuild = require('esbuild');
const base = path.resolve(__dirname, '../../src/core/builder/platforms');
const platforms = ['android', 'google-play', 'harmonyos-next', 'huawei-agc', 'windows', 'mac', 'ios', 'ohos'];
function load(platform, read) {
    const root = path.join(base, platform);
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json')));
    const entry = manifest.contributes.pinkBuildPlatforms[0].editorHooks;
    assert.equal(entry, './src/editor-hooks.js');
    assert.equal(manifest.contributes.pinkBuildHooks, undefined);
    assert.equal(manifest.main, undefined);
    const source = path.join(root, entry.replace(/\.js$/, '.ts'));
    const { outputFiles } = esbuild.buildSync({ entryPoints: [source], bundle: true, write: false, platform: 'node', format: 'cjs', external: ['pink'] });
    const module = { exports: {} };
    vm.runInNewContext(outputFiles[0].text, { module, exports: module.exports, process, console,
        require: name => name === 'pink' ? { configuration: { get: read } } : require(name),
    }, { filename: source });
    assert.equal(typeof module.exports.preStageHook, 'function');
    return module.exports.preStageHook;
}
for (const platform of platforms) {
    test(`${platform}: fresh global preferences, explicit overrides and immutable patches`, async () => {
        let version = 1;
        const reads = [];
        const hook = load(platform, async (key, scope) => {
            assert.equal(scope, 'global'); reads.push(key);
            return key.endsWith('javaHome') ? undefined : `/tools/${version}/${key}`;
        });
        const options = { packages: { [platform]: {} } };
        const before = structuredClone(options);
        const patch = await hook(options);
        assert.equal(patch.packages[platform].cmakePath, '/tools/1/programManager.cMake');
        if (['android', 'google-play', 'huawei-agc', 'harmonyos-next'].includes(platform)) {
            assert.ok(patch.packages[platform].sdkPath);
            assert.ok(patch.packages[platform].ndkPath);
        } else {
            assert.deepEqual(reads, ['programManager.cMake']);
        }
        assert.deepEqual(options, before);
        version = 2;
        assert.equal((await hook(options)).packages[platform].cmakePath, '/tools/2/programManager.cMake');
        reads.length = 0;
        const explicit = { cmakePath: '/explicit/cmake', sdkPath: '/explicit/sdk', ndkPath: '/explicit/ndk', javaHome: '/explicit/java', javaPath: '/explicit/java/bin/java' };
        assert.equal(await hook({ packages: { [platform]: explicit } }), undefined);
        assert.equal(reads.length, 0);
        assert.equal(await load(platform, async () => undefined)({}), undefined);
    });
}
test('Java executable preferences normalize home without replacing explicit values', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'platform-java-'));
    try {
        fs.mkdirSync(path.join(dir, 'bin'));
        const exe = path.join(dir, 'bin', process.platform === 'win32' ? 'java.exe' : 'java');
        fs.writeFileSync(exe, '');
        const hook = load('android', async key => key === 'programManager.javaHome' ? exe : undefined);
        const pkg = (await hook({})).packages.android;
        assert.equal(pkg.javaHome, dir);
        assert.equal(pkg.javaPath, exe);
        const explicit = (await hook({ packages: { android: { javaHome: exe } } })).packages.android;
        assert.equal(explicit.javaHome, undefined);
        assert.equal(explicit.javaPath, exe);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
test('program keys have a single owner and localized global declarations', () => {
    const programs = {
        javaHome: [100, 'folderpath'],
        androidStudio: [110, 'filepath'],
        androidNDK: [120, 'folderpath'],
        androidSDK: [130, 'folderpath'],
        cMake: [140, 'folderpath'],
        devEcoStudio: [150, 'filepath'],
        harmonyOSNDK: [160, 'folderpath'],
        harmonyOSSDK: [170, 'folderpath'],
    };
    require('node:child_process').execFileSync(process.execPath, [path.resolve(__dirname, '../build-platform-nls.js')]);
    const owners = {};
    for (const platform of fs.readdirSync(base)) {
        const file = path.join(base, platform, 'package.json');
        if (!fs.existsSync(file)) continue;
        const pkg = JSON.parse(fs.readFileSync(file));
        for (const group of pkg.contributes?.pinkConfiguration || []) {
            for (const [key, schema] of Object.entries(group.properties)) {
                assert.equal(owners[key], undefined, `duplicate ${key}`);
                owners[key] = platform;
                assert.deepEqual(schema.scope, ['global']);
                assert.equal(schema.default, '');
                const program = key.slice('programManager.'.length);
                assert.deepEqual([schema.order, schema.editPresentation], programs[program], key);
                if (schema.editPresentation === 'filepath') {
                    assert.deepEqual(schema.editPresentationOptions.filters, { Executables: ['exe', 'app', 'bat'], 'All files': ['*'] });
                }
                const localizedFields = [group.title, schema.title, schema.editPresentationOptions.placeholder];
                if (schema.description !== undefined) {
                    localizedFields.push(schema.description);
                }
                for (const locale of ['package.nls.json', 'package.nls.zh.json']) {
                    const messages = JSON.parse(fs.readFileSync(path.join(base, platform, locale)));
                    for (const [key, value] of Object.entries(messages)) {
                        assert.doesNotMatch(value, /\?\?|\uFFFD/, `${platform}/${locale}: ${key}`);
                    }
                    for (const value of localizedFields) {
                        assert.match(value, /^%[^%]+%$/);
                        assert.ok(messages[value.slice(1, -1)], `${locale}: ${value}`);
                    }
                }
            }
        }
    }
    for (const key of ['javaHome', 'androidStudio', 'androidNDK', 'androidSDK']) assert.equal(owners['programManager.' + key], 'android');
    for (const key of ['devEcoStudio', 'harmonyOSNDK', 'harmonyOSSDK']) assert.equal(owners['programManager.' + key], 'harmonyos-next');
    assert.equal(owners['programManager.cMake'], 'native-common');
    assert.equal(owners['programManager.defaultBrowser'], undefined);
    assert.equal(owners['programManager.defaultPictureEditor'], undefined);
});

test('standalone make uses the current CMake override and retains cached fallback', async () => {
    const ts = require('typescript');
    const file = path.join(base, 'native-common/hooks.ts');
    const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } });
    let received;
    const exports = {};
    vm.runInNewContext(outputText, { exports, require: name => name === './pack-tool/manager' ? {
        make: async params => { received = params.cmakePath; return { paths: { nativePrjDir: '/project' }, getExecutableFile: async () => '/app' }; },
    } : {} });
    const context = { buildExitRes: { custom: {} } };
    await exports.make.call(context, '/root', { platform: 'android', packages: { android: { cmakePath: '/new/cmake' } }, cocosParams: { cmakePath: '/cached/cmake' } });
    assert.equal(received, '/new/cmake');
    await exports.make.call(context, '/root', { platform: 'android', packages: { android: {} }, cocosParams: { cmakePath: '/cached/cmake' } });
    assert.equal(received, '/cached/cmake');
});

test('CMake folder preference resolves installation and bin folders, preserving explicit paths', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'platform-cmake-'));
    try {
        const bin = path.join(dir, 'bin');
        fs.mkdirSync(bin);
        const executable = path.join(bin, process.platform === 'win32' ? 'cmake.exe' : 'cmake');
        fs.writeFileSync(executable, '');
        for (const value of [dir, bin, executable]) {
            const hook = load('android', async key => key === 'programManager.cMake' ? value : undefined);
            assert.equal((await hook({})).packages.android.cmakePath, executable);
            assert.equal(await hook({ packages: { android: { cmakePath: '/explicit/cmake' } } }), undefined);
        }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

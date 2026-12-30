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
    assert.equal(module.exports.preBuildHook, undefined);
    return module.exports.preStageHook;
}

test('successive stages refresh saved automatic paths while retaining explicit overrides', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'platform-refresh-'));
    try {
        for (const version of ['a', 'b', 'explicit']) {
            fs.mkdirSync(path.join(dir, version, 'bin'), { recursive: true });
            fs.writeFileSync(path.join(dir, version, 'bin', process.platform === 'win32' ? 'java.exe' : 'java'), '');
        }
        let version = 'a';
        const read = async key => key.endsWith('javaHome') ? path.join(dir, version) : `/tools/${version}/${key}`;
        const firstStage = load('android', read);
        const stage = load('android', read);
        const initial = await firstStage({ packages: { android: {} } });
        const saved = JSON.parse(JSON.stringify(initial));
        version = 'b';
        const fresh = (await stage(saved)).packages.android;
        assert.equal(fresh.javaHome, path.join(dir, 'b'));
        assert.equal(fresh.javaPath, path.join(dir, 'b', 'bin', process.platform === 'win32' ? 'java.exe' : 'java'));
        assert.equal(fresh.sdkPath, '/tools/b/programManager.androidSDK');
        assert.equal(fresh.ndkPath, '/tools/b/programManager.androidNDK');
        assert.equal(fresh.cmakePath, '/tools/b/programManager.cMake');
        assert.equal(saved.packages.android.javaHome, path.join(dir, 'a'));
        saved.packages.android.javaHome = path.join(dir, 'explicit');
        const overridden = (await stage(saved)).packages.android;
        assert.equal(overridden.javaHome, undefined);
        assert.equal(overridden.__resolvedProgramPaths.javaHome, undefined);
        assert.equal(overridden.javaPath, path.join(dir, 'explicit', 'bin', process.platform === 'win32' ? 'java.exe' : 'java'));
        const cleared = (await load('android', async () => '')(initial)).packages.android;
        for (const key of ['javaHome', 'javaPath', 'sdkPath', 'ndkPath', 'cmakePath']) assert.equal(cleared[key], '');
        // Legacy saved paths have no provenance; preserve them as explicit values.
        assert.equal(await stage({ packages: { android: {
            javaHome: '/legacy/jdk', javaPath: '/legacy/java', sdkPath: '/legacy/sdk',
            ndkPath: '/legacy/ndk', cmakePath: '/legacy/cmake',
        } } }), undefined);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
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
        run: async params => { received = params; },
        make: async params => { received = params; return { paths: { nativePrjDir: '/project' }, getExecutableFile: async () => '/app' }; },
    } : name === './native-utils' ? { getCmakePath: async () => '/builtin/cmake' } : {} });
    const context = { buildExitRes: { custom: {} } };
    await exports.make.call(context, '/root', { platform: 'android', packages: { android: { cmakePath: '/new/cmake' } }, cocosParams: { cmakePath: '/cached/cmake' } });
    assert.equal(received.cmakePath, '/new/cmake');
    await exports.make.call(context, '/root', { platform: 'android', packages: { android: {} }, cocosParams: { cmakePath: '/cached/cmake' } });
    assert.equal(received.cmakePath, '/cached/cmake');
    const saved = { cmakePath: '/cached/cmake', platformParams: {
        javaHome: '/old/jdk', javaPath: '/old/java', sdkPath: '/old/sdk', ndkPath: '/old/ndk', packageName: 'keep.me',
    } };
    const before = structuredClone(saved);
    const paths = { javaHome: '/new/jdk', javaPath: '/new/java', sdkPath: '/new/sdk', ndkPath: '/new/ndk' };
    await exports.make.call(context, '/root', { platform: 'android', packages: { android: paths }, cocosParams: saved });
    assert.deepEqual(JSON.parse(JSON.stringify(received.platformParams)), { ...paths, packageName: 'keep.me' });
    assert.deepEqual(saved, before);
    for (const sdkPath of ['', '/old/sdk']) {
        const runSaved = { ...saved, platformParams: { ...saved.platformParams, sdkPath } };
        await exports.run('/root', { platform: 'android', packages: { android: paths }, cocosParams: runSaved });
        assert.equal(received.platformParams.sdkPath, '/new/sdk');
        assert.equal(runSaved.platformParams.sdkPath, sdkPath);
    }
    await exports.make.call(context, '/root', { platform: 'android', packages: { android: { cmakePath: '', javaHome: '', javaPath: '' } }, cocosParams: saved });
    assert.equal(received.cmakePath, '/builtin/cmake');
    assert.equal(received.platformParams.javaHome, '');
    assert.equal(received.platformParams.javaPath, '');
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


for (const platform of ['android', 'google-play', 'harmonyos-next']) {
    test(`${platform}: Build -> Make -> Run respects explicit > preference > detection`, async () => {
        const ts = require('typescript');
        const transpile = file => ts.transpileModule(fs.readFileSync(file, 'utf8'), {
            compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
        }).outputText;
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-precedence-'));
        try {
            const sdk = path.join(dir, 'sdk');
            const ndk = path.join(dir, 'ndk');
            fs.mkdirSync(sdk); fs.mkdirSync(ndk);
            const generator = {};
            vm.runInNewContext(transpile(path.join(base, platform, 'src/utils.ts')), {
                exports: generator, require, console,
                process: { platform: process.platform, env: {
                    ANDROID_HOME: sdk, ANDROID_NDK_HOME: ndk,
                    HARMONYOS_NEXT_HOME: sdk, HARMONYOS_NEXT_NDK_ROOT: ndk,
                } },
            });
            let received;
            const hooks = {};
            vm.runInNewContext(transpile(path.join(base, 'native-common/hooks.ts')), {
                exports: hooks, require: name => name === './pack-tool/manager' ? {
                    make: async params => { received = params; return { paths: { nativePrjDir: '/project' }, getExecutableFile: async () => '/app' }; },
                    run: async params => { received = params; },
                } : name === './native-utils' ? { getCmakePath: async () => '/builtin/cmake' } : {},
            });
            for (const explicit of [false, true]) {
                for (const preference of [false, true]) {
                    const options = { platform, packages: { [platform]: explicit ? { sdkPath: sdk, ndkPath: ndk } : {} } };
                    await (generator.generateAndroidOptions || generator.generateOptions)(options);
                    options.cocosParams = { platformParams: { ...options.packages[platform] } };
                    let state = JSON.parse(JSON.stringify(options));
                    const originalParams = JSON.stringify(state.cocosParams);
                    let selected = preference;
                    const stage = load(platform, async key => selected && /SDK$|NDK$/.test(key)
                        ? (key.endsWith('SDK') ? '/preferred/sdk' : '/preferred/ndk') : undefined);
                    for (const operation of ['make', 'run', 'clear', 'run']) {
                        if (operation === 'clear') selected = false;
                        const patch = await stage(state);
                        // Apply the returned per-platform patch as the host does; preserve cached Build parameters.
                        if (patch) state.packages[platform] = { ...state.packages[platform], ...patch.packages[platform] };
                        const expectedSdk = !explicit && selected ? '/preferred/sdk' : sdk;
                        const expectedNdk = !explicit && selected ? '/preferred/ndk' : ndk;
                        if (operation === 'make') {
                            await hooks.make.call({ buildExitRes: { custom: {} } }, dir, state);
                        } else {
                            await hooks.run(dir, state);
                        }
                        assert.equal(received.platformParams.sdkPath, expectedSdk);
                        assert.equal(received.platformParams.ndkPath, expectedNdk);
                        assert.equal(JSON.stringify(state.cocosParams), originalParams);
                        state = JSON.parse(JSON.stringify(state));
                    }
                }
            }
        } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });
}

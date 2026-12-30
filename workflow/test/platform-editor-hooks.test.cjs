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

test('Make refreshes SDK and NDK properties without replacing unrelated project settings', () => {
    const source = path.join(base, 'native-common/pack-tool/platforms/tool-path-properties.ts');
    const { outputFiles } = esbuild.buildSync({ entryPoints: [source], bundle: true, write: false, platform: 'node', format: 'cjs', external: ['fs-extra'] });
    const module = { exports: {} };
    vm.runInNewContext(outputFiles[0].text, { module, exports: module.exports, require });
    const refresh = module.exports.refreshToolPathProperties;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'make-paths-'));
    try {
        const ndk = path.join(root, 'ndk-b');
        fs.mkdirSync(ndk);
        fs.writeFileSync(path.join(ndk, 'source.properties'), 'Pkg.Revision = 27.1.0\n');
        fs.writeFileSync(path.join(root, 'local.properties'), '# Keep comment\r\nsdk.dir=/old/sdk\r\nndk.dir=/old/ndk\r\ncustom=value\r\n');
        fs.writeFileSync(path.join(root, 'gradle.properties'), 'PROP_NDK_PATH=/old/ndk\nPROP_NDK_VERSION=21\nAPPLICATION_ID=keep.me\n');
        refresh(root, { sdkPath: 'C:\\tools\\sdk-b', ndkPath: ndk });
        const local = fs.readFileSync(path.join(root, 'local.properties'), 'utf8');
        assert.ok(local.includes('sdk.dir=C\\:/tools/sdk-b'));
        assert.ok(local.includes('# Keep comment\r\n'));
        assert.ok(local.includes('custom=value'));
        const gradle = fs.readFileSync(path.join(root, 'gradle.properties'), 'utf8');
        assert.ok(gradle.includes('PROP_NDK_VERSION=27.1.0'));
        assert.ok(gradle.includes('APPLICATION_ID=keep.me'));
        assert.ok(!gradle.includes('/old/ndk'));
        refresh(root, {});
        assert.equal(fs.readFileSync(path.join(root, 'local.properties'), 'utf8'), local);
        refresh(root, { sdkPath: '', ndkPath: '' });
        assert.doesNotMatch(fs.readFileSync(path.join(root, 'local.properties'), 'utf8'), /(?:sdk|ndk)\.dir=/);
        assert.doesNotMatch(fs.readFileSync(path.join(root, 'gradle.properties'), 'utf8'), /PROP_NDK_(PATH|VERSION)=/);
        refresh(root, { sdkPath: '/ohos/sdk' }, false);
        assert.match(fs.readFileSync(path.join(root, 'local.properties'), 'utf8'), /sdk.dir=\/ohos\/sdk/);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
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

for (const platform of ['android', 'google-play']) {
    test(`${platform}: Build detection remains overridable at Make while explicit SDK wins`, async () => {
        const ts = require('typescript');
        const source = fs.readFileSync(path.join(base, platform, 'src/utils.ts'), 'utf8');
        const exports = {};
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'detected-sdk-'));
        try {
            vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText,
                { exports, require, process: { platform: process.platform, env: { ANDROID_HOME: dir } }, console });
            for (const explicit of [false, true]) {
                const options = { packages: { [platform]: explicit ? { sdkPath: dir } : {} } };
                await exports.generateAndroidOptions(options);
                const saved = JSON.parse(JSON.stringify(options));
                const patch = await load(platform, async key => key === 'programManager.androidSDK' ? '/preferred/sdk' : undefined)(saved);
                assert.equal(patch?.packages[platform].sdkPath, explicit ? undefined : '/preferred/sdk');
                assert.equal(saved.packages[platform].sdkPath, dir);
            }
        } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });
}

test('unconfigured paths preserve manually maintained properties', () => {
    const source = path.join(base, 'native-common/pack-tool/platforms/tool-path-properties.ts');
    const { outputFiles } = esbuild.buildSync({ entryPoints: [source], bundle: true, write: false, platform: 'node', format: 'cjs', packages: 'external' });
    const module = { exports: {} };
    vm.runInNewContext(outputFiles[0].text, { module, exports: module.exports, require });
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'manual-sdk-'));
    try {
        const file = path.join(root, 'local.properties');
        const text = 'sdk.dir=/manual/sdk\nndk.dir=/manual/ndk\n';
        fs.writeFileSync(file, text);
        module.exports.refreshToolPathProperties(root, { sdkPath: '', ndkPath: '' });
        assert.equal(fs.readFileSync(file, 'utf8'), text);
        module.exports.refreshToolPathProperties(root, { sdkPath: '/injected/sdk' });
        fs.writeFileSync(file, text);
        module.exports.refreshToolPathProperties(root, { sdkPath: '' });
        assert.equal(fs.readFileSync(file, 'utf8'), text);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

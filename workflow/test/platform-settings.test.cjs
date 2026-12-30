const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const base = path.resolve(__dirname, '../../src/core/builder/platforms');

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


test('Make and Run consume host-prepared native parameters without package overrides', async () => {
    const ts = require('typescript');
    const source = fs.readFileSync(path.join(base, 'native-common/hooks.ts'), 'utf8');
    const exports = {};
    let received;
    vm.runInNewContext(ts.transpileModule(source, { compilerOptions: {
        module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true,
    } }).outputText, { exports, require: name => name === './pack-tool/manager' ? {
        make: async params => { received = params; return { paths: { nativePrjDir: '/project' }, getExecutableFile: async () => '/app' }; },
        run: async params => { received = params; },
    } : {} });
    const cocosParams = { cmakePath: '/host/cmake', platformParams: { sdkPath: '/host/sdk', ndkPath: '/host/ndk' } };
    const options = { platform: 'android', packages: { android: { sdkPath: '/old/sdk', cmakePath: '/old/cmake' } }, cocosParams };
    const before = JSON.stringify(options);
    await exports.make.call({ buildExitRes: { custom: {} } }, '/project', options);
    assert.equal(received, cocosParams);
    await exports.run('/project', options);
    assert.equal(received, cocosParams);
    assert.equal(JSON.stringify(options), before);
});


test('legacy view cleanup removes only retired bundles and is repeatable', () => {
    const os = require('node:os');
    const { cleanPlatformViews } = require('../clean-platform-views');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'platform-view-cleanup-'));
    try {
        const directories = ['android', 'google-play', 'harmonyos-next'].flatMap(platform => [
            `src/core/builder/platforms/${platform}/dist/view`,
            `dist/core/builder/platforms/${platform}/dist/view`,
            `dist/core/builder/platforms/${platform}/src/view`,
        ]);
        for (const relative of directories) {
            const directory = path.join(root, relative);
            fs.mkdirSync(directory, { recursive: true });
            fs.writeFileSync(path.join(directory, 'build-config-host.js'), 'old');
            fs.writeFileSync(path.join(directory, 'build-config.js.map'), 'old');
            fs.writeFileSync(path.join(directory, 'keep.js'), 'keep');
        }
        cleanPlatformViews(root);
        cleanPlatformViews(root);
        for (const relative of directories) {
            const directory = path.join(root, relative);
            assert.deepEqual(fs.readdirSync(directory), ['keep.js']);
        }
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

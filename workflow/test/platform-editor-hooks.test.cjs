const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const ts = require('typescript');

for (const platform of ['android', 'google-play', 'harmonyos-next']) {
    test(`${platform} declares and directly exports its editor hook`, async () => {
        const root = path.resolve(__dirname, '../../src/core/builder/platforms', platform);
        const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
        assert.equal(manifest.contributes.pinkBuildPlatforms[0].editorHooks, './dist/view/build-config-host.js');
        assert.equal(manifest.contributes.pinkBuildHooks, undefined);
        assert.equal(manifest.main, undefined);
        assert.equal(manifest.contributes.builder.hooks, './src/hooks');
        const source = path.join(root, 'src/view/build-config-host.ts');
        const { outputText } = ts.transpileModule(fs.readFileSync(source, 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } });
        const exports = {};
        const reads = [];
        const read = async (key, scope) => { if (platform === 'harmonyos-next') assert.equal(scope, 'global'); reads.push(key); return key.endsWith('javaHome') ? undefined : '/sdk/' + key; };
        vm.runInNewContext(outputText, { exports, __dirname: path.dirname(source), process, console,
            require: name => name === '../custom-icon' ? { saveProjectCustomIcon() { throw new Error('Unexpected icon operation'); } } : name === 'pink' ? { configuration: { get: read } } : require(name),
        }, { filename: source });
        assert.equal(typeof exports.preBuildHook, 'function');
        assert.equal(exports.activate, undefined);
        const options = { platform, packages: { [platform]: {} } };
        const before = structuredClone(options);
        const patch = await exports.preBuildHook(options);
        assert.ok(patch.packages[platform].sdkPath);
        assert.ok(patch.packages[platform].ndkPath);
        assert.deepEqual(options, before);
        assert.ok(reads.length >= 2);
        reads.length = 0;
        const refreshed = await exports.preBuildHook(options);
        assert.ok(refreshed.packages[platform].sdkPath);
        assert.ok(reads.length >= 2);
        const explicit = { sdkPath: '/explicit/sdk', ndkPath: '/explicit/ndk', javaHome: '/explicit/java', javaPath: '/explicit/java/bin/java' };
        reads.length = 0;
        assert.equal(await exports.preBuildHook({ platform, packages: { [platform]: explicit } }), undefined);
        assert.equal(reads.length, 0);
    });
}

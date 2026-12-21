require('./sdk-compiler-dependencies.test.cjs');
/* eslint-disable @typescript-eslint/no-require-imports */
/* global require, process, __dirname */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { prepare } = require('../sdk-platform-tools');
const { ToolDownloader, getToolsForPlatform } = require('../download-tools');
const { installedDigest } = require('../tool-integrity');
const prepareFull = (downloader, output) => prepare(downloader, output, false);
function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cocos-tools-cache-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    return root;
}
function downloader(root, fail = false) {
    const value = new ToolDownloader();
    Object.assign(value, { projectRoot: root, toolsDir: path.join(root, 'tools'), tempDir: path.join(root, 'temp'), minimal: true });
    value.manifestPath = path.join(value.toolsDir, 'manifest.json');
    value.manifest = value.loadManifestLocalFile();
    value.checkExtractTools = () => true;
    value.downloadFile = async (url, file) => { if (fail) throw Error('Test download failure'); fs.writeFileSync(file, url); };
    value.extractFile = async (file, target, requiredFile) => {
        const entry = path.join(target, requiredFile ?? 'tool.bin');
        fs.mkdirSync(path.dirname(entry), { recursive: true });
        fs.copyFileSync(file, entry);
        return installedDigest(target);
    };
    return value;
}
test('a missing CMake runtime is rebuilt from a pinned source, never from a bad download', async t => {
    const { cmakeRuntime } = require('../cmake-runtime');
    const JSZip = require('jszip');
    const digest = bytes => require('node:crypto').createHash('sha256').update(bytes).digest('hex');
    const root = fixture(t);
    const dest = path.join(root, 'runtime.zip');
    const d = new ToolDownloader({ projectRoot: root });
    for (const platform of ['win32', 'darwin']) {
        const tools = getToolsForPlatform(platform);
        assert.ok(!tools.some(tool => tool.dist === 'Python27-win32'));
        const tool = tools.find(item => item.dist === 'cmake');
        const zip = new JSZip();
        const keep = [tool.requiredFile, 'share/cmake-4.4/Modules/Platform/Darwin.cmake',
            'share/cmake-4.4/Templates/sample', 'share/cmake-4.4/Licenses/LGPLv3.txt'];
        if (platform === 'win32') keep.push('bin/cmcldeps.exe');
        for (const name of [...keep, 'doc/cmake/LICENSE.rst', 'doc/cmake/cmzstd/LICENSE', 'doc/cmake/html/index.html',
            'bin/ctest.exe', 'bin/cpack', 'bin/ccmake', 'bin/cmake-gui', 'man/cmake', 'share/cmake-4.4/Help/index.rst',
            'MacOS/CMake', 'Resources/icon', 'PlugIns/plugin', 'Frameworks/QtCore']) zip.file(name, name);
        const original = await zip.generateAsync({ type: 'nodebuffer' });
        const runtime = await cmakeRuntime(original);
        const result = await JSZip.loadAsync(runtime);
        assert.deepEqual(Object.keys(result.files).sort(), [...keep, 'share/cmake-4.4/Licenses/LICENSE.rst',
            'share/cmake-4.4/Licenses/cmzstd/LICENSE'].sort());
        assert.equal(await result.file(tool.requiredFile).async('string'), tool.requiredFile);
        assert.ok(result.file(tool.requiredFile).unixPermissions & 0o111);
        const requests = [];
        d._downloadFileSingle = async (url, file) => {
            requests.push(url);
            if (url === tool.url) throw Object.assign(Error('missing'), { statusCode: 404 });
            fs.writeFileSync(file, original);
        };
        await d.downloadTool({ ...tool, sha256: digest(runtime), source: { ...tool.source, sha256: digest(original) } }, dest);
        assert.deepEqual(requests, [tool.url, tool.source.url]);
        assert.deepEqual(fs.readFileSync(dest), runtime);
        await assert.rejects(d.downloadTool({ ...tool, source: { ...tool.source, sha256: digest(original) } }, dest), /runtime SHA-256 mismatch/);
        assert.deepEqual(fs.readdirSync(root), ['runtime.zip']);
        d.downloadFile = async url => { assert.equal(url, tool.url); throw Error('SHA-256 mismatch'); };
        await assert.rejects(d.downloadTool(tool, dest), /SHA-256 mismatch/);
        delete d.downloadFile;
    }
});

test('tool upgrade and CI repair reject linked roots before touching outside files', async t => {
    for (const relative of ['static', 'static/tools', 'static/tools/cmake', '.temp']) {
        const root = fixture(t);
        const outside = fixture(t);
        const d = new ToolDownloader({ projectRoot: root });
        const tool = getToolsForPlatform('win32').find(item => item.dist === 'cmake');
        const link = path.join(root, relative);
        fs.mkdirSync(path.dirname(link), { recursive: true });
        fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
        const marker = path.join(outside, 'marker');
        fs.writeFileSync(marker, 'keep');
        d.downloadFile = async () => assert.fail('unexpected download');
        const result = await d.processTool(tool, 0, 1);
        assert.match(result.error, /Unsafe tool directory/);
        await assert.rejects(d.run(), /Unsafe tool directory/);
        if (relative === 'static' || relative === 'static/tools') {
            await assert.rejects(prepareFull(d, null), /Unsafe tool directory/);
        }
        assert.deepEqual(fs.readdirSync(outside), ['marker']);
        assert.equal(fs.readFileSync(marker, 'utf8'), 'keep');
    }
});

test('local downloads repair modified contents and preserve the previous install if a refresh fails', async t => {
    const root = fixture(t);
    const d = downloader(root);
    const tool = getToolsForPlatform().find(item => item.dist === 'keystore');
    fs.mkdirSync(d.tempDir);
    fs.mkdirSync(d.toolsDir);
    const target = path.join(d.toolsDir, tool.dist, tool.requiredFile);
    const run = () => d.processTool(tool, 0, 1);
    assert.equal((await run()).skipped, false);
    assert.equal((await run()).skipped, true);
    fs.writeFileSync(target, 'x'.repeat(tool.url.length));
    assert.equal((await run()).skipped, false);
    assert.equal(fs.readFileSync(target, 'utf8'), tool.url);
    assert.equal((await run()).skipped, true);
    fs.writeFileSync(path.join(path.dirname(target), 'unexpected'), 'extra');
    d.downloadFile = async () => { throw Error('offline'); };
    assert.equal((await run()).success, false);
    assert.equal(fs.readFileSync(target, 'utf8'), tool.url);
});

test('tool downloads handle relative redirects, empty responses and interrupted streams without partial files', async t => {
    const root = fixture(t);
    const server = require('node:http').createServer((req, res) => {
        if (req.url === '/redirect') return res.writeHead(307, { location: './tool' }).end();
        if (req.url === '/loop') return res.writeHead(302, { location: '/loop' }).end();
        if (req.url === '/empty') return res.end();
        if (req.url === '/broken') {
            res.writeHead(200, { 'content-length': '50' });
            res.write('partial');
            return setImmediate(() => res.destroy());
        }
        res.end('complete');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const base = 'http://127.0.0.1:' + server.address().port;
    const file = path.join(root, 'tool.zip');
    const value = new ToolDownloader();
    const digest = require('node:crypto').createHash('sha256').update('complete').digest('hex');
    await value.downloadFile(base + '/redirect', file, 1, digest);
    await assert.rejects(value.downloadFile(base + '/tool', file, 1, '0'.repeat(64)), /SHA-256 mismatch/);
    assert.equal(fs.readFileSync(file, 'utf8'), 'complete');
    assert.deepEqual(fs.readdirSync(root), ['tool.zip']);
    for (const platform of ['darwin', 'win32']) {
        for (const tool of getToolsForPlatform(platform)) {
            assert.equal(new URL(tool.url).protocol, 'https:');
            assert.match(tool.sha256, /^[0-9a-f]{64}$/);
        }
    }
    for (const route of ['/empty', '/broken', '/loop']) {
        await assert.rejects(value.downloadFile(base + route, file, 1));
        assert.equal(fs.readFileSync(file, 'utf8'), 'complete');
        assert.deepEqual(fs.readdirSync(root), ['tool.zip']);
    }
});

test('cold tools cache downloads the full set; warm cache validates and reuses every tool', async t => {
    const root = fixture(t), output = path.join(root, 'output');
    const first = await prepareFull(downloader(root), output);
    assert(first.downloaded >= 3); assert.equal(first.reused, 0);
    assert(fs.existsSync(path.join(root, 'tools/keystore'))); // Not in minimal mode.
    const second = await prepareFull(downloader(root, true), output);
    assert.equal(second.reused, first.downloaded); assert.equal(second.downloaded, 0);
    assert.equal(fs.readFileSync(output, 'utf8'), 'changed=true\nchanged=false\n');
});
test('a warm cache containing only a README is repaired and its new inventory is reused', async t => {
    const root = fixture(t);
    await prepareFull(downloader(root), null);
    const tool = getToolsForPlatform().find(entry => entry.dist.startsWith('libwebp_'));
    if (!tool) return;
    const folder = path.join(root, 'tools', tool.dist);
    fs.unlinkSync(path.join(folder, tool.requiredFile));
    fs.writeFileSync(path.join(folder, 'README.txt'), 'stale');
    const file = path.join(root, 'tools/.sdk-tool-integrity.json');
    const cache = JSON.parse(fs.readFileSync(file));
    cache.tools[tool.dist].files = await require('../sdk-platform-tools').inventory(folder);
    fs.writeFileSync(file, JSON.stringify(cache));
    assert.equal((await prepareFull(downloader(root), null)).downloaded, 1);
    assert(fs.statSync(path.join(folder, tool.requiredFile)).size);
    assert.equal((await prepareFull(downloader(root, true), null)).downloaded, 0);
});

test('missing, modified and outdated tool records are selectively repaired', async t => {
    const root = fixture(t);
    const first = await prepareFull(downloader(root), null);
    const cache = path.join(root, 'tools/.sdk-tool-integrity.json');
    const metadata = JSON.parse(fs.readFileSync(cache, 'utf8'));
    const names = Object.keys(metadata.tools);
    const target = name => path.join(root, 'tools', name, metadata.tools[name].files.find(file => file.sha256).path);
    fs.unlinkSync(target(names[0]));
    fs.writeFileSync(target(names[1]), 'corrupt');
    metadata.tools[names[2]].url = 'https://invalid.example/old-tool';
    fs.writeFileSync(cache, JSON.stringify(metadata));
    const repaired = await prepareFull(downloader(root), null);
    assert.equal(repaired.downloaded, 3); assert.equal(repaired.reused, first.downloaded - 3);
    assert.equal((await prepareFull(downloader(root, true), null)).downloaded, 0);
});
test('partial download failure cannot create a successful cache manifest or save output', async t => {
    const root = fixture(t), output = path.join(root, 'output');
    await assert.rejects(prepareFull(downloader(root, true), output));
    assert.equal(fs.existsSync(path.join(root, 'tools/.sdk-tool-integrity.json')), false);
    assert.equal(fs.existsSync(output), false);
});

test('release preparation refreshes a shared tool directory without a download record', async t => {
    const previous = process.env.COCOS_RELEASE_TOOLS;
    process.env.COCOS_RELEASE_TOOLS = 'true';
    t.after(() => {
        if (previous === undefined) delete process.env.COCOS_RELEASE_TOOLS;
        else process.env.COCOS_RELEASE_TOOLS = previous;
    });
    const value = downloader(fixture(t));
    const tool = getToolsForPlatform('darwin').find(({ dist }) => dist === 'cmake');
    const target = path.join(value.toolsDir, tool.dist);
    fs.mkdirSync(target, { recursive: true });
    fs.mkdirSync(value.tempDir);
    fs.writeFileSync(path.join(target, 'cmake.exe'), 'unrecorded Windows tool');
    assert.deepEqual(await value.processTool(tool, 0, 1), { success: true, skipped: false });
    assert.equal(value.manifest[tool.dist].url, tool.url);
});

test('Windows retries an empty extraction without reusing a stale tool directory', async t => {
    const root = fixture(t);
    const value = downloader(root);
    const tool = { dist: 'PVRTexTool_win32', requiredFile: 'PVRTexToolCLI.exe', url: 'https://example.com/pvr.zip' };
    const target = path.join(value.toolsDir, tool.dist);
    fs.mkdirSync(target, { recursive: true });
    fs.mkdirSync(value.tempDir);
    value.manifest[tool.dist] = { url: tool.url };
    value.platform = 'win32';
    delete value.extractFile;
    const commands = [];
    value.execFile = (command, args, options) => {
        commands.push(path.basename(command));
        if (commands.length === 1) {
            // The extractor exited successfully but only produced archive metadata.
            const metadata = path.join(args.at(-1), '__MACOSX');
            fs.mkdirSync(metadata);
            fs.writeFileSync(path.join(metadata, '._PVRTexToolCLI.exe'), 'metadata');
            return;
        }
        const staging = options.env.COCOS_TOOL_OUTPUT;
        assert.deepEqual(fs.readdirSync(staging), []);
        assert.match(args.at(-1), /-ErrorAction Stop/);
        fs.writeFileSync(path.join(staging, tool.requiredFile), 'executable');
    };
    assert.deepEqual(await value.processTool(tool, 0, 1), { success: true, skipped: false });
    assert.deepEqual(commands, ['tar.exe', 'powershell.exe']);
    assert.deepEqual(fs.readdirSync(value.toolsDir), [tool.dist]);
    assert.deepEqual(fs.readdirSync(target), [tool.requiredFile]);
});

test('invalid replacement archives preserve the installed tool and its download record', async t => {
    const root = fixture(t);
    const value = downloader(root);
    const tool = { dist: 'PVRTexTool_win32', requiredFile: 'PVRTexToolCLI.exe', url: 'https://example.com/next.zip' };
    const target = path.join(value.toolsDir, tool.dist);
    fs.mkdirSync(target, { recursive: true });
    fs.mkdirSync(value.tempDir);
    fs.writeFileSync(path.join(target, tool.requiredFile), 'installed executable');
    const previous = { url: 'https://example.com/previous.zip' };
    value.manifest[tool.dist] = previous;
    value.platform = 'win32';
    delete value.extractFile;
    value.execFile = () => {}; // Both extractors exit with success and create nothing.
    const result = await value.processTool(tool, 0, 1);
    assert.equal(result.success, false);
    assert.match(result.error, /tar\.exe: Missing or empty PVRTexToolCLI\.exe.*Expand-Archive: Missing or empty PVRTexToolCLI\.exe/);
    assert.equal(fs.readFileSync(path.join(target, tool.requiredFile), 'utf8'), 'installed executable');
    assert.equal(value.manifest[tool.dist], previous);
    assert.deepEqual(fs.readdirSync(value.toolsDir), [tool.dist]);
});

test('a replacement with an unreadable auxiliary file leaves the old tool and manifest intact', async t => {
    const value = downloader(fixture(t));
    const tool = { dist: 'example', requiredFile: 'tool.exe', url: 'https://example.com/next.zip' };
    const target = path.join(value.toolsDir, tool.dist);
    fs.mkdirSync(target, { recursive: true });
    fs.mkdirSync(value.tempDir);
    fs.writeFileSync(path.join(target, tool.requiredFile), 'previous executable');
    const previous = { url: 'https://example.com/previous.zip', installedSha256: await installedDigest(target) };
    value.manifest[tool.dist] = previous;
    value.platform = 'win32';
    delete value.extractFile;
    value.execFile = (command, args, options) => {
        const staging = options.env?.COCOS_TOOL_OUTPUT ?? args.at(-1);
        fs.writeFileSync(path.join(staging, tool.requiredFile), 'replacement executable');
        fs.writeFileSync(path.join(staging, 'helper.dat'), 'replacement helper');
    };
    const readFile = fs.promises.readFile;
    t.mock.method(fs.promises, 'readFile', (file, ...args) => {
        if (path.basename(file) === 'helper.dat') return Promise.reject(new Error('Test helper file is unreadable'));
        return readFile(file, ...args);
    });

    const result = await value.processTool(tool, 0, 1);
    assert.equal(result.success, false);
    assert.match(result.error, /Test helper file is unreadable/);
    assert.equal(await installedDigest(target), previous.installedSha256);
    assert.equal(value.manifest[tool.dist], previous);
    assert.deepEqual(fs.readdirSync(value.toolsDir), [tool.dist]);
});
test('tools cache is restored and validated before compilation and only saved after repair', () => {
    const yaml = require('js-yaml');
    const workflow = yaml.load(fs.readFileSync(path.resolve(__dirname, '../../.github/workflows/sdk-target-tests.yml'), 'utf8'));
    const steps = workflow.jobs.build.steps;
    const restore = steps.findIndex(step => step.id === 'platform-tools-cache');
    const validate = steps.findIndex(step => step.id === 'platform-tools');
    const save = steps.findIndex(step => step.uses === 'actions/cache/save@v4');
    const compile = steps.findIndex(step => step.run?.includes('setup-dev.js'));
    assert(restore < validate && validate < save && save < compile);
    assert.match(steps[restore].with.key, /runner.arch/);
    assert.match(steps[restore].with.key, /download-tools.js/);
    assert.match(steps[save].if, /outputs.changed == 'true'/);
    assert.equal(steps[restore].with.path, 'candidate/static/tools');
});

test('minimal mode omits optional packagers and rejects full-mode integrity records', async t => {
    const root = fixture(t);
    const full = await prepareFull(downloader(root), null);
    const minimal = await prepare(downloader(root), null, true);
    assert(minimal.downloaded > 0 && minimal.downloaded < full.downloaded);
    const metadata = JSON.parse(fs.readFileSync(path.join(root, 'tools/.sdk-tool-integrity.json'), 'utf8'));
    assert.equal(metadata.mode, 'minimal');
    assert.equal(metadata.tools.keystore, undefined);
    const warm = await prepare(downloader(root, true), null, true);
    assert.equal(warm.downloaded, 0);
    assert.equal(warm.reused, minimal.downloaded);
    const fresh = fixture(t);
    await prepare(downloader(fresh), null, true);
    assert.equal(fs.existsSync(path.join(fresh, 'tools/quickgame-toolkit')), false);
    const yaml = require('js-yaml');
    const workflow = yaml.load(fs.readFileSync(path.resolve(__dirname, '../../.github/workflows/sdk-target-tests.yml'), 'utf8'));
    assert.equal(workflow.jobs.build.env.MINIMAL_DOWNLOAD_TOOLS, 'true');
    assert.match(workflow.jobs.build.steps.find(step => step.id === 'platform-tools-cache').with.key, /MINIMAL_DOWNLOAD_TOOLS/);
});

test('tool inventory diagnosis identifies content, permissions, missing and additional files', () => {
    const { inventoryDifference } = require('../sdk-platform-tools');
    const file = { path: 'cmft', size: 10, mode: 493, sha256: 'a' };
    assert.equal(inventoryDifference([file], [file]), null);
    for (const [field, value] of [['sha256', 'b'], ['mode', 420], ['size', 11]]) {
        assert.match(inventoryDifference([file], [{ ...file, [field]: value }]), new RegExp(field + ' changed'));
    }
    assert.match(inventoryDifference([file], []), /missing file/);
    assert.match(inventoryDifference([], [file]), /unexpected file/);
});
test('engine cache ignores download timestamps but preserves URLs, binary hashes and modes', () => {
    const { cacheKey, cacheInputs } = require('../sdk-prepared-cache');
    const entry = { commit: 'engine', external: { commit: 'external' } };
    const binary = { path: 'static/tools/cmft/cmft', sha256: 'binary', mode: 493, bytes: 10 };
    const metadata = { path: 'static/tools/manifest.json', sha256: 'old-time' };
    const sources = { cmft: { url: 'https://example.com/cmft.zip', timestamp: 'old' } };
    const cli = { files: [binary, metadata] };
    const key = cacheKey(entry, cli, [], {}, sources);
    assert.equal(key, cacheKey(entry, { files: [{ ...metadata, sha256: 'new-time' }, binary] }, [], {}, { cmft: { ...sources.cmft, timestamp: 'new' } }));
    assert.notEqual(key, cacheKey(entry, cli, [], {}, { cmft: { url: 'https://example.com/new.zip' } }));
    for (const [field, value] of [['sha256', 'new-binary'], ['mode', 420]]) {
        assert.notEqual(key, cacheKey(entry, { files: [{ ...binary, [field]: value }, metadata] }, [], {}, sources));
    }
    assert.notEqual(cacheInputs(entry, cli, [], {}, sources).tools, cacheInputs(entry, { files: [] }, [], {}, sources).tools);
});

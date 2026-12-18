'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { packSdk, REQUIRED } = require('../workflow/pack-sdk.js');

const bundle = 'static/game-tools/cocos-game-development';
const knowledge = 'static/game-agent/cocos-game-development';
const required = [`${bundle}/setup.cjs`, `${bundle}/scripts/engine-update.cjs`, `${bundle}/scripts/engine-state.cjs`,
    `${bundle}/scripts/project-files.cjs`, `${bundle}/scripts/playtest-build.cjs`, `${bundle}/scripts/playtest-control.cjs`,
    `${bundle}/scripts/playtest-inputs.cjs`, `${bundle}/scripts/playtest-modules.cjs`,
    `${bundle}/scripts/agent-update.cjs`, `${bundle}/scripts/agent-release.cjs`,
    `${bundle}/web-playtest/client.cjs`, `${bundle}/web-playtest/build-inputs.cjs`, `${knowledge}/SKILL.md`];
const releaseCollector = path.join(__dirname, '../workflow/release-files.js');
const foreignDownload = 'static/tools/fixture-foreign-tool/binary';
const repository = path.dirname(__dirname);

function fixture(t) {
    const root = fs.mkdtempSync(path.join(tmpdir(), 'cocos-game-tools-pack-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const source = path.join(root, 'source');
    for (const [file, content] of [
        ['package.json', JSON.stringify({ name: 'game-tools-sdk-fixture', version: '4.0.0' })],
        ...REQUIRED.cli.map(file => [file, 'prepared']),
        [foreignDownload, 'excluded from filtered releases'],
    ]) {
        const target = path.join(source, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content);
    }
    for (const folder of [bundle, knowledge]) {
        fs.cpSync(path.join(repository, folder), path.join(source, folder), { recursive: true });
    }
    return { kind: 'cli', source, output: path.join(root, 'output') };
}

function verifyRuntime(output) {
    for (const entry of required) assert.ok(fs.existsSync(path.join(output, entry)), entry);
    for (const [script, usage] of [
        ['setup.cjs', /cocos agent install/],
        ['scripts/agent-update.cjs', /cocos agent update/],
        ['scripts/engine-update.cjs', /cocos tools engine-update/],
        ['scripts/playtest-gate.cjs', /cocos tools playtest-gate/],
        ['scripts/playtest-web.cjs', /playtest-web\.cjs/],
    ]) {
        const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning',
            path.join(output, bundle, script), '--help'], { cwd: output, encoding: 'utf8' });
        assert.ifError(result.error);
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, usage);
    }
}

test('packed CLI SDK contains runnable game tool entry points and Markdown', async t => {
    const options = fixture(t);
    await packSdk(options);
    const manifest = JSON.parse(fs.readFileSync(path.join(options.output, 'cli-sdk.json'), 'utf8'));
    const files = new Set(manifest.files.map(file => file.path));
    for (const entry of required) assert.ok(files.has(entry), entry);
    verifyRuntime(options.output);
    if (fs.existsSync(releaseCollector)) assert.equal(files.has(foreignDownload), false);
});

test('release ZIP inputs retain bundled game tools on macOS and Windows',
    { skip: !fs.existsSync(releaseCollector) && 'The release collector is provided by the target branch' }, async t => {
        const { collectReleaseFiles, copyReleaseFile } = require(releaseCollector);
        const { source, output } = fixture(t);
        const ignoreFile = path.join(repository, '.vscodeignore');
        const ignore = fs.existsSync(ignoreFile) ? fs.readFileSync(ignoreFile, 'utf8').split(/\r?\n/)
            .map(line => line.trim()).filter(line => line && !line.startsWith('#')) : [];
        for (const platform of ['darwin', 'win32']) {
            const { files, toolManifest } = await collectReleaseFiles(source, ignore, platform);
            assert.equal(files.includes(foreignDownload), false, platform);
            assert.equal(Object.hasOwn(toolManifest, 'cocos-game-development'), false, platform);
            const release = path.join(path.dirname(output), `release-${platform}`);
            for (const file of files) {
                const destination = path.join(release, file);
                fs.mkdirSync(path.dirname(destination), { recursive: true });
                await copyReleaseFile(path.join(source, file), destination, file);
            }
            verifyRuntime(release);
        }
    });

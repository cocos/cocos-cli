'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const { test } = require('node:test');
const platformNpm = require('../release-platform-npm.cjs');
const { packSdk, REQUIRED } = require('../pack-sdk');
const { prepareReleaseFiles, sdkPlatformSource } = require('../release-extension.cjs');
const { republishPlatformNpm } = require('../republish-platform-npm.cjs');
const { cliNpmReleaseId, npmComponentsPartners, resolveNpmComponentsSource } = require('../release-cli-components');

const firstLock = 'a'.repeat(64);
const secondLock = 'b'.repeat(64);

test('npm components use only a separate CDN or protection build and require a Mac signer before upload', () => {
    const env = { DOWNLOAD_BASE_URL: 'https://cdn.example.test/', COCOS_PLATFORM_PROTECTION_REPO: 'fixture' };
    assert.equal(resolveNpmComponentsSource({}, env, 'darwin'), undefined);
    assert.equal(resolveNpmComponentsSource({ npmPlatforms: false, upload: true }, env, 'darwin'), undefined);
    assert.deepEqual(resolveNpmComponentsSource({}, {
        ...env, COCOS_NPM_COMPONENTS_PLATFORM_URL: 'https://cdn.example.test/existing/',
    }, 'darwin'), { repository: undefined, environment: 'prod', partners: [{ partner: 'npm', downloadBase: 'https://cdn.example.test/existing/' }],
        identity: undefined, notarize: true, upload: false });
    assert.throws(() => resolveNpmComponentsSource({ upload: true }, env, 'darwin'), /before publishing the macOS npm components ZIP/);
    const signed = { ...env, CODESIGN_IDENTITY: 'fixture' };
    assert.throws(() => resolveNpmComponentsSource({ upload: true }, signed, 'darwin'), /requires notarization/);
    const configured = { ...signed, APPLE_ID: 'test', APPLE_PASSWORD: 'test', APPLE_TEAM_ID: 'test' };
    assert.throws(() => resolveNpmComponentsSource({ upload: true, notarize: false }, configured, 'darwin'), /requires notarization/);
    assert.deepEqual(resolveNpmComponentsSource({ upload: true }, configured, 'darwin'), {
        repository: 'fixture', environment: 'prod', partners: [{ partner: 'npm', downloadBase: 'https://cdn.example.test/npm/v1/npm/prod/' }],
        identity: 'fixture', notarize: true, upload: true,
    });
});

test('the partners and the environment of the npm components release are named by the release environment', () => {
    const env = { COCOS_PLATFORM_PROTECTION_REPO: 'fixture', DOWNLOAD_BASE_URL: 'https://cdn.example.test/root' };
    assert.deepEqual(npmComponentsPartners({}), { partners: ['npm'], environment: 'prod' });
    assert.throws(() => npmComponentsPartners({ COCOS_NPM_COMPONENTS_PARTNERS: 'npm,cocos-cli' }), /one partner per login channel/);
    const named = { ...env, COCOS_NPM_COMPONENTS_PARTNERS: ' partner-a, partner-b ,partner-a,', COCOS_NPM_COMPONENTS_ENVIRONMENT: ' fat ' };
    assert.deepEqual(npmComponentsPartners(named), { partners: ['partner-a', 'partner-b'], environment: 'fat' });
    // The Actions release takes both from repository variables; a variable that is not set arrives empty and gives the defaults.
    const workflow = require('js-yaml').load(require('node:fs').readFileSync(join(__dirname, '../../.github/workflows/publish-cli.yml'), 'utf8'));
    const passed = workflow.jobs.publish.steps.find(step => step.id === 'release').env;
    assert.equal(passed.COCOS_NPM_COMPONENTS_PARTNERS, '${{ vars.COCOS_NPM_COMPONENTS_PARTNERS }}');
    assert.equal(passed.COCOS_NPM_COMPONENTS_ENVIRONMENT, '${{ vars.COCOS_NPM_COMPONENTS_ENVIRONMENT }}');
    assert.equal(passed.COCOS_NPM_PACK_CONCURRENCY, '${{ vars.COCOS_NPM_PACK_CONCURRENCY }}');
    assert.equal(passed.COCOS_NPM_UPLOAD_CONCURRENCY, '${{ vars.COCOS_NPM_UPLOAD_CONCURRENCY }}');
    assert.deepEqual(npmComponentsPartners({ COCOS_NPM_COMPONENTS_PARTNERS: '', COCOS_NPM_COMPONENTS_ENVIRONMENT: '' }), npmComponentsPartners({}));
    // A release that publishes: every partner has a download directory of its own, for the environment.
    const published = resolveNpmComponentsSource({ npmPlatforms: true }, named, 'linux');
    assert.deepEqual([published.environment, published.partners], ['fat', [
        { partner: 'partner-a', downloadBase: 'https://cdn.example.test/root/npm/v1/partner-a/fat/' },
        { partner: 'partner-b', downloadBase: 'https://cdn.example.test/root/npm/v1/partner-b/fat/' },
    ]]);
    // Packages that are already published: the address names one directory, or says where the partner goes.
    const existing = { COCOS_NPM_COMPONENTS_PARTNERS: 'partner-a,partner-b', COCOS_NPM_COMPONENTS_PLATFORM_URL: 'https://cdn.example.test/existing/' };
    assert.throws(() => resolveNpmComponentsSource({}, existing, 'linux'), /names the download directory of one partner, and COCOS_NPM_COMPONENTS_PARTNERS names 2\. Write \{partner\}/);
    assert.deepEqual(resolveNpmComponentsSource({}, { ...existing, COCOS_NPM_COMPONENTS_PLATFORM_URL: 'https://cdn.example.test/{partner}/dev' }, 'linux').partners, [
        { partner: 'partner-a', downloadBase: 'https://cdn.example.test/partner-a/dev/' },
        { partner: 'partner-b', downloadBase: 'https://cdn.example.test/partner-b/dev/' },
    ]);
    assert.deepEqual(resolveNpmComponentsSource({}, { ...existing, COCOS_NPM_COMPONENTS_PARTNERS: 'partner-b' }, 'linux').partners,
        [{ partner: 'partner-b', downloadBase: 'https://cdn.example.test/existing/' }]);
    // A name is a part of a directory name and of a download path.
    for (const [variable, value] of [['COCOS_NPM_COMPONENTS_PARTNERS', 'partner-a,../other'], ['COCOS_NPM_COMPONENTS_PARTNERS', 'a/b'], ['COCOS_NPM_COMPONENTS_ENVIRONMENT', 'dev/..']]) {
        assert.throws(() => resolveNpmComponentsSource({ npmPlatforms: true }, { ...env, [variable]: value }, 'linux'), new RegExp('Invalid name in ' + variable));
    }
});

function git(cwd, ...args) {
    return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args],
        { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

async function fixture(t) {
    const parent = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'cocos-platform-release-')));
    t.after(() => fs.rm(parent, { recursive: true, force: true }));
    const cli = join(parent, 'cocos-cli');
    const repo = join(parent, 'publisher source');
    await fs.mkdir(cli);
    await fs.mkdir(repo);
    git(repo, 'init', '-q', '-b', 'remote-key-management');
    const name = 'cocos-platform-protection';
    await fs.writeFile(join(repo, 'package.json'), JSON.stringify({ name, version: '1.0.0', scripts: { release: 'node publisher.cjs' } }));
    await fs.writeFile(join(repo, 'package-lock.json'), JSON.stringify({ name, lockfileVersion: 3, packages: { '': { name, version: '1.0.0' } } }));
    async function commitRelease(sha) {
        await fs.writeFile(join(repo, 'publisher.cjs'), 'console.log("COCOS_PLATFORM_RELEASE_LOCK_SHA256=' + sha + '");\n');
        git(repo, 'add', '.');
        git(repo, 'commit', '-qm', 'Release ' + sha[0]);
        return git(repo, 'rev-parse', 'HEAD');
    }
    await commitRelease(firstLock);
    return { cli, repo, sibling: join(parent, name + '-npm'), commitRelease };
}

test('clones protection into a sibling, then advances its remote key branch without overwriting local work', async t => {
    const { cli, repo, sibling, commitRelease } = await fixture(t);
    assert.equal(await republishPlatformNpm(cli, repo), firstLock);
    assert.equal(git(sibling, 'branch', '--show-current'), 'remote-key-management');
    git(sibling, 'switch', '--create', 'local-feature');

    const second = await commitRelease(secondLock);
    assert.equal(await republishPlatformNpm(cli, repo), secondLock);
    assert.equal(git(sibling, 'branch', '--show-current'), 'remote-key-management');
    assert.equal(git(sibling, 'rev-parse', 'HEAD'), second);

    const file = join(sibling, 'publisher.cjs');
    await fs.appendFile(file, '// local edit\n');
    await assert.rejects(republishPlatformNpm(cli, repo), /checkout has local changes/);
    assert.match(await fs.readFile(file, 'utf8'), /local edit/);
    git(sibling, 'add', 'publisher.cjs');
    git(sibling, 'commit', '-qm', 'Local main commit');
    const local = git(sibling, 'rev-parse', 'HEAD');
    await assert.rejects(republishPlatformNpm(cli, repo), /remote-key-management has commits outside the configured remote remote-key-management/);
    assert.equal(git(sibling, 'rev-parse', 'HEAD'), local);
});

test('platform publication recovers after an interrupted process and leaves live and legacy publishers alone', async t => {
    const { cli, repo, sibling } = await fixture(t);
    const lock = join(dirname(cli), '.cocos-platform-protection-release.lock');
    const { withDirectoryLock } = require('../engine-parts');
    await fs.mkdir(lock);
    await assert.rejects(republishPlatformNpm(cli, repo), /legacy platform release/);
    await fs.rmdir(lock);
    await withDirectoryLock(lock, async () => {
        await assert.rejects(republishPlatformNpm(cli, repo), /Timed out waiting for the lock/);
        await assert.rejects(fs.stat(sibling), { code: 'ENOENT' });
    });
    execFileSync(process.execPath, ['-e', `
        require(process.argv[1]).withDirectoryLock(process.argv[2], () => process.exit(0));
    `, require.resolve('../engine-parts'), lock]);
    assert.equal((await fs.readdir(lock)).length, 1);
    assert.equal(await republishPlatformNpm(cli, repo, { npmReleaseId: 'cli-1-2' }), firstLock);
    await assert.rejects(fs.stat(lock), { code: 'ENOENT' });
});

test('a legacy publisher can acquire the lock while the new publisher is starting', async t => {
    const { cli, repo, sibling } = await fixture(t);
    const lock = join(dirname(cli), '.cocos-platform-protection-release.lock');
    const mkdir = fs.mkdir;
    let raced = false;
    t.mock.method(fs, 'mkdir', async (path, options) => {
        if (!raced && (path === lock || path.startsWith(lock + '.'))) {
            raced = true;
            await mkdir(lock);
        }
        return mkdir(path, options);
    });
    await assert.rejects(republishPlatformNpm(cli, repo), /legacy platform release/);
    assert.equal(raced, true);
    assert.deepEqual(await fs.readdir(lock), []);
    await assert.rejects(fs.stat(sibling), { code: 'ENOENT' });
});

function usePlatformRelease(t, repo) {
    const env = { COCOS_NPM_URL: 'https://packages.example.test/internal/', COCOS_PLATFORM_PROTECTION_REPO: repo,
        COCOS_SDK_PLATFORM_PARTNER: 'pink', COCOS_NPM_COMPONENTS_ENVIRONMENT: 'fat',
        COCOS_PLATFORM_RELEASE_LOCK_SHA256: '', COCOS_NODE_PLATFORM_RELEASE_LOCK_SHA256: '' };
    const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
    t.after(() => {
        for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    });
    Object.assign(process.env, env);
}

test('an unpinned target reads its own index even if the other target is pinned', async t => {
    usePlatformRelease(t, 'fixture');
    process.env.COCOS_NPM_URL = 'https://cdn.example.test/npm/v1/cocos-cli/';
    const urls = [];
    t.mock.method(globalThis, 'fetch', async url => {
        urls.push(url.href);
        return new Response(null, { status: 404 });
    });
    for (const [releaseType, partner, other] of [
        ['nodejs', 'npm', 'COCOS_PLATFORM_RELEASE_LOCK_SHA256'],
        ['electron', 'pink', 'COCOS_NODE_PLATFORM_RELEASE_LOCK_SHA256'],
    ]) {
        process.env[other] = firstLock;
        await assert.rejects(prepareReleaseFiles({ root: 'cli', files: [], target: 'release', releaseType, dryRun: true }),
            /Cannot download the platform release index/);
        assert.deepEqual(urls.splice(0), [`https://cdn.example.test/npm/v1/${partner}/fat/locks/latest.json`]);
        delete process.env[other];
    }
});

test('a pinned CLI or SDK lock cannot switch to a new publication, including a forced rebuild', async t => {
    usePlatformRelease(t, 'fixture');
    process.env.COCOS_NPM_URL = 'https://cdn.example.test/npm/v1/cocos-cli/';
    process.env.COCOS_PLATFORM_RELEASE_LOCK_SHA256 = firstLock;
    process.env.COCOS_NODE_PLATFORM_RELEASE_LOCK_SHA256 = secondLock;
    const publish = t.mock.method(require('../republish-platform-npm.cjs'), 'republishPlatformNpm', async () => secondLock);
    const stale = new platformNpm.StalePlatformNpmError('Stale pin');
    const seen = [];
    t.mock.method(platformNpm, 'preparePlatformNpmFiles', async ({ partner, downloadBase, releaseLockSha256 }) => {
        seen.push([partner, downloadBase, releaseLockSha256]);
        throw stale;
    });
    for (const forceRebuild of [false, true]) {
        stale.forceRebuild = forceRebuild;
        for (const [target, releaseType] of [['cli-sdk'], ['release', 'electron'], ['release', 'nodejs']]) {
            const variable = releaseType === 'nodejs' ? 'COCOS_NODE_PLATFORM_RELEASE_LOCK_SHA256' : 'COCOS_PLATFORM_RELEASE_LOCK_SHA256';
            await assert.rejects(prepareReleaseFiles({ root: 'cli', files: [], target, releaseType }),
                error => error.cause === stale && error.message.includes(variable));
        }
        assert.equal(publish.mock.callCount(), 0);
        assert.deepEqual(seen.splice(0), [
            ['pink', 'https://cdn.example.test/npm/v1/pink/fat/', firstLock],
            ['pink', 'https://cdn.example.test/npm/v1/pink/fat/', firstLock],
            ['npm', 'https://cdn.example.test/npm/v1/npm/fat/', secondLock],
        ]);
    }
});

test('a refreshed SDK lock can reuse an old package that needs one forced rebuild', async t => {
    usePlatformRelease(t, 'fixture');
    const stale = new platformNpm.StalePlatformNpmError('Outdated platform commits');
    const missing = new platformNpm.StalePlatformNpmError('Missing PinK entry');
    missing.forceRebuild = true;
    const failed = new Error('Archive download failed');
    const input = { root: 'cli', target: 'release', files: [] };
    const published = [];
    const locks = [];
    let failures = [stale, missing];
    t.mock.method(require('../republish-platform-npm.cjs'), 'republishPlatformNpm', async (root, repo, { forceRebuild }) => {
        published.push(forceRebuild);
        assert.ok(published.length <= 2, 'too many publication attempts');
        return forceRebuild ? secondLock : firstLock;
    });
    t.mock.method(platformNpm, 'preparePlatformNpmFiles', async ({ releaseLockSha256, files }) => {
        locks.push(releaseLockSha256);
        if (failures.length) throw failures.shift();
        return { files, metadata: { releaseLockSha256 } };
    });

    assert.equal((await prepareReleaseFiles(input)).metadata.releaseLockSha256, secondLock);
    assert.deepEqual(locks, [undefined, firstLock, secondLock]);
    assert.deepEqual(published, [false, true]);

    for (const [errors, expected] of [
        [[stale, stale], [false]],
        [[stale, failed], [false]],
        [[missing, missing], [true]],
        [[stale, missing, missing], [false, true]],
    ]) {
        published.length = 0;
        failures = [...errors];
        await assert.rejects(prepareReleaseFiles(input), error => error === errors.at(-1));
        assert.deepEqual(published, expected);
    }

    published.length = 0;
    for (const options of [{ dryRun: true }, { publishPlatformNpm: false }]) {
        failures = [missing];
        await assert.rejects(prepareReleaseFiles({ ...input, ...options }), error => error === missing);
    }
    assert.deepEqual(published, []);
});

test('CLI release and SDK packing republish stale platform packages and retry by the published SHA', async t => {
    const { cli, repo, sibling } = await fixture(t);
    usePlatformRelease(t, repo);
    const files = [{ path: 'dist/index.js' }];
    const input = { root: cli, files, target: 'release' };
    const stale = new platformNpm.StalePlatformNpmError('Stale platform package');
    let failure;
    const prepare = t.mock.method(platformNpm, 'preparePlatformNpmFiles', async ({ files, releaseLockSha256 }) => {
        if (failure && !releaseLockSha256) throw failure;
        return { files, metadata: { releaseLockSha256 } };
    });
    assert.equal((await prepareReleaseFiles(input)).files, files);
    failure = new Error('GitHub read access failed');
    await assert.rejects(prepareReleaseFiles(input), error => error === failure);
    failure = stale;
    await assert.rejects(prepareReleaseFiles({ ...input, dryRun: true }), error => error === stale);
    await assert.rejects(prepareReleaseFiles({ ...input, publishPlatformNpm: false }), error => error === stale);

    await fs.writeFile(join(cli, 'package.json'), JSON.stringify({ name: 'test-cli', version: '1.0.0' }));
    for (const relative of REQUIRED.cli) {
        const file = join(cli, relative);
        await fs.mkdir(dirname(file), { recursive: true });
        await fs.writeFile(file, 'prepared');
    }
    const sdk = { kind: 'cli', source: cli, output: join(cli, 'sdk-output') };
    await assert.rejects(packSdk({ ...sdk, dryRun: true }), error => error === stale);
    await assert.rejects(fs.stat(sibling), { code: 'ENOENT' });

    const releaseCallStart = prepare.mock.callCount();
    assert.equal((await prepareReleaseFiles(input)).metadata.releaseLockSha256, firstLock);
    assert.deepEqual(prepare.mock.calls.slice(releaseCallStart).map(call => call.arguments[0].releaseLockSha256), [undefined, firstLock]);

    const sdkCallStart = prepare.mock.callCount();
    assert.equal((await packSdk(sdk)).releaseExtension.releaseLockSha256, firstLock);
    assert.deepEqual(prepare.mock.calls.slice(sdkCallStart).map(call => call.arguments[0].releaseLockSha256), [undefined, firstLock]);

    // A fixed packer needs a fresh upload even when no PAL source commit changed.
    stale.forceRebuild = true;
    await fs.appendFile(join(repo, 'publisher.cjs'),
        'require("node:assert/strict").match(process.argv.slice(2).join(" "), /^--ref remote-key-management --partner pink --env fat --release-id cli-sdk-[a-f0-9-]+$/);\n');
    git(repo, 'commit', '-qam', 'Expect a fresh SDK platform build');
    assert.equal((await prepareReleaseFiles(input)).metadata.releaseLockSha256, firstLock);
});

test('npm uses the same remote key branch with a unique release ID', async t => {
    const { cli, repo, sibling } = await fixture(t);
    const run = { GITHUB_RUN_ID: '12345678901234567', GITHUB_RUN_ATTEMPT: '1' };
    const first = cliNpmReleaseId(run);
    assert.equal(first, 'cli-12345678901234567-1');
    const npmReleaseId = cliNpmReleaseId({ ...run, GITHUB_RUN_ATTEMPT: '2' });
    assert.equal(npmReleaseId, 'cli-12345678901234567-2');
    assert.throws(() => cliNpmReleaseId({ GITHUB_ACTIONS: 'true', GITHUB_RUN_ID: '123' }), /GITHUB_RUN_ATTEMPT/);
    assert.match(cliNpmReleaseId({}), /^cli-local-[a-f0-9-]+$/);
    const expected = ['--ref', 'remote-key-management', '--partner', 'npm', '--env', 'prod', '--release-id', npmReleaseId];
    const downloadBase = 'https://cdn.example.test/npm/v1/npm/prod/';
    const packageUrl = downloadBase + npmReleaseId + '/sudv2/sudv2.tgz';
    await fs.writeFile(join(repo, 'publisher.cjs'), 'require("node:assert/strict").deepEqual(process.argv.slice(2), ' +
        JSON.stringify(expected) + ');\n' +
        'console.log("Package URL: ' + packageUrl + '");\nconsole.error("Package URL: ' + packageUrl + '");\n' +
        'console.log("COCOS_PLATFORM_RELEASE_LOCK_SHA256=' + secondLock + '");\n');
    git(repo, 'commit', '-qam', 'Remote key publisher');
    const stdout = t.mock.method(console, 'log', () => {});
    const stderr = t.mock.method(console, 'error', () => {});
    assert.equal(await republishPlatformNpm(cli, repo, { npmReleaseId, downloadBase }), secondLock);
    for (const stream of [stdout, stderr]) {
        const lines = stream.mock.calls.map(call => call.arguments.join(' '));
        assert.ok(lines.includes('Package URL: [platform CDN]'));
        assert.ok(lines.every(line => !line.includes(packageUrl)));
    }
    assert.equal(git(sibling, 'branch', '--show-current'), 'remote-key-management');

    // Another partner and environment are passed on to the publisher as they are named.
    const other = ['--ref', 'remote-key-management', '--partner', 'partner-b', '--env', 'fat', '--release-id', npmReleaseId];
    await fs.writeFile(join(repo, 'publisher.cjs'), 'require("node:assert/strict").deepEqual(process.argv.slice(2), ' +
        JSON.stringify(other) + ');\nconsole.log("COCOS_PLATFORM_RELEASE_LOCK_SHA256=' + secondLock + '");\n');
    git(repo, 'commit', '-qam', 'Publisher for another partner');
    assert.equal(await republishPlatformNpm(cli, repo, { npmReleaseId, downloadBase, partner: 'partner-b', environment: 'fat' }), secondLock);
});

test('SDK selects a remote CDN by partner and environment', () => {
    const env = { COCOS_NPM_URL: 'https://cdn.example.test/npm/v1/cocos-cli/' };
    const both = { ...env, COCOS_SDK_PLATFORM_PARTNER: 'pink' };
    assert.equal(sdkPlatformSource(both, 'electron').partner, 'pink');
    assert.deepEqual(sdkPlatformSource(both, 'nodejs'), { partner: 'npm', environment: 'prod', downloadBase: 'https://cdn.example.test/npm/v1/npm/prod/' });
    assert.equal(sdkPlatformSource({ COCOS_NPM_URL: 'https://mirror.test/{partner}/{environment}/' }, 'nodejs').downloadBase,
        'https://mirror.test/npm/prod/');
    assert.deepEqual(sdkPlatformSource(env), { partner: 'pink', environment: 'prod', downloadBase: 'https://cdn.example.test/npm/v1/pink/prod/' });
    assert.equal(sdkPlatformSource({ ...env, COCOS_SDK_PLATFORM_PARTNER: 'npm', COCOS_NPM_COMPONENTS_ENVIRONMENT: 'fat' }).downloadBase,
        'https://cdn.example.test/npm/v1/npm/fat/');
    const url = 'https://cdn.example.test/npm/v1/npm/prod/';
    assert.deepEqual(sdkPlatformSource({ COCOS_NPM_URL: url }), { partner: 'npm', environment: 'prod', downloadBase: url });
    assert.throws(() => sdkPlatformSource({ ...env, COCOS_SDK_PLATFORM_PARTNER: '../invalid' }));
});

test('standard CDN paths resolve a single placeholder without mixing SDK and CLI channels', () => {
    const base = 'https://cdn.example.test/npm/v1/';
    const byPartner = { COCOS_NPM_URL: base + '{partner}/fat/' };
    assert.deepEqual(sdkPlatformSource(byPartner, 'electron'),
        { partner: 'pink', environment: 'fat', downloadBase: base + 'pink/fat/' });
    const byEnvironment = { COCOS_NPM_URL: base + 'pink/{environment}', COCOS_NPM_COMPONENTS_ENVIRONMENT: 'dev' };
    assert.deepEqual(sdkPlatformSource(byEnvironment, 'nodejs'),
        { partner: 'npm', environment: 'dev', downloadBase: base + 'npm/dev/' });
    assert.deepEqual(sdkPlatformSource({ COCOS_NPM_URL: base + 'opengame/{environment}/' }),
        { partner: 'opengame', environment: 'prod', downloadBase: base + 'opengame/prod/' });
});

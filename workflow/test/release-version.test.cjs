'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { mainReleaseVersion } = require('../release-version');

test('main follows the latest remote beta branch once per release, even without fetching', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-release-version-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const remote = path.join(root, 'upstream');
    const local = path.join(root, 'checkout');
    const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe' });
    const env = { ...process.env, GITHUB_ACTIONS: 'false' };
    const version = () => mainReleaseVersion(local, env);
    assert.equal(version(), undefined);
    git(root, 'init', '-b', 'main', remote);
    git(remote, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
        'commit', '--allow-empty', '--no-gpg-sign', '-m', 'initial');
    git(root, 'clone', '--single-branch', remote, local);
    git(remote, 'tag', '--no-sign', 'v9.0.0-beta.99');
    for (const name of ['v1.0.0-rc.1', 'v1.0.0-beta.2-fix', 'v1.0.0-beta.01', 'fix/v1.0.0-beta.1']) {
        git(remote, 'branch', name);
    }
    assert.throws(version, /no vX.Y.Z-beta.N branches/);
    git(remote, 'branch', 'v0.2.0-beta.5');
    assert.equal(version(), '0.2.0-beta.6');
    assert.equal(version(), '0.2.0-beta.6');
    git(remote, 'branch', 'v0.2.0-beta.9');
    git(remote, 'branch', 'v0.2.0-beta.10');
    assert.equal(version(), '0.2.0-beta.11');
    git(remote, 'branch', 'v0.3.0-beta.0');
    assert.equal(version(), '0.3.0-beta.1');

    git(local, 'switch', '--detach');
    assert.equal(version(), undefined);
    const actions = { ...env, GITHUB_ACTIONS: 'true', GITHUB_REF: 'refs/heads/main' };
    assert.equal(mainReleaseVersion(local, actions), '0.3.0-beta.1');
    assert.equal(mainReleaseVersion(local, { ...actions, GITHUB_REF: 'refs/tags/v1.0.0' }), undefined);
    git(local, 'switch', '-c', 'v0.2.0-beta.5');
    git(local, 'remote', 'remove', 'origin');
    assert.equal(mainReleaseVersion(local, actions), undefined);
    git(local, 'switch', 'main');
    git(local, 'remote', 'add', 'origin', path.join(root, 'missing'));
    assert.throws(version, /failed to query beta branches on origin/);
});

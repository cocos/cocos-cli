'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { run } = require('./headless.cjs');

const scene = 'db://assets/Arena.scene';
const node = 'Canvas/Score';
const label = { type: 'cc.Label', path: node + '/cc.Label', uuid: 'label-id', enabled: true };
const check = ['verify', '--scene', scene, '--node', node, '--component', label.type, '--property', 'string', '--equals', '"Ready"'];

function fixture(overrides = {}) {
    const data = {
        'scene-query-current': { assetUrl: scene, assetUuid: 'scene-id' },
        'scene-query-node': { nodeId: 'node-id', path: node, properties: { active: true },
            components: [label], children: Array.from({ length: 20 }, (_, i) => ({ path: node + '/' + i })) },
        'scene-query-component': { ...label, path: label.path + '_001',
            properties: { string: { value: 'Ready' }, password: { value: 'private' } } },
        'assets-query-asset-info': { url: scene, uuid: 'scene-id', imported: true, invalid: false, file: 'private' },
        ...overrides,
    };
    const calls = [];
    let sessions = 0;
    async function connect(options, timeout, use) {
        ++sessions;
        return use({ call: async (name, args) => {
            calls.push({ name, args });
            const result = data[name];
            return { code: 200, data: typeof result === 'function' ? result() : result };
        } });
    }
    return { data, calls, connect, sessions: () => sessions };
}

test('headless uses a single read-only session, binds component by UUID and limits output', async () => {
    const { connect, calls, sessions } = fixture();
    const result = await run([...check, '--asset', scene], connect);
    assert.equal(result.status, 'PASS');
    assert.equal(result.property.value, 'Ready');
    assert.equal(result.component.uuid, 'label-id');
    assert.equal(result.asset.uuid, result.scene.uuid);
    assert.doesNotMatch(JSON.stringify(result), /private/);
    assert.equal(sessions(), 1);
    assert.deepEqual(calls.map(c => c.name), ['scene-query-current', 'scene-query-node', 'scene-query-component',
        'assets-query-asset-info', 'scene-query-current']);
    assert.deepEqual(calls[2].args, { component: { componentPath: label.path } });
    const output = await run(['snapshot', '--node', node], connect);
    assert.equal(output.status, 'OBSERVED');
    assert.equal(output.children.count, 20);
    assert.equal(output.children.paths.length, 12);
    assert.deepEqual(output.components.paths, [label.path]);
});

test('headless rejects an ambiguous type and uses the exact indexed component path', async () => {
    const { data, connect } = fixture();
    data['scene-query-node'].components.push({ ...label, uuid: 'other-id', path: label.path + '_001' });
    assert.equal((await run(check, connect)).status, 'UNVERIFIED');
    assert.equal((await run(check.map(v => v === label.type ? label.path : v), connect)).status, 'PASS');
    data['scene-query-component'].uuid = 'replacement';
    assert.equal((await run(check.map(v => v === label.type ? label.path : v), connect)).status, 'UNVERIFIED');
});

test('headless compares typed values strictly and checks the requested asset', async () => {
    const { data, connect } = fixture();
    const args = ['verify', '--scene', scene, '--node', node, '--property', 'active', '--equals'];
    assert.equal((await run([...args, 'true'], connect)).status, 'PASS');
    assert.equal((await run([...args, '"true"'], connect)).status, 'FAIL');
    assert.equal((await run([...check.slice(0, -1), '"Different"'], connect)).status, 'FAIL');
    assert.equal((await run(['verify', '--scene', 'db://assets/Other.scene'], connect)).status, 'FAIL');
    data['assets-query-asset-info'].invalid = true;
    assert.equal((await run([...check, '--asset', scene], connect)).status, 'FAIL');
    data['assets-query-asset-info'].uuid = 'other';
    assert.equal((await run([...check, '--asset', scene], connect)).status, 'UNVERIFIED');
});

test('headless does not pass on missing data, changed scenes, backend errors or absent scenes', async () => {
    let count = 0;
    const cases = [
        fixture({ 'scene-query-current': () => ({ assetUrl: scene, assetUuid: String(++count) }) }).connect,
        fixture({ 'scene-query-current': undefined }).connect,
        fixture({ 'scene-query-component': { ...label, properties: {} } }).connect,
        async (_, __, use) => use({ call: async () => ({ code: 400, data: { assetUrl: scene, assetUuid: 'id' } }) }),
        async () => { throw new Error('private'); },
    ];
    for (const connect of cases) {
        const result = await run(check, connect);
        assert.equal(result.status, 'UNVERIFIED');
        assert.doesNotMatch(JSON.stringify(result), /private/);
    }
});

test('headless invalid options fail before a connection and remote addresses are refused', async () => {
    const { connect, sessions } = fixture();
    for (const args of [
        ['verify'], ['snapshot', '--scene', '/game.scene'], ['snapshot', '--component', 'cc.Label'],
        ['snapshot', '--node', node, '--property', 'password'], ['snapshot', '--equals', 'true'],
        ['snapshot', '--url', 'http://localhost', '--project', '.'], [...check, '--scene', scene],
        check.slice(0, -2), [...check.slice(0, -1), 'invalid'], ['write'],
    ]) assert.equal((await run(args, connect)).status, 'UNVERIFIED');
    assert.equal(sessions(), 0);
    const remote = await run(['snapshot', '--url', 'https://example.invalid/mcp']);
    assert.equal(remote.status, 'UNVERIFIED');
    assert.match(remote.reason, /loopback|environment proxy/);
});

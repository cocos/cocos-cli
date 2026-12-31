'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { run } = require('./headless.cjs');
const { DumpConverter } = require('tsx/cjs/api').require('../../../../src/core/scene/main-process/proxy/dump-converter.ts', __filename);

const scene = 'db://assets/Arena.scene';
const node = 'Canvas/Score';
const label = { type: 'cc.Label', path: node + '/cc.Label', uuid: 'label-id', enabled: true };
const check = ['verify', '--scene', scene, '--node', node, '--component', label.type, '--property', 'string', '--equals', '"Ready"'];
const field = value => ({ value });

function fixture(overrides = {}, { tools, code = 200 } = {}) {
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
    let sessions = 0, listings = 0;
    async function connect(options, timeout, use) {
        ++sessions;
        return use({
            list: async () => {
                ++listings;
                return new Map((tools ?? Object.keys(data)).map(name => [name, { name }]));
            },
            call: async (name, args) => {
                calls.push({ name, args });
                const result = data[name];
                return { code, data: typeof result === 'function' ? result() : result };
            },
        });
    }
    return { data, calls, connect, sessions: () => sessions, listings: () => listings };
}

test('headless uses a single read-only session, binds component by UUID and limits output', async () => {
    const { connect, calls, sessions, listings } = fixture();
    const result = await run([...check, '--asset', scene], connect);
    assert.equal(result.status, 'PASS');
    assert.equal(result.property.value, 'Ready');
    assert.equal(result.component.uuid, 'label-id');
    assert.equal(result.asset.uuid, result.scene.uuid);
    assert.doesNotMatch(JSON.stringify(result), /private/);
    assert.equal(sessions(), 1);
    assert.equal(listings(), 1);
    assert.deepEqual(calls.map(c => c.name), ['scene-query-current', 'scene-query-node', 'scene-query-component',
        'assets-query-asset-info', 'scene-query-current']);
    assert.deepEqual(calls[2].args, { component: { componentPath: label.path } });
    const output = await run(['snapshot', '--node', node], connect);
    assert.equal(output.status, 'OBSERVED');
    assert.equal(output.children.count, 20);
    assert.equal(output.children.paths.length, 12);
    assert.deepEqual(output.components.paths, [label.path]);
});

test('text project MCP visibility governs live reads, including explicit URLs and attached editors', async () => {
    const { shouldExposeDecoratorTool, shouldExposeTsceneCustomTool } =
        require('tsx/cjs/api').require('../../../../src/mcp/project-mode.ts', __filename);
    const textScene = 'db://assets/Arena.tscene';
    const endpoint = ['--url', 'http://127.0.0.1:9527/mcp'];
    for (const hasEditor of [false, true]) {
        const tools = Object.keys(fixture().data).filter(name => shouldExposeDecoratorTool(name, 'text', hasEditor));
        if (shouldExposeTsceneCustomTool('tscene-validate', 'text')) tools.push('tscene-validate');
        const { connect, calls } = fixture({ 'scene-query-current': { assetUrl: textScene, assetUuid: 'scene-id' } }, { tools });
        const result = await run([...check.map(v => v === scene ? textScene : v), ...endpoint], connect);
        assert.equal(result.status, 'UNVERIFIED');
        assert.match(result.reason, hasEditor ? /scene-query-node/ : /scene-query-current/);
        assert.match(result.reason, /tscene-validate/);
        assert.deepEqual(calls, []);
        const snapshot = await run(['snapshot', ...endpoint], connect);
        assert.equal(snapshot.status, hasEditor ? 'OBSERVED' : 'UNVERIFIED');
        assert.deepEqual(calls.map(c => c.name), hasEditor ? ['scene-query-current'] : []);
    }
});

test('headless requires only queries used by this operation and cannot pass on missing live data', async () => {
    const { connect, calls } = fixture({}, { tools: ['scene-query-current', 'scene-query-node'] });
    const property = await run(check, connect);
    assert.equal(property.status, 'UNVERIFIED');
    assert.match(property.reason, /scene-query-component/);
    assert.doesNotMatch(property.reason, /tscene-validate/);
    const asset = await run(['snapshot', '--asset', scene], connect);
    assert.equal(asset.status, 'UNVERIFIED');
    assert.match(asset.reason, /assets-query-asset-info/);
    assert.deepEqual(calls, []);
    assert.equal((await run(['snapshot', '--node', node, '--component', label.type], connect)).status, 'OBSERVED');
});

test('headless rejects an ambiguous type and uses the exact indexed component path', async () => {
    const { data, connect } = fixture();
    data['scene-query-node'].components.push({ ...label, uuid: 'other-id', path: label.path + '_001' });
    assert.equal((await run(check, connect)).status, 'UNVERIFIED');
    assert.equal((await run(check.map(v => v === label.type ? label.path : v), connect)).status, 'PASS');
    data['scene-query-component'].uuid = 'replacement';
    assert.equal((await run(check.map(v => v === label.type ? label.path : v), connect)).status, 'UNVERIFIED');
});

test('a scene root without a component list still supports node reads and typed checks', async () => {
    const root = DumpConverter.toNode({
        isScene: true, uuid: field('root-id'), name: field('Arena'), active: field(false),
        children: [{ value: { uuid: 'canvas-id' }, __path__: 'Canvas', __name__: 'Canvas' }],
    });
    const { connect, calls } = fixture({ 'scene-query-node': root });
    const result = await run(['snapshot', '--node', '/', '--property', 'name'], connect);
    assert.equal(result.status, 'OBSERVED');
    assert.equal(result.property.value, 'Arena');
    assert.deepEqual(result.children.paths, ['Canvas']);
    assert.equal(Object.hasOwn(result, 'components'), false);
    const args = ['verify', '--scene', scene, '--node', '/'];
    assert.equal((await run([...args, '--property', 'active', '--equals', 'false'], connect)).status, 'PASS');
    assert.equal((await run([...args, '--component', 'cc.Label'], connect)).status, 'UNVERIFIED');
    root.components = [];
    assert.equal((await run([...args, '--component', 'cc.Label'], connect)).status, 'FAIL');
    assert.equal(calls.some(c => c.name === 'scene-query-component'), false);
});

test('an open prefab uses its asset UUID, independently of live root and source node IDs', async () => {
    const prefab = DumpConverter.toNode({
        uuid: field('live-root'), name: field('Card'), active: field(true),
        position: field({}), rotation: field({}), scale: field({}), mobility: field(0), layer: field(0),
        __prefab__: { __root__: { nodeId: 'live-root' }, __asset__: { uuid: 'card-id', data: { nodeId: 'source-root' } } },
    });
    const card = { uuid: 'card-id', url: 'db://assets/Card.prefab', type: 'cc.Prefab', imported: true, invalid: false };
    const { connect, calls, data } = fixture({ 'scene-query-current': prefab, 'assets-query-asset-info': card });
    const snapshot = await run(['snapshot'], connect);
    assert.equal(snapshot.status, 'OBSERVED');
    assert.deepEqual(snapshot.scene, { url: card.url, uuid: card.uuid });
    assert.equal(calls[1].args.urlOrUUIDOrPath, card.uuid);
    const checked = await run(['verify', '--scene', card.url, '--asset', card.url, '--node', node], connect);
    assert.equal(checked.status, 'PASS');
    assert.equal(checked.asset.uuid, card.uuid);
    assert.equal((await run(['verify', '--scene', scene], connect)).status, 'FAIL');
    data['scene-query-node'] = { ...prefab, path: '/' };
    assert.equal((await run(['snapshot', '--node', '/'], connect)).status, 'OBSERVED');
    data['scene-query-node'].nodeId = 'source-root';
    assert.equal((await run(['snapshot', '--node', '/'], connect)).status, 'UNVERIFIED');
    let reads = 0;
    data['scene-query-current'] = () => ++reads === 1 ? prefab : { ...prefab, prefab: { asset: { uuid: 'other' } } };
    assert.equal((await run(['snapshot'], connect)).status, 'UNVERIFIED');
});

test('incomplete scene or prefab identities cannot borrow another asset or node UUID', async () => {
    const root = { nodeId: 'root', prefab: { asset: { uuid: 'card-id' } } };
    const card = { uuid: 'card-id', url: 'db://assets/Card.prefab' };
    for (const current of [
        { ...root, assetUrl: scene }, { ...root, assetUuid: '' }, { ...root, assetType: 'cc.SceneAsset' }, { nodeId: 'card-id' },
        { ...root, prefab: { ...root.prefab, root: { nodeId: 'someone-else' } } },
    ]) {
        const { connect, calls } = fixture({ 'scene-query-current': current, 'assets-query-asset-info': card });
        assert.equal((await run(['snapshot'], connect)).status, 'UNVERIFIED');
        assert.deepEqual(calls.map(c => c.name), ['scene-query-current']);
    }
    const missing = fixture({ 'scene-query-current': root }, { tools: ['scene-query-current'] });
    assert.equal((await run(['snapshot'], missing.connect)).status, 'UNVERIFIED');
    const { connect, data } = fixture({ 'scene-query-current': root });
    assert.equal((await run(['snapshot'], connect)).status, 'UNVERIFIED');
    data['assets-query-asset-info'] = { ...card, type: 'cc.SceneAsset' };
    assert.equal((await run(['snapshot'], connect)).status, 'UNVERIFIED');
    data['scene-query-current'] = { assetUrl: scene, assetUuid: 'scene-id', prefab: root.prefab };
    assert.equal((await run(['verify', '--scene', scene], connect)).status, 'PASS');
});

test('snapshot and verify read the Scene API dump shapes without losing falsy values', async () => {
    const component = { component_path: label.path, type: label.type, cid: 'label-class', value: {
        uuid: field(label.uuid), name: field('Score<Label>'), enabled: field(false),
        string: field(''), type: field(0), font: field(null),
    } };
    const nodeFields = {
        active: false, position: { x: 1, y: 0, z: -5 }, rotation: { x: 0, y: 0, z: 90 },
        scale: { x: 1, y: 1, z: 1 }, mobility: 0, layer: 0,
    };
    const info = DumpConverter.toNode({
        uuid: field('node-id'), name: field('Score'), __comps__: [component],
        ...Object.fromEntries(Object.entries(nodeFields).map(([key, value]) => [key, field(value)])),
    }, { path: node });
    const { connect } = fixture({ 'scene-query-node': info, 'scene-query-component': DumpConverter.toComponent(component) });
    for (const [selector, fields] of [
        [[], { name: 'Score', nodeId: 'node-id', ...nodeFields }],
        [['--component', label.type], { enabled: false, name: 'Score<Label>', uuid: label.uuid, string: '', type: 0, font: null }],
    ]) {
        for (const [key, value] of Object.entries(fields)) {
            const args = ['--node', node, ...selector, '--property', key];
            const snapshot = await run(['snapshot', ...args], connect);
            assert.equal(snapshot.status, 'OBSERVED', key);
            assert.deepEqual(snapshot.property, { name: key, value });
            const verify = await run(['verify', '--scene', scene, ...args, '--equals', JSON.stringify(value)], connect);
            assert.equal(verify.status, 'PASS', key);
        }
        const hidden = await run(['snapshot', '--node', node, ...selector, '--property', 'properties'], connect);
        assert.equal(hidden.status, 'UNVERIFIED');
    }
});

test('enabled uses confirmed component detail and never guesses from a summary or nested property', async () => {
    const { data, connect } = fixture();
    const detail = data['scene-query-component'];
    const args = ['verify', '--scene', scene, '--node', node, '--component', label.path, '--property', 'enabled', '--equals', 'true'];
    detail.enabled = false;
    const result = await run(args, connect);
    assert.equal(result.status, 'FAIL');
    assert.equal(result.component.enabled, false);
    assert.equal(result.property.value, false);
    detail.properties.enabled = { value: true };
    delete detail.enabled;
    assert.equal((await run(args, connect)).status, 'UNVERIFIED');
    detail.enabled = 'true';
    assert.equal((await run(args, connect)).status, 'UNVERIFIED');
    detail.enabled = true;
    detail.type = 'cc.Sprite';
    assert.equal((await run(args, connect)).status, 'UNVERIFIED');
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
        fixture({}, { code: 400 }).connect,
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

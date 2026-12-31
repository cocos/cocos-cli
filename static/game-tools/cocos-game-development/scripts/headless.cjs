#!/usr/bin/env node
'use strict';

const path = require('node:path');
const { isDeepStrictEqual, parseArgs } = require('node:util');
const { withMcp, CliError, redact } = require('./cocos-mcp.cjs');

const usage = `cocos tools headless snapshot [--node PATH] [--component TYPE_OR_PATH] [--property NAME] [--asset DB_URL]
cocos tools headless verify --scene DB_URL [--node PATH] [--component TYPE_OR_PATH] [--property NAME --equals JSON] [--asset DB_URL]
  --project DIR       Discover the ready project backend (default: current directory)
  --url URL           Use an explicit loopback MCP endpoint instead of project discovery
  --sdk-root SDK      CLI installation with the MCP client (default: current CLI)
  --scene DB_URL      Require the already open scene or prefab to match
  --node PATH         Use / for the root or a node addressing path, e.g. Canvas/Score
  --component TYPE_OR_PATH  Use a unique type or the full path returned by snapshot
  --property NAME     Read one node or component property, e.g. name, active, enabled or string
  --equals JSON       Compare without coercion, e.g. true, 3 or '"Victory"'
  --asset DB_URL      Check an imported asset in the same backend

Reads live editor state only. It never starts a backend, switches scenes or writes.
Missing live queries return UNVERIFIED. In text projects, use tscene-validate for
saved files and playtest for runtime behavior.
OBSERVED or PASS exits 0, FAIL exits 1, UNVERIFIED exits 2. A read does not prove
that a scene was saved or the game runs. Save and reopen separately for persistence.`;

function parse(argv) {
    const options = Object.fromEntries(['project', 'url', 'sdk-root', 'scene', 'node', 'component', 'property', 'equals', 'asset']
        .map(name => [name, { type: 'string' }]));
    options.help = { type: 'boolean', short: 'h' };
    let parsed;
    try {
        parsed = parseArgs({ args: argv, options, allowPositionals: true, tokens: true });
    } catch { throw new CliError('Invalid headless options. See --help.'); }
    const { values, positionals, tokens } = parsed;
    if (values.help) return values;
    if (tokens.filter(t => t.kind === 'option').length !== Object.keys(values).length
        || Object.values(values).some(v => !v.trim() || v.length > 1024)) throw new CliError('Expected unique nonempty options up to 1024 characters.');
    const [mode] = positionals;
    if (positionals.length !== 1 || !['snapshot', 'verify'].includes(mode)) throw new CliError('Expected snapshot or verify. See --help.');
    if (values.url && values.project) throw new CliError('Use --project or --url, not both.');
    if (!values.url) values.project ??= process.cwd();
    values['sdk-root'] ??= path.resolve(__dirname, '../../../..');
    if (mode === 'verify' && !values.scene) throw new CliError('verify requires --scene.');
    if ([values.scene, values.asset].some(url => url && !/^db:\/\/assets\/.+/.test(url))) throw new CliError('Expected db://assets/ URLs.');
    if ((values.component || values.property) && !values.node) throw new CliError('Specify --node for a component or property.');
    if (values.property && redact(values.property, null) !== null) throw new CliError('Cannot inspect credential fields.');
    if (Boolean(values.equals) !== Boolean(mode === 'verify' && values.property)) {
        throw new CliError('Use --equals JSON exactly when verifying a property.');
    }
    if (values.equals) {
        try { values.expected = JSON.parse(values.equals); }
        catch { throw new CliError('--equals requires a JSON value, including double quotes for a string.'); }
    }
    return { ...values, mode };
}

function requireEvidence(ok, message) {
    if (!ok) throw new CliError(message);
}

const identity = x => typeof x === 'string' && x.trim().length > 0;
const compact = rows => ({ count: rows.length, paths: rows.slice(0, 12).map(row => row.path) });

function documentIdentity(current) {
    // EditorProxy returns a scene or the live root node of a prefab. A scene
    // may itself reference a prefab. Never fill gaps in its own identity from that reference.
    if (['assetUuid', 'assetUrl', 'assetType', 'assetName'].some(key => Object.hasOwn(current, key))) {
        requireEvidence(identity(current.assetUrl) && identity(current.assetUuid), 'Incomplete scene identity.');
        return { url: current.assetUrl, uuid: current.assetUuid };
    }
    const { nodeId, prefab } = current;
    requireEvidence(identity(nodeId) && identity(prefab?.asset?.uuid) && (!prefab.root || prefab.root.nodeId === nodeId),
        'Incomplete prefab root identity.');
    return { root: nodeId, uuid: prefab.asset.uuid };
}

function readProperty(target, key, isComponent) {
    // DumpConverter lifts these fields out of properties. Other component keys
    // (e.g. a script's "type") must still resolve to their own wrapped values.
    if (isComponent && key === 'enabled') {
        requireEvidence(typeof target.enabled === 'boolean', 'Property is unavailable.');
        return target.enabled;
    }
    if (key === 'name' || key === (isComponent ? 'uuid' : 'nodeId')) {
        requireEvidence(typeof target[key] === 'string', 'Property is unavailable.');
        return target[key];
    }
    const { properties } = target;
    requireEvidence(properties && Object.hasOwn(properties, key), 'Property is unavailable.');
    return isComponent ? properties[key]?.value : properties[key];
}

async function observe({ call, list }, options) {
    const { mode, scene, node, component, property, expected, asset } = options;
    // The connected backend knows its project format and whether a host editor
    // is attached. This also covers explicit --url connections with no local project.
    const tools = await list();
    const required = ['scene-query-current'];
    if (node) required.push('scene-query-node');
    if (component && property) required.push('scene-query-component');
    if (asset) required.push('assets-query-asset-info');
    const missing = required.find(name => !tools.has(name));
    if (missing) {
        const hint = tools.has('tscene-validate')
            ? 'Use tscene-validate for saved files and playtest for runtime behavior.'
            : 'Inspect tools/list on the connected MCP backend.';
        throw new CliError(`Live query ${missing} is unavailable. ${hint}`);
    }

    async function read(name, args) {
        const response = await call(name, args);
        requireEvidence(response?.code === 200 && response.data && typeof response.data === 'object',
            name === 'scene-query-current' ? 'No confirmed open scene or prefab.' : `No valid data from ${name}.`);
        return response.data;
    }
    function assetInfo(key) {
        requireEvidence(tools.has('assets-query-asset-info'), 'Cannot resolve the open prefab without assets-query-asset-info.');
        return read('assets-query-asset-info', { urlOrUUIDOrPath: key, dataKeys: ['uuid', 'url', 'type', 'imported', 'invalid'] });
    }
    const current = await read('scene-query-current');
    const opened = documentIdentity(current);
    const assetUuid = opened.uuid;
    const prefabInfo = opened.root ? await assetInfo(assetUuid) : undefined;
    if (prefabInfo) {
        requireEvidence(prefabInfo.uuid === assetUuid && (prefabInfo.type === undefined || prefabInfo.type === 'cc.Prefab')
            && identity(prefabInfo.url) && prefabInfo.url.startsWith('db://'),
            'Cannot resolve the open prefab in the asset database.');
    }
    const assetUrl = opened.url ?? prefabInfo.url;
    const evidence = { scene: { url: assetUrl, uuid: assetUuid } };
    const fail = reason => ({ status: 'FAIL', reason, ...evidence });
    if (scene && assetUrl !== scene) return fail('Different scene open.');
    if (!node && Array.isArray(current.children)) evidence.children = compact(current.children);
    if (node) {
        const info = await read('scene-query-node', { options: { path: node, includeComponents: true, includeChildren: true } });
        requireEvidence(info.path === node && identity(info.nodeId), 'Cannot confirm the requested node.');
        if (opened.root && node === '/') requireEvidence(info.nodeId === opened.root, 'Different prefab root returned.');
        evidence.node = { path: node, id: info.nodeId, active: info.properties?.active };
        let target = info;
        if (!component) {
            if (Array.isArray(info.components)) evidence.components = compact(info.components);
            if (Array.isArray(info.children)) evidence.children = compact(info.children);
        } else {
            requireEvidence(Array.isArray(info.components), 'Component list is unavailable.');
            const matches = info.components.filter(c => component.includes('/') ? c.path === component : c.type === component);
            if (!matches.length) return fail('Component not found on this node.');
            requireEvidence(matches.length === 1, 'Multiple components of this type. Use the full path.');
            const [{ path: componentPath, uuid, type, enabled }] = matches;
            requireEvidence(identity(uuid) && identity(componentPath) && identity(type), 'Incomplete component identity.');
            evidence.component = { path: componentPath, uuid, type, enabled };
            if (property) {
                const detail = await read('scene-query-component', { component: { componentPath } });
                // A reloaded component can have a suffixed path. Verify the node's component by UUID.
                requireEvidence(detail.uuid === uuid && detail.type === type, 'Component changed during inspection.');
                target = detail;
                if (typeof detail.enabled === 'boolean') evidence.component.enabled = detail.enabled;
            }
        }
        if (property) {
            const actual = readProperty(target, property, Boolean(component));
            requireEvidence(actual !== undefined && JSON.stringify(actual).length <= 1024, 'Property is missing or too large. Inspect it with tools mcp.');
            evidence.property = { name: property, value: actual };
        }
    }
    if (asset) {
        const data = prefabInfo && asset === assetUrl ? prefabInfo : await assetInfo(asset);
        const { url, uuid, type, imported, invalid } = data;
        requireEvidence(url === asset && identity(uuid) && typeof imported === 'boolean' && typeof invalid === 'boolean',
            'Unable to confirm asset identity or import state.');
        if (url === assetUrl) requireEvidence(uuid === assetUuid, 'Open scene and asset database disagree.');
        evidence.asset = { url, uuid, type, imported, invalid };
    }
    if (node || asset || prefabInfo) {
        const last = documentIdentity(await read('scene-query-current'));
        requireEvidence(isDeepStrictEqual(last, opened), 'Scene or prefab changed during inspection.');
    }
    if (mode === 'verify') {
        if (asset && (!evidence.asset.imported || evidence.asset.invalid)) return fail('Asset is not valid and imported.');
        if (property && !isDeepStrictEqual(evidence.property.value, expected)) return fail('Property does not match.');
    }
    return { status: mode === 'verify' ? 'PASS' : 'OBSERVED', ...evidence };
}

async function run(argv, connect = withMcp) {
    try {
        const options = parse(argv);
        if (options.help) return { help: usage };
        return await connect(options, 60000, client => observe(client, options));
    } catch (error) {
        return { status: 'UNVERIFIED', reason: error instanceof CliError ? error.message : 'MCP read failed. Check the owning backend and local logs.' };
    }
}

module.exports = { run };
if (require.main === module) {
    run(process.argv.slice(2)).then(result => {
        console.log(result.help || JSON.stringify(result, redact));
        process.exitCode = result.status === 'UNVERIFIED' ? 2 : result.status === 'FAIL' ? 1 : 0;
    });
}

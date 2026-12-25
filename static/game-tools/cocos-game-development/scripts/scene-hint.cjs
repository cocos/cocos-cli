'use strict';

const { closeSync, lstatSync, openSync, readdirSync, readSync } = require('node:fs');
const path = require('node:path');
const { projectSceneFormat, statIfPresent } = require('./engine-selection.cjs');

const NAME = /^[\p{L}\p{N}_ .-]{1,60}$/u;
const PATH = /^[\p{L}\p{N}_ ./-]{1,140}$/u;
const DIGITS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function smallText(filename, limit) {
    const fd = openSync(filename, 'r');
    try {
        const buffer = Buffer.alloc(limit + 1);
        let length = 0;
        let step;
        while (length < buffer.length && (step = readSync(fd, buffer, length, buffer.length - length)) > 0) length += step;
        if (length > limit) throw new RangeError('size limit');
        return buffer.subarray(0, length).toString('utf8').replace(/^\uFEFF/, '');
    } finally {
        closeSync(fd);
    }
}

function smallJson(filename, limit) {
    return JSON.parse(smallText(filename, limit));
}

function componentIds(uuid) {
    if (typeof uuid !== 'string') throw new TypeError('invalid UUID');
    const code = uuid.replace(/^urn:uuid:/i, '').replace(/[{}-]/g, '').toLowerCase();
    if (!/^[a-f0-9]{32}$/.test(code)) throw new TypeError('invalid UUID');
    const normal = `${code.slice(0, 8)}-${code.slice(8, 12)}-${code.slice(12, 16)}-${code.slice(16, 20)}-${code.slice(20)}`;
    const ids = [normal];
    for (const prefix of [2, 5]) {
        let packed = code.slice(0, prefix);
        for (let offset = prefix; offset < 32; offset += 3) {
            const bits = Number.parseInt(code.slice(offset, offset + 3), 16);
            packed += DIGITS[bits >> 6] + DIGITS[bits & 63];
        }
        ids.push(packed);
    }
    return ids;
}

// Startup can run without an SDK or YAML package. Read only the three levels
// used by a mount (node, component, enabled), skipping deeper property data.
function sceneFields(source) {
    const root = new Map();
    const stack = [{ indent: -1, fields: root }];
    function add(fields, pair, depth) {
        const colon = pair.indexOf(':');
        if (colon < 1 || depth > 3) return;
        const key = pair.slice(0, colon).trim().replace(/^(['"])(.*)\1$/, '$2');
        const value = pair.slice(colon + 1).trim();
        if (fields.has(key)) throw new SyntaxError('ambiguous field');
        if (value && !value.startsWith('{')) {
            fields.set(key, value);
            return;
        }
        const child = new Map();
        fields.set(key, child);
        if (!value) return child;
        // Split only top-level pairs in a single-line flow map.
        let nesting = 0;
        let start = 1;
        for (const token of value.matchAll(/"(?:[^"\\]|\\.)*"|'[^']*'|[{}[\],]/g)) {
            const symbol = token[0];
            if (symbol === '{' || symbol === '[') nesting++;
            if (nesting === 1 && (symbol === ',' || symbol === '}')) {
                add(child, value.slice(start, token.index).trim(), depth + 1);
                start = token.index + 1;
            }
            if (symbol === '}' || symbol === ']') nesting--;
        }
        if (nesting !== 0) throw new SyntaxError('incomplete flow map');
    }
    let blockIndent = -1;
    for (const line of source.split(/\r?\n/)) {
        const trimmed = line.trimStart();
        if (!trimmed) continue;
        const indent = line.length - trimmed.length;
        if (blockIndent >= 0) {
            if (indent > blockIndent) continue;
            blockIndent = -1;
        }
        if (trimmed.startsWith('#') || trimmed.startsWith('- ')) continue;
        while (stack.at(-1).indent >= indent) stack.pop();
        const pair = trimmed.replace(/("(?:[^"\\]|\\.)*"|'[^']*')|\s#.*/g, '$1');
        const colon = pair.indexOf(':');
        const rawVal = colon >= 1 ? pair.slice(colon + 1).trim() : '';
        if (/^[|>][+-]?\d*$/.test(rawVal)) {
            blockIndent = indent;
            continue;
        }
        const fields = add(stack.at(-1).fields, pair, stack.length);
        if (fields) stack.push({ indent, fields });
    }
    return root;
}

function textBinding(scene, scripts) {
    const nodes = sceneFields(smallText(scene, 1024 * 1024));
    if (nodes.get('format')?.replace(/^(['"])(.*)\1$/, '$2') !== 'tscene') return;
    const root = nodes.get('.')?.get('name')?.replace(/^(['"])(.*)\1$/, '$2') ?? path.basename(scene, '.tscene');
    function inactive(address) {
        let cur = address.replace(/^\+/, '');
        for (;;) {
            if (/^false$/i.test((nodes.get(cur) ?? nodes.get('+' + cur))?.get('active'))) return true;
            const slash = cur.lastIndexOf('/');
            if (slash < 0) return false;
            cur = cur.slice(0, slash);
        }
    }
    if (inactive('.')) return;
    let match;
    for (const [address, fields] of nodes) {
        if (!(fields instanceof Map) || address.startsWith('$') || address.startsWith('-')) continue;
        const clean = address.replace(/^\+/, '');
        if (clean.length > 140) return;
        if (inactive(clean)) continue;
        for (const [key, properties] of fields) {
            const script = scripts.get(key.replace(/^\+/, '').split('~')[0]);
            if (!script || !(properties instanceof Map) || /^false$/i.test(properties.get('enabled'))) continue;
            if (match) return;
            match = { script, location: address, root };
        }
    }
    return match;
}

function singleBinding(project) {
    const text = projectSceneFormat(project) === 'text';
    const extension = text ? '.tscene' : '.scene';
    const assets = path.join(project, 'assets');
    if (lstatSync(assets).isSymbolicLink()) return;
    const folders = [assets];
    const scenes = [];
    const scripts = new Map();
    let found = 0;
    while (folders.length) {
        const directory = folders.pop();
        for (const entry of readdirSync(directory, { withFileTypes: true })) {
            if (++found > 128 || entry.isSymbolicLink()) return;
            const filename = path.join(directory, entry.name);
            if (entry.isDirectory()) {
                folders.push(filename);
            } else if (entry.isFile() && entry.name.endsWith(extension)) {
                scenes.push(filename);
                if (scenes.length > 1) return;
            } else if (text && entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
                const source = smallText(filename, 1024 * 1024);
                for (const [, , name] of source.matchAll(/(?:^|;)[ \t]*@(?:_decorator\.)?ccclass\s*\(\s*(['"])([^'"\r\n]+)\1\s*\)/gm)) {
                    if (scripts.has(name)) return;
                    scripts.set(name, filename);
                }
            } else if (!text && entry.isFile() && entry.name.endsWith('.ts.meta')) {
                const script = filename.slice(0, -5);
                if (!statIfPresent(script)?.isFile() || lstatSync(script).isSymbolicLink()) continue;
                const meta = smallJson(filename, 16384);
                if (meta?.importer !== 'typescript') continue;
                for (const id of componentIds(meta.uuid)) {
                    if (scripts.has(id)) return;
                    scripts.set(id, script);
                }
            }
        }
    }
    if (!scripts.size || scenes.length !== 1) return;
    const match = text ? textBinding(scenes[0], scripts) : jsonBinding(scenes[0], scripts);
    if (match) {
        const relative = filename => path.relative(project, filename).split(path.sep).join('/');
        const scenePath = relative(scenes[0]);
        const scriptPath = relative(match.script);
        if (text && NAME.test(match.root) && [scenePath, scriptPath, match.location.replace(/^\+/, '')].every(value => PATH.test(value))) {
            return `场景 ${scenePath}（${match.root}）已挂载 ${scriptPath}，YAML 键 ${match.location}。`;
        }
        if (!text && [scenePath, scriptPath, match.location].every(value => PATH.test(value) && !value.includes('\n'))) {
            return `场景 ${scenePath} 已挂载 ${scriptPath}，节点 ${match.location}。`;
        }
    }
}

function jsonBinding(scene, scripts) {
    const rows = smallJson(scene, 1024 * 1024);
    if (!Array.isArray(rows) || rows[0]?.__type__ !== 'cc.SceneAsset') return;
    function index(ref) {
        const value = ref?.__id__;
        if (!Number.isInteger(value) || value < 0 || value >= rows.length) throw new RangeError('invalid scene reference');
        return value;
    }
    const root = index(rows[0].scene);
    if (rows[root]?.__type__ !== 'cc.Scene') return;
    const pending = [[root, '']];
    const visited = new Set();
    let match;
    while (pending.length) {
        const [slot, parent] = pending.pop();
        if (visited.has(slot)) return;
        visited.add(slot);
        const node = rows[slot];
        if (node._active === false) continue;
        if (typeof node._name !== 'string' || !NAME.test(node._name) || node._name.includes('\n')) return;
        const location = parent ? `${parent}/${node._name}` : node._name;
        for (const ref of node._components || []) {
            const component = rows[index(ref)];
            const script = scripts.get(component.__type__);
            if (script && component._enabled !== false && index(component.node) === slot) {
                if (match) return;
                match = { script, location };
            }
        }
        for (const child of node._children || []) pending.push([index(child), location]);
    }
    return match;
}

function sceneHint(project) {
    try {
        return singleBinding(project);
    } catch (error) {
        if (error.code || error instanceof TypeError || error instanceof RangeError || error instanceof SyntaxError) return undefined;
        throw error;
    }
}

module.exports = { sceneHint };

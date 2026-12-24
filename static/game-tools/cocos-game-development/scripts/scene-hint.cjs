'use strict';

const { closeSync, lstatSync, openSync, readdirSync, readSync } = require('node:fs');
const path = require('node:path');
const { statIfPresent } = require('./engine-selection.cjs');

const NAME = /^[\p{L}\p{N}_ .-]{1,60}$/u;
const PATH = /^[\p{L}\p{N}_ ./-]{1,140}$/u;
const DIGITS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function smallJson(filename, limit) {
    const fd = openSync(filename, 'r');
    try {
        const buffer = Buffer.alloc(limit + 1);
        let length = 0;
        let step;
        while (length < buffer.length && (step = readSync(fd, buffer, length, buffer.length - length)) > 0) length += step;
        if (length > limit) throw new RangeError('size limit');
        return JSON.parse(buffer.subarray(0, length).toString('utf8').replace(/^\uFEFF/, ''));
    } finally {
        closeSync(fd);
    }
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

function singleBinding(project) {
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
            } else if (entry.isFile() && entry.name.endsWith('.scene')) {
                scenes.push(filename);
                if (scenes.length > 1) return;
            } else if (entry.isFile() && entry.name.endsWith('.ts.meta')) {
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
    const rows = smallJson(scenes[0], 1024 * 1024);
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
    if (match) {
        const relative = filename => path.relative(project, filename).split(path.sep).join('/');
        const scenePath = relative(scenes[0]);
        const scriptPath = relative(match.script);
        if ([scenePath, scriptPath, match.location].every(value => PATH.test(value) && !value.includes('\n'))) {
            return `场景 ${scenePath} 已挂载 ${scriptPath}，节点 ${match.location}。`;
        }
    }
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

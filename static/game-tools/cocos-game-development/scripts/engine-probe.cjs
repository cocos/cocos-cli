'use strict';

const { AREAS } = require('./engine-sources.cjs');
const { sortedJson } = require('./engine-format.cjs');

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_CAPABILITIES = 8192;
const MAX_DEPTH = 64;
const object = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));

function checkName(name) {
    if (typeof name !== 'string' || name.trim() !== name || !/^[A-Za-z0-9._@:$+-]{1,128}$/.test(name)
            || name === '.' || name === '..' || name.toLowerCase() === '@target' || /^[A-Za-z]:(?!:)/.test(name)) {
        throw new Error('能力名须为 1–128 位稳定机器标识，不可为路径或保留键 @target');
    }
}

function checkJson(value, depth = 0) {
    if (depth > MAX_DEPTH) throw new Error(`观测 JSON 嵌套超过 ${MAX_DEPTH} 层`);
    if (value && typeof value === 'object') {
        const prototype = Object.getPrototypeOf(value);
        if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) {
            throw new Error('观测必须是有效 JSON');
        }
        for (const child of Object.values(value)) checkJson(child, depth + 1);
    } else if (value !== null && !['string', 'boolean'].includes(typeof value) && !Number.isFinite(value)) {
        throw new Error('观测必须是有效 JSON');
    }
}

function normalizeSchema(schema) {
    if (!object(schema)) return;
    for (const field of ['required', 'type']) {
        const items = schema[field];
        if (Array.isArray(items) && items.every(item => typeof item === 'string')) items.sort();
    }
    for (const field of ['$defs', 'definitions', 'properties', 'patternProperties', 'dependentSchemas']) {
        if (object(schema[field])) Object.values(schema[field]).forEach(normalizeSchema);
    }
    for (const field of ['additionalProperties', 'propertyNames', 'items', 'contains', 'not', 'if', 'then', 'else',
        'unevaluatedItems', 'unevaluatedProperties', 'additionalItems', 'contentSchema', 'prefixItems', 'allOf', 'anyOf', 'oneOf']) {
        const child = schema[field];
        if (Array.isArray(child)) child.forEach(normalizeSchema);
        else normalizeSchema(child);
    }
}

function normalizeProbe(area, document) {
    if (!AREAS.includes(area) || !object(document)) throw new Error('观测需要有效主题及 JSON 对象');
    checkJson(document);
    const encoded = sortedJson(document, { ascii: false });
    if (Buffer.byteLength(encoded) > MAX_BYTES) throw new Error(`观测 JSON 超过 ${MAX_BYTES} 字节`);
    let data = JSON.parse(encoded);
    if (area !== 'mcp') {
        const names = Object.keys(data);
        if (names.length > MAX_CAPABILITIES) throw new Error('能力条目过多');
        names.forEach(checkName);
        return data;
    }
    if (['jsonrpc', 'result', 'error'].some(field => Object.hasOwn(data, field))) {
        if (data.jsonrpc !== '2.0' || (typeof data.id !== 'string' && !Number.isInteger(data.id))
                || Object.hasOwn(data, 'error') || Object.hasOwn(data, 'tools') || !object(data.result)) {
            throw new Error('需要成功的 JSON-RPC 2.0 tools/list 响应');
        }
        data = data.result;
    }
    if (data.nextCursor != null) throw new Error('tools/list 仍有 nextCursor，先取完全部页面再提交');
    if (!Array.isArray(data.tools) || data.tools.length > MAX_CAPABILITIES) {
        throw new Error(`tools/list 需要完整的 tools 数组，最多 ${MAX_CAPABILITIES} 项`);
    }
    const entries = new Map();
    for (const tool of data.tools) {
        if (!object(tool)) throw new Error('tools 数组的元素必须是对象');
        const { name, icons, ...entry } = tool;
        checkName(name);
        if (entries.has(name)) throw new Error(`重复的 MCP 工具名 ${name}`);
        if (!object(entry.inputSchema)) throw new Error(`${name} 缺少有效的 inputSchema 对象`);
        normalizeSchema(entry.inputSchema);
        normalizeSchema(entry.outputSchema);
        entries.set(name, entry);
    }
    return Object.fromEntries([...entries].sort(([a], [b]) => Number(a > b) - Number(a < b)));
}

module.exports = { MAX_BYTES, normalizeProbe };

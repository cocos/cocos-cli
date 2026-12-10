'use strict';

const { createHash } = require('node:crypto');

// Keep the bytes used by the existing learning fingerprints, including ASCII escapes.
function sortedJson(value, { ascii = true, spaced = false, indent = 0 } = {}) {
    function quote(string) {
        const text = JSON.stringify(string);
        return ascii ? text.replace(/[\u007f-\uffff]/g, character => (
            `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`
        )) : text;
    }

    function entries(open, close, items, depth) {
        if (!items.length) return open + close;
        if (!indent) return open + items.join(spaced ? ', ' : ',') + close;
        const pad = ' '.repeat(indent * (depth + 1));
        return `${open}\n${pad}${items.join(`,\n${pad}`)}\n${' '.repeat(indent * depth)}${close}`;
    }

    function encode(item, depth) {
        if (typeof item === 'string') return quote(item);
        if (Array.isArray(item)) return entries('[', ']', item.map(child => encode(child, depth + 1)), depth);
        if (item && typeof item === 'object') {
            const keys = Object.keys(item).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
            const colon = spaced || indent ? ': ' : ':';
            return entries('{', '}', keys.map(key => quote(key) + colon + encode(item[key], depth + 1)), depth);
        }
        return JSON.stringify(item);
    }

    return encode(value, 0);
}

function sha256(data) {
    return createHash('sha256').update(data).digest('hex');
}

function revision(files) {
    return sha256(sortedJson(files)).slice(0, 20);
}

function utc(milliseconds) {
    return new Date(milliseconds).toISOString().replace(/\.\d{3}Z$/, '+00:00');
}

module.exports = { revision, sha256, sortedJson, utc };

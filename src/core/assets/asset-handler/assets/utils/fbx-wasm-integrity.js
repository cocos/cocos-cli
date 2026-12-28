'use strict';

const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { dirname, join } = require('node:path');

// f91e43b (Wave 97). The pre-Wave-97 package has the same npm version but changes
// triangulation and mesh IDs. Update both digests only after the import corpus passes.
const wrapperHash = 'c646af6a692cf1fcb6c5bdba51fa487f2a3f9d8e5e54e2d1a96dd551419420d3';
const binaryHash = '2a62740d39db9c89b74586e44f27fce59604519548b789a5189d0e4468987a9a';

/** @param {string} entry Resolved package entry, before requiring its code. */
function verifyFbxWasm(entry) {
    // Git can check out the wrapper with CRLF on Windows.
    const wrapper = readFileSync(entry, 'utf8').replace(/\r\n/g, '\n');
    if (createHash('sha256').update(wrapper).digest('hex') !== wrapperHash) {
        throw new Error('Incompatible FBX WASM wrapper (expected Wave 97 / f91e43b): ' + entry);
    }
    const binary = join(dirname(entry), 'dist', 'fbx-gltf-conv-wasm.wasm');
    if (createHash('sha256').update(readFileSync(binary)).digest('hex') !== binaryHash) {
        throw new Error('Incompatible FBX WASM binary (expected Wave 97 / f91e43b): ' + binary);
    }
}

module.exports = { verifyFbxWasm };

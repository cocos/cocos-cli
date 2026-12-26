const mappings = require('./offline-mappings');
const shdcLib = require('./shdc-lib');
const { stripEditorSupport } = require('./utils');
const { isPerfSwitchEnabled } = require('../../base/perf-switches');

let wasmBridge = null;
let wasmBridgeFailed = false;

function getWasmBridge() {
    if (wasmBridge || wasmBridgeFailed) {
        return wasmBridge;
    }
    try {
        wasmBridge = require('./shdc-wasm-bridge').createBridge(shdcLib, mappings);
    } catch (err) {
        wasmBridgeFailed = true;
        console.error('[shdc-wasm] failed to initialize WASM bridge, falling back to shdc-lib:', err && (err.stack || err.message) || err);
        wasmBridge = null;
    }
    return wasmBridge;
}

function addChunk(name, content, chunks, deprecations) {
    if (isPerfSwitchEnabled('shdcWasm')) {
        const bridge = getWasmBridge();
        if (bridge) {
            return bridge.addChunk(name, content, chunks, deprecations);
        }
    }
    return shdcLib.addChunk(name, content, chunks, deprecations);
}

function buildEffect(name, content) {
    if (isPerfSwitchEnabled('shdcWasm')) {
        const bridge = getWasmBridge();
        if (bridge) {
            return bridge.buildEffect(name, content);
        }
    }
    return shdcLib.buildEffect(name, content);
}

function buildEffectWithLinkPool(name, content, syncHooks) {
    if (isPerfSwitchEnabled('shdcWasm')) {
        const bridge = getWasmBridge();
        if (bridge) {
            return bridge.buildEffectWithLinkPool(name, content, syncHooks);
        }
    }
    return shdcLib.buildEffectWithLinkPool(name, content, syncHooks);
}

module.exports = {
    options: shdcLib.options,
    addChunk,
    buildEffect,
    buildEffectWithLinkPool,
    stripEditorSupport,
    mappings,
};

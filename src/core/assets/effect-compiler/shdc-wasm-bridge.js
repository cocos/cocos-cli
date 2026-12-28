'use strict';

const fs = require('fs');
const path = require('path');
const { getDefineString } = require('./shader-type-check-common');

let loggedResolveFallback = false;

function resolveShdcWasmEntry() {
    const candidates = [];
    try {
        candidates.push(require.resolve('@cocos/shdc-wasm'));
    } catch (err) {
        if (!loggedResolveFallback) {
            loggedResolveFallback = true;
            console.warn(`[shdc-wasm] require.resolve failed, using workspace path: ${(err && err.message) || err}`);
        }
    }
    // Logical __dirname in bundle is preserved as src/core/assets/effect-compiler
    candidates.push(path.resolve(__dirname, '../../../../../shdc-wasm/index.cjs'));
    let cur = __dirname;
    for (let i = 0; i < 8; i++) {
        candidates.push(path.join(cur, 'shdc-wasm', 'index.cjs'));
        candidates.push(path.join(cur, 'cocos', 'shdc-wasm', 'index.cjs'));
        candidates.push(path.join(cur, 'node_modules', '@cocos', 'shdc-wasm', 'index.cjs'));
        const parent = path.dirname(cur);
        if (parent === cur) break;
        cur = parent;
    }
    const seen = new Set();
    for (const c of candidates) {
        const key = path.resolve(c);
        if (seen.has(key)) continue;
        seen.add(key);
        if (fs.existsSync(key)) return key;
    }
    throw new Error(`[shdc-wasm] cannot locate shdc-wasm/index.cjs; tried ${Array.from(seen).slice(0, 6).join(', ')}`);
}

function createBridge(shdcLib, mappings) {
    const diagnostic = process.env.COCOS_EFFECT_BUILD_DIAGNOSTICS === '1';
    const boot = diagnostic ? performance.now() : 0;
    const entry = resolveShdcWasmEntry();
    const { createShdcWasm } = require(entry);
    const yaml = require('js-yaml');
    const tokenizer = require('glsl-tokenizer/string');
    const parser = require('glsl-parser/direct');

    const wasm = createShdcWasm({
        yaml,
        mappings,
        getOptions: () => shdcLib.options,
        finalTypeCheck: (req) => {
            shdcLib.runFinalTypeCheckWithEffectName(req.effectName, req.vert, req.frag, req.defines, req.vertName, req.fragName);
        },
        tokenizer,
        parser,
    });

    if (diagnostic) {
        wasm.profEnable(true);
        console.log('[effect-build-timing] ' + JSON.stringify({ backend: 'wasm-init', initMs: performance.now() - boot }));
    }

    function optsSnapshot() {
        const o = shdcLib.options;
        return {
            throwOnError: !!o.throwOnError,
            throwOnWarning: !!o.throwOnWarning,
            noSource: !!o.noSource,
            skipParserTest: !!o.skipParserTest,
        };
    }

    function addChunk(name, content, chunks, deprecations) {
        if (chunks !== undefined || deprecations !== undefined) {
            return shdcLib.addChunk(name, content, chunks, deprecations);
        }
        wasm.addChunk(name, content);
    }

    function buildEffect(name, content) {
        const { effect } = wasm.buildEffect(name, content, false, optsSnapshot());
        return effect;
    }

    async function buildEffectWithLinkPool(name, content, syncHooks) {
        const { runTypeChecksInPool } = require('./shader-type-check-pool');
        const jobs = [];
        const collectSyncBuild = () => {
            if (syncHooks && typeof syncHooks.prepareSync === 'function') {
                syncHooks.prepareSync();
            }
            if (diagnostic) wasm.profReset();
            const start = diagnostic ? performance.now() : 0;
            const { effect, jobs: rawJobs } = wasm.buildEffect(name, content, true, optsSnapshot());
            if (diagnostic) {
                console.log('[effect-build-timing] ' + JSON.stringify({
                    backend: 'wasm', name, compileMs: performance.now() - start, phases: wasm.profDump(),
                }));
            }
            for (const rj of rawJobs) {
                const prefix = '#version 100\n' + getDefineString(rj.defines);
                jobs.push({
                    input: { vertFull: prefix + rj.vert, fragFull: prefix + rj.frag },
                    inlineArgs: { vert: rj.vert, frag: rj.frag, defines: rj.defines, vertName: rj.vertName, fragName: rj.fragName },
                });
            }
            return effect;
        };
        const effect = (syncHooks && typeof syncHooks.runSyncInTurn === 'function')
            ? await syncHooks.runSyncInTurn(collectSyncBuild)
            : collectSyncBuild();
        if (!effect || jobs.length === 0) {
            return effect;
        }
        const start = diagnostic ? performance.now() : 0;
        const results = await runTypeChecksInPool(jobs.map(j => j.input));
        if (diagnostic) console.log('[effect-build-timing] ' + JSON.stringify({ backend: 'gl', name, jobs: jobs.length, linkMs: performance.now() - start }));
        for (let i = 0; i < jobs.length; i++) {
            const r = results[i];
            if (!r || !r.ok) {
                const a = jobs[i].inlineArgs;
                shdcLib.runFinalTypeCheckWithEffectName(name, a.vert, a.frag, a.defines, a.vertName, a.fragName);
            }
        }
        return effect;
    }

    console.log(`[shdc-wasm] active backend: Rust WASM (${entry})`);

    return {
        addChunk,
        buildEffect,
        buildEffectWithLinkPool,
    };
}

module.exports = { createBridge };

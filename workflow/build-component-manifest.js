/** Generate <engine>/bin/components.builtin.manifest.json from a compiled engine source checkout. */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');

const MANIFEST_RELATIVE_PATH = 'bin/components.builtin.manifest.json';
const DEV_CACHE_RELATIVE_PATH = 'bin/.cache/dev-cli';

/** Decide whether the manifest can be generated for this engine directory, without touching it. */
function planBuiltinManifest({ root, enginePath, optional = false }) {
    const { resolveEnginePath } = require('./engine-path');
    let engine = resolveEnginePath(root, enginePath);
    if (fs.existsSync(engine)) engine = fs.realpathSync(engine);
    // A prepared Engine SDK is immutable: its files are covered by engine-sdk.json hashes.
    if (fs.existsSync(path.join(engine, 'engine-sdk.json'))) {
        return { action: 'skip', engine, reason: `${engine} is a prepared Engine SDK; the CLI keeps its manifest in the user cache instead` };
    }
    const compiled = fs.existsSync(path.join(engine, 'package.json')) && fs.existsSync(path.join(engine, DEV_CACHE_RELATIVE_PATH));
    if (!compiled) {
        const reason = `no compiled engine found at ${engine} (missing ${DEV_CACHE_RELATIVE_PATH})`;
        if (optional) return { action: 'skip', engine, reason };
        throw new Error(`Cannot build the built-in component manifest: ${reason}. Run "npm run compiler:engine" first.`);
    }
    return { action: 'build', engine };
}

async function buildBuiltinManifest({ root = path.join(__dirname, '..'), enginePath, optional = false, log = console.log } = {}) {
    const plan = planBuiltinManifest({ root, enginePath, optional });
    if (plan.action === 'skip') {
        log(`[Skip] built-in component manifest: ${plan.reason}`);
        return { skipped: true, reason: plan.reason };
    }
    const extractor = path.join(root, 'dist/core/metadata/builtin.js');
    if (!fs.existsSync(extractor)) {
        throw new Error(`Cannot build the built-in component manifest: the compiled CLI metadata extractor is missing (${extractor}). Run "npx tsc -b" or "npm run build" in ${root} first.`);
    }
    const { generateBundledBuiltinManifest } = require(extractor);
    const result = await generateBundledBuiltinManifest({ toolRoot: root, enginePath: plan.engine });
    const count = Object.keys(result.manifest.classes).length;
    log(`Built-in component manifest: ${count} classes -> ${result.outputPath} (semanticsMatched=${result.semanticsMatched})`);
    if (!result.semanticsMatched) {
        throw new Error(`Engine semantics probe digest mismatch: ${result.manifest.semanticsDigest}`);
    }
    return { skipped: false, outputPath: result.outputPath, classes: count };
}

if (require.main === module) {
    const { values } = parseArgs({ options: { 'engine-path': { type: 'string' }, 'cli-root': { type: 'string' }, optional: { type: 'boolean' }, help: { type: 'boolean' } } });
    if (values.help) {
        console.log(`node workflow/build-component-manifest.js [--engine-path PATH] [--cli-root PATH] [--optional]\nWrites ${MANIFEST_RELATIVE_PATH} into a compiled engine source checkout. --cli-root names the compiled CLI whose extractor runs (default: this checkout). --optional skips when no compiled engine exists. Prepared Engine SDKs are never modified.`);
    } else {
        buildBuiltinManifest({ root: values['cli-root'] ? path.resolve(values['cli-root']) : undefined, enginePath: values['engine-path'], optional: values.optional }).catch(error => {
            console.error(error);
            process.exitCode = 1;
        });
    }
}

module.exports = { buildBuiltinManifest, planBuiltinManifest, MANIFEST_RELATIVE_PATH };

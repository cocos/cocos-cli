'use strict';
/**
 * Build role-based CJS module-table bundles into dist/cjs-bundle/ for COCOS_PERF_CJS_BUNDLE_DIST.
 * Keeps unbundled tsc output in dist/ intact so OFF and unmapped dynamic paths behave identically.
 */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Module = require('node:module');
const { createRequire } = Module;

const cliRoot = fs.realpathSync(path.resolve(__dirname, '..'));
const distRoot = path.join(cliRoot, 'dist');
const outDir = path.join(distRoot, 'cjs-bundle');
fs.mkdirSync(outDir, { recursive: true });

if (!fs.existsSync(path.join(distRoot, 'cli.js'))) {
    console.error('[cjs-bundle] dist/cli.js not found, run tsc -b first');
    process.exit(1);
}

const EXCLUDED_BARE = /^(sharp|gl|canvas|@napi-rs\/canvas|sqlite3|@vscode\/sqlite3|fsevents|node-gyp-build|archiver|jest-worker|typescript|@cocos\/ccbuild|@cocos\/build-polyfills|cc)(\/|$)/;
const EXCLUDED_SCOPES = /^@cocos\/(asset-db|cc-module|creator-programming|mod-lo)/;
const NEVER_BUNDLE_CLI_REL = new Set([
    'dist/core/base/cjs-bundle-bootstrap.js',
    'dist/core/base/cjs-bundle-loader.js',
]);
const selfNativeRel = (k) => {
    if (NEVER_BUNDLE_CLI_REL.has(k)) return true;
    if (k.startsWith('dist/cjs-bundle/')) return true;
    if (k.endsWith('build-config.js') && k.includes('/platforms/')) return true;
    return false;
};

const requireRe = /\brequire\(\s*(['"])([^'"\n]+)\1\s*\)/g;

function walkRole(entries, label) {
    const js = new Map();
    const json = new Map();
    const edges = {};
    const visitedAbs = new Set();
    const queue = [];
    for (const e of entries) {
        const abs = path.resolve(cliRoot, e);
        if (!fs.existsSync(abs)) {
            console.warn(`[cjs-bundle] role ${label} entry missing on disk: ${e}`);
            continue;
        }
        queue.push(abs);
    }

    const pushResolved = (resolved) => {
        if (typeof resolved !== 'string' || resolved.endsWith('.node')) return null;
        const real = fs.realpathSync(resolved);
        const normReal = real.replace(/\\/g, '/');
        const rel = path.relative(cliRoot, real).replace(/\\/g, '/');
        if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
        if (rel.startsWith('packages/') || normReal.includes('/node_modules/@cocos/asset-db/')) return null;
        if (!rel.startsWith('dist/') && !rel.includes('node_modules/')) return null;
        if (selfNativeRel(rel)) return rel;
        if (!real.endsWith('.js') && !real.endsWith('.json')) return null;
        if (!visitedAbs.has(real)) queue.push(real);
        return rel;
    };

    while (queue.length) {
        const abs = queue.shift();
        const realAbs = fs.realpathSync(abs);
        if (visitedAbs.has(realAbs)) continue;
        visitedAbs.add(realAbs);

        const relKey = path.relative(cliRoot, realAbs).replace(/\\/g, '/');
        if (selfNativeRel(relKey)) continue;
        if (relKey.startsWith('packages/') || !relKey.startsWith('dist/') && !relKey.includes('node_modules/')) continue;

        if (realAbs.endsWith('.json')) {
            json.set(relKey, fs.readFileSync(realAbs, 'utf8'));
            continue;
        }
        if (!realAbs.endsWith('.js')) continue;

        let code = fs.readFileSync(realAbs, 'utf8');
        code = code.replace(/^#![^\n\r]*(\r?\n|$)/, '');
        code = code.replace(/[\r\n]\s*\/\/# sourceMappingURL=[^\r\n]*\s*$/, '\n');
        const wrapped = '(function(require,module,exports,__filename,__dirname){\n' + code + '\n})';
        try {
            new vm.Script(wrapped, { filename: relKey });
        } catch (e) {
            console.warn(`[cjs-bundle] role ${label} skip non-CJS-syntax module ${relKey}: ${(e && e.message) || e}`);
            continue;
        }
        js.set(relKey, wrapped);

        const nr = createRequire(realAbs);
        const localEdges = edges[relKey] || (edges[relKey] = {});
        let m;
        requireRe.lastIndex = 0;
        while ((m = requireRe.exec(code))) {
            const spec = m[2];
            if (EXCLUDED_BARE.test(spec) || EXCLUDED_SCOPES.test(spec)) continue;
            if (spec.startsWith('node:') || Module.builtinModules.includes(spec)) continue;
            try {
                const resolved = nr.resolve(spec);
                if (typeof resolved !== 'string' || resolved.endsWith('.node')) continue;
                const targetRel = pushResolved(resolved);
                if (targetRel && targetRel.startsWith('dist/') || (targetRel && targetRel.includes('node_modules/'))) {
                    // toKey may be .js or .json; resolve canonical key for edge table
                    const realT = fs.realpathSync(resolved).replace(/\\/g, '/');
                    const realRel = path.relative(cliRoot, fs.realpathSync(resolved)).replace(/\\/g, '/');
                    if (js.has(realRel) || json.has(realRel) || fs.existsSync(path.join(cliRoot, realRel))) {
                        if (!selfNativeRel(realRel) && (realRel.startsWith('dist/') || realRel.includes('node_modules/'))) {
                            localEdges[spec] = realRel;
                        }
                    }
                }
            } catch (_resolveErr) {
                // Unresolved optional/dynamic dependency: keep native runtime require (bundle loader also falls back)
            }
        }
    }

    // Only keep edges whose target actually landed in bundle maps
    for (const fromKey of Object.keys(edges)) {
        const obj = edges[fromKey];
        for (const spec of Object.keys(obj)) {
            const t = obj[spec];
            if (!js.has(t) && !json.has(t)) delete obj[spec];
        }
        if (Object.keys(obj).length === 0) delete edges[fromKey];
    }

    const parts = [];
    let rawBytes = 0;
    for (const [k, w] of [...js.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        parts.push(JSON.stringify(k) + ':' + w);
        rawBytes += Buffer.byteLength(w);
    }
    const jsonParts = [];
    for (const [k, raw] of [...json.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        jsonParts.push(JSON.stringify(k) + ':' + raw);
    }

    const outFile = path.join(outDir, `${label}.cjs`);
    const content = [
        "'use strict';",
        '// Generated by workflow/build-cjs-bundle.cjs. Do not edit.',
        `module.exports = { role: ${JSON.stringify(label)}, modules: {\n` + parts.join(',\n') + '\n}, json: {\n' + jsonParts.join(',\n') + `\n}, edges: ${JSON.stringify(edges)} };`,
        '',
    ].join('\n');
    fs.writeFileSync(outFile, content, 'utf8');
    return {
        role: label,
        file: path.relative(cliRoot, outFile).replace(/\\/g, '/'),
        jsCount: js.size,
        jsonCount: json.size,
        edgeFromCount: Object.keys(edges).length,
        bundleMB: +(fs.statSync(outFile).size / 1048576).toFixed(2),
        rawCodeMB: +(rawBytes / 1048576).toFixed(2),
    };
}

function listThreadWorkerEntries() {
    const found = [];
    function scan(dir) {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
            const p = path.join(dir, ent.name);
            if (ent.isDirectory()) scan(p);
            else if (ent.isFile() && ent.name.endsWith('.js')) {
                const rel = path.relative(distRoot, p).replace(/\\/g, '/');
                if (rel.startsWith('cjs-bundle/')) continue;
                if (!/(worker|thread|child)/i.test(ent.name)) continue;
                const text = fs.readFileSync(p, 'utf8');
                if (text.includes('parentPort') || text.includes('workerData') || text.includes("process.on('message')")) {
                    found.push('dist/' + rel);
                }
            }
        }
    }
    scan(distRoot);
    return found.sort();
}

const packs = JSON.parse(fs.readFileSync(path.join(cliRoot, 'src/core/packs/packs.json'), 'utf8')).packs;
const packModulePaths = [];
for (const m of Object.values(packs)) {
    if (m.entry) packModulePaths.push('dist/' + m.entry + '.js');
    for (const sub of m.commands || []) packModulePaths.push('dist/' + sub + '.js');
    for (const sub of m.mcp || []) packModulePaths.push('dist/' + sub + '.js');
}

const roles = [
    walkRole(['dist/cli.js', 'dist/entry/cli.js', 'dist/index.js', ...packModulePaths], 'main'),
    walkRole(['dist/core/assets/distributed/worker-entry.js'], 'worker'),
    walkRole(['dist/core/scene/scene-process/main.js', 'dist/core/scene/scene-process/service/index.js'], 'scene'),
    walkRole(listThreadWorkerEntries(), 'thread'),
];

const manifest = {
    version: 1,
    generatedAt: new Date().toISOString(),
    roles,
};
fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
console.log('[cjs-bundle] built roles:', JSON.stringify(roles, null, 2));

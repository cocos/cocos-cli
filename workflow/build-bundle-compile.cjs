#!/usr/bin/env node
/**
 * 完整 bundle 路线编译（替代传统 npm run compile 的逐文件 dist 产物）。
 *
 * 用法：node workflow/build-bundle-compile.cjs
 *
 * 流程：
 * 1) 完全清空 dist（workflow/build-clear.js 语义）与临时 bundle 暂存目录；
 * 2) 执行 asset-db 构建、prepare-dts（i18n 类型 + 源 .d.ts + 浏览器 facade 生成）、tsc 编译、命令清单、平台视图与平台资产、schema、scene-runtime 浏览器 bundle；
 * 3) 用 esbuild 把暂存 dist 代码打包成少量角色/入口 JS（splitting:true 共享 chunk，共享单模块实例）：
 *    - dist/lib/<m>/<m>.js：PinK loadCocosModule 需要的 12 个宿主模块 ESM 入口（同一次 esbuild 构建共享 chunk，共用同一套 CLI 单例），另含 dist/lib/index.js 与根 dist/index.js；
 *    - dist/standalone/{cli,distributed-worker,scene-process}.js：3 个主角色 ESM split 入口（cli 含 cli.ts 前置 4 个 bootstrap 后接 cli-main 逻辑）；
 *    - dist/standalone/helpers/*.cjs：轻量子进程 / worker_threads 自包含 CJS 入口（避免共载大 chunk）；
 *    - dist/standalone/vendor/*.cjs：typescript、ccbuild 等重型懒加载工具自包含 CJS 包；
 *    - dist/standalone/runtime.cjs：运行时 .node / .wasm / vendor 路径映射安装器；
 *    - dist/native/：.node 原生模块与依赖 DLL；dist/wasm/：非引擎 .wasm 文件；dist/tools/ffprobe/：ffprobe；
 *    - dist/scene-runtime/：步骤 2 已 Rollup 打包好的浏览器运行时 bundle 原样保留。
 * 4) 再次完全清空 dist 并只回填上述 bundle 产物、native/wasm、以及运行时按路径读取的非 JS 资产（JSON/package.json/EJS/HTML/CSS/平台 static/dist 静态包等）；
 *    逐模块 tsc 输出的 core/*.js 与 .d.ts 不再保留在最终 dist 中。
 * 5) 清理临时目录，写出 dist/bundle-manifest.json 构建清单报告。
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { execFileSync, spawnSync } = require('node:child_process');
const { createRequire } = require('node:module');
const Module = require('node:module');
const acorn = require('acorn');
const fse = require('fs-extra');

const CLI = path.resolve(__dirname, '..');
const DIST_DIR = path.join(CLI, 'dist');
const OUT_TMP = path.join(CLI, 'node_modules', '.cache', 'cocos-cli-bundle-compile');
const OUT_SA = path.join(OUT_TMP, 'standalone');
const OUT_LIB = path.join(OUT_TMP, 'lib');
const VENDOR_DIR = path.join(OUT_SA, 'vendor');

const FINAL_SA_DIR = path.join(DIST_DIR, 'standalone');
const FINAL_VENDOR_DIR = path.join(FINAL_SA_DIR, 'vendor');
const FINAL_RUNTIME_CJS = path.join(FINAL_SA_DIR, 'runtime.cjs');
const FINAL_NATIVE_DIR = path.join(DIST_DIR, 'native');
const FINAL_WASM_DIR = path.join(DIST_DIR, 'wasm');
const FINAL_FFPROBE_DIR = path.join(DIST_DIR, 'tools', 'ffprobe');

const reqFromCli = createRequire(path.join(CLI, 'package.json'));
const esbuild = reqFromCli('esbuild');

const PINC_MODULES = [
    'assets', 'base', 'configuration', 'engine', 'project', 'scripting',
    'builder', 'mcp', 'scene', 'server', 'simulator', 'i18n',
];

const EXTRA_DYN_DIST_REL_PATHS = [
    'api/assets/assets.js', 'api/assets/mcp.js', 'api/builder/builder.js', 'api/engine/engine.js',
    'api/scene/scene.js', 'api/system/file-editor.js', 'commands/auth.js', 'commands/build.js',
    'commands/create.js', 'commands/doctor.js', 'commands/engine.js', 'commands/make.js',
    'commands/mcp-server.js', 'commands/publish.js', 'commands/run.js', 'commands/upload.js',
    'core/assets/pack.js', 'core/builder/core-pack.js', 'core/builder/pack.js',
    'core/engine/pack.js', 'core/scene/pack.js', 'core/scripting/pack.js',
    'entry/command.js', 'mcp/hooks/builder.hook.js',
];

function collectDynamicRelPaths() {
    const set = new Set(EXTRA_DYN_DIST_REL_PATHS);
    const pdir = path.join(DIST_DIR, 'core', 'builder', 'platforms');
    if (fs.existsSync(pdir)) {
        for (const plat of fs.readdirSync(pdir)) {
            for (const sub of ['src/config.js', 'src/hooks.js', 'src/pink-config.js', 'i18n/en.js', 'i18n/zh.js', 'package.json']) {
                const abs = path.join(pdir, plat, sub);
                if (fs.existsSync(abs)) set.add(`core/builder/platforms/${plat}/${sub}`);
            }
        }
    }
    return [...set];
}

const VENDOR_SPECS = [
    { out: 'typescript.cjs', entry: reqFromCli.resolve('typescript') },
    { out: 'ccbuild.cjs', entry: reqFromCli.resolve('@cocos/ccbuild') },
    { out: 'pino-transport.cjs', entry: reqFromCli.resolve('pino-transport-rotating-file') },
    { out: 'thread-stream-worker.cjs', entry: path.join(CLI, 'node_modules', 'thread-stream', 'lib', 'worker.js') },
    { out: 'module-system.cjs', entry: reqFromCli.resolve('@cocos/module-system') },
    { out: 'fs-extra.cjs', entry: reqFromCli.resolve('fs-extra') },
    { out: 'stats-query.cjs', entry: path.join(CLI, 'node_modules', '@cocos', 'ccbuild', 'modules', 'stats-query', 'lib', 'index.js') },
];

const GROUP_B_HELPERS = {
    'project-backend': 'dist/core/project-backend/entry.js',
    'scripting-compile-worker': 'dist/core/scripting/compile-worker.js',
    'engine-compile-worker': 'dist/core/engine/compile-worker.js',
    'builder-sub-process': 'dist/core/builder/worker/worker-pools/sub-process.js',
    'shader-type-check-child': 'dist/core/assets/effect-compiler/shader-type-check-child.js',
    'transform-worker': 'dist/core/scripting/transform-worker.js',
    'systemjs-build-worker': 'dist/core/scripting/programming/systemjs-build-worker.js',
    'plugin-babel-worker': 'dist/core/assets/asset-handler/assets/utils/plugin-babel-worker.js',
    'fbx-wasm-worker': 'dist/core/assets/asset-handler/assets/utils/fbx-wasm-worker.js',
    'ccon-encode-worker': 'dist/core/assets/asset-handler/assets/utils/ccon-encode-worker.js',
    'cubemap-face-worker': 'dist/core/assets/asset-handler/assets/utils/cubemap-face-worker-entry.js',
    'animation-hash-worker': 'dist/core/assets/asset-handler/assets/utils/animation-hash-worker.js',
    'fbx-main-offload-worker': 'dist/core/assets/asset-handler/assets/utils/fbx-main-offload-worker-entry.js',
    'validation-worker': 'dist/core/assets/asset-handler/assets/gltf/validation-worker.js',
    'equirect-cubemap-pixels': 'dist/core/assets/asset-handler/assets/utils/equirect-cubemap-pixels.js',
};

const PACK_REG_NS = 'bb-pack-thunks';
const DYN_REG_NS = 'bb-dyn-thunks';
const VENDOR_SHIM_NS = 'bb-vendor-shim';
const SHIM_NS = 'bb-shim';
const CLI_ENTRY_NS = 'bb-cli-entry';

const nativeCopies = new Map();
const nativeByBasename = {};
const nativePkgNames = {};
const wasmByBasename = {};
const allWasmSources = [];

function normLowerSlashes(p) {
    return path.resolve(p).replace(/\\/g, '/').toLowerCase();
}

function isBuiltin(spec) {
    const bare = spec.startsWith('node:') ? spec.slice(5) : spec;
    return Module.builtinModules.includes(bare);
}

function nativeTargetPath(srcNodeAbs) {
    const norm = srcNodeAbs.replace(/\\/g, '/');
    const idx = norm.lastIndexOf('/node_modules/');
    const rel = idx >= 0 ? norm.slice(idx + '/node_modules/'.length) : path.basename(norm);
    return path.join(FINAL_NATIVE_DIR, rel);
}

function registerNative(srcNodeAbs) {
    const normSrc = path.resolve(srcNodeAbs);
    if (normSrc.toLowerCase().startsWith(path.resolve(FINAL_NATIVE_DIR).toLowerCase())) {
        nativeByBasename[path.basename(normSrc)] = normSrc;
        return normSrc;
    }
    const dst = nativeTargetPath(normSrc);
    nativeCopies.set(normSrc, dst);
    nativeByBasename[path.basename(normSrc)] = dst;
    const norm = normSrc.replace(/\\/g, '/');
    const idx = norm.lastIndexOf('/node_modules/');
    if (idx >= 0) {
        const after = norm.slice(idx + '/node_modules/'.length);
        const parts = after.split('/');
        const pkg = parts[0].startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
        if (pkg.endsWith('-msvc') || pkg.startsWith('@swc/') || pkg.startsWith('@napi-rs/')) {
            nativePkgNames[pkg] = dst;
        }
    }
    return dst;
}

function initNativeAndWasmSeeds() {
    for (const rel of [
        'node_modules/@napi-rs/canvas-win32-x64-msvc/skia.win32-x64-msvc.node',
        'node_modules/@swc/core-win32-x64-msvc/swc.win32-x64-msvc.node',
        'node_modules/gl/build/Release/webgl.node',
        'node_modules/sharp/build/Release/sharp-win32-x64.node',
        'node_modules/@rollup/rollup-win32-x64-msvc/rollup.win32-x64-msvc.node',
    ]) {
        const abs = path.join(CLI, rel);
        if (fs.existsSync(abs)) registerNative(abs);
    }
    const WASM_SOURCES = [
        path.resolve(CLI, '..', 'fbx-gltf-conv-wasm', 'dist', 'fbx-gltf-conv-wasm.wasm'),
        path.resolve(CLI, '..', 'png-filter-wasm', 'dist', 'png-filter-wasm.wasm'),
        path.resolve(CLI, '..', 'image-byte-ops-wasm', 'dist', 'image-byte-ops-wasm.wasm'),
        path.resolve(CLI, '..', 'ascii-regex-wasm', 'dist', 'ascii-regex-wasm.wasm'),
        path.resolve(CLI, '..', 'gltf-vertex-pack-wasm', 'dist', 'gltf-vertex-pack-wasm.wasm'),
        path.resolve(CLI, '..', 'accessor-row-pack-wasm', 'dist', 'accessor-row-pack-wasm.wasm'),
        path.join(CLI, 'node_modules', 'draco3dgltf', 'draco_decoder_gltf.wasm'),
        path.join(CLI, 'node_modules', 'draco3dgltf', 'draco_encoder.wasm'),
        path.join(CLI, 'node_modules', 'gltfpack', 'bin', 'gltfpack.wasm'),
        path.join(CLI, 'node_modules', 'meshopt_encoder', 'meshopt_encoder.wasm.wasm'),
    ];
    allWasmSources.push(...WASM_SOURCES);
    for (const w of WASM_SOURCES) {
        if (fs.existsSync(w)) wasmByBasename[path.basename(w)] = path.join(FINAL_WASM_DIR, path.basename(w));
    }
    return WASM_SOURCES;
}

function buildRuntimeCjsText() {
    const vendorMap = {
        pinoTransport: path.join(FINAL_VENDOR_DIR, 'pino-transport.cjs'),
        tsWorker: path.join(FINAL_VENDOR_DIR, 'thread-stream-worker.cjs'),
        modSystem: path.join(FINAL_VENDOR_DIR, 'module-system.cjs'),
        fsExtra: path.join(FINAL_VENDOR_DIR, 'fs-extra.cjs'),
        statsQuery: path.join(FINAL_VENDOR_DIR, 'stats-query.cjs'),
        buildPolyfills: path.join(FINAL_VENDOR_DIR, 'build-polyfills-editor-bundle.cjs'),
        ffprobeDir: FINAL_FFPROBE_DIR,
    };
    return [
        "'use strict';",
        "const Module = require('node:module');",
        "const fs = require('node:fs');",
        "const path = require('node:path');",
        `const NATIVE_BY_BASENAME = ${JSON.stringify(nativeByBasename)};`,
        `const NATIVE_PKG_NAMES = ${JSON.stringify(nativePkgNames)};`,
        `const WASM_BY_BASENAME = ${JSON.stringify(wasmByBasename)};`,
        `const VENDOR_MAP = ${JSON.stringify(vendorMap)};`,
        "const WMAP_SYM = Symbol.for('cocos.standalone.wasmStats');",
        "if (!globalThis[Symbol.for('cocos.standalone.runtimeInstalled')]) {",
        "  globalThis[Symbol.for('cocos.standalone.runtimeInstalled')] = true;",
        "  globalThis.__COCOS_STANDALONE_BUNDLE__ = true;",
        "  globalThis[WMAP_SYM] = globalThis[WMAP_SYM] || { mappedHits: {}, unmappedWasm: {} };",
        "  const origResolve = Module._resolveFilename;",
        "  Module._resolveFilename = function(request, parent, ...rest) {",
        "    if (typeof request === 'string') {",
        "      if (request.endsWith('.node')) {",
        "        const hit = NATIVE_BY_BASENAME[path.basename(request)];",
        "        if (hit) return hit;",
        "      } else if (Object.prototype.hasOwnProperty.call(NATIVE_PKG_NAMES, request)) {",
        "        return NATIVE_PKG_NAMES[request];",
        "      } else if (request === 'pino-transport-rotating-file') {",
        "        return VENDOR_MAP.pinoTransport;",
        "      } else if (request === 'thread-stream/lib/worker.js') {",
        "        return VENDOR_MAP.tsWorker;",
        "      } else if (request === '@cocos/module-system') {",
        "        return VENDOR_MAP.modSystem;",
        "      }",
        "    }",
        "    const r = origResolve.call(this, request, parent, ...rest);",
        "    if (typeof r === 'string') {",
        "      const n = r.split(String.fromCharCode(92)).join('/');",
        "      const nl = n.toLowerCase();",
        "      if (n.endsWith('/thread-stream/lib/worker.js')) return VENDOR_MAP.tsWorker;",
        "      if (nl.includes('/@cocos/module-system/')) return VENDOR_MAP.modSystem;",
        "      if (nl.endsWith('/@cocos/ccbuild/modules/stats-query/lib/index.js')) return VENDOR_MAP.statsQuery;",
        "      if (nl.endsWith('/@cocos/build-polyfills/prebuilt/editor/bundle.js')) return VENDOR_MAP.buildPolyfills;",
        "      if (nl.includes('/node_modules/') && nl.includes('/fs-extra/')) return VENDOR_MAP.fsExtra;",
        "      const fIdx = nl.indexOf('/node_modules/@ffprobe-installer/win32-x64/');",
        "      if (fIdx >= 0) return VENDOR_MAP.ffprobeDir + '/' + n.slice(fIdx + '/node_modules/@ffprobe-installer/win32-x64/'.length);",
        "    }",
        "    return r;",
        "  };",
        "  const wt = require('node:worker_threads');",
        "  const OrigWorker = wt.Worker;",
        "  class BundleWorker extends OrigWorker {",
        "    constructor(filename, options) {",
        "      if (typeof filename === 'string' && filename.split(String.fromCharCode(92)).join('/').endsWith('/thread-stream/lib/worker.js')) filename = VENDOR_MAP.tsWorker;",
        "      super(filename, options);",
        "    }",
        "  }",
        "  wt.Worker = BundleWorker;",
        "  const ws = globalThis[WMAP_SYM];",
        "  function mapWasm(p) {",
        "    if (typeof p !== 'string' || !p.endsWith('.wasm')) return p;",
        "    const dst = WASM_BY_BASENAME[path.basename(p)];",
        "    return dst || p;",
        "  }",
        "  const origRead = fs.readFileSync;",
        "  fs.readFileSync = function(p, ...rest) {",
        "    if (typeof p === 'string' && p.endsWith('.wasm')) {",
        "      const m = mapWasm(p); const bn = path.basename(p);",
        "      if (m !== p) { ws.mappedHits[bn] = (ws.mappedHits[bn] || 0) + 1; return origRead.call(this, m, ...rest); }",
        "      ws.unmappedWasm[p] = (ws.unmappedWasm[p] || 0) + 1;",
        "    }",
        "    return origRead.call(this, p, ...rest);",
        "  };",
        "  if (fs.promises && fs.promises.readFile) {",
        "    const origPr = fs.promises.readFile.bind(fs.promises);",
        "    fs.promises.readFile = function(p, ...rest) {",
        "      if (typeof p === 'string' && p.endsWith('.wasm')) {",
        "        const m = mapWasm(p); const bn = path.basename(p);",
        "        if (m !== p) { ws.mappedHits[bn] = (ws.mappedHits[bn] || 0) + 1; return origPr(m, ...rest); }",
        "        ws.unmappedWasm[p] = (ws.unmappedWasm[p] || 0) + 1;",
        "      }",
        "      return origPr(p, ...rest);",
        "    };",
        "  }",
        "}",
        "module.exports = {};",
        '',
    ].join('\n');
}

function walkAst(node, visit, parent = null, keyName = null) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const item of node) walkAst(item, visit, parent, keyName); return; }
    if (typeof node.type !== 'string') return;
    visit(node, parent, keyName);
    for (const k of Object.keys(node)) {
        if (k === 'start' || k === 'end' || k === 'loc' || k === 'range') continue;
        const v = node[k];
        if (v && typeof v === 'object') walkAst(v, visit, node, k);
    }
}

const DYN_RUNTIME_FILE = path.join(DIST_DIR, 'core', 'base', 'standalone-bundle-runtime.js');

function transformSource(code, id, rewriteDynamicRequire) {
    code = code.replace(/^#![^\r\n]*(\r?\n)?/gm, '');
    const edits = [];
    const onComment = (block, text, start, end) => {
        if (!block && /^[#@]\s*sourceMappingURL=/.test(text.trim())) edits.push({ start, end, text: '' });
    };
    let ast;
    try {
        ast = acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true, onComment });
    } catch (e1) {
        try {
            edits.length = 0;
            ast = acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true, onComment });
        } catch (e2) {
            return code;
        }
    }
    const origDir = path.dirname(id);
    const origFile = id;
    const normId = origDir.replace(/\\/g, '/');
    const allowDyn = rewriteDynamicRequire && (
        (normId.startsWith(DIST_DIR.replace(/\\/g, '/')) && !normId.startsWith(OUT_TMP.replace(/\\/g, '/')))
        || normId.includes('/packages/cc-module/')
        || normId.includes('/node_modules/sharp/')
        || normId.includes('/node_modules/@swc/')
        || normId.includes('/node_modules/@napi-rs/')
        || normId.includes('/creator-programming-mod-lo-swc/')
    );
    let needDynReq = false;
    walkAst(ast, (n, parent, keyName) => {
        if (n.type === 'Identifier' && (n.name === '__dirname' || n.name === '__filename')) {
            if (parent) {
                if (parent.type === 'MemberExpression' && keyName === 'property' && !parent.computed) return;
                if (parent.type === 'Property' && keyName === 'key' && !parent.computed) return;
                if (parent.type === 'VariableDeclarator' && keyName === 'id') return;
                if ((parent.type === 'FunctionExpression' || parent.type === 'FunctionDeclaration' || parent.type === 'ArrowFunctionExpression') && keyName === 'params') return;
                if (parent.type === 'AssignmentExpression' && keyName === 'left') return;
            }
            edits.push({ start: n.start, end: n.end, text: JSON.stringify(n.name === '__dirname' ? origDir : origFile) });
        } else if (allowDyn && n.type === 'CallExpression' && n.callee.type === 'Identifier' && n.callee.name === 'require') {
            const a0 = n.arguments[0];
            if (a0 && a0.type === 'Literal' && typeof a0.value === 'string') return;
            needDynReq = true;
            edits.push({ start: n.callee.start, end: n.callee.end, text: '__saDynRequire' });
        }
    });
    if (!edits.length) return code;
    edits.sort((a, b) => b.start - a.start);
    let out = code;
    for (const e of edits) out = out.slice(0, e.start) + e.text + out.slice(e.end);
    if (needDynReq) {
        out = `const __saDynRequire = (spec) => require(${JSON.stringify(DYN_RUNTIME_FILE)}).dynRequireFromBundle(${JSON.stringify(origFile)}, spec);\n` + out;
    }
    return out;
}

let cachedPackPairs = null;
function collectPackModulePairs() {
    if (cachedPackPairs) return cachedPackPairs;
    const packsJson = JSON.parse(fs.readFileSync(path.join(CLI, 'src', 'core', 'packs', 'packs.json'), 'utf8'));
    const pairSet = new Set();
    for (const [pack, pk] of Object.entries(packsJson.packs || {})) {
        if (typeof pk.entry === 'string') pairSet.add(`${pack}\u0000${pk.entry}`);
        if (Array.isArray(pk.commands)) for (const m of pk.commands) pairSet.add(`${pack}\u0000${m}`);
        if (Array.isArray(pk.mcp)) for (const m of pk.mcp) pairSet.add(`${pack}\u0000${m}`);
    }
    const fnNames = new Set(['importPackModule', 'requirePackModule']);
    function calleeName(c) {
        if (!c) return '';
        if (c.type === 'Identifier') return c.name;
        if (c.type === 'MemberExpression' && c.property && c.property.type === 'Identifier') return c.property.name;
        if (c.type === 'SequenceExpression' && c.expressions && c.expressions.length) return calleeName(c.expressions[c.expressions.length - 1]);
        return '';
    }
    function scanDir(dir) {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
            const p = path.join(dir, ent.name);
            if (ent.isDirectory()) {
                if (ent.name === 'test' || ent.name === 'scene-runtime') continue;
                scanDir(p);
            } else if (ent.isFile() && ent.name.endsWith('.js') && !ent.name.endsWith('.test.js') && !ent.name.endsWith('.spec.js')) {
                const code = fs.readFileSync(p, 'utf8');
                if (!code.includes('PackModule(')) continue;
                try {
                    const ast = acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true });
                    walkAst(ast, (n) => {
                        if (n.type !== 'CallExpression') return;
                        if (!fnNames.has(calleeName(n.callee))) return;
                        const a0 = n.arguments[0], a1 = n.arguments[1];
                        if (a0 && a1 && a0.type === 'Literal' && typeof a0.value === 'string' && a1.type === 'Literal' && typeof a1.value === 'string') {
                            pairSet.add(`${a0.value}\u0000${a1.value}`);
                        }
                    });
                } catch (e) {
                    console.warn('[build-bundle-compile] skip pack call scan for file (parse fallback):', p, e.message);
                }
            }
        }
    }
    scanDir(DIST_DIR);
    cachedPackPairs = [...pairSet].map(s => s.split('\u0000'));
    return cachedPackPairs;
}

function getModuleRuntimeExports(srcTsAbs) {
    const ts = reqFromCli('typescript');
    const text = fs.readFileSync(srcTsAbs, 'utf8');
    const sf = ts.createSourceFile(srcTsAbs, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const names = new Set();
    let hasDefault = false;
    for (const st of sf.statements) {
        const mods = ts.getModifiers ? ts.getModifiers(st) : (st.modifiers || []);
        const isExported = mods && mods.some(m => m.kind === ts.SyntaxKind.ExportKeyword);
        if (!isExported) continue;
        const isTypeOnly = mods.some(m => m.kind === ts.SyntaxKind.TypeKeyword);
        if (isTypeOnly) continue;
        if (ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st) || ts.isEnumDeclaration(st)) {
            if (st.name) names.add(st.name.getText(sf));
        } else if (ts.isVariableStatement(st)) {
            for (const d of st.declarationList.declarations) {
                if (ts.isIdentifier(d.name)) names.add(d.name.getText(sf));
            }
        } else if (ts.isExportDeclaration(st) && st.exportClause && ts.isNamedExports(st.exportClause)) {
            for (const el of st.exportClause.elements) {
                if (el.isTypeOnly) continue;
                if (el.name.getText(sf) === 'default') hasDefault = true;
                else names.add(el.name.getText(sf));
            }
        }
    }
    return { names: [...names], hasDefault };
}

const LIB_ENTRY_NS = 'bb-lib-entry';

function makeBundlePlugin({ mainGroup, vendorShimTargets, roleEntryAbsSet = new Set(), cliVirtualEntry = false, libVirtualMap = null }) {
    return {
        name: mainGroup ? 'bb-main-group' : 'bb-sub-group',
        setup(build) {
            if (libVirtualMap) {
                build.onResolve({ filter: /^bb-virtual-lib:/ }, (args) => {
                    const m = args.path.slice('bb-virtual-lib:'.length);
                    return { path: m, namespace: LIB_ENTRY_NS };
                });
                build.onLoad({ filter: /.*/, namespace: LIB_ENTRY_NS }, (args) => {
                    const spec = libVirtualMap[args.path];
                    if (!spec) throw new Error('Unknown virtual lib entry ' + args.path);
                    const exportNames = spec.names.filter(n => n !== 'default');
                    const lines = [
                        `const __api = require(${JSON.stringify(spec.absJs)});`,
                    ];
                    if (exportNames.length) {
                        lines.push(`export const { ${exportNames.map(n => JSON.stringify(n) + ': ' + n).join(', ')} } = __api;`);
                    }
                    lines.push(`export default __api;`);
                    return { contents: lines.join('\n'), loader: 'js', resolveDir: path.dirname(spec.absJs) };
                });
            }
            if (cliVirtualEntry) {
                build.onResolve({ filter: /^bb-virtual-cli-entry$/ }, () => ({ path: 'cli-entry.cjs', namespace: CLI_ENTRY_NS }));
                build.onLoad({ filter: /.*/, namespace: CLI_ENTRY_NS }, () => {
                    const b = (rel) => path.join(DIST_DIR, 'core', 'base', rel);
                    const lines = [
                        `require(${JSON.stringify(b('perf-compile-cache.js'))}).enablePerfCompileCache();`,
                        `require(${JSON.stringify(b('uv-pool-bootstrap.js'))}).applyUvPoolBootstrap();`,
                        `require(${JSON.stringify(b('heap-size-bootstrap.js'))}).applyMaxOldSpaceSizeBootstrap();`,
                        `require(${JSON.stringify(b('cjs-bundle-bootstrap.js'))}).installCjsBundleBootstrap();`,
                        `require(${JSON.stringify(path.join(DIST_DIR, 'cli-main.js'))});`,
                    ];
                    return { contents: lines.join('\n'), loader: 'js', resolveDir: DIST_DIR };
                });
            }
            build.onResolve({ filter: /^bindings$/ }, () => ({ path: 'bindings-webgl-shim', namespace: SHIM_NS }));
            build.onLoad({ filter: /.*/, namespace: SHIM_NS }, () => ({
                contents: `module.exports = function(opts) { const n = typeof opts === 'string' ? opts : (opts && (opts.bindings || opts.module)); if (n === 'webgl') return require(${JSON.stringify(nativeByBasename['webgl.node'])}); throw new Error('bundle-compile unexpected bindings target: ' + n); };\n`,
                loader: 'js',
                resolveDir: CLI,
            }));

            if (vendorShimTargets) {
                build.onResolve({ filter: /^(typescript|@cocos\/ccbuild)$/ }, (args) => {
                    if (args.kind === 'require-resolve') {
                        return { path: reqFromCli.resolve(args.path), external: true };
                    }
                    return { path: args.path, namespace: VENDOR_SHIM_NS };
                });
                build.onLoad({ filter: /.*/, namespace: VENDOR_SHIM_NS }, (args) => ({
                    contents: `module.exports = require(${JSON.stringify(vendorShimTargets[args.path])});\n`,
                    loader: 'js',
                    resolveDir: FINAL_VENDOR_DIR,
                }));
            }

            if (mainGroup) {
                const packImplBase = normLowerSlashes(path.join(DIST_DIR, 'core', 'base', 'standalone-pack-modules-impl'));
                const dynImplBase = normLowerSlashes(path.join(DIST_DIR, 'core', 'base', 'standalone-dyn-modules-impl'));
                build.onResolve({ filter: /.*/ }, (args) => {
                    if (!args.importer || !path.isAbsolute(args.importer)) return null;
                    const baseNoExt = normLowerSlashes(path.resolve(path.dirname(args.importer), args.path)).replace(/\.js$/, '');
                    if (baseNoExt === packImplBase) return { path: 'pack-thunks.cjs', namespace: PACK_REG_NS };
                    if (baseNoExt === dynImplBase) return { path: 'dyn-thunks.cjs', namespace: DYN_REG_NS };
                    return null;
                });
                build.onLoad({ filter: /.*/, namespace: PACK_REG_NS }, () => {
                    const pairs = collectPackModulePairs();
                    const lines = ['const __reg = {};'];
                    const seen = new Set();
                    let written = 0;
                    for (const [pack, modulePath] of pairs) {
                        const cleanRel = modulePath.replace(/\.js$/, '');
                        const absFile = path.join(DIST_DIR, ...cleanRel.split('/')) + '.js';
                        if (!fs.existsSync(absFile)) continue;
                        const key = `${pack}:${cleanRel}`;
                        if (seen.has(key)) continue;
                        seen.add(key);
                        lines.push(`__reg[${JSON.stringify(key)}] = () => require(${JSON.stringify(absFile)});`);
                        written++;
                    }
                    lines.push('module.exports = { STANDALONE_PACK_THUNKS: __reg };');
                    console.log(`[build-bundle-compile] ${mainGroup} pack thunks count: ${written}`);
                    return { contents: lines.join('\n'), loader: 'js', resolveDir: DIST_DIR };
                });
                build.onLoad({ filter: /.*/, namespace: DYN_REG_NS }, () => {
                    const allFiles = [];
                    for (const rel of collectDynamicRelPaths()) {
                        const abs = path.join(DIST_DIR, ...rel.split('/'));
                        if (fs.existsSync(abs)) allFiles.push(abs);
                    }
                    for (const [, modulePath] of collectPackModulePairs()) {
                        const abs = path.join(DIST_DIR, ...modulePath.replace(/\.js$/, '').split('/')) + '.js';
                        if (fs.existsSync(abs)) allFiles.push(abs);
                    }
                    const lines = ['const __reg = {};'];
                    const seen = new Set();
                    for (const f of allFiles) {
                        let realF = f;
                        try { realF = fs.realpathSync(f); } catch (e) { realF = f; }
                        const keys = new Set([normLowerSlashes(f), normLowerSlashes(realF), path.resolve(f).replace(/\\/g, '/').toLowerCase()]);
                        for (const k of keys) {
                            if (roleEntryAbsSet.has(k)) continue;
                            if (!seen.has(k)) {
                                seen.add(k);
                                lines.push(`__reg[${JSON.stringify(k)}] = () => require(${JSON.stringify(f)});`);
                            }
                        }
                    }
                    lines.push('module.exports = { STANDALONE_DYN_THUNKS: __reg };');
                    return { contents: lines.join('\n'), loader: 'js', resolveDir: DIST_DIR };
                });
            }

            build.onResolve({ filter: /.*/ }, (args) => {
                if (args.namespace && args.namespace !== 'file' && args.namespace !== SHIM_NS && args.namespace !== VENDOR_SHIM_NS) return null;
                const source = args.path;
                if (!source || source.startsWith('file:')) return null;
                if (source === 'vscode') return { path: 'vscode', external: true };
                if (path.isAbsolute(source) && path.resolve(source).startsWith(path.resolve(FINAL_VENDOR_DIR))) {
                    return { path: source, external: true };
                }
                if (isBuiltin(source)) return { path: source, external: true };
                if (source === 'cc') return { path: 'cc', external: true };
                if (source.startsWith('cc/')) {
                    if (source === 'cc/preload') return { path: path.join(CLI, 'packages', 'cc-module', 'preload.js') };
                    return { path: source, external: true };
                }
                const refImporter = args.importer && path.isAbsolute(args.importer) ? args.importer : path.join(DIST_DIR, 'cli.js');
                const nr = createRequire(refImporter);
                let resolved;
                try { resolved = nr.resolve(source); } catch (e) { return { path: source, external: true }; }
                if (typeof resolved !== 'string') return { path: source, external: true };
                let realResolved;
                try { realResolved = fs.realpathSync(resolved); } catch (e) { realResolved = resolved; }
                if (realResolved.endsWith('.node')) {
                    const dst = registerNative(realResolved);
                    return { path: dst, external: true };
                }
                const normReal = realResolved.replace(/\\/g, '/');
                const normCli = CLI.replace(/\\/g, '/');
                if (normReal.includes('/packages/engine/') && !normReal.startsWith(normCli + '/dist/')) {
                    return { path: realResolved, external: true };
                }
                if (!path.extname(realResolved) && fs.existsSync(realResolved + '.js')) realResolved += '.js';
                return { path: realResolved };
            });

            build.onLoad({ filter: /\.(js|cjs)$/ }, (args) => {
                if (args.namespace && args.namespace !== 'file') return null;
                const raw = fs.readFileSync(args.path, 'utf8');
                const code = transformSource(raw, args.path, true);
                return { contents: code, loader: 'js', resolveDir: path.dirname(args.path) };
            });
        },
    };
}

function runNodeScript(scriptRel, args = []) {
    const scriptAbs = path.join(CLI, scriptRel);
    const r = spawnSync(process.execPath, [scriptAbs, ...args], { cwd: CLI, stdio: 'inherit', env: { ...process.env } });
    if (r.error) throw r.error;
    if (r.status !== 0) throw new Error(`${scriptRel} exited with code ${r.status}`);
}

function runNpm(args) {
    const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const r = spawnSync(npmCmd, args, { cwd: CLI, stdio: 'inherit', shell: process.platform === 'win32', env: { ...process.env } });
    if (r.error) throw r.error;
    if (r.status !== 0) throw new Error(`npm ${args.join(' ')} exited with code ${r.status}`);
}

function runTsc() {
    const tscJs = path.join(CLI, 'node_modules', 'typescript', 'bin', 'tsc');
    const r = spawnSync(process.execPath, [tscJs, '-p', path.join(CLI, 'tsconfig.json')], { cwd: CLI, stdio: 'inherit', env: { ...process.env } });
    if (r.error) throw r.error;
    if (r.status !== 0) throw new Error(`tsc exited with code ${r.status}`);
}

function collectRuntimePayload(outPayloadDir) {
    // 1) scene-runtime is already browser Rollup bundles: keep whole directory verbatim
    fse.copySync(path.join(DIST_DIR, 'scene-runtime'), path.join(outPayloadDir, 'scene-runtime'));
    // 2) Non-JS/non-d.ts/non-map runtime files inside staging dist (package.json, *.json, ejs/html/css, images, etc.)
    const copyNonJs = (srcDir, dstDir) => {
        for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
            const s = path.join(srcDir, ent.name);
            const rel = path.relative(DIST_DIR, s);
            if (ent.isDirectory()) {
                if (rel.replace(/\\/g, '/') === 'scene-runtime') continue;
                copyNonJs(s, path.join(dstDir, ent.name));
            } else if (ent.isFile()) {
                const lower = ent.name.toLowerCase();
                const normRel = rel.replace(/\\/g, '/');
                const isStaticPlatformJs = normRel.includes('/builder/platforms/')
                    && (normRel.includes('/dist/') || normRel.includes('/static/'))
                    && lower.endsWith('.js');
                if ((!lower.endsWith('.js') && !lower.endsWith('.d.ts') && !lower.endsWith('.map') && !lower.endsWith('.tsbuildinfo')) || isStaticPlatformJs) {
                    const target = path.join(dstDir, ent.name);
                    fs.mkdirSync(path.dirname(target), { recursive: true });
                    fs.copyFileSync(s, target);
                }
            }
        }
    };
    copyNonJs(DIST_DIR, outPayloadDir);

    // 3) Also copy source JSON assets that may be read from disk by path rather than imported (not already present)
    const copySrcJson = (srcDir) => {
        for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
            const s = path.join(srcDir, ent.name);
            const rel = path.relative(path.join(CLI, 'src'), s).replace(/\\/g, '/');
            if (ent.isDirectory()) {
                if (ent.name === 'test' || ent.name === 'node_modules') continue;
                copySrcJson(s);
            } else if (ent.isFile() && ent.name.endsWith('.json')) {
                const dst = path.join(outPayloadDir, rel);
                if (!fs.existsSync(dst)) {
                    fs.mkdirSync(path.dirname(dst), { recursive: true });
                    fs.copyFileSync(s, dst);
                }
            }
        }
    };
    copySrcJson(path.join(CLI, 'src'));
}

function copyNativesAndWasms(outDir, wasmSources) {
    const copiedDlls = new Set();
    for (const [src, finalDst] of nativeCopies) {
        if (!fs.existsSync(src)) continue;
        const rel = path.relative(DIST_DIR, finalDst);
        const dst = path.join(outDir, rel);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(src, dst);
        const srcDir = path.dirname(src);
        for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
            if (ent.isFile() && ent.name.toLowerCase().endsWith('.dll')) {
                const dllDst = path.join(path.dirname(dst), ent.name);
                fs.copyFileSync(path.join(srcDir, ent.name), dllDst);
                copiedDlls.add(dllDst);
            }
        }
    }
    for (const src of wasmSources) {
        if (fs.existsSync(src)) {
            const dst = path.join(outDir, 'wasm', path.basename(src));
            fs.mkdirSync(path.dirname(dst), { recursive: true });
            fs.copyFileSync(src, dst);
        }
    }
}

async function main() {
    const t0 = Date.now();
    const mark = (msg) => console.log(`[build-bundle-compile] (+${((Date.now() - t0) / 1000).toFixed(1)}s) ${msg}`);

    initNativeAndWasmSeeds();
    fse.emptyDirSync(DIST_DIR);
    fse.emptyDirSync(OUT_TMP);
    mark('cleaned dist and temp bundle dir');

    // Step A: non-bundle staging build (uses tsc for __metadata, Rollup for browser scene-runtime bundles)
    runNpm(['run', 'build:asset-db']);
    mark('asset-db workspace built');
    runNodeScript('workflow/prepare-dts.js');
    runTsc();
    mark('tsc staging compiled into dist');
    runNodeScript('workflow/generate-command-manifest.js');
    runNodeScript('workflow/build-platform-views.js');
    runNodeScript('workflow/build-platform-assets.js');
    runNodeScript('workflow/generate-schema.js');
    runNodeScript('workflow/build-scene-runtime.js');
    mark('staging views/assets/schema/scene-runtime ready');

    // Preserve non-JS runtime payload BEFORE esbuild bundles run
    collectRuntimePayload(OUT_TMP);
    mark('collected non-JS runtime payload');

    // Step B: esbuild vendor packages
    for (const v of VENDOR_SPECS) {
        await esbuild.build({
            entryPoints: [v.entry],
            outfile: path.join(VENDOR_DIR, v.out),
            bundle: true,
            format: 'cjs',
            platform: 'node',
            target: 'node24',
            sourcemap: false,
            minifyWhitespace: true,
            keepNames: false,
            treeShaking: true,
            legalComments: 'none',
            external: ['archiver', '@swc/wasm', 'fsevents', 'bufferutil', 'utf-8-validate', 'supports-color'],
            loader: { '.json': 'json' },
            plugins: [makeBundlePlugin({ mainGroup: false, vendorShimTargets: null })],
            logLevel: 'warning',
        });
    }
    fs.copyFileSync(
        path.join(CLI, 'node_modules', '@cocos', 'build-polyfills', 'prebuilt', 'editor', 'bundle.js'),
        path.join(VENDOR_DIR, 'build-polyfills-editor-bundle.cjs'),
    );
    const ffSrcDir = path.join(CLI, 'node_modules', '@ffprobe-installer', 'win32-x64');
    for (const fn of fs.readdirSync(ffSrcDir)) {
        const fp = path.join(ffSrcDir, fn);
        if (fs.statSync(fp).isFile()) {
            const dst = path.join(OUT_TMP, 'tools', 'ffprobe', fn);
            fs.mkdirSync(path.dirname(dst), { recursive: true });
            fs.copyFileSync(fp, dst);
        }
    }
    mark('vendor bundles ready');

    const vendorShimTargets = {
        'typescript': path.join(FINAL_VENDOR_DIR, 'typescript.cjs'),
        '@cocos/ccbuild': path.join(FINAL_VENDOR_DIR, 'ccbuild.cjs'),
    };
    fs.mkdirSync(OUT_SA, { recursive: true });
    fs.mkdirSync(OUT_LIB, { recursive: true });
    fs.writeFileSync(path.join(OUT_SA, 'package.json'), JSON.stringify({ type: 'module' }, null, 2), 'utf8');
    fs.writeFileSync(path.join(OUT_LIB, 'package.json'), JSON.stringify({ type: 'module' }, null, 2), 'utf8');

    const runtimeImportBanner = [
        `import ${JSON.stringify(pathToFileURL(FINAL_RUNTIME_CJS).href)};`,
        "import { createRequire as __saCreateRequire } from 'node:module';",
        'const require = __saCreateRequire(import.meta.url);',
        '',
    ].join('\n');

    // Main role ESM split build (cli includes 4 pre-bootstraps + cli-main via virtual entry)
    const gaInput = {
        cli: 'bb-virtual-cli-entry',
        'distributed-worker': path.join(DIST_DIR, 'core/assets/distributed/worker-entry.js'),
        'scene-process': path.join(DIST_DIR, 'core/scene/scene-process/main.js'),
    };
    const gbAbsInputs = Object.values(GROUP_B_HELPERS).map(rel => path.join(CLI, rel));
    const roleEntryAbsSet = new Set([
        path.join(DIST_DIR, 'cli-main.js'),
        ...Object.values(gaInput).filter(v => path.isAbsolute(v)),
        ...gbAbsInputs,
    ].map(p => normLowerSlashes(p)));

    await esbuild.build({
        entryPoints: gaInput,
        outdir: OUT_SA,
        entryNames: '[name]',
        chunkNames: 'chunks/[name]-[hash]',
        bundle: true,
        splitting: true,
        format: 'esm',
        platform: 'node',
        target: 'node24',
        sourcemap: false,
        minifyWhitespace: true,
        keepNames: false,
        treeShaking: true,
        legalComments: 'none',
        external: ['archiver', '@swc/wasm'],
        loader: { '.json': 'json', '.wasm': 'file' },
        banner: { js: runtimeImportBanner },
        plugins: [makeBundlePlugin({ mainGroup: true, vendorShimTargets, roleEntryAbsSet, cliVirtualEntry: true })],
        logLevel: 'warning',
    });
    mark('main role ESM split bundles ready');

    // Lib ESM split build for PinK loadCocosModule (12 modules sharing one chunk graph + index entry)
    const libInput = [{ in: 'bb-virtual-lib:index', out: 'index' }];
    const libVirtualMap = {};
    {
        const idxSrc = path.join(CLI, 'src', 'index.ts');
        const idxEx = getModuleRuntimeExports(idxSrc);
        libVirtualMap['index'] = { absJs: path.join(DIST_DIR, 'index.js'), names: idxEx.names };
    }
    for (const m of PINC_MODULES) {
        const abs = path.join(DIST_DIR, 'lib', m, `${m}.js`);
        if (!fs.existsSync(abs)) throw new Error(`Missing expected lib module staging file: ${abs}`);
        const ex = getModuleRuntimeExports(path.join(CLI, 'src', 'lib', m, `${m}.ts`));
        libVirtualMap[m] = { absJs: abs, names: ex.names };
        libInput.push({ in: `bb-virtual-lib:${m}`, out: `${m}/${m}` });
    }
    {
        const phSrcTs = path.join(CLI, 'src', 'core', 'scene', 'runtime', 'plugin-host.ts');
        const phAbsJs = path.join(DIST_DIR, 'core', 'scene', 'runtime', 'plugin-host.js');
        const phEx = getModuleRuntimeExports(phSrcTs);
        if (!phEx.names.includes('createSceneEditorHostCapabilities')) {
            throw new Error(`plugin-host exports missing createSceneEditorHostCapabilities: ${JSON.stringify(phEx.names)}`);
        }
        libVirtualMap['plugin-host'] = { absJs: phAbsJs, names: phEx.names };
        libInput.push({ in: 'bb-virtual-lib:plugin-host', out: 'plugin-host-entry' });
    }
    await esbuild.build({
        entryPoints: libInput,
        outdir: OUT_LIB,
        entryNames: '[dir]/[name]',
        chunkNames: 'chunks/[name]-[hash]',
        bundle: true,
        splitting: true,
        format: 'esm',
        platform: 'node',
        target: 'node24',
        sourcemap: false,
        minifyWhitespace: true,
        keepNames: false,
        treeShaking: true,
        legalComments: 'none',
        external: ['archiver', '@swc/wasm'],
        loader: { '.json': 'json', '.wasm': 'file' },
        banner: { js: runtimeImportBanner },
        plugins: [makeBundlePlugin({ mainGroup: true, vendorShimTargets, roleEntryAbsSet: new Set(), libVirtualMap })],
        logLevel: 'warning',
    });
    mark('PinK lib ESM split bundles ready');

    // Group B self-contained CJS helpers
    const gbInput = {};
    for (const [k, rel] of Object.entries(GROUP_B_HELPERS)) gbInput[k] = path.join(CLI, rel);
    gbInput['gltfpack-bin'] = path.join(CLI, 'node_modules', 'gltfpack', 'bin', 'gltfpack.js');
    await esbuild.build({
        entryPoints: gbInput,
        outdir: OUT_SA,
        entryNames: 'helpers/[name]',
        outExtension: { '.js': '.cjs' },
        bundle: true,
        splitting: false,
        format: 'cjs',
        platform: 'node',
        target: 'node24',
        sourcemap: false,
        minifyWhitespace: true,
        keepNames: false,
        treeShaking: true,
        legalComments: 'none',
        external: ['archiver', '@swc/wasm'],
        loader: { '.json': 'json', '.wasm': 'file' },
        banner: { js: `require(${JSON.stringify(FINAL_RUNTIME_CJS)});` },
        plugins: [makeBundlePlugin({ mainGroup: false, vendorShimTargets, roleEntryAbsSet })],
        logLevel: 'warning',
    });
    mark('CJS helper bundles ready');

    copyNativesAndWasms(OUT_TMP, allWasmSources);
    fs.writeFileSync(path.join(OUT_SA, 'runtime.cjs'), buildRuntimeCjsText(), 'utf8');

    // Root CJS bootstrap wrappers
    fs.writeFileSync(path.join(OUT_TMP, 'cli.js'), [
        '#!/usr/bin/env node',
        "require('./standalone/runtime.cjs');",
        "require('./standalone/cli.js');",
        '',
    ].join('\n'), 'utf8');
    fs.writeFileSync(path.join(OUT_TMP, 'index.js'), "'use strict';\nmodule.exports = require('./lib/index.js');\n", 'utf8');
    fs.mkdirSync(path.join(OUT_TMP, 'core', 'scene', 'runtime'), { recursive: true });
    fs.writeFileSync(path.join(OUT_TMP, 'core', 'scene', 'runtime', 'plugin-host.js'),
        "'use strict';\nmodule.exports = require('../../../lib/plugin-host-entry.js');\n", 'utf8');
    fs.mkdirSync(path.join(OUT_TMP, 'entry'), { recursive: true });
    fs.writeFileSync(path.join(OUT_TMP, 'entry', 'cli.js'), '#!/usr/bin/env node\nrequire(\'../cli.js\');\n', 'utf8');

    // Wipe staging dist completely and install clean bundle-only dist
    fse.emptyDirSync(DIST_DIR);
    fse.copySync(OUT_TMP, DIST_DIR);
    fse.removeSync(OUT_TMP);

    // Count final dist JS/CJS files by group
    const jsGroups = { root: 0, lib: 0, standalone: 0, sceneRuntime: 0, other: [] };
    let totalFiles = 0;
    const walkFinal = (d) => {
        for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
            const p = path.join(d, ent.name);
            if (ent.isDirectory()) { walkFinal(p); continue; }
            totalFiles++;
            if (ent.name.endsWith('.js') || ent.name.endsWith('.cjs')) {
                const rel = path.relative(DIST_DIR, p).replace(/\\/g, '/');
                if (rel.startsWith('lib/')) jsGroups.lib++;
                else if (rel.startsWith('standalone/')) jsGroups.standalone++;
                else if (rel.startsWith('scene-runtime/')) jsGroups.sceneRuntime++;
                else if (!rel.includes('/')) jsGroups.root++;
                else jsGroups.other.push(rel);
            }
        }
    };
    walkFinal(DIST_DIR);

    const report = {
        buildMode: 'bundle-only-dist',
        totalBuildMs: Date.now() - t0,
        totalDistFiles: totalFiles,
        distJsCjsCounts: {
            libEntriesAndChunks: jsGroups.lib,
            standaloneRolesHelpersVendorChunks: jsGroups.standalone,
            sceneRuntimeBrowserBundles: jsGroups.sceneRuntime,
            root: jsGroups.root,
            other: jsGroups.other,
        },
        libEntries: PINC_MODULES.map(m => `dist/lib/${m}/${m}.js`),
        nativeFiles: [...nativeCopies.values()].map(p => path.relative(CLI, p).replace(/\\/g, '/')),
        wasmFiles: Object.values(wasmByBasename).map(p => path.relative(CLI, p).replace(/\\/g, '/')),
    };
    fs.writeFileSync(path.join(DIST_DIR, 'bundle-manifest.json'), JSON.stringify(report, null, 2), 'utf8');
    mark(`DONE clean bundle dist installed: ${JSON.stringify(report.distJsCjsCounts)} totalDistFiles=${totalFiles} durationSec=${(report.totalBuildMs / 1000).toFixed(1)}`);
}

main().catch(e => {
    console.error('[build-bundle-compile] FAILED:', (e && e.stack) || e);
    process.exit(1);
});

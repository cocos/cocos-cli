/**
 * 构建 COCOS_PERF_STANDALONE_CJS_BUNDLE 使用的自包含多角色 bundle（零新增 npm 依赖，使用仓库内 esbuild 与 acorn）。
 * 前置条件：先执行 npx tsc -b（输入使用 tsc 编译后的 dist/*.js，完整保留 experimentalDecorators/emitDecoratorMetadata 的 __metadata）。
 * 产物布局（均在 gitignore 的 dist/ 下）：
 * - dist/standalone/cli.js、distributed-worker.js、scene-process.js：3 个主角色 ESM 入口，代码分割共享 chunks/ 依赖；
 * - dist/standalone/helpers/*.cjs：轻量子进程 / worker_threads 辅助入口各自独立的自包含 CJS 文件（互不共享大 chunk）；
 * - dist/standalone/vendor/*.cjs：typescript、ccbuild、module-system、pino 日志 transport、fs-extra、stats-query 等按需加载的自包含 CJS 包；
 * - dist/standalone/runtime.cjs：bundle 进程内原生扩展 / WASM / 少量无状态 vendor 路径映射安装器；
 * - dist/native/：所有 .node 原生模块及其同目录依赖 DLL；
 * - dist/wasm/：CLI 使用的 .wasm 文件（非引擎 SDK 自带 WASM 运行时从该目录读取）；
 * - dist/tools/ffprobe/：ffprobe 可执行文件与其 package.json（不再从 node_modules 路径推导执行）。
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createRequire } = require('node:module');
const Module = require('node:module');
const acorn = require('acorn');

const CLI = path.resolve(__dirname, '..');
const DIST_DIR = path.join(CLI, 'dist');
const OUT_DIR = path.join(DIST_DIR, 'standalone');
const NATIVE_DIR = path.join(DIST_DIR, 'native');
const WASM_DIR = path.join(DIST_DIR, 'wasm');
const FFPROBE_DIR = path.join(DIST_DIR, 'tools', 'ffprobe');
const VENDOR_DIR = path.join(OUT_DIR, 'vendor');
const reqFromCli = createRequire(path.join(CLI, 'package.json'));
const esbuild = reqFromCli('esbuild');

const EXTRA_DYN_DIST_REL_PATHS = [
    "api/assets/assets.js",
    "api/assets/mcp.js",
    "api/builder/builder.js",
    "api/engine/engine.js",
    "api/scene/scene.js",
    "api/system/file-editor.js",
    "cli.js",
    "commands/auth.js",
    "commands/build.js",
    "commands/create.js",
    "commands/doctor.js",
    "commands/engine.js",
    "commands/make.js",
    "commands/mcp-server.js",
    "commands/publish.js",
    "commands/run.js",
    "commands/upload.js",
    "core/assets/pack.js",
    "core/builder/core-pack.js",
    "core/builder/pack.js",
    "core/builder/platforms/android/i18n/en.js",
    "core/builder/platforms/android/i18n/zh.js",
    "core/builder/platforms/android/package.json",
    "core/builder/platforms/android/src/config.js",
    "core/builder/platforms/google-play/i18n/en.js",
    "core/builder/platforms/google-play/i18n/zh.js",
    "core/builder/platforms/google-play/package.json",
    "core/builder/platforms/google-play/src/config.js",
    "core/builder/platforms/harmonyos-next/i18n/en.js",
    "core/builder/platforms/harmonyos-next/i18n/zh.js",
    "core/builder/platforms/harmonyos-next/package.json",
    "core/builder/platforms/harmonyos-next/src/config.js",
    "core/builder/platforms/huawei-agc/i18n/en.js",
    "core/builder/platforms/huawei-agc/i18n/zh.js",
    "core/builder/platforms/huawei-agc/package.json",
    "core/builder/platforms/huawei-agc/src/config.js",
    "core/builder/platforms/ios/i18n/en.js",
    "core/builder/platforms/ios/i18n/zh.js",
    "core/builder/platforms/ios/package.json",
    "core/builder/platforms/ios/src/config.js",
    "core/builder/platforms/mac/i18n/en.js",
    "core/builder/platforms/mac/i18n/zh.js",
    "core/builder/platforms/mac/package.json",
    "core/builder/platforms/mac/src/config.js",
    "core/builder/platforms/ohos/i18n/en.js",
    "core/builder/platforms/ohos/i18n/zh.js",
    "core/builder/platforms/ohos/package.json",
    "core/builder/platforms/ohos/src/config.js",
    "core/builder/platforms/web-desktop/i18n/en.js",
    "core/builder/platforms/web-desktop/i18n/zh.js",
    "core/builder/platforms/web-desktop/package.json",
    "core/builder/platforms/web-desktop/src/config.js",
    "core/builder/platforms/web-mobile/i18n/en.js",
    "core/builder/platforms/web-mobile/i18n/zh.js",
    "core/builder/platforms/web-mobile/package.json",
    "core/builder/platforms/web-mobile/src/config.js",
    "core/builder/platforms/windows/i18n/en.js",
    "core/builder/platforms/windows/i18n/zh.js",
    "core/builder/platforms/windows/package.json",
    "core/builder/platforms/windows/src/config.js",
    "core/engine/pack.js",
    "core/scene/pack.js",
    "core/scripting/pack.js",
    "entry/command.js",
    "mcp/hooks/builder.hook.js"
];

const VENDOR_SPECS = [
    { out: 'typescript.cjs', entry: reqFromCli.resolve('typescript') },
    { out: 'ccbuild.cjs', entry: reqFromCli.resolve('@cocos/ccbuild') },
    { out: 'pino-transport.cjs', entry: reqFromCli.resolve('pino-transport-rotating-file') },
    { out: 'thread-stream-worker.cjs', entry: path.join(CLI, 'node_modules', 'thread-stream', 'lib', 'worker.js') },
    { out: 'module-system.cjs', entry: reqFromCli.resolve('@cocos/module-system') },
    { out: 'fs-extra.cjs', entry: reqFromCli.resolve('fs-extra') },
    { out: 'stats-query.cjs', entry: path.join(CLI, 'node_modules', '@cocos', 'ccbuild', 'modules', 'stats-query', 'lib', 'index.js') },
];

const GROUP_A_ROLES = {
    'cli': 'dist/cli-main.js',
    'distributed-worker': 'dist/core/assets/distributed/worker-entry.js',
    'scene-process': 'dist/core/scene/scene-process/main.js',
};

const GROUP_B_HELPERS = {
    'project-backend': 'dist/core/project-backend/entry.js',
    'scripting-compile-worker': 'dist/core/scripting/compile-worker.js',
    'engine-compile-worker': 'dist/core/engine/compile-worker.js',
    'builder-sub-process': 'dist/core/builder/worker/worker-pools/sub-process.js',
    'shader-type-check-child': 'dist/core/assets/effect-compiler/shader-type-check-child.js',
    'effect-build-child': 'dist/core/assets/effect-compiler/effect-build-child.js',
    'index-thread-entry': 'dist/core/assets/distributed/index-thread-entry.js',
    'png-stage-entry': 'dist/core/assets/distributed/png-stage-entry.js',
    'transform-worker': 'dist/core/scripting/transform-worker.js',
    'systemjs-build-worker': 'dist/core/scripting/programming/systemjs-build-worker.js',
    'plugin-babel-worker': 'dist/core/assets/asset-handler/assets/utils/plugin-babel-worker.js',
    'fbx-wasm-worker': 'dist/core/assets/asset-handler/assets/utils/fbx-wasm-worker.js',
    'ccon-encode-worker': 'dist/core/assets/asset-handler/assets/utils/ccon-encode-worker.js',
    'cubemap-face-worker': 'dist/core/assets/asset-handler/assets/utils/cubemap-face-worker-entry.js',
    'animation-hash-worker': 'dist/core/assets/asset-handler/assets/utils/animation-hash-worker.js',
    'fbx-main-offload-worker': 'dist/core/assets/asset-handler/assets/utils/fbx-main-offload-worker-entry.js',
    'validation-worker': 'dist/core/assets/asset-handler/assets/gltf/validation-worker.js',
};

function isBuiltin(spec) {
    const bare = spec.startsWith('node:') ? spec.slice(5) : spec;
    return Module.builtinModules.includes(bare);
}

function normLowerSlashes(p) {
    return path.resolve(p).replace(/\\/g, '/').toLowerCase();
}

function nativeTargetPath(srcNodeAbs) {
    const norm = srcNodeAbs.replace(/\\/g, '/');
    const idx = norm.lastIndexOf('/node_modules/');
    const rel = idx >= 0 ? norm.slice(idx + '/node_modules/'.length) : path.basename(norm);
    return path.join(NATIVE_DIR, rel);
}

const nativeCopies = new Map();
const nativeByBasename = {};
const nativePkgNames = {};

function registerNative(srcNodeAbs) {
    const normSrc = path.resolve(srcNodeAbs);
    if (normSrc.toLowerCase().startsWith(path.resolve(NATIVE_DIR).toLowerCase())) {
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

function copyNativesNow() {
    const copiedDlls = new Set();
    for (const [src, dst] of nativeCopies) {
        if (!fs.existsSync(src)) continue;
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
    return copiedDlls;
}

const wasmByBasename = {};
const WASM_SOURCES = [
    path.resolve(CLI, '..', 'fbx-gltf-conv-wasm', 'dist', 'fbx-gltf-conv-wasm.wasm'),
    path.resolve(CLI, '..', 'png-filter-wasm', 'dist', 'png-filter-wasm.wasm'),
    path.resolve(CLI, '..', 'image-byte-ops-wasm', 'dist', 'image-byte-ops-wasm.wasm'),
    path.resolve(CLI, '..', 'ascii-regex-wasm', 'dist', 'ascii-regex-wasm.wasm'),
    path.resolve(CLI, '..', 'gltf-vertex-pack-wasm', 'dist', 'gltf-vertex-pack-wasm.wasm'),
    path.resolve(CLI, '..', 'accessor-row-pack-wasm', 'dist', 'accessor-row-pack-wasm.wasm'),
    path.resolve(CLI, '..', 'shdc-wasm', 'dist', 'shdc-wasm.wasm'),
    path.join(CLI, 'node_modules', 'draco3dgltf', 'draco_decoder_gltf.wasm'),
    path.join(CLI, 'node_modules', 'draco3dgltf', 'draco_encoder.wasm'),
    path.join(CLI, 'node_modules', 'gltfpack', 'bin', 'gltfpack.wasm'),
    path.join(CLI, 'node_modules', 'meshopt_encoder', 'meshopt_encoder.wasm.wasm'),
];
for (const w of WASM_SOURCES) {
    if (fs.existsSync(w)) wasmByBasename[path.basename(w)] = path.join(WASM_DIR, path.basename(w));
}

function copyWasmsNow() {
    fs.mkdirSync(WASM_DIR, { recursive: true });
    for (const src of WASM_SOURCES) {
        if (fs.existsSync(src)) fs.copyFileSync(src, wasmByBasename[path.basename(src)]);
    }
}

const RUNTIME_CJS = path.join(OUT_DIR, 'runtime.cjs');
const PACK_REG_NS = 'sa-pack-thunks';
const DYN_REG_NS = 'sa-dyn-thunks';
const VENDOR_SHIM_NS = 'sa-vendor-shim';
const SHIM_NS = 'sa-shim';

function writeRuntimeCjs() {
    const vendorMap = {
        pinoTransport: path.join(VENDOR_DIR, 'pino-transport.cjs'),
        tsWorker: path.join(VENDOR_DIR, 'thread-stream-worker.cjs'),
        modSystem: path.join(VENDOR_DIR, 'module-system.cjs'),
        fsExtra: path.join(VENDOR_DIR, 'fs-extra.cjs'),
        statsQuery: path.join(VENDOR_DIR, 'stats-query.cjs'),
        buildPolyfills: path.join(VENDOR_DIR, 'build-polyfills-editor-bundle.cjs'),
        ffprobeDir: FFPROBE_DIR,
    };
    const lines = [
        "'use strict';",
        "const Module = require('node:module');",
        "const fs = require('node:fs');",
        "const path = require('node:path');",
        `const NATIVE_BY_BASENAME = ${JSON.stringify(nativeByBasename)};`,
        `const NATIVE_PKG_NAMES = ${JSON.stringify(nativePkgNames)};`,
        `const WASM_BY_BASENAME = ${JSON.stringify(wasmByBasename)};`,
        `const VENDOR_MAP = ${JSON.stringify(vendorMap)};`,
        `const WMAP_SYM = Symbol.for('cocos.standalone.wasmStats');`,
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
        "  const role = path.basename(String(process.argv[1] || ''));",
        "  console.log('[standalone-bundle] runtime active role=' + role);",
        "}",
        "module.exports = {};",
    ];
    fs.writeFileSync(RUNTIME_CJS, lines.join('\n'), 'utf8');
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
        (origDir.startsWith(DIST_DIR) && !origDir.startsWith(OUT_DIR))
        || origDir.startsWith(path.join(CLI, 'packages', 'cc-module'))
        || normId.includes('/node_modules/sharp/')
        || normId.includes('/node_modules/@swc/')
        || normId.includes('/node_modules/@napi-rs/')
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

function collectPackModulePairs() {
    const packsJson = JSON.parse(fs.readFileSync(path.join(CLI, 'src', 'core', 'packs', 'packs.json'), 'utf8'));
    const pairSet = new Set();
    for (const [pack, pk] of Object.entries(packsJson.packs || {})) {
        if (typeof pk.entry === 'string') pairSet.add(`${pack}\u0000${pk.entry}`);
        if (Array.isArray(pk.commands)) for (const m of pk.commands) pairSet.add(`${pack}\u0000${m}`);
        if (Array.isArray(pk.mcp)) for (const m of pk.mcp) pairSet.add(`${pack}\u0000${m}`);
    }
    // Scan dist JS for importPackModule / requirePackModule calls with literal (pack, modulePath) arguments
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
                if (ent.name === 'test' || ent.name.startsWith('standalone-') || ent.name === 'scene-runtime') continue;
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
                    console.warn('[build-standalone-bundle] skip pack call scan for file (parse fallback):', p, e.message);
                }
            }
        }
    }
    scanDir(DIST_DIR);
    return [...pairSet].map(s => s.split('\u0000'));
}

function makeBundlePlugin({ isMainGroup, cliMainEntryAbs, roleEntryAbsSet, vendorShimTargets }) {
    return {
        name: isMainGroup ? 'sa-group-a' : 'sa-vendor-or-group-b',
        setup(build) {
            build.onResolve({ filter: /^bindings$/ }, () => ({ path: 'bindings-webgl-shim', namespace: SHIM_NS }));
            build.onLoad({ filter: /.*/, namespace: SHIM_NS }, () => ({
                contents: `module.exports = function(opts) { const n = typeof opts === 'string' ? opts : (opts && (opts.bindings || opts.module)); if (n === 'webgl') return require(${JSON.stringify(nativeByBasename['webgl.node'])}); throw new Error('standalone-bundle unexpected bindings target: ' + n); };\n`,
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
                build.onLoad({ filter: /.*/, namespace: VENDOR_SHIM_NS }, (args) => {
                    return {
                        contents: `module.exports = require(${JSON.stringify(vendorShimTargets[args.path])});\n`,
                        loader: 'js',
                        resolveDir: VENDOR_DIR,
                    };
                });
            }

            if (isMainGroup) {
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
                    console.log(`[build-standalone-bundle] pack thunks count: ${written}`);
                    return { contents: lines.join('\n'), loader: 'js', resolveDir: DIST_DIR };
                });
                build.onLoad({ filter: /.*/, namespace: DYN_REG_NS }, () => {
                    const allFiles = [];
                    for (const rel of EXTRA_DYN_DIST_REL_PATHS) {
                        const abs = path.join(DIST_DIR, ...rel.split('/'));
                        if (fs.existsSync(abs)) allFiles.push(abs);
                    }
                    // Also cover pack module files that can be dynamically required via non-literal require paths
                    for (const [, modulePath] of collectPackModulePairs()) {
                        const abs = path.join(DIST_DIR, ...modulePath.replace(/\.js$/, '').split('/')) + '.js';
                        if (fs.existsSync(abs)) allFiles.push(abs);
                    }
                    const lines = ['const __reg = {};'];
                    const seen = new Set();
                    for (const f of allFiles) {
                        let realF = f;
                        try { realF = fs.realpathSync(f); } catch (e) { realF = f; }
                        const k1 = normLowerSlashes(f);
                        const k2 = normLowerSlashes(realF);
                        // Never map role entry scripts themselves: those are launched via bundle entry files, not require()
                        if (roleEntryAbsSet.has(k1) || roleEntryAbsSet.has(k2)) continue;
                        if (!seen.has(k1)) { seen.add(k1); lines.push(`__reg[${JSON.stringify(k1)}] = () => require(${JSON.stringify(realF)});`); }
                        if (!seen.has(k2)) { seen.add(k2); lines.push(`__reg[${JSON.stringify(k2)}] = () => require(${JSON.stringify(realF)});`); }
                    }
                    lines.push('module.exports = { STANDALONE_DYN_THUNKS: __reg };');
                    return { contents: lines.join('\n'), loader: 'js', resolveDir: DIST_DIR };
                });
            }

            build.onResolve({ filter: /.*/ }, (args) => {
                if (args.namespace && args.namespace !== 'file' && args.namespace !== SHIM_NS && args.namespace !== VENDOR_SHIM_NS) return null;
                const source = args.path;
                if (!source || source.startsWith('file:')) return null;
                if (path.isAbsolute(source) && path.resolve(source).startsWith(path.resolve(VENDOR_DIR))) {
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

(async () => {
    const tAll = Date.now();
    fs.rmSync(OUT_DIR, { recursive: true, force: true });
    fs.mkdirSync(VENDOR_DIR, { recursive: true });
    fs.rmSync(NATIVE_DIR, { recursive: true, force: true });
    fs.mkdirSync(NATIVE_DIR, { recursive: true });
    fs.rmSync(WASM_DIR, { recursive: true, force: true });
    fs.mkdirSync(WASM_DIR, { recursive: true });
    fs.rmSync(FFPROBE_DIR, { recursive: true, force: true });
    fs.mkdirSync(FFPROBE_DIR, { recursive: true });
    fs.writeFileSync(path.join(OUT_DIR, 'package.json'), JSON.stringify({ type: 'module' }, null, 2), 'utf8');

    // Step 1: self-contained CJS vendor packages (format: cjs, no splitting)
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
            plugins: [makeBundlePlugin({ isMainGroup: false, vendorShimTargets: null })],
            logLevel: 'warning',
        });
        copyNativesNow();
        writeRuntimeCjs();
    }
    // Copy prebuilt build-polyfills bundle (byte-identical, self-contained UMD bundle with 0 external requires)
    const bpSrc = path.join(CLI, 'node_modules', '@cocos', 'build-polyfills', 'prebuilt', 'editor', 'bundle.js');
    if (fs.existsSync(bpSrc)) fs.copyFileSync(bpSrc, path.join(VENDOR_DIR, 'build-polyfills-editor-bundle.cjs'));
    const ffSrcDir = path.join(CLI, 'node_modules', '@ffprobe-installer', 'win32-x64');
    for (const fn of fs.readdirSync(ffSrcDir)) {
        const fp = path.join(ffSrcDir, fn);
        if (fs.statSync(fp).isFile()) fs.copyFileSync(fp, path.join(FFPROBE_DIR, fn));
    }
    writeRuntimeCjs();

    const vendorShimTargets = {
        'typescript': path.join(VENDOR_DIR, 'typescript.cjs'),
        '@cocos/ccbuild': path.join(VENDOR_DIR, 'ccbuild.cjs'),
    };

    const gbInputForFilter = {};
    for (const [k, rel] of Object.entries(GROUP_B_HELPERS)) gbInputForFilter[k] = path.join(CLI, rel);
    gbInputForFilter['gltfpack-bin'] = path.join(CLI, 'node_modules', 'gltfpack', 'bin', 'gltfpack.js');
    // Step 2: Group A - 3 main roles with ESM code splitting
    const gaInput = {};
    for (const [k, rel] of Object.entries(GROUP_A_ROLES)) gaInput[k] = path.join(CLI, rel);
    const roleEntryAbsSet = new Set(Object.values(gaInput).concat(Object.values(gbInputForFilter)).map(p => normLowerSlashes(p)));
    const tA = Date.now();
    await esbuild.build({
        entryPoints: gaInput,
        outdir: OUT_DIR,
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
        banner: {
            js: `import { createRequire as __saCreateRequire } from 'node:module';\nconst require = __saCreateRequire(import.meta.url);\nimport ${JSON.stringify(pathToFileURL(RUNTIME_CJS).href)};\n`,
        },
        plugins: [makeBundlePlugin({ isMainGroup: true, vendorShimTargets, roleEntryAbsSet })],
        logLevel: 'warning',
    });
    const groupAMs = Date.now() - tA;
    copyNativesNow();
    writeRuntimeCjs();

    // Step 3: Group B - self-contained CJS helpers (splitting: false, plus gltfpack CLI entry from node_modules)
    const gbInput = {};
    for (const [k, rel] of Object.entries(GROUP_B_HELPERS)) gbInput[k] = path.join(CLI, rel);
    gbInput['gltfpack-bin'] = path.join(CLI, 'node_modules', 'gltfpack', 'bin', 'gltfpack.js');
    const tB = Date.now();
    await esbuild.build({
        entryPoints: gbInput,
        outdir: OUT_DIR,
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
        banner: {
            js: `require(${JSON.stringify(RUNTIME_CJS)});`,
        },
        plugins: [makeBundlePlugin({ isMainGroup: false, vendorShimTargets })],
        logLevel: 'warning',
    });
    const groupBMs = Date.now() - tB;

    copyNativesNow();
    copyWasmsNow();
    writeRuntimeCjs();

    const outJs = [];
    (function walk(d) {
        for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
            const p = path.join(d, ent.name);
            if (ent.isDirectory()) walk(p);
            else if (ent.name.endsWith('.js') || ent.name.endsWith('.cjs')) outJs.push(p);
        }
    })(OUT_DIR);
    const report = {
        totalBuildMs: Date.now() - tAll,
        groupAMs,
        groupBMs,
        outJsFiles: outJs.length,
        outTotalMB: +(outJs.reduce((s, f) => s + fs.statSync(f).size, 0) / 1048576).toFixed(2),
        entrySizesKB: Object.keys(gaInput).map(k => ({ entry: `dist/standalone/${k}.js`, kb: Math.round(fs.statSync(path.join(OUT_DIR, k + '.js')).size / 1024) }))
            .concat(Object.keys(gbInput).map(k => ({ entry: `dist/standalone/helpers/${k}.cjs`, kb: Math.round(fs.statSync(path.join(OUT_DIR, 'helpers', k + '.cjs')).size / 1024) }))),
        nativeFiles: [...nativeCopies.values()].map(p => path.relative(CLI, p).replace(/\\/g, '/')),
        wasmFiles: Object.values(wasmByBasename).map(p => path.relative(CLI, p).replace(/\\/g, '/')),
        vendorFiles: fs.readdirSync(VENDOR_DIR).map(f => `dist/standalone/vendor/${f}`),
    };
    console.log('[build-standalone-bundle] ' + JSON.stringify(report, null, 2));
})().catch(e => {
    console.error('[build-standalone-bundle] failed:', (e && e.stack) || e);
    process.exit(1);
});

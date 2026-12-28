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
 *    - dist/standalone/dyn-registry.cjs：供 Group B worker/子进程共享的动态 require 与 pack 模块惰性 thunk 表（Proxy 按需加载注册表、thunk 命中才执行目标模块）；
 *    - dist/standalone/vendor/polyfills/：打包期原版 buildPolyfills 预生成的标准 polyfills 成品文本与 manifest（发行包免 webpack/core-js-builder）；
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
const crypto = require('node:crypto');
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
const FFPROBE_TARGET = `${process.platform}-${process.arch}`;
const FFPROBE_BINARY = process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe';

const reqFromCli = createRequire(path.join(CLI, 'package.json'));
const esbuild = reqFromCli('esbuild');

const PINC_MODULES = [
    'assets', 'base', 'configuration', 'engine', 'project', 'scripting',
    'builder', 'mcp', 'scene', 'server', 'simulator', 'i18n',
];

const EXTRA_DYN_DIST_REL_PATHS = [
    ...['assets', 'base', 'configuration', 'engine', 'project', 'scripting', 'builder', 'mcp', 'scene', 'server', 'simulator', 'i18n'].map(m => `lib/${m}/${m}.js`),
    'api/assets/assets.js', 'api/assets/mcp.js', 'api/builder/builder.js', 'api/engine/engine.js',
    'api/scene/scene.js', 'api/system/file-editor.js', 'commands/auth.js', 'commands/build.js',
    'commands/create.js', 'commands/doctor.js', 'commands/engine.js', 'commands/make.js',
    'commands/mcp-server.js', 'commands/publish.js', 'commands/run.js', 'commands/upload.js',
    'core/assets/pack.js', 'core/builder/core-pack.js', 'core/builder/pack.js',
    'core/engine/pack.js', 'core/scene/pack.js', 'core/scripting/pack.js',
    'entry/command.js', 'mcp/hooks/builder.hook.js',
    'core/builder/worker/builder/asset-handler/script/build-script.js',
    'core/builder/worker/builder/asset-handler/script/build-engine.js',
];

function addJsUnder(relDir, set) {
    const absDir = path.join(DIST_DIR, ...relDir.split('/'));
    if (!fs.existsSync(absDir)) return;
    for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
        if (ent.name === 'test' || ent.name === 'node_modules') continue;
        const rel = `${relDir}/${ent.name}`;
        if (ent.isDirectory()) addJsUnder(rel, set);
        else if (ent.isFile() && ent.name.endsWith('.js')) set.add(rel);
    }
}

let cachedLiteralPackSpecs = null;
/** 静态扫描 src 中所有字面量 importPackModule(pack, modulePath) / requirePackModule(pack, modulePath) 调用，解析到暂存 dist JS。 */
function collectLiteralPackModuleSpecs() {
    if (cachedLiteralPackSpecs) return cachedLiteralPackSpecs;
    const ts = reqFromCli('typescript');
    const srcRoot = path.join(CLI, 'src');
    const out = [];
    const seenKeys = new Set();
    const walk = (dir) => {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
            const p = path.join(dir, ent.name);
            if (ent.isDirectory()) {
                if (ent.name === 'node_modules' || ent.name === 'test' || ent.name === 'tests' || ent.name === '__tests__') continue;
                walk(p);
                continue;
            }
            if (!ent.name.endsWith('.ts') || ent.name.endsWith('.d.ts') || ent.name.endsWith('.test.ts') || ent.name.endsWith('.spec.ts')) continue;
            const code = fs.readFileSync(p, 'utf8');
            const sf = ts.createSourceFile(p, code, ts.ScriptTarget.Latest, true);
            const visit = (node) => {
                if (ts.isCallExpression(node) && node.arguments.length >= 2) {
                    const calleeText = node.expression.getText(sf);
                    if (/(?:^|\.)((?:importPackModule)|(?:requirePackModule))$/.test(calleeText) && ts.isStringLiteralLike(node.arguments[0]) && ts.isStringLiteralLike(node.arguments[1])) {
                        const pack = node.arguments[0].text;
                        let cleanRel = node.arguments[1].text.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\.js$/, '');
                        if (cleanRel.startsWith('src/')) cleanRel = cleanRel.slice(4);
                        const candidates = [
                            path.join(DIST_DIR, ...cleanRel.split('/')) + '.js',
                            path.join(DIST_DIR, ...cleanRel.split('/'), 'index.js'),
                        ];
                        const absFile = candidates.find(c => fs.existsSync(c) && fs.statSync(c).isFile());
                        if (absFile) {
                            const pairKey = `${pack}:${cleanRel}`;
                            if (!seenKeys.has(pairKey)) {
                                seenKeys.add(pairKey);
                                out.push({ pairKey, absFile });
                            }
                        } else {
                            console.warn(`[build-bundle-compile] WARN: literal pack module unresolved in staging dist: ${pack} -> ${cleanRel} (from ${path.relative(CLI, p)})`);
                        }
                    }
                }
                ts.forEachChild(node, visit);
            };
            visit(sf);
        }
    };
    walk(srcRoot);
    cachedLiteralPackSpecs = out;
    return out;
}

function collectDynamicRelPaths() {
    const set = new Set(EXTRA_DYN_DIST_REL_PATHS);
    addJsUnder('core/builder/worker/builder/tasks', set);
    for (const spec of collectLiteralPackModuleSpecs()) {
        const rel = path.relative(DIST_DIR, spec.absFile).replace(/\\/g, '/');
        if (!rel.startsWith('..')) set.add(rel);
    }
    addJsUnder('core/builder/platforms/native-common/pack-tool/platforms', set);
    for (const extra of ['core/assets/effect-compiler/utils.js']) {
        if (fs.existsSync(path.join(DIST_DIR, extra))) set.add(extra);
    }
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

const JW_WORKERS_DIR = fs.existsSync(path.join(CLI, 'node_modules', 'rollup-plugin-terser', 'node_modules', 'jest-worker', 'build', 'workers'))
    ? path.join(CLI, 'node_modules', 'rollup-plugin-terser', 'node_modules', 'jest-worker', 'build', 'workers')
    : path.join(CLI, 'node_modules', 'jest-worker', 'build', 'workers');

const VENDOR_SPECS = [
    { out: 'typescript.cjs', entry: reqFromCli.resolve('typescript') },
    { out: 'jest-worker-process-child.cjs', entry: path.join(JW_WORKERS_DIR, 'processChild.js'), banner: "require('../runtime.cjs');" },
    { out: 'jest-worker-thread-child.cjs', entry: path.join(JW_WORKERS_DIR, 'threadChild.js'), banner: "require('../runtime.cjs');" },
    { out: 'terser-transform-module.cjs', entry: path.join(CLI, 'node_modules', 'rollup-plugin-terser', 'transform.js'), banner: "require('../runtime.cjs');" },
    { out: 'ccbuild.cjs', entry: reqFromCli.resolve('@cocos/ccbuild') },
    { out: 'pino-transport.cjs', entry: reqFromCli.resolve('pino-transport-rotating-file') },
    { out: 'thread-stream-worker.cjs', entry: path.join(CLI, 'node_modules', 'thread-stream', 'lib', 'worker.js') },
    { out: 'pino-worker.cjs', entry: reqFromCli.resolve('pino/lib/worker.js'), banner: "require('../runtime.cjs');" },
    { out: 'module-system.cjs', entry: reqFromCli.resolve('@cocos/module-system') },
    { out: 'fs-extra.cjs', entry: reqFromCli.resolve('fs-extra') },
    { out: 'stats-query.cjs', entry: path.join(CLI, 'node_modules', '@cocos', 'ccbuild', 'modules', 'stats-query', 'lib', 'index.js') },
    { out: 'cocos-rollup-plugin-terser.cjs', entry: path.join(CLI, 'node_modules', '@cocos', 'rollup-plugin-terser', 'dist', 'cjs', 'index.js'), banner: "require('../runtime.cjs');" },
];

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
    'equirect-cubemap-pixels': 'dist/core/assets/asset-handler/assets/utils/equirect-cubemap-pixels.js',
};

const PACK_REG_NS = 'bb-pack-thunks';
const DYN_REG_NS = 'bb-dyn-thunks';
const SHARED_PACK_SHIM_NS = 'bb-shared-pack-shim';
const SHARED_DYN_SHIM_NS = 'bb-shared-dyn-shim';
const DYN_REG_ENTRY_NS = 'bb-dyn-reg-entry';
const DYN_REGISTRY_ENTRY_SPEC = 'bb-dyn-registry-entry';
const VENDOR_SHIM_NS = 'bb-vendor-shim';
const SHIM_NS = 'bb-shim';
const CLI_ENTRY_NS = 'bb-cli-entry';

function makeLazySharedRegistryShim(exportName) {
    return [
        "'use strict';",
        'let __reg = null;',
        'function __get() {',
        '  if (!__reg) {',
        "    const __p = require('node:path');",
        "    const __root = globalThis.__COCOS_DIST_ROOT__ || __p.resolve(__dirname, '..', '..');",
        "    __reg = require(__p.join(__root, 'standalone', 'dyn-registry.cjs'))[" + JSON.stringify(exportName) + '];',
        '  }',
        '  return __reg || {};',
        '}',
        'module.exports = { ' + exportName + ': new Proxy({}, { get(_t, k) { return __get()[k]; }, has(_t, k) { return k in __get(); } }) };',
        '',
    ].join('\n');
}

function buildPackThunkLines() {
    const lines = [];
    const seen = new Set();
    const push = (key, absFile) => {
        if (seen.has(key) || !fs.existsSync(absFile)) return;
        seen.add(key);
        lines.push(`__reg[${JSON.stringify(key)}] = () => require(${JSON.stringify(absFile)});`);
    };
    for (const [pack, modulePath] of collectPackModulePairs()) {
        const cleanRel = modulePath.replace(/\.js$/, '');
        push(`${pack}:${cleanRel}`, path.join(DIST_DIR, ...cleanRel.split('/')) + '.js');
    }
    for (const spec of collectLiteralPackModuleSpecs()) {
        push(spec.pairKey, spec.absFile);
    }
    return { lines, count: seen.size };
}

function buildDynThunkLines(roleEntryAbsSet) {
    const allFiles = [];
    for (const rel of collectDynamicRelPaths()) {
        const abs = path.join(DIST_DIR, ...rel.split('/'));
        if (fs.existsSync(abs)) allFiles.push(abs);
    }
    for (const [, modulePath] of collectPackModulePairs()) {
        const abs = path.join(DIST_DIR, ...modulePath.replace(/\.js$/, '').split('/')) + '.js';
        if (fs.existsSync(abs)) allFiles.push(abs);
    }
    const lines = [];
    const seen = new Set();
    for (const f of allFiles) {
        if (roleEntryAbsSet.has(normLowerSlashes(f))) continue;
        const relKey = path.relative(DIST_DIR, f).replace(/\\/g, '/').toLowerCase();
        if (!relKey || relKey.startsWith('..')) continue;
        if (!seen.has(relKey)) {
            seen.add(relKey);
            lines.push(`__reg[${JSON.stringify(relKey)}] = () => require(${JSON.stringify(f)});`);
        }
    }
    return { lines, count: seen.size };
}

function makeDynRegistryEntryPlugin() {
    return {
        name: 'bb-dyn-registry-entry-plugin',
        setup(build) {
            build.onResolve({ filter: /^bb-dyn-registry-entry$/ }, () => ({ path: 'dyn-registry-entry.cjs', namespace: DYN_REG_ENTRY_NS }));
            build.onLoad({ filter: /.*/, namespace: DYN_REG_ENTRY_NS }, () => {
                const packData = buildPackThunkLines();
                const roleAbsSet = new Set([
                    ...Object.values(GROUP_B_HELPERS).map(rel => normLowerSlashes(path.join(CLI, rel))),
                    normLowerSlashes(path.join(DIST_DIR, 'cli-main.js')),
                    normLowerSlashes(path.join(DIST_DIR, 'core/assets/distributed/worker-entry.js')),
                    normLowerSlashes(path.join(DIST_DIR, 'core/scene/scene-process/main.js')),
                ]);
                const dynData = buildDynThunkLines(roleAbsSet);
                const lines = [
                    "require(require('node:path').join(globalThis.__COCOS_DIST_ROOT__, 'standalone', 'runtime.cjs'));",
                    'const __pack = {};',
                    ...packData.lines.map(l => l.replace('__reg', '__pack')),
                    'const __dyn = {};',
                    ...dynData.lines.map(l => l.replace('__reg', '__dyn')),
                    'module.exports = { STANDALONE_PACK_THUNKS: __pack, STANDALONE_DYN_THUNKS: __dyn };',
                ];
                console.log(`[build-bundle-compile] shared dyn-registry thunks: pack=${packData.count} dyn=${dynData.count}`);
                return { contents: lines.join('\n'), loader: 'js', resolveDir: DIST_DIR };
            });
        },
    };
}

const nativeCopies = new Map();
const nativeByBasename = {};
const nativePkgNames = {};
const wasmByBasename = {};
const allWasmSources = [];

function normLowerSlashes(p) {
    return path.resolve(p).replace(/\\/g, '/').toLowerCase();
}

function toDistRel(absPath) {
    return path.relative(DIST_DIR, absPath).replace(/\\/g, '/');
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
        nativeByBasename[path.basename(normSrc)] = toDistRel(normSrc);
        return normSrc;
    }
    const dst = nativeTargetPath(normSrc);
    nativeCopies.set(normSrc, dst);
    nativeByBasename[path.basename(normSrc)] = toDistRel(dst);
    const norm = normSrc.replace(/\\/g, '/');
    const idx = norm.lastIndexOf('/node_modules/');
    if (idx >= 0) {
        const after = norm.slice(idx + '/node_modules/'.length);
        const parts = after.split('/');
        const pkg = parts[0].startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
        if (pkg.endsWith('-msvc') || pkg.startsWith('@swc/') || pkg.startsWith('@napi-rs/') || pkg.startsWith('@rollup/rollup-')) {
            nativePkgNames[pkg] = toDistRel(dst);
        }
    }
    return dst;
}

function hostNativeSeeds() {
    if (process.platform === 'win32') {
        return [
            'node_modules/@napi-rs/canvas-win32-x64-msvc/skia.win32-x64-msvc.node',
            'node_modules/@swc/core-win32-x64-msvc/swc.win32-x64-msvc.node',
            'node_modules/gl/build/Release/webgl.node',
            'node_modules/sharp/build/Release/sharp-win32-x64.node',
            'node_modules/@rollup/rollup-win32-x64-msvc/rollup.win32-x64-msvc.node',
            'static/native/vooya-fs.win32-x64-msvc.node',
        ];
    }
    const platformArch = `${process.platform}-${process.arch}`;
    const seeds = [
        `node_modules/@napi-rs/canvas-${platformArch}/skia.${platformArch}.node`,
        `node_modules/@swc/core-${platformArch}/swc.${platformArch}.node`,
        'node_modules/gl/build/Release/webgl.node',
        `node_modules/@rollup/rollup-${platformArch}/rollup.${platformArch}.node`,
    ];
    const sharpRelease = path.join(CLI, 'node_modules', 'sharp', 'build', 'Release');
    if (fs.existsSync(sharpRelease)) {
        for (const name of fs.readdirSync(sharpRelease)) {
            if (/^sharp-.*\.node$/.test(name)) seeds.push(path.join('node_modules', 'sharp', 'build', 'Release', name));
        }
    }
    return seeds;
}

function initNativeAndWasmSeeds() {
    for (const rel of hostNativeSeeds()) {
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
        path.resolve(CLI, '..', 'shdc-wasm', 'dist', 'shdc-wasm.wasm'),
        path.join(CLI, 'node_modules', 'draco3dgltf', 'draco_decoder_gltf.wasm'),
        path.join(CLI, 'node_modules', 'draco3dgltf', 'draco_encoder.wasm'),
        path.join(CLI, 'node_modules', 'gltfpack', 'bin', 'gltfpack.wasm'),
        path.join(CLI, 'node_modules', 'meshopt_encoder', 'meshopt_encoder.wasm.wasm'),
    ];
    allWasmSources.push(...WASM_SOURCES);
    for (const w of WASM_SOURCES) {
        if (fs.existsSync(w)) wasmByBasename[path.basename(w)] = 'wasm/' + path.basename(w);
    }
    return WASM_SOURCES;
}

const FS_STAT_WRAPPER_FAST_PATH_DEFAULT = false;

function buildRuntimeCjsText() {
    const vendorMap = {
        pinoTransport: 'standalone/vendor/pino-transport.cjs',
        tsWorker: 'standalone/vendor/thread-stream-worker.cjs',
        pinoWorker: 'standalone/vendor/pino-worker.cjs',
        modSystem: 'standalone/vendor/module-system.cjs',
        fsExtra: 'standalone/vendor/fs-extra.cjs',
        statsQuery: 'standalone/vendor/stats-query.cjs',
        cocosTerser: 'standalone/vendor/cocos-rollup-plugin-terser.cjs',
        buildPolyfills: 'standalone/vendor/build-polyfills-editor-bundle.cjs',
        jwProcessChild: 'standalone/vendor/jest-worker-process-child.cjs',
        jwThreadChild: 'standalone/vendor/jest-worker-thread-child.cjs',
        supportsColor: 'standalone/vendor/supports-color.cjs',
        typescript: 'standalone/vendor/typescript.cjs',
        ccbuild: 'standalone/vendor/ccbuild.cjs',
        ffprobeDir: 'tools/ffprobe',
    };
    return [
        "'use strict';",
        "const Module = require('node:module');",
        "const fs = require('node:fs');",
        "const path = require('node:path');",
        "const DIST_ROOT = path.resolve(__dirname, '..');",
        "const fromDist = (rel) => path.join(DIST_ROOT, rel);",
        `const FFPROBE_TARGET = ${JSON.stringify(FFPROBE_TARGET)};`,
        `const FFPROBE_BINARY = ${JSON.stringify(FFPROBE_BINARY)};`,
        "if (!globalThis.__COCOS_DIST_ROOT__) globalThis.__COCOS_DIST_ROOT__ = DIST_ROOT;",
        "if (!globalThis.__COCOS_PKG_ROOT__) globalThis.__COCOS_PKG_ROOT__ = path.dirname(DIST_ROOT);",
        `const NATIVE_BY_BASENAME = ${JSON.stringify(nativeByBasename)};`,
        `const NATIVE_PKG_NAMES = ${JSON.stringify(nativePkgNames)};`,
        `const WASM_BY_BASENAME = ${JSON.stringify(wasmByBasename)};`,
        `const VENDOR_MAP = ${JSON.stringify(vendorMap)};`,
        "const WMAP_SYM = Symbol.for('cocos.standalone.wasmStats');",
        "if (!globalThis[Symbol.for('cocos.standalone.runtimeInstalled')]) {",
        "  globalThis[Symbol.for('cocos.standalone.runtimeInstalled')] = true;",
        "  globalThis.__COCOS_STANDALONE_BUNDLE__ = true;",
        "  globalThis.__bundlerPathsOverrides = Object.assign(globalThis.__bundlerPathsOverrides || {}, {",
        "    'thread-stream-worker': fromDist(VENDOR_MAP.tsWorker),",
        "    'pino-worker': fromDist(VENDOR_MAP.pinoWorker)",
        "  });",
        "  globalThis[WMAP_SYM] = globalThis[WMAP_SYM] || { mappedHits: {}, unmappedWasm: {} };",
        "  const origResolve = Module._resolveFilename;",
        "  const reportedNativeMiss = new Set();",
        "  Module._resolveFilename = function(request, parent, ...rest) {",
        "    if (typeof request === 'string') {",
        "      const sep = String.fromCharCode(92);",
        "      if (request.split(sep).join('/').endsWith('/modules/stats-query/lib/index.js')) {",
        "        return fromDist(VENDOR_MAP.statsQuery);",
        "      }",
        "      const reqPosix = request.split(sep).join('/');",
        "      if (request === '@cocos/rollup-plugin-terser' || reqPosix.endsWith('/rollup-plugin-terser/dist/cjs/index.js')) {",
        "        return fromDist(VENDOR_MAP.cocosTerser);",
        "      }",
        "      if (request === 'webgl.node' || request.endsWith('/webgl.node') || request.endsWith(sep + 'webgl.node')) {",
        "        const envGl = process.env.COCOS_CLI_GL_NODE;",
        "        if (envGl && fs.existsSync(envGl)) return envGl;",
        "      }",
        "      if (request.endsWith('.node') || Object.prototype.hasOwnProperty.call(NATIVE_PKG_NAMES, request)) {",
        "        let origResolved = null;",
        "        try { origResolved = origResolve.call(this, request, parent, ...rest); } catch (resolveErr) { origResolved = null; }",
        "        if (typeof origResolved === 'string' && origResolved.endsWith('.node') && fs.existsSync(origResolved)) return origResolved;",
        "        const mappedRel = request.endsWith('.node') ? NATIVE_BY_BASENAME[path.basename(request)] : NATIVE_PKG_NAMES[request];",
        "        const mappedAbs = mappedRel ? fromDist(mappedRel) : null;",
        "        if (mappedAbs && fs.existsSync(mappedAbs)) return mappedAbs;",
        "        if (!reportedNativeMiss.has(request)) {",
        "          reportedNativeMiss.add(request);",
        "          console.warn('[standalone-bundle] native binary missing from both host resolution and dist/native; delegating to default resolver (will throw if unresolved):', request);",
        "        }",
        "      } else if (request === 'pino-transport-rotating-file') {",
        "        return fromDist(VENDOR_MAP.pinoTransport);",
        "      } else if (request === 'thread-stream/lib/worker.js') {",
        "        return fromDist(VENDOR_MAP.tsWorker);",
        "      } else if (request === '@cocos/module-system') {",
        "        return fromDist(VENDOR_MAP.modSystem);",
        "      } else if (request === 'typescript') {",
        "        return fromDist(VENDOR_MAP.typescript);",
        "      } else if (request === '@cocos/ccbuild') {",
        "        return fromDist(VENDOR_MAP.ccbuild);",
        "      } else if (request === 'fs-extra') {",
        "        return fromDist(VENDOR_MAP.fsExtra);",
        "      } else if (request === 'supports-color') {",
        "        return fromDist(VENDOR_MAP.supportsColor);",
        "      } else if (request === '@cocos/build-polyfills/prebuilt/editor/bundle' || request === '@cocos/build-polyfills/prebuilt/editor/bundle.js') {",
        "        return fromDist(VENDOR_MAP.buildPolyfills);",
        "      } else if (request === './processChild' || request.endsWith('/jest-worker/build/workers/processChild')) {",
        "        return fromDist(VENDOR_MAP.jwProcessChild);",
        "      } else if (request === './threadChild' || request.endsWith('/jest-worker/build/workers/threadChild')) {",
        "        return fromDist(VENDOR_MAP.jwThreadChild);",
        "      } else if (request.split(sep).join('/').endsWith('/@ffprobe-installer/' + FFPROBE_TARGET + '/package.json')) {",
        "        return fromDist(VENDOR_MAP.ffprobeDir + '/package.json');",
        "      } else if (request.startsWith('@ffprobe-installer/' + FFPROBE_TARGET)) {",
        "        const ffPrefix = '@ffprobe-installer/' + FFPROBE_TARGET;",
        "        const sub = request === ffPrefix ? '' : request.slice(ffPrefix.length + 1);",
        "        if (!sub) return fromDist(VENDOR_MAP.ffprobeDir + '/' + FFPROBE_BINARY);",
        "        return fromDist(VENDOR_MAP.ffprobeDir + '/' + sub);",
        "      }",
        "    }",
        "    const r = origResolve.call(this, request, parent, ...rest);",
        "    if (typeof r === 'string') {",
        "      const n = r.split(String.fromCharCode(92)).join('/');",
        "      const nl = n.toLowerCase();",
        "      if (n.endsWith('/thread-stream/lib/worker.js')) return fromDist(VENDOR_MAP.tsWorker);",
        "      if (nl.includes('/@cocos/module-system/')) return fromDist(VENDOR_MAP.modSystem);",
        "      if (nl.endsWith('/@cocos/ccbuild/modules/stats-query/lib/index.js')) return fromDist(VENDOR_MAP.statsQuery);",
        "      if (nl.endsWith('/@cocos/build-polyfills/prebuilt/editor/bundle.js')) return fromDist(VENDOR_MAP.buildPolyfills);",
        "      if (nl.includes('/node_modules/') && nl.includes('/fs-extra/')) return fromDist(VENDOR_MAP.fsExtra);",
        "      const ffResolvedPrefix = '/node_modules/@ffprobe-installer/' + FFPROBE_TARGET + '/';",
        "      const fIdx = nl.indexOf(ffResolvedPrefix);",
        "      if (fIdx >= 0) return fromDist(VENDOR_MAP.ffprobeDir + '/' + n.slice(fIdx + ffResolvedPrefix.length));",
        "    }",
        "    return r;",
        "  };",
        "  const wt = require('node:worker_threads');",
        "  const OrigWorker = wt.Worker;",
        "  class BundleWorker extends OrigWorker {",
        "    constructor(filename, options) {",
        "      if (typeof filename === 'string' && filename.split(String.fromCharCode(92)).join('/').endsWith('/thread-stream/lib/worker.js')) filename = fromDist(VENDOR_MAP.tsWorker);",
        "      super(filename, options);",
        "    }",
        "  }",
        "  wt.Worker = BundleWorker;",
        "  const ws = globalThis[WMAP_SYM];",
        "  function mapWasm(p) {",
        "    if (typeof p !== 'string' || !p.endsWith('.wasm')) return p;",
        "    const rel = WASM_BY_BASENAME[path.basename(p)];",
        "    return rel ? fromDist(rel) : p;",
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
        "  function mapFfprobePath(p) {",
        "    if (typeof p !== 'string') return p;",
        "    const n = p.split(String.fromCharCode(92)).join('/').toLowerCase();",
        "    if (n.endsWith(('/@ffprobe-installer/' + FFPROBE_TARGET + '/' + FFPROBE_BINARY).toLowerCase())) {",
        "      const mapped = fromDist(VENDOR_MAP.ffprobeDir + '/' + FFPROBE_BINARY);",
        "      if (fs.existsSync(mapped)) return mapped;",
        "    }",
        "    return p;",
        "  }",
        "  const origStat = fs.statSync;",
        "  const origExists = fs.existsSync;",
        "  const statWrapperFastPath = (function() { const raw = process.env.COCOS_PERF_FS_STAT_WRAPPER_FAST_PATH; return (raw === undefined || raw === '') ? " + FS_STAT_WRAPPER_FAST_PATH_DEFAULT + " : !['0','false','off','no'].includes(raw.trim().toLowerCase()); })();",
        "  if (statWrapperFastPath) {",
        "    fs.statSync = function(p, opt) {",
        "      if (typeof p !== 'string' || p.length < 20 || (p.indexOf('ffprobe') < 0 && !/ffprobe/i.test(p))) {",
        "        return arguments.length > 1 ? origStat.call(this, p, opt) : origStat.call(this, p);",
        "      }",
        "      const m = mapFfprobePath(p);",
        "      return arguments.length > 1 ? origStat.call(this, m, opt) : origStat.call(this, m);",
        "    };",
        "    fs.existsSync = function(p) {",
        "      if (origExists.call(fs, p)) return true;",
        "      if (typeof p === 'string') {",
        "        if (p.length >= 20 && (p.indexOf('ffprobe') >= 0 || /ffprobe/i.test(p))) {",
        "          const fm = mapFfprobePath(p);",
        "          if (fm !== p && origExists.call(fs, fm)) return true;",
        "        }",
        "        if (p.endsWith('.wasm')) { const m = mapWasm(p); if (m !== p && origExists.call(fs, m)) return true; }",
        "        else if (p.endsWith('.node')) { const rel = NATIVE_BY_BASENAME[path.basename(p)]; const m = rel ? fromDist(rel) : null; if (m && origExists.call(fs, m)) return true; }",
        "      }",
        "      return false;",
        "    };",
        "    console.log('[fs-stat-wrapper-fastpath] active');",
        "  } else {",
        "    fs.statSync = function(p, ...rest) {",
        "      const m = mapFfprobePath(p);",
        "      return origStat.call(this, m, ...rest);",
        "    };",
        "    fs.existsSync = function(p) {",
        "      if (origExists.call(fs, p)) return true;",
        "      if (typeof p === 'string') {",
        "        const fm = mapFfprobePath(p);",
        "        if (fm !== p && origExists.call(fs, fm)) return true;",
        "        if (p.endsWith('.wasm')) { const m = mapWasm(p); if (m !== p && origExists.call(fs, m)) return true; }",
        "        else if (p.endsWith('.node')) { const rel = NATIVE_BY_BASENAME[path.basename(p)]; const m = rel ? fromDist(rel) : null; if (m && origExists.call(fs, m)) return true; }",
        "      }",
        "      return false;",
        "    };",
        "  }",
        "  const cp = require('node:child_process');",
        "  for (const fnName of ['spawn', 'spawnSync', 'execFile', 'execFileSync']) {",
        "    if (typeof cp[fnName] !== 'function') continue;",
        "    const origFn = cp[fnName];",
        "    cp[fnName] = function(cmd, ...rest) { return origFn.call(this, mapFfprobePath(cmd), ...rest); };",
        "  }",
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
    let jwPrepend = '';
    if (id.includes('rollup-plugin-terser') && code.includes('require.resolve("./transform.js")')) {
        code = code.split('require.resolve("./transform.js")').join(`require('node:path').join(globalThis.__COCOS_DIST_ROOT__, 'standalone', 'vendor', 'terser-transform-module.cjs')`);
    }
    if (id.includes('jest-worker') && (code.includes("require.resolve('./processChild')") || code.includes("require.resolve('./threadChild')"))) {
        jwPrepend = "const __jwChildScript = (n) => require('node:path').join(globalThis.__COCOS_DIST_ROOT__, 'standalone', 'vendor', 'jest-worker-' + (n === 'processChild' ? 'process-child' : 'thread-child') + '.cjs');\n";
        code = code.split("require.resolve('./processChild')").join('__jwChildScript("processChild")');
        code = code.split("require.resolve('./threadChild')").join('__jwChildScript("threadChild")');
    }
    code = jwPrepend + code;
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
    const relDirFromCli = path.relative(CLI, path.resolve(origDir)).replace(/\\/g, '/');
    const relFileFromCli = path.relative(CLI, path.resolve(origFile)).replace(/\\/g, '/');
    const logicalDirExpr = relDirFromCli
        ? `(globalThis.__COCOS_PKG_ROOT__ + "/" + ${JSON.stringify(relDirFromCli)})`
        : 'globalThis.__COCOS_PKG_ROOT__';
    const logicalFileExpr = `(globalThis.__COCOS_PKG_ROOT__ + "/" + ${JSON.stringify(relFileFromCli)})`;
    const allowDyn = rewriteDynamicRequire && (
        (normId.startsWith(DIST_DIR.replace(/\\/g, '/')) && !normId.startsWith(OUT_TMP.replace(/\\/g, '/')))
        || normId.includes('/packages/cc-module/')
        || normId.includes('/node_modules/sharp/')
        || normId.includes('/node_modules/@swc/')
        || normId.includes('/node_modules/@napi-rs/')
        || normId.includes('/creator-programming-mod-lo-swc/')
    );
    let needDynReq = false;
    let needDynImport = false;
    walkAst(ast, (n, parent, keyName) => {
        if (n.type === 'Identifier' && (n.name === '__dirname' || n.name === '__filename')) {
            if (parent) {
                if (parent.type === 'MemberExpression' && keyName === 'property' && !parent.computed) return;
                if (parent.type === 'Property' && keyName === 'key' && !parent.computed) return;
                if (parent.type === 'VariableDeclarator' && keyName === 'id') return;
                if ((parent.type === 'FunctionExpression' || parent.type === 'FunctionDeclaration' || parent.type === 'ArrowFunctionExpression') && keyName === 'params') return;
                if (parent.type === 'AssignmentExpression' && keyName === 'left') return;
            }
            edits.push({ start: n.start, end: n.end, text: n.name === '__dirname' ? logicalDirExpr : logicalFileExpr });
        } else if (allowDyn && n.type === 'CallExpression' && n.callee.type === 'Identifier' && n.callee.name === 'require') {
            const a0 = n.arguments[0];
            if (a0 && a0.type === 'Literal' && typeof a0.value === 'string') return;
            needDynReq = true;
            edits.push({ start: n.callee.start, end: n.callee.end, text: '__saDynRequire' });
        } else if (allowDyn && n.type === 'CallExpression' && n.callee.type === 'Import') {
            const a0 = n.arguments[0];
            if (a0 && a0.type === 'Literal' && typeof a0.value === 'string') return;
            needDynImport = true;
            needDynReq = true;
            const argsText = n.arguments.map(arg => code.slice(arg.start, arg.end)).join(', ');
            edits.push({ start: n.start, end: n.end, text: `__saDynImport(${argsText})` });
        }
    });
    if (!edits.length) return code;
    edits.sort((a, b) => b.start - a.start);
    let out = code;
    for (const e of edits) out = out.slice(0, e.start) + e.text + out.slice(e.end);
    if (needDynReq) {
        out = `const __saDynRequire = (spec) => require(${JSON.stringify(DYN_RUNTIME_FILE)}).dynRequireFromBundle(${logicalFileExpr}, spec);\n` + out;
    }
    if (needDynImport) {
        out = `const __saDynImport = (spec) => Promise.resolve(__saDynRequire(spec));\n` + out;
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

function getModuleRuntimeExports(srcTsAbs, visited = new Set()) {
    const ts = reqFromCli('typescript');
    const normAbs = path.resolve(srcTsAbs);
    if (visited.has(normAbs)) return { names: [], hasDefault: false };
    visited.add(normAbs);
    const text = fs.readFileSync(srcTsAbs, 'utf8');
    const isTsSource = /\.(?:ts|tsx|mts|cts)$/i.test(srcTsAbs);
    const sf = ts.createSourceFile(srcTsAbs, text, ts.ScriptTarget.Latest, true, isTsSource ? ts.ScriptKind.TS : ts.ScriptKind.JS);
    const names = new Set();
    let hasDefault = false;
    for (const st of sf.statements) {
        if (ts.isExportDeclaration(st)) {
            if (st.isTypeOnly) continue;
            if (st.exportClause) {
                if (ts.isNamedExports(st.exportClause)) {
                    for (const el of st.exportClause.elements) {
                        if (el.isTypeOnly) continue;
                        const exportName = el.name.getText(sf).replace(/^['"]|['"]$/g, '');
                        if (exportName === 'default') hasDefault = true;
                        else names.add(exportName);
                    }
                } else if (ts.isNamespaceExport(st.exportClause)) {
                    const exportName = st.exportClause.name.getText(sf);
                    if (exportName && exportName !== 'default') names.add(exportName);
                }
            } else if (st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier)) {
                const spec = st.moduleSpecifier.text;
                if (spec.startsWith('.')) {
                    const base = path.resolve(path.dirname(srcTsAbs), spec);
                    const cands = [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts'), path.join(base, 'index.tsx'), `${base}.js`, path.join(base, 'index.js')];
                    const target = cands.find(c => fs.existsSync(c) && fs.statSync(c).isFile());
                    if (target) {
                        const sub = getModuleRuntimeExports(target, visited);
                        for (const n of sub.names) if (n !== 'default') names.add(n);
                    } else {
                        console.warn('[build-bundle-compile] export * target not resolved for:', spec, 'from', srcTsAbs);
                    }
                }
            }
            continue;
        }
        if (ts.isExportAssignment(st)) {
            if (st.isExportEquals) hasDefault = true;
            else hasDefault = true;
            continue;
        }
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
                else if (ts.isObjectBindingPattern(d.name)) {
                    for (const el of d.name.elements) if (ts.isIdentifier(el.name)) names.add(el.name.getText(sf));
                }
            }
        }
    }
    // CJS staging (.js from tsc): collect exports.<name> assignments and Object.defineProperty(exports, "<name>", ...)
    const visitCjsNode = (node) => {
        if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
            const left = node.left;
            if (ts.isPropertyAccessExpression(left) && ts.isIdentifier(left.expression) && left.expression.text === 'exports') {
                const nm = left.name.text;
                if (nm === 'default') hasDefault = true;
                else if (nm !== '__esModule') names.add(nm);
            }
        } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
            && node.expression.expression.getText(sf) === 'Object' && node.expression.name.text === 'defineProperty') {
            const a0 = node.arguments[0], a1 = node.arguments[1];
            if (a0 && a1 && a0.getText(sf) === 'exports' && ts.isStringLiteralLike(a1)) {
                const nm = a1.text;
                if (nm === 'default') hasDefault = true;
                else if (nm !== '__esModule') names.add(nm);
            }
        }
        ts.forEachChild(node, visitCjsNode);
    };
    visitCjsNode(sf);
    return { names: [...names], hasDefault };
}

const LIB_ENTRY_NS = 'bb-lib-entry';

function makeBundlePlugin({ mainGroup, vendorShimTargets, roleEntryAbsSet = new Set(), cliVirtualEntry = false, libVirtualMap = null, sharedDynShim = false }) {
    return {
        name: mainGroup ? 'bb-main-group' : 'bb-sub-group',
        setup(build) {
            if (sharedDynShim) {
                const packImplBase = normLowerSlashes(path.join(DIST_DIR, 'core', 'base', 'standalone-pack-modules-impl'));
                const dynImplBase = normLowerSlashes(path.join(DIST_DIR, 'core', 'base', 'standalone-dyn-modules-impl'));
                build.onResolve({ filter: /.*/ }, (args) => {
                    if (!args.importer || !path.isAbsolute(args.importer)) return null;
                    if (!args.path || args.path.startsWith('bb-')) return null;
                    const baseNoExt = normLowerSlashes(path.resolve(path.dirname(args.importer), args.path)).replace(/\.js$/, '');
                    if (baseNoExt === packImplBase) return { path: 'pack-thunks.cjs', namespace: SHARED_PACK_SHIM_NS };
                    if (baseNoExt === dynImplBase) return { path: 'dyn-thunks.cjs', namespace: SHARED_DYN_SHIM_NS };
                    return null;
                });
                build.onLoad({ filter: /.*/, namespace: SHARED_PACK_SHIM_NS }, () => ({
                    contents: makeLazySharedRegistryShim('STANDALONE_PACK_THUNKS'),
                    loader: 'js',
                    resolveDir: DIST_DIR,
                }));
                build.onLoad({ filter: /.*/, namespace: SHARED_DYN_SHIM_NS }, () => ({
                    contents: makeLazySharedRegistryShim('STANDALONE_DYN_THUNKS'),
                    loader: 'js',
                    resolveDir: DIST_DIR,
                }));
            }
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
                    lines.push(spec.unwrapDefault
                        ? `export default (__api && __api.default !== undefined ? __api.default : __api);`
                        : `export default __api;`);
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
            build.onResolve({ filter: /^bb-native-path:/ }, (args) => ({ path: args.path.slice('bb-native-path:'.length), namespace: 'bb-native-path' }));
            build.onLoad({ filter: /.*/, namespace: 'bb-native-path' }, (args) => {
                const rel = args.path.startsWith('bb-native-path:') ? args.path.slice('bb-native-path:'.length) : args.path;
                return {
                    contents: `module.exports = require(require('node:path').join(globalThis.__COCOS_DIST_ROOT__, ${JSON.stringify(rel)}));`,
                    loader: 'js',
                    resolveDir: DIST_DIR,
                };
            });
            build.onResolve({ filter: /^bindings$/ }, () => ({ path: 'bindings-webgl-shim', namespace: SHIM_NS }));
            build.onLoad({ filter: /.*/, namespace: SHIM_NS }, () => ({
                contents: [
                    "module.exports = function(opts) {",
                    "  const n = typeof opts === 'string' ? opts : (opts && (opts.bindings || opts.module));",
                    "  if (n !== 'webgl') throw new Error('bundle-compile unexpected bindings target: ' + n);",
                    "  const fs = require('node:fs');",
                    "  const p = require('node:path');",
                    "  const ep = process.env.COCOS_CLI_GL_NODE;",
                    "  if (ep && fs.existsSync(ep)) return require(ep);",
                    "  if (process.versions.electron) {",
                    "    try {",
                    "      const hostSpecifier = 'gl/build/Release/webgl.node';",
                    "      return require(hostSpecifier);",
                    "    } catch (hostError) {",
                    "      console.warn('[cocos-cli] gl: host package unavailable, using bundled native binding:', hostError && hostError.message || hostError);",
                    "    }",
                    "  }",
                    "  return require(p.join(globalThis.__COCOS_DIST_ROOT__, " + JSON.stringify(nativeByBasename['webgl.node']) + "));",
                    "};",
                    "",
                ].join('\n'),
                loader: 'js',
                resolveDir: CLI,
            }));

            build.onResolve({ filter: /^bb-external:/ }, (args) => ({ path: args.path.slice('bb-external:'.length), external: true }));
            if (vendorShimTargets) {
                build.onResolve({ filter: /^(typescript|@cocos\/ccbuild)$/ }, (args) => {
                    if (args.kind === 'require-resolve') {
                        return { path: args.path, external: true };
                    }
                    return { path: args.path, namespace: VENDOR_SHIM_NS };
                });
                build.onLoad({ filter: /.*/, namespace: VENDOR_SHIM_NS }, (args) => ({
                    contents: `module.exports = require(${JSON.stringify('bb-external:' + args.path)});\n`,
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
                    const { lines, count } = buildPackThunkLines();
                    lines.unshift('const __reg = {};');
                    lines.push('module.exports = { STANDALONE_PACK_THUNKS: __reg };');
                    console.log(`[build-bundle-compile] ${mainGroup} pack thunks count: ${count}`);
                    return { contents: lines.join('\n'), loader: 'js', resolveDir: DIST_DIR };
                });
                build.onLoad({ filter: /.*/, namespace: DYN_REG_NS }, () => {
                    const { lines, count } = buildDynThunkLines(roleEntryAbsSet);
                    lines.unshift('const __reg = {};');
                    lines.push('module.exports = { STANDALONE_DYN_THUNKS: __reg };');
                    console.log(`[build-bundle-compile] ${mainGroup} dyn thunks count: ${count}`);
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
                if (source === 'archiver' || source === '@swc/wasm' || source === 'fsevents' || source === 'supports-color') return { path: source, external: true };
                let resolved;
                try { resolved = nr.resolve(source); } catch (e) {
                    // CJS require.resolve 对纯 ESM 包（exports 无 require 条件）会失败：交回 esbuild 默认 ESM 解析器打包，绝不静默标 external 甩给运行时。
                    return null;
                }
                if (typeof resolved !== 'string') return { path: source, external: true };
                let realResolved;
                try { realResolved = fs.realpathSync(resolved); } catch (e) { realResolved = resolved; }
                if (realResolved.endsWith('.node')) {
                    const dst = registerNative(realResolved);
                    return { path: toDistRel(dst), namespace: 'bb-native-path' };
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

const ALLOWED_EXTERNAL_PACKAGES = new Set([
    'cc', 'vscode', 'archiver', '@swc/wasm',
    'fsevents', 'supports-color', 'bufferutil', 'utf-8-validate',
    // Mapped by dist/standalone/runtime.cjs pre-resolve hooks to self-contained vendor bundles shipped inside the package:
    'typescript', '@cocos/ccbuild', '@cocos/build-polyfills/prebuilt/editor/bundle', '@cocos/build-polyfills/prebuilt/editor/bundle.js',
    // Runtime require.resolve path lookups: packages physically shipped in the release node_modules whitelist (asserted by build-release-bundle.cjs):
    '@cocos/module-system',
    '@cocos/ascii-regex-wasm', '@cocos/image-byte-ops-wasm', '@cocos/png-filter-wasm',
    'accessor-row-pack-wasm', '@cocos/gltf-vertex-pack-wasm', '@cocos/fbx-gltf-conv-wasm', '@cocos/shdc-wasm',
    // Legacy opt-in userData.legacyFbxImporter branch only (require.resolve inside convert()); default models use FBX-glTF-conv / WASM converter:
    '@cocos/fbx2gltf',
    // Optional/platform-conditional or try/catch-guarded branches (same behavior as unbundled dev runs on this machine):
    './package.json', 'babel-plugin-add-module-exports', '@babel/plugin-proposal-export-default-from',
]);
const externalAuditFailures = [];
const externalAuditAllowedUsed = [];

function auditMetafileExternals(label, metafile) {
    const bad = new Set();
    const allowedNonBuiltin = new Set();
    for (const [outFile, info] of Object.entries(metafile.outputs || {})) {
        for (const imp of info.imports || []) {
            if (!imp.external) continue;
            const p = imp.path;
            if (isBuiltin(p)) continue;
            const bare = p.startsWith('node:') ? p.slice(5) : p;
            if (p === 'cc' || p.startsWith('cc/')) { allowedNonBuiltin.add(p); continue; }
            if (ALLOWED_EXTERNAL_PACKAGES.has(p)) { allowedNonBuiltin.add(p); continue; }
            // Native .node requires are intercepted by runtime.cjs Module._resolveFilename and mapped to dist/native (or COCOS_CLI_GL_NODE);
            // other-platform optional package variants / WASI fallbacks only run on their matching OS/arch.
            if (p.endsWith('.node')) { allowedNonBuiltin.add(p); continue; }
            if (p.startsWith('@napi-rs/canvas-') || p.startsWith('@swc/core-')) { allowedNonBuiltin.add(p); continue; }
            if (p === './skia.wasi.cjs' || p === './swc.wasi.cjs') { allowedNonBuiltin.add(p); continue; }
            bad.add(`${p}  <-  ${outFile}  (${imp.kind || 'import'})`);
        }
    }
    if (bad.size) {
        externalAuditFailures.push(`${label}:\n  ` + [...bad].join('\n  '));
    }
    externalAuditAllowedUsed.push(`${label}: ${[...allowedNonBuiltin].join(', ') || '(none)'}`);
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

/**
 * 打包期用原版 @cocos/build-polyfills 预生成标准配置 polyfills 成品文本（buildPolyfillsCommand 仅含 coreJs/asyncFunctions/targets 三个变量），
 * 供纯 bundle release 包内命中时直接写出，避免在发行包中携带 webpack4 + core-js-builder + core-js 磁盘源码树。
 */
async function prebuildPolyfillsBundles() {
    const { computePolyfillPrebuiltKey } = require(path.join(DIST_DIR, 'core', 'base', 'polyfill-prebuilt.js'));
    const bpMod = reqFromCli('@cocos/build-polyfills');
    const buildPolyfills = (bpMod && bpMod.default) ? bpMod.default : bpMod;
    if (typeof buildPolyfills !== 'function') throw new Error('Unable to load source @cocos/build-polyfills for prebuild');
    const outDir = path.join(OUT_TMP, 'standalone', 'vendor', 'polyfills');
    fs.mkdirSync(outDir, { recursive: true });
    const tmpDir = path.join(CLI, 'node_modules', '.cache', `polyfill-pre-tmp-${process.pid}`);
    fse.emptyDirSync(tmpDir);
    const entries = {};
    try {
        const targetsList = [undefined, '> 0.5%'];
        for (const targets of targetsList) {
            for (const coreJsFlag of [false, true]) {
                for (const asyncFunctions of [false, true]) {
                    const coreJs = coreJsFlag
                        ? { modules: ['es'], blacklist: [], targets }
                        : { modules: ['es.global-this'], blacklist: [], targets };
                    const outFile = path.join(tmpDir, `pf-${Math.random().toString(36).slice(2)}.js`);
                    const opts = { debug: false, sourceMap: false, file: outFile, coreJs };
                    if (asyncFunctions) opts.asyncFunctions = true;
                    const ok = await buildPolyfills(opts);
                    const key = computePolyfillPrebuiltKey(coreJs, asyncFunctions, false);
                    if (ok && fs.existsSync(outFile)) {
                        const content = fs.readFileSync(outFile, 'utf8');
                        const sha256 = crypto.createHash('sha256').update(content, 'utf8').digest('hex');
                        const fileName = `${key}.js`;
                        fs.writeFileSync(path.join(outDir, fileName), content, 'utf8');
                        entries[key] = { file: fileName, sha256 };
                    } else {
                        console.warn(`[build-bundle-compile] WARN: polyfill prebuild produced no bundle for coreJs=${coreJsFlag} asyncFunctions=${asyncFunctions} targets=${targets}`);
                    }
                }
            }
        }
    } finally {
        fse.removeSync(tmpDir);
    }
    fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify({ version: 1, entries }, null, 2), 'utf8');
    const count = Object.keys(entries).length;
    console.log(`[build-bundle-compile] prebuilt polyfill bundles ready: ${count} entries in dist/standalone/vendor/polyfills`);
    if (count === 0) throw new Error('Polyfill prebuild produced 0 usable bundles; refusing to ship broken buildPolyfills');
}

function collectRuntimePayload(outPayloadDir) {
    // 1) scene-runtime is already browser Rollup bundles: keep whole directory verbatim
    fse.copySync(path.join(DIST_DIR, 'scene-runtime'), path.join(outPayloadDir, 'scene-runtime'), { filter: (src) => !src.endsWith('.map') });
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
    const copiedLibs = new Set();
    for (const [src, finalDst] of nativeCopies) {
        if (!fs.existsSync(src)) continue;
        const rel = path.relative(DIST_DIR, finalDst);
        const dst = path.join(outDir, rel);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(src, dst);
        const srcDir = path.dirname(src);
        for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
            if (ent.isFile() && /\.(?:dll|dylib)$/i.test(ent.name)) {
                const libDst = path.join(path.dirname(dst), ent.name);
                fs.copyFileSync(path.join(srcDir, ent.name), libDst);
                copiedLibs.add(libDst);
            }
        }
    }
    if (process.platform === 'darwin') {
        const sharpVendorRoot = path.join(CLI, 'node_modules', 'sharp', 'vendor');
        if (fs.existsSync(sharpVendorRoot)) {
            for (const version of fs.readdirSync(sharpVendorRoot)) {
                const versionDir = path.join(sharpVendorRoot, version);
                if (!fs.statSync(versionDir).isDirectory()) continue;
                for (const plat of fs.readdirSync(versionDir)) {
                    if (!plat.startsWith('darwin-')) continue;
                    const libDir = path.join(versionDir, plat, 'lib');
                    if (!fs.existsSync(libDir)) continue;
                    const libDst = path.join(outDir, 'native', 'sharp', 'vendor', version, plat, 'lib');
                    fse.copySync(libDir, libDst);
                }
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
    await prebuildPolyfillsBundles();
    mark('prebuilt polyfills bundles ready');

    // Step B: esbuild vendor packages
    for (const v of VENDOR_SPECS) {
        const vMeta = await esbuild.build({
            metafile: true,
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
            external: ['archiver', '@swc/wasm', 'fsevents', 'bufferutil', 'utf-8-validate'],
            loader: { '.json': 'json' },
            ...(v.banner ? { banner: { js: v.banner } } : {}),
            plugins: [makeBundlePlugin({ mainGroup: false, vendorShimTargets: null })],
            logLevel: 'warning',
        });
        auditMetafileExternals('vendor:' + v.out, vMeta.metafile);
    }
    fs.copyFileSync(
        path.join(CLI, 'node_modules', '@cocos', 'build-polyfills', 'prebuilt', 'editor', 'bundle.js'),
        path.join(VENDOR_DIR, 'build-polyfills-editor-bundle.cjs'),
    );
    fs.writeFileSync(path.join(VENDOR_DIR, 'supports-color.cjs'),
        "'use strict';\nmodule.exports = { stdout: false, stderr: false };\n", 'utf8');
    const ffSrcDir = path.join(CLI, 'node_modules', '@ffprobe-installer', FFPROBE_TARGET);
    if (!fs.existsSync(ffSrcDir)) throw new Error('Missing ffprobe package for ' + FFPROBE_TARGET + ': ' + ffSrcDir);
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
        'typescript': 'standalone/vendor/typescript.cjs',
        '@cocos/ccbuild': 'standalone/vendor/ccbuild.cjs',
    };
    const ESM_CHUNKS_DIR = path.join(OUT_TMP, 'esm-chunks');
    fs.mkdirSync(OUT_SA, { recursive: true });
    fs.mkdirSync(OUT_LIB, { recursive: true });
    fs.mkdirSync(ESM_CHUNKS_DIR, { recursive: true });
    for (const dir of [OUT_SA, OUT_LIB, ESM_CHUNKS_DIR]) {
        fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module' }, null, 2), 'utf8');
    }

    // Portable ESM banner: locate dist root by runtime.cjs relative to executing chunk/entry, never hardcode build path
    const runtimeImportBanner = [
        "import { createRequire as __saCreateRequire } from 'node:module';",
        'const require = __saCreateRequire(import.meta.url);',
        'if (!globalThis.__COCOS_DIST_ROOT__) {',
        "  const __fs = require('node:fs'), __path = require('node:path'), { fileURLToPath: __fileURLToPath } = require('node:url');",
        '  let __d = __path.dirname(__fileURLToPath(import.meta.url));',
        '  for (let __i = 0; __i < 8; __i++) {',
        "    if (__fs.existsSync(__path.join(__d, 'standalone', 'runtime.cjs'))) break;",
        '    __d = __path.dirname(__d);',
        '  }',
        '  globalThis.__COCOS_DIST_ROOT__ = __d;',
        '  globalThis.__COCOS_PKG_ROOT__ = __path.dirname(__d);',
        "  require(__path.join(__d, 'standalone', 'runtime.cjs'));",
        '}',
        '',
    ].join('\n');

    const gaEntries = [
        { in: 'bb-virtual-cli-entry', out: 'standalone/cli' },
        { in: path.join(DIST_DIR, 'core/assets/distributed/worker-entry.js'), out: 'standalone/distributed-worker' },
        { in: path.join(DIST_DIR, 'core/scene/scene-process/main.js'), out: 'standalone/scene-process' },
    ];
    const gaAbsList = [
        path.join(DIST_DIR, 'cli-main.js'),
        path.join(DIST_DIR, 'core/assets/distributed/worker-entry.js'),
        path.join(DIST_DIR, 'core/scene/scene-process/main.js'),
    ];
    const gbAbsInputs = Object.values(GROUP_B_HELPERS).map(rel => path.join(CLI, rel));
    const roleEntryAbsSet = new Set([...gaAbsList, ...gbAbsInputs].map(p => normLowerSlashes(p)));

    const libInput = [{ in: 'bb-virtual-lib:index', out: 'lib/index' }];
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
        libInput.push({ in: `bb-virtual-lib:${m}`, out: `lib/${m}/${m}` });
    }
    {
        const phSrcTs = path.join(CLI, 'src', 'core', 'scene', 'runtime', 'plugin-host.ts');
        const phAbsJs = path.join(DIST_DIR, 'core', 'scene', 'runtime', 'plugin-host.js');
        const phEx = getModuleRuntimeExports(phSrcTs);
        if (!phEx.names.includes('createSceneEditorHostCapabilities')) {
            throw new Error(`plugin-host exports missing createSceneEditorHostCapabilities: ${JSON.stringify(phEx.names)}`);
        }
        libVirtualMap['plugin-host'] = { absJs: phAbsJs, names: phEx.names };
        libInput.push({ in: 'bb-virtual-lib:plugin-host', out: 'lib/plugin-host-entry' });
    }
    {
        const rpcSrcTs = path.join(CLI, 'src', 'core', 'scene', 'main-process', 'rpc.ts');
        const rpcAbsJs = path.join(DIST_DIR, 'core', 'scene', 'main-process', 'rpc.js');
        const rpcEx = getModuleRuntimeExports(rpcSrcTs);
        if (!rpcEx.names.includes('Rpc')) {
            throw new Error(`scene rpc exports missing Rpc: ${JSON.stringify(rpcEx.names)}`);
        }
        libVirtualMap['scene-rpc'] = { absJs: rpcAbsJs, names: rpcEx.names };
        libInput.push({ in: 'bb-virtual-lib:scene-rpc', out: 'lib/scene-rpc' });
    }
    const platformWrapperJobs = [];
    {
        const platsRoot = path.join(DIST_DIR, 'core', 'builder', 'platforms');
        let platIdx = 0;
        for (const plat of fs.readdirSync(platsRoot)) {
            const pRoot = path.join(platsRoot, plat);
            const manifestPath = path.join(pRoot, 'package.json');
            if (!fs.existsSync(manifestPath) || !fs.statSync(pRoot).isDirectory()) continue;
            const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
            const contributes = manifest.contributes || {};
            const relSet = new Set();
            const addRel = (r) => {
                if (typeof r !== 'string' || !r.startsWith('./')) return;
                let norm = r.slice(2);
                if (!norm.endsWith('.js')) norm += '.js';
                if (norm.startsWith('dist/') || norm.startsWith('static/')) return;
                if (fs.existsSync(path.join(pRoot, norm))) relSet.add(norm);
            };
            for (const item of [...(contributes.pinkBuildPlatforms || []), ...(contributes.pinkBuildPlugins || [])]) {
                if (!item || typeof item !== 'object') continue;
                for (const k of ['config', 'hooks', 'assetHandlers', 'view']) addRel(item[k]);
            }
            const builderC = contributes.builder;
            if (builderC && typeof builderC === 'object' && !Array.isArray(builderC)) {
                addRel(builderC.config);
                addRel(builderC.hooks);
            }
            for (const fixed of ['src/pink-config.js', 'src/config.js', 'src/hooks.js']) {
                if (fs.existsSync(path.join(pRoot, fixed))) relSet.add(fixed);
            }
            for (const rel of [...relSet].sort()) {
                const absJs = path.join(pRoot, rel);
                const key = 'plat' + (platIdx++);
                let srcTs = path.join(CLI, 'src', 'core', 'builder', 'platforms', plat, rel.replace(/\.js$/, '.ts'));
                if (!fs.existsSync(srcTs)) srcTs = absJs;
                const ex = getModuleRuntimeExports(srcTs);
                const outName = `plat/${key}`;
                libVirtualMap[key] = { absJs, names: ex.names, unwrapDefault: true };
                libInput.push({ in: `bb-virtual-lib:${key}`, out: 'lib/' + outName });
                platformWrapperJobs.push({ plat, rel, outName });
            }
            const i18nStagingDir = path.join(pRoot, 'i18n');
            if (fs.existsSync(i18nStagingDir) && fs.statSync(i18nStagingDir).isDirectory()) {
                for (const fn of fs.readdirSync(i18nStagingDir)) {
                    if (!fn.endsWith('.js')) continue;
                    const dstI18n = path.join(OUT_TMP, 'core', 'builder', 'platforms', plat, 'i18n', fn);
                    fs.mkdirSync(path.dirname(dstI18n), { recursive: true });
                    fs.copyFileSync(path.join(i18nStagingDir, fn), dstI18n);
                }
            }
        }
        console.log(`[build-bundle-compile] platform wrapper entries count: ${platformWrapperJobs.length}`);
    }

    // Bundle-backed ESM entries for all existing ./host/* and ./browser/* exports subpaths so package.json exports never dangle
    const srcPkg = JSON.parse(fs.readFileSync(path.join(CLI, 'package.json'), 'utf8'));
    const hostShimExports = {};
    {
        const srcExports = srcPkg.exports || {};
        let shimIdx = 0, omitted = 0;
        for (const [expKey, expVal] of Object.entries(srcExports)) {
            if (expKey !== '.' && !expKey.startsWith('./host/') && !expKey.startsWith('./browser/')) continue;
            const targetRel = typeof expVal === 'string' ? expVal : (expVal && (expVal.default || expVal.import || expVal.require));
            if (typeof targetRel !== 'string' || !targetRel.startsWith('./dist/')) continue;
            const absJs = path.join(CLI, targetRel);
            if (!fs.existsSync(absJs)) {
                omitted++;
                console.warn(`[build-bundle-compile] skip exports entry without staging JS (${expKey} -> ${targetRel})`);
                continue;
            }
            const key = 'shim' + (shimIdx++);
            const outBase = `lib/host-shims/s${shimIdx - 1}`;
            let exportSrc = path.join(CLI, 'src', targetRel.slice('./dist/'.length).replace(/\.js$/, '.ts'));
            if (!fs.existsSync(exportSrc)) exportSrc = absJs;
            const ex = getModuleRuntimeExports(exportSrc);
            libVirtualMap[key] = { absJs, names: ex.names, unwrapDefault: true };
            libInput.push({ in: `bb-virtual-lib:${key}`, out: outBase });
            hostShimExports[expKey] = `./dist/${outBase}.js`;
        }
        console.log(`[build-bundle-compile] host-shim exports generated: ${shimIdx}, omitted missing: ${omitted}`);
    }

    // Single combined ESM split build: main roles + PinK lib modules share esm-chunks/*
    const combinedInput = [...gaEntries, ...libInput];
    const combinedMeta = await esbuild.build({
        metafile: true,
        entryPoints: combinedInput,
        outdir: OUT_TMP,
        entryNames: '[dir]/[name]',
        chunkNames: 'esm-chunks/[name]-[hash]',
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
        plugins: [makeBundlePlugin({ mainGroup: true, vendorShimTargets, roleEntryAbsSet, cliVirtualEntry: true, libVirtualMap })],
        logLevel: 'warning',
    });
    auditMetafileExternals('combined-esm-split', combinedMeta.metafile);
    mark('combined main-role + PinK lib ESM split bundles ready (shared esm-chunks)');


    // Group B self-contained CJS helpers
    const gbInput = {};
    for (const [k, rel] of Object.entries(GROUP_B_HELPERS)) gbInput[k] = path.join(CLI, rel);
    gbInput['gltfpack-bin'] = path.join(CLI, 'node_modules', 'gltfpack', 'bin', 'gltfpack.js');
    const gbMeta = await esbuild.build({
        metafile: true,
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
        banner: { js: "require('../runtime.cjs');" },
        plugins: [makeBundlePlugin({ mainGroup: false, vendorShimTargets, roleEntryAbsSet, sharedDynShim: true })],
        logLevel: 'warning',
    });
    auditMetafileExternals('group-b-cjs-helpers', gbMeta.metafile);

    // Group C: 供所有 Group B CJS worker/子进程共享的动态与 pack 模块惰性 thunk 注册表（单个自包含 CJS 文件；__commonJS 包装保证目标模块首次命中才执行）
    const gcMeta = await esbuild.build({
        metafile: true,
        entryPoints: [DYN_REGISTRY_ENTRY_SPEC],
        outfile: path.join(OUT_SA, 'dyn-registry.cjs'),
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
        plugins: [
            makeDynRegistryEntryPlugin(),
            makeBundlePlugin({ mainGroup: false, vendorShimTargets, roleEntryAbsSet, sharedDynShim: true }),
        ],
        logLevel: 'warning',
    });
    auditMetafileExternals('group-c-dyn-registry', gcMeta.metafile);
    for (const line of externalAuditAllowedUsed) console.log('[build-bundle-compile] external audit info ' + line);
    if (externalAuditFailures.length) {
        const fullReport = externalAuditFailures.join('\n');
        console.error('[build-bundle-compile] EXTERNAL AUDIT FAILED across builds:\n' + fullReport);
        throw new Error('Bundle external dependency audit failed. Details:\n' + fullReport);
    }
    console.log('[build-bundle-compile] external audit OK across all bundle stages');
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
    fs.mkdirSync(path.join(OUT_TMP, 'core', 'scene', 'main-process'), { recursive: true });
    fs.writeFileSync(path.join(OUT_TMP, 'core', 'scene', 'main-process', 'package.json'), '{\n  "type": "module"\n}\n', 'utf8');
    fs.writeFileSync(path.join(OUT_TMP, 'core', 'scene', 'main-process', 'rpc.js'),
        "export * from '../../../lib/scene-rpc.js';\nexport { default } from '../../../lib/scene-rpc.js';\n", 'utf8');
    for (const job of platformWrapperJobs) {
        const wrapperAbs = path.join(OUT_TMP, 'core', 'builder', 'platforms', job.plat, job.rel);
        const targetLibAbs = path.join(OUT_TMP, 'lib', job.outName + '.js');
        let relReq = path.relative(path.dirname(wrapperAbs), targetLibAbs).replace(/\\/g, '/');
        if (!relReq.startsWith('.')) relReq = './' + relReq;
        fs.mkdirSync(path.dirname(wrapperAbs), { recursive: true });
        fs.writeFileSync(wrapperAbs, `'use strict';\nmodule.exports = require(${JSON.stringify(relReq)});\n`, 'utf8');
    }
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

    // Portability gate: no bundle JS/CJS may contain the build machine's absolute CLI path
    const cliAbsPosix = CLI.replace(/\\/g, '/');
    const cliAbsBackslash = CLI.replace(/\//g, '\\');
    const leakedPaths = [];
    const scanLeak = (d) => {
        for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
            const fp = path.join(d, ent.name);
            if (ent.isDirectory()) { scanLeak(fp); continue; }
            if (!ent.name.endsWith('.js') && !ent.name.endsWith('.cjs')) continue;
            const txt = fs.readFileSync(fp, 'utf8');
            const i1 = txt.indexOf(cliAbsPosix);
            const i2 = txt.indexOf(cliAbsBackslash);
            const idx = i1 >= 0 ? i1 : i2;
            if (idx >= 0) leakedPaths.push({ file: path.relative(DIST_DIR, fp).replace(/\\/g, '/'), snippet: txt.slice(Math.max(0, idx - 40), idx + 120) });
        }
    };
    scanLeak(DIST_DIR);
    if (leakedPaths.length) {
        console.error('[build-bundle-compile] PORTABILITY LEAK detected build-machine absolute paths in ' + leakedPaths.length + ' files:', JSON.stringify(leakedPaths.slice(0, 10), null, 2));
        throw new Error('Bundle portability check failed: build-machine absolute path leaked into bundle JS');
    }

    const report = {
        buildMode: 'bundle-only-dist',
        portable: true,
        externalAuditPassed: true,
        externalAuditAllowedNonBuiltin: [...new Set(externalAuditAllowedUsed.flatMap(s => {
            const idx = s.indexOf(': ');
            return idx >= 0 ? s.slice(idx + 2).split(', ').filter(x => x && x !== '(none)') : [];
        }))].sort(),
        exportsMap: {
            '.': './dist/index.js',
            './package.json': './package.json',
            './scene-editor/host': { default: './dist/core/scene/runtime/plugin-host.js' },
            './dist/*': './dist/*',
            ...hostShimExports,
        },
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
        wasmFiles: Object.values(wasmByBasename).map(rel => 'dist/' + rel),
    };
    fs.writeFileSync(path.join(DIST_DIR, 'bundle-manifest.json'), JSON.stringify(report, null, 2), 'utf8');
    mark(`DONE clean bundle dist installed: ${JSON.stringify(report.distJsCjsCounts)} totalDistFiles=${totalFiles} durationSec=${(report.totalBuildMs / 1000).toFixed(1)}`);
}

main().catch(e => {
    console.error('[build-bundle-compile] FAILED:', (e && e.stack) || e);
    process.exit(1);
});

#!/usr/bin/env node
/**
 * 构建「bundle 方案」的完整、干净、可移植、支持 PinK 正常链接运行的 cocos-cli release 包。
 *
 * 用法：
 * 输出位置（默认按平台与架构命名，win32 x64 示例）：
 *   cocos-cli/targets/release/CocosSDK-win32-x64.unpacked/  解包形态的完整 release 包根（可直接作为 PinK cocos.enginePath）
 *   cocos-cli/targets/release/CocosSDK-win32-x64.zip        与 unpacked 内容一致的压缩包（zip 根直接是 package.json 等包文件）
 *   cocos-cli/targets/release/release-manifest.json
 *
 * 参数：
 *   默认执行完整编译（调用 workflow/build-bundle-compile.cjs）后组装；
 *   --skip-build 复用当前 dist（须 portable: true）；--unpacked <dir> / --zip <file> 可覆盖输出位置；--no-zip 只产 unpacked。
 *
 * 目录与自包含原则：
 * - dist/ 只有 esbuild bundle 入口、共享 chunk（esm-chunks/）、自包含 worker/helper/vendor CJS、
 *   native(.node/.dll)、wasm、scene-runtime 浏览器产物以及运行必需的非 JS 资产与薄包装；
 *   不含逐模块 tsc JS、不含 .d.ts / .map / .tsbuildinfo。
 * - packages/engine 按官方 pack-sdk 运行时需求收纳（editor、bin/.declarations、bin/.editor、bin/.cache/dev-cli（去 transform-cache 与 .map）、
 *   cocos、exports、pal、external、vendor、templates 等），native 仅保留 Web/预览需要的 external/emscripten（去掉数 GB 原生平台 SDK、源码与嵌套 .git）。
 * - 运行期按路径寻址的少量第三方静态文件保留在最小白名单 node_modules 中（FBX-glTF-conv.exe、@cocos/systemjs、typescript/lib/*.d.ts），
 *   不携带完整 npm dependencies（package.json 中也移除 dependencies/devDependencies/overrides/workspaces）。
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync, execSync } = require('node:child_process');
const { createRequire } = require('node:module');
const fse = require('fs-extra');

const CLI = path.resolve(__dirname, '..');
const DIST_DIR = path.join(CLI, 'dist');
const reqFromCli = createRequire(path.join(CLI, 'package.json'));
const esbuild = reqFromCli('esbuild');
const FFPROBE_BINARY = process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe';
const FBX_BINARY_PACKAGE_REL = process.platform === 'win32' ? 'bin/win32/FBX-glTF-conv.exe' : 'bin/darwin/FBX-glTF-conv';
const FBX_BINARY_WHITELIST_REL = `node_modules/@cocos/fbx-gltf-conv/${FBX_BINARY_PACKAGE_REL}`;

function parseArgs(argv) {
    const releaseRoot = path.join(CLI, 'targets', 'release');
    const platform = process.env.COCOS_RELEASE_PLATFORM || process.platform;
    const arch = process.env.COCOS_RELEASE_ARCH || process.arch;
    const sdkBaseName = `CocosSDK-${platform}-${arch}`;
    const out = {
        skipBuild: false,
        unpackedDir: path.join(releaseRoot, `${sdkBaseName}.unpacked`),
        zipFile: path.join(releaseRoot, `${sdkBaseName}.zip`),
        zip: true,
        sdkBaseName,
        releasePlatform: platform,
        releaseArch: arch,
    };
    for (let i = 2; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--skip-build') out.skipBuild = true;
        else if (a === '--unpacked') out.unpackedDir = path.resolve(argv[++i]);
        else if (a === '--zip') out.zipFile = path.resolve(argv[++i]);
        else if (a === '--no-zip') out.zip = false;
    }
    return out;
}

function sha256File(file) {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function sha256Buffer(buf) {
    return crypto.createHash('sha256').update(buf).digest('hex');
}

function isBadSegment(seg) {
    return seg === '.git' || seg === 'node_modules' || seg === '.DS_Store'
        || seg === 'test' || seg === 'tests' || seg === '__tests__'
        || seg === '.npmrc' || seg.startsWith('.env');
}

function shouldIncludeRel(rel, opts) {
    const excludeTransformCache = !!(opts && opts.excludeTransformCache);
    const segs = rel ? rel.split('/') : [];
    for (const seg of segs) {
        if (isBadSegment(seg)) return false;
        if (excludeTransformCache && seg === 'transform-cache') return false;
    }
    if (rel && (rel.endsWith('.map') || rel.endsWith('.tsbuildinfo'))) return false;
    return true;
}

function copyFiltered(srcAbs, dstAbs, opts = {}) {
    if (!fs.existsSync(srcAbs)) return false;
    fse.copySync(srcAbs, dstAbs, {
        filter: (src) => {
            const rel = path.relative(srcAbs, src).replace(/\\/g, '/');
            return shouldIncludeRel(rel, opts);
        },
    });
    return true;
}

function walkFiles(rootDir) {
    const out = [];
    if (!fs.existsSync(rootDir)) return out;
    const stack = [rootDir];
    while (stack.length) {
        const d = stack.pop();
        for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
            const p = path.join(d, ent.name);
            if (ent.isDirectory()) stack.push(p);
            else if (ent.isFile()) out.push(p);
        }
    }
    return out;
}

function dirStats(dir) {
    const files = walkFiles(dir);
    let bytes = 0;
    for (const f of files) bytes += fs.statSync(f).size;
    return { files: files.length, bytes, mib: +(bytes / 1048576).toFixed(2) };
}

async function writeZipContentsAtRoot(srcDir, zipFile) {
    let archiver = null;
    try {
        archiver = reqFromCli('archiver');
    } catch (err) {
        console.warn('[build-release-bundle] archiver unavailable, falling back to Python zipfile:', (err && err.message) || String(err));
    }
    if (archiver) {
        await new Promise((resolve, reject) => {
            const output = fs.createWriteStream(zipFile);
            const archive = archiver('zip', { zlib: { level: 6 } });
            output.on('close', () => resolve());
            output.on('error', (err) => { console.error('[build-release-bundle] zip output stream error:', err); reject(err); });
            archive.on('error', (err) => { console.error('[build-release-bundle] archiver error:', err); reject(err); });
            archive.on('warning', (err) => { console.warn('[build-release-bundle] archiver warning:', err.message || err); });
            archive.pipe(output);
            archive.directory(srcDir, false);
            archive.finalize();
        });
        return;
    }
    const pyCode = [
        'import sys, os, zipfile',
        'src, dst = sys.argv[1], sys.argv[2]',
        'files = []',
        'for r, ds, fs in os.walk(src):',
        '    for f in fs: files.append(os.path.join(r, f))',
        'files.sort()',
        'with zipfile.ZipFile(dst, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as z:',
        '    for fp in files:',
        '        arc = os.path.relpath(fp, src).replace(os.sep, "/")',
        '        z.write(fp, arc)',
    ].join('\n');
    const pythonCandidates = process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];
    let zipDone = false;
    for (const py of pythonCandidates) {
        const rp = spawnSync(py, ['-c', pyCode, srcDir, zipFile], { stdio: 'inherit', timeout: 600000 });
        if (!rp.error && rp.status === 0) { zipDone = true; break; }
    }
    if (zipDone) return;
    if (process.platform === 'win32') {
        console.warn('[build-release-bundle] Python zipfile failed or unavailable, falling back to PowerShell Compress-Archive -Path <dir>\\*:');
        const psCmd = `Compress-Archive -Path '${srcDir}\\*' -DestinationPath '${zipFile}' -Force -CompressionLevel Optimal`;
        const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', psCmd], { stdio: 'inherit', timeout: 600000 });
        if (r.error) throw r.error;
        if (r.status !== 0) throw new Error('PowerShell Compress-Archive failed with code ' + r.status);
        return;
    }
    console.warn('[build-release-bundle] Python zipfile failed or unavailable, falling back to zip CLI:');
    if (fs.existsSync(zipFile)) fs.unlinkSync(zipFile);
    const rz = spawnSync('zip', ['-r', '-q', zipFile, '.'], { cwd: srcDir, stdio: 'inherit', timeout: 600000 });
    if (rz.error) throw rz.error;
    if (rz.status !== 0) throw new Error('zip failed with code ' + rz.status);
}

async function main() {
    const args = parseArgs(process.argv);
    const t0 = Date.now();
    const mark = (msg) => console.log(`[build-release-bundle] (+${((Date.now() - t0) / 1000).toFixed(1)}s) ${msg}`);

    if (!args.skipBuild) {
        mark('running full portable bundle compile (workflow/build-bundle-compile.cjs)');
        const r = spawnSync(process.execPath, [path.join(CLI, 'workflow', 'build-bundle-compile.cjs')], { cwd: CLI, stdio: 'inherit', env: { ...process.env } });
        if (r.error) throw r.error;
        if (r.status !== 0) throw new Error(`build-bundle-compile.cjs failed with code ${r.status}`);
    }

    const bundleManifestPath = path.join(DIST_DIR, 'bundle-manifest.json');
    if (!fs.existsSync(bundleManifestPath)) throw new Error('Missing dist/bundle-manifest.json; run build:bundle first.');
    const bundleManifest = JSON.parse(fs.readFileSync(bundleManifestPath, 'utf8'));
    if (bundleManifest.portable !== true) {
        throw new Error('dist/bundle-manifest.json is not marked portable:true; rebuild with updated workflow/build-bundle-compile.cjs');
    }

    const srcPkg = JSON.parse(fs.readFileSync(path.join(CLI, 'package.json'), 'utf8'));
    const pkgName = args.sdkBaseName;
    const pkgDir = args.unpackedDir;
    const zipFile = args.zipFile;
    const releaseOutDir = path.dirname(pkgDir);
    fs.mkdirSync(releaseOutDir, { recursive: true });

    if (fs.existsSync(pkgDir)) {
        fse.removeSync(pkgDir);
        await new Promise((r) => setTimeout(r, 1000));
    }
    if (fs.existsSync(zipFile)) fs.unlinkSync(zipFile);
    fs.mkdirSync(pkgDir, { recursive: true });
    mark(`clean staging package dir ready: ${pkgDir}`);

    // 1) dist/: pure bundle artifacts only (no .map/.d.ts/.tsbuildinfo)
    fse.copySync(DIST_DIR, path.join(pkgDir, 'dist'), {
        filter: (src) => {
            const b = path.basename(src);
            return !(b.endsWith('.map') || b.endsWith('.d.ts') || b.endsWith('.tsbuildinfo'));
        },
    });
    mark('copied bundle dist');

    // 2) packages/engine: runtime + script-compiler ready subset per official pack-sdk roots, minus multi-GB native SDKs
    const engineSrc = path.join(CLI, 'packages', 'engine');
    const engineDst = path.join(pkgDir, 'packages', 'engine');
    const engineFilterOpts = { excludeTransformCache: true };
    const engineRootFiles = [
        'package.json', 'cc.config.json', 'cc.config.schema.json', 'DebugInfos.json',
        'LICENSE', 'AUTHORS.txt', 'engine-sdk.json', 'predefine.ts', 'tsconfig.json',
    ];
    for (const f of engineRootFiles) {
        const s = path.join(engineSrc, f);
        if (fs.existsSync(s) && fs.statSync(s).isFile()) {
            const d = path.join(engineDst, f);
            fs.mkdirSync(path.dirname(d), { recursive: true });
            fs.copyFileSync(s, d);
        }
    }
    for (const dirName of ['editor', 'exports', 'pal', 'external', 'vendor', 'extensions', 'licenses', 'templates', 'cocos', '@types']) {
        copyFiltered(path.join(engineSrc, dirName), path.join(engineDst, dirName), engineFilterOpts);
    }
    for (const binSub of ['.cache/dev-cli', '.declarations', '.editor', 'adapter', path.join('dev', 'cc-min')]) {
        copyFiltered(path.join(engineSrc, 'bin', binSub), path.join(engineDst, 'bin', binSub), engineFilterOpts);
    }
    // native: only emscripten runtime external wasm/js (14MB), plus external-config.json — never native platform SDKs or .git
    copyFiltered(path.join(engineSrc, 'native', 'external', 'emscripten'), path.join(engineDst, 'native', 'external', 'emscripten'), engineFilterOpts);

    // packages/engine/node_modules: 仅引擎源码 bare import 实际依赖的第三方运行时小包（裁剪 testbed/unit-test/src/tests/node_modules，共约 2.6MB）
    const engineNmSrc = path.join(engineSrc, 'node_modules');
    const engineNmRuntimePkgs = [
        '@cocos/box2d', '@cocos/cannon', '@cocos/dragonbones-js', 'fs-extra', 'open',
    ];
    for (const ep of engineNmRuntimePkgs) {
        const s = path.join(engineNmSrc, ...ep.split('/'));
        if (!fs.existsSync(path.join(s, 'package.json'))) throw new Error('Engine runtime node_modules package missing: ' + s);
        fse.copySync(s, path.join(engineDst, 'node_modules', ...ep.split('/')), {
            filter: (src) => {
                const rel = path.relative(s, src).replace(/\\/g, '/');
                const segs = rel ? rel.split('/') : [];
                for (const seg of segs) {
                    if (seg === 'node_modules' || seg === '.git' || seg === 'test' || seg === 'tests'
                        || seg === 'testbed' || seg === 'unit-test' || seg === 'src') return false;
                }
                if (rel.endsWith('.map')) return false;
                return true;
            },
        });
    }
    mark(`engine runtime node_modules subset copied (${engineNmRuntimePkgs.length} pkgs)`);
    for (const nf of ['external-config.json', 'package.json']) {
        const s = path.join(engineSrc, 'native', nf);
        if (fs.existsSync(s)) {
            fs.mkdirSync(path.join(engineDst, 'native'), { recursive: true });
            fs.copyFileSync(s, path.join(engineDst, 'native', nf));
        }
    }
    const isSourceMapDirectiveLine = (line) => {
        const t = line.trim();
        return t.startsWith('//# sourceMappingURL=') || t.startsWith('//@ sourceMappingURL=');
    };
    let strippedSmCount = 0;
    for (const f of walkFiles(engineDst)) {
        if (!f.endsWith('.js')) continue;
        const txt = fs.readFileSync(f, 'utf8');
        if (txt.includes('sourceMappingURL=')) {
            const nl = String.fromCharCode(10);
            const cleaned = txt.split(nl).filter(line => !isSourceMapDirectiveLine(line)).join(nl);
            fs.writeFileSync(f, cleaned);
            strippedSmCount++;
        }
    }
    mark(`engine runtime subset copied (sourceMappingURL stripped in ${strippedSmCount} js files): ${JSON.stringify(dirStats(engineDst))}`);

    // 3) packages/cc-module: runtime engine proxy modules & loader files (loaded from disk by path)
    copyFiltered(path.join(CLI, 'packages', 'cc-module'), path.join(pkgDir, 'packages', 'cc-module'));

    // 4) packages/engine-compiler: self-contained CJS bundle at official disk path (typescript & ccbuild mapped via runtime.cjs)
    const ecOutDir = path.join(pkgDir, 'packages', 'engine-compiler', 'dist');
    fs.mkdirSync(ecOutDir, { recursive: true });
    const ecRuntimeRel = path.relative(ecOutDir, path.join(pkgDir, 'dist', 'standalone', 'runtime.cjs')).replace(/\\/g, '/');
    await esbuild.build({
        entryPoints: [path.join(CLI, 'packages', 'engine-compiler', 'dist', 'index.js')],
        outfile: path.join(ecOutDir, 'index.js'),
        bundle: true,
        format: 'cjs',
        platform: 'node',
        target: 'node24',
        sourcemap: false,
        minifyWhitespace: true,
        keepNames: false,
        treeShaking: true,
        legalComments: 'none',
        external: ['typescript', '@cocos/ccbuild', 'archiver', '@swc/wasm', 'fsevents', 'bufferutil', 'utf-8-validate'],
        loader: { '.json': 'json' },
        banner: { js: `require(${JSON.stringify(ecRuntimeRel.startsWith('.') ? ecRuntimeRel : './' + ecRuntimeRel)});` },
        logLevel: 'warning',
    });
    mark('engine-compiler self-contained CJS bundle written');

    // 5) static/: non-tool assets plus tiny runtime-invoked tools for the host platform
    const staticSrc = path.join(CLI, 'static');
    const staticDst = path.join(pkgDir, 'static');
    for (const item of fs.readdirSync(staticSrc)) {
        if (item === 'tools') continue;
        copyFiltered(path.join(staticSrc, item), path.join(staticDst, item));
    }
    const runtimeToolNames = ['cmft', `mali_${process.platform}`, 'LightFX', ...(process.platform === 'win32' ? ['unzip.exe'] : [])];
    for (const toolName of runtimeToolNames) {
        copyFiltered(path.join(staticSrc, 'tools', toolName), path.join(staticDst, 'tools', toolName));
    }
    mark(`static subset copied: ${JSON.stringify(dirStats(staticDst))}`);

    // 6) Minimal node_modules whitelist (files referenced by absolute/package disk path at runtime)
    const nmDst = path.join(pkgDir, 'node_modules');
    const fbxPkgRel = path.join('node_modules', '@cocos', 'fbx-gltf-conv');
    for (const rel of ['package.json', 'index.js', FBX_BINARY_PACKAGE_REL]) {
        const s = path.join(CLI, fbxPkgRel, rel);
        if (!fs.existsSync(s)) throw new Error('Required FBX converter binary missing at ' + s);
        const d = path.join(nmDst, '@cocos', 'fbx-gltf-conv', rel);
        fs.mkdirSync(path.dirname(d), { recursive: true });
        fs.copyFileSync(s, d);
    }
    // systemjs dist (extras/named-register.js etc. served by path from scripting-routes)
    fs.mkdirSync(path.join(nmDst, '@cocos', 'systemjs'), { recursive: true });
    fs.copyFileSync(path.join(CLI, 'node_modules', '@cocos', 'systemjs', 'package.json'),
        path.join(nmDst, '@cocos', 'systemjs', 'package.json'));
    copyFiltered(path.join(CLI, 'node_modules', '@cocos', 'systemjs', 'dist'),
        path.join(nmDst, '@cocos', 'systemjs', 'dist'));
    // typescript lib *.d.ts for default lib resolution of bundled TypeScript compiler
    const tsLibSrc = path.join(CLI, 'node_modules', 'typescript', 'lib');
    let copiedTsDts = 0;
    for (const f of fs.readdirSync(tsLibSrc)) {
        if (f.endsWith('.d.ts')) {
            const d = path.join(nmDst, 'typescript', 'lib', f);
            fs.mkdirSync(path.dirname(d), { recursive: true });
            fs.copyFileSync(path.join(tsLibSrc, f), d);
            copiedTsDts++;
        }
    }
    fs.copyFileSync(path.join(CLI, 'node_modules', 'typescript', 'package.json'), path.join(nmDst, 'typescript', 'package.json'));
    // @cocos/typescript lib *.d.ts (module-system's rollup-plugin-typescript uses @cocos/typescript fork libs on disk)
    const ctsSrc = path.join(CLI, 'node_modules', '@cocos', 'typescript');
    const ctsLibSrc = path.join(ctsSrc, 'lib');
    if (!fs.existsSync(path.join(ctsSrc, 'package.json'))) throw new Error('Missing @cocos/typescript package in dev node_modules: ' + ctsSrc);
    let copiedCtsDts = 0;
    for (const f of fs.readdirSync(ctsLibSrc)) {
        if (f.endsWith('.d.ts')) {
            const d = path.join(nmDst, '@cocos', 'typescript', 'lib', f);
            fs.mkdirSync(path.dirname(d), { recursive: true });
            fs.copyFileSync(path.join(ctsLibSrc, f), d);
            copiedCtsDts++;
        }
    }
    fs.mkdirSync(path.join(nmDst, '@cocos', 'typescript'), { recursive: true });
    fs.copyFileSync(path.join(ctsSrc, 'package.json'), path.join(nmDst, '@cocos', 'typescript', 'package.json'));
    mark(`copied @cocos/typescript lib .d.ts count=${copiedCtsDts}`);

    // tslib runtime (required by @cocos/rollup-plugin-typescript inside module-system)
    const tslibSrc = path.join(CLI, 'node_modules', 'tslib');
    copyFiltered(tslibSrc, path.join(nmDst, 'tslib'), {});
    // @cocos/module-system templates & SystemJS sources (index.ejs etc. read from disk at SystemJS build time)
    const msSrc = path.join(CLI, 'node_modules', '@cocos', 'module-system');
    for (const sub of ['lib', 'dist', 'systemjs']) {
        copyFiltered(path.join(msSrc, sub), path.join(nmDst, '@cocos', 'module-system', sub));
    }
    fs.copyFileSync(path.join(msSrc, 'package.json'), path.join(nmDst, '@cocos', 'module-system', 'package.json'));
    mark(`minimal node_modules after module-system: ${JSON.stringify(dirStats(nmDst))}`);

    // @cocos/ccbuild static helpers read from disk by vendor/ccbuild.cjs and vendor/stats-query.cjs (relative to original module __dirname)
    const ccbSrc = path.join(CLI, 'node_modules', '@cocos', 'ccbuild');
    copyFiltered(path.join(ccbSrc, 'static'), path.join(nmDst, '@cocos', 'ccbuild', 'static'));
    fs.copyFileSync(path.join(ccbSrc, 'package.json'), path.join(nmDst, '@cocos', 'ccbuild', 'package.json'));

    // Rust+WASM crates used by asset import fast paths: package.json + index.cjs + dist/*.wasm (real WASM via require.resolve)
    const wasmCrates = ['png-filter-wasm', 'image-byte-ops-wasm', 'ascii-regex-wasm', 'gltf-vertex-pack-wasm', 'fbx-gltf-conv-wasm', 'accessor-row-pack-wasm', 'shdc-wasm'];
    for (const crate of wasmCrates) {
        const crateSrc = path.resolve(CLI, '..', crate);
        if (!fs.existsSync(path.join(crateSrc, 'package.json'))) {
            console.warn('[build-release-bundle] sibling WASM crate missing (skip):', crateSrc);
            continue;
        }
        const cPkg = JSON.parse(fs.readFileSync(path.join(crateSrc, 'package.json'), 'utf8'));
        const cDst = path.join(nmDst, ...String(cPkg.name || crate).split('/'));
        fs.mkdirSync(cDst, { recursive: true });
        const mainFile = cPkg.main || 'index.cjs';
        if (crate === 'fbx-gltf-conv-wasm') {
            const { verifyFbxWasm } = require('../src/core/assets/asset-handler/assets/utils/fbx-wasm-integrity');
            verifyFbxWasm(path.join(crateSrc, mainFile));
        }
        fs.copyFileSync(path.join(crateSrc, mainFile), path.join(cDst, mainFile));
        fs.copyFileSync(path.join(crateSrc, 'package.json'), path.join(cDst, 'package.json'));
        const distDir = path.join(crateSrc, 'dist');
        if (fs.existsSync(distDir)) {
            for (const wf of fs.readdirSync(distDir)) {
                if (wf.endsWith('.wasm')) {
                    fs.mkdirSync(path.join(cDst, 'dist'), { recursive: true });
                    fs.copyFileSync(path.join(distDir, wf), path.join(cDst, 'dist', wf));
                }
            }
        }
    }

    mark(`minimal node_modules whitelist copied (typescript .d.ts files=${copiedTsDts}): ${JSON.stringify(dirStats(nmDst))}`);

    // 7) Root metadata files + README + clean package.json
    for (const rf of ['repo.json', 'engine-compatibility.json', 'engine-parts.json']) {
        const s = path.join(CLI, rf);
        if (fs.existsSync(s)) fs.copyFileSync(s, path.join(pkgDir, rf));
    }
    let sourceCommit = 'unknown';
    try {
        sourceCommit = execSync('git rev-parse HEAD', { cwd: CLI, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    } catch (err) {
        console.warn('[build-release-bundle] git rev-parse failed, record sourceCommit=unknown:', (err && err.message) || String(err));
    }

    const pkgJson = {
        name: srcPkg.name,
        version: srcPkg.version,
        displayName: srcPkg.displayName,
        description: srcPkg.description,
        icon: srcPkg.icon,
        author: srcPkg.author,
        license: srcPkg.license,
        main: 'dist/index.js',
        bin: { cocos: './dist/entry/cli.js' },
        engines: srcPkg.engines,
        scripts: {
            cli: 'node dist/cli.js',
            mcp: 'node dist/cli.js start-mcp-server',
        },
        exports: bundleManifest.exportsMap,
        cocosBundleRelease: {
            mode: 'bundle-only-dist',
            portable: true,
            sdkName: args.sdkBaseName,
            platform: args.releasePlatform,
            arch: args.releaseArch,
            builtAt: new Date().toISOString(),
            sourceCommit,
            builderScript: 'workflow/build-release-bundle.cjs',
            bundleCompilerScript: 'workflow/build-bundle-compile.cjs',
        },
    };
    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify(pkgJson, null, 2) + '\n', 'utf8');

    const readmeText = [
        `# ${pkgName}`,
        '',
        'Cocos CLI 的 esbuild bundle 自包含 release 包（支持 PinK 通过 `cocos.enginePath` 直接链接运行）。',
        '',
        '## 结构',
        '- `dist/`：esbuild bundle 入口与共享 chunk（`esm-chunks/`）、角色入口（`standalone/`）、PinK 模块入口（`lib/<m>/<m>.js`）、自包含 worker/vendor（`standalone/helpers`、`standalone/vendor`）、`native/`、`wasm/`、`scene-runtime/`。无逐模块 tsc JS、无 `.d.ts` / `.map`。',
        '- `packages/engine/`：官方运行时与脚本编译所需的引擎子集（`native` 仅带 `external/emscripten`）。',
        '- `packages/cc-module/`：磁盘路径加载的引擎代理模块。',
        '- `static/`：静态资源及运行时小工具（`cmft`、`mali` HDR 转换、`LightFX`，Windows 另带 `unzip.exe`）。',
        '- `node_modules/`：极小静态路径寻址白名单（宿主平台 `FBX-glTF-conv` 二进制、@cocos/systemjs、@cocos/module-system 模板、typescript 默认 lib `.d.ts`、7 个 Rust+WASM crate 入口与 wasm）。',
        '',
        `源码 commit：${sourceCommit}（cocos-cli 分支 codex/perf-coldstart-modlo-cache 系）`,
        '',
        '## 运行',
        '- CLI：`node dist/cli.js --help` 或 `node dist/entry/cli.js ...`',
        '- PinK：在 `~/.pink/settings.json` 设置 `"cocos.enginePath": "<解压后包根绝对路径>"`（包 `package.json#name` 为 `cocos-cli`，`exports` 已指向 bundle 入口）。',
        '',
    ].join('\n');
    fs.writeFileSync(path.join(pkgDir, 'README.md'), readmeText, 'utf8');

    const wasmCrateMainFiles = [];
    for (const crate of wasmCrates) {
        const cratePkgFile = path.join(path.resolve(CLI, '..', crate), 'package.json');
        if (!fs.existsSync(cratePkgFile)) continue;
        const cPkg = JSON.parse(fs.readFileSync(cratePkgFile, 'utf8'));
        const cName = String(cPkg.name || crate);
        const mainFile = cPkg.main || 'index.cjs';
        wasmCrateMainFiles.push(`node_modules/${cName}/${mainFile}`);
        wasmCrateMainFiles.push(`node_modules/${cName}/package.json`);
    }
    const whitelistRequired = [
        ...wasmCrateMainFiles,
        'node_modules/@cocos/systemjs/dist/extras/named-register.js',
        'node_modules/@cocos/module-system/package.json',
        'node_modules/@cocos/module-system/dist/index.js',
        'node_modules/@cocos/module-system/lib/index.ejs',
        'node_modules/@cocos/ccbuild/package.json',
        'node_modules/@cocos/ccbuild/static/helper-global-exporter.txt',
        'node_modules/@cocos/ccbuild/static/helper-dynamic-constants.txt',
        'node_modules/@cocos/ccbuild/static/helper-file-decorator.ts',
        'node_modules/@cocos/ccbuild/static/lib.dom.d.ts',
        'node_modules/tslib/package.json',
        'node_modules/tslib/tslib.js',
        'node_modules/@cocos/typescript/lib/lib.es2021.full.d.ts',
        FBX_BINARY_WHITELIST_REL,
        'node_modules/typescript/lib/lib.es2022.d.ts',
        'node_modules/@cocos/png-filter-wasm/index.cjs',
        'node_modules/@cocos/png-filter-wasm/dist/png-filter-wasm.wasm',
        'node_modules/@cocos/image-byte-ops-wasm/dist/image-byte-ops-wasm.wasm',
        'node_modules/@cocos/ascii-regex-wasm/dist/ascii-regex-wasm.wasm',
        'node_modules/@cocos/gltf-vertex-pack-wasm/dist/gltf-vertex-pack-wasm.wasm',
        'node_modules/@cocos/fbx-gltf-conv-wasm/dist/fbx-gltf-conv-wasm.wasm',
        'node_modules/@cocos/shdc-wasm/dist/shdc-wasm.wasm',
    ];
    const missingWhitelist = whitelistRequired.filter(rel => !fs.existsSync(path.join(pkgDir, rel)));
    if (missingWhitelist.length) {
        throw new Error('Release package missing whitelisted runtime files: ' + JSON.stringify(missingWhitelist));
    }
    mark('whitelist key files existence assertions PASSED (' + whitelistRequired.length + ')');

    // 8) Structural & portability verification
    const requiredPaths = [
        'package.json', 'dist/index.js', 'dist/cli.js', 'dist/entry/cli.js', 'dist/bundle-manifest.json',
        'dist/standalone/runtime.cjs', 'dist/core/scene/runtime/plugin-host.js', 'dist/core/scene/main-process/rpc.js',
        'dist/standalone/dyn-registry.cjs', 'dist/standalone/vendor/polyfills/manifest.json',
        'dist/standalone/vendor/pino-worker.cjs', 'dist/standalone/vendor/thread-stream-worker.cjs',
        'dist/standalone/vendor/cocos-rollup-plugin-terser.cjs',
        `dist/tools/ffprobe/${FFPROBE_BINARY}`, 'dist/tools/ffprobe/package.json',
        'dist/standalone/helpers/builder-sub-process.cjs',
        'dist/scene-runtime/manifest.json', 'dist/scene-runtime/loader.js', 'packages/engine/package.json', 'packages/engine/cc.config.json',
        'packages/engine/node_modules/@cocos/box2d/package.json', 'packages/engine/node_modules/@cocos/box2d/index.js',
        'packages/engine/node_modules/@cocos/cannon/package.json', 'packages/engine/node_modules/@cocos/dragonbones-js/package.json',
        FBX_BINARY_WHITELIST_REL,
        ...bundleManifest.libEntries.map((p) => p.replace(/^dist\//, 'dist/')),
    ];
    const missingRequired = [...requiredPaths, ...whitelistRequired].filter((rel) => !fs.existsSync(path.join(pkgDir, rel)));
    if (missingRequired.length) throw new Error('Release package missing required entry files: ' + JSON.stringify(missingRequired));

    const badArtifacts = [];
    for (const f of walkFiles(pkgDir)) {
        const b = path.basename(f);
        if (b.endsWith('.map') || b.endsWith('.tsbuildinfo')) badArtifacts.push(path.relative(pkgDir, f));
        if (path.relative(pkgDir, f).startsWith('dist' + path.sep) && b.endsWith('.d.ts')) {
            badArtifacts.push(path.relative(pkgDir, f) + ' (unexpected .d.ts under dist)');
        }
    }
    if (badArtifacts.length) throw new Error('Release package contains disallowed map/tsbuildinfo/dist-d.ts files: ' + JSON.stringify(badArtifacts.slice(0, 20)));

    const exportsTargetsMissing = [];
    for (const [k, val] of Object.entries(pkgJson.exports)) {
        if (k === './dist/*') continue;
        const rel = typeof val === 'string' ? val : (val && val.default);
        if (!rel) continue;
        const abs = path.resolve(pkgDir, rel);
        if (!fs.existsSync(abs)) exportsTargetsMissing.push({ k, rel });
    }
    if (exportsTargetsMissing.length) {
        throw new Error('package.json exports targets missing in release package: ' + JSON.stringify(exportsTargetsMissing.slice(0, 20)));
    }

    const cliAbsPosix = CLI.replace(/\\/g, '/');
    const cliAbsBackslash = CLI.replace(/\//g, '\\');
    const hardcodedPathLeaks = [];
    for (const f of walkFiles(pkgDir)) {
        const b = path.basename(f);
        if (!b.endsWith('.js') && !b.endsWith('.cjs')) continue;
        const txt = fs.readFileSync(f, 'utf8');
        if (txt.includes(cliAbsPosix) || txt.includes(cliAbsBackslash)) {
            hardcodedPathLeaks.push(path.relative(pkgDir, f).replace(/\\/g, '/'));
        }
    }
    if (hardcodedPathLeaks.length) {
        throw new Error('Release package JS contains hardcoded source checkout paths: ' + JSON.stringify(hardcodedPathLeaks.slice(0, 20)));
    }
    mark('all structural, exports-target and zero-hardcoded-path checks PASSED');

    // 9) Stats by top-level area
    const breakdown = {};
    for (const ent of fs.readdirSync(pkgDir, { withFileTypes: true })) {
        const p = path.join(pkgDir, ent.name);
        breakdown[ent.name] = ent.isDirectory() ? dirStats(p) : { files: 1, bytes: fs.statSync(p).size, mib: +(fs.statSync(p).size / 1048576).toFixed(2) };
    }
    if (breakdown.packages) {
        breakdown['packages/engine'] = dirStats(path.join(pkgDir, 'packages', 'engine'));
        breakdown['packages/cc-module'] = dirStats(path.join(pkgDir, 'packages', 'cc-module'));
        breakdown['packages/engine-compiler'] = dirStats(path.join(pkgDir, 'packages', 'engine-compiler'));
    }
    const totalStats = dirStats(pkgDir);

    let zipStats = null;
    if (args.zip) {
        mark(`creating zip archive: ${zipFile}`);
        await writeZipContentsAtRoot(pkgDir, zipFile);
        zipStats = { path: zipFile, bytes: fs.statSync(zipFile).size, mib: +(fs.statSync(zipFile).size / 1048576).toFixed(2), sha256: sha256File(zipFile) };
        mark(`zip ready: ${zipStats.mib} MB sha256=${zipStats.sha256.slice(0, 16)}...`);
    }

    const manifest = {
        packageName: pkgName,
        sdkBaseName: args.sdkBaseName,
        platform: args.releasePlatform,
        arch: args.releaseArch,
        packageDir: pkgDir,
        zip: zipStats,
        builtAt: new Date().toISOString(),
        durationSec: +((Date.now() - t0) / 1000).toFixed(1),
        sourceCommit,
        total: totalStats,
        breakdown,
        checks: {
            requiredPathsOk: true,
            noMapOrTsbuildinfoOrDistDts: true,
            exportsTargetsAllExist: true,
            zeroBuildCheckoutPathsInJs: true,
        },
        trimmingNotes: [
            'dist 仅含 bundle JS/CJS、native、wasm、scene-runtime（去 .map）与必要 JSON/EJS/平台 view/static/薄包装。',
            'packages/engine/native 仅保留 external/emscripten（约 14MB），去掉约 3.1GB 原生平台 SDK/源码与嵌套 .git。',
            'static/tools 仅保留 cmft、mali（HDR convert）、LightFX 等运行时小工具（Windows 另带 unzip.exe），去掉 cmake/Python27/quickgame-toolkit 等原生构建工具。',
            'node_modules 仅保留按磁盘路径读取的小体量白名单（宿主平台 FBX-glTF-conv、@cocos/systemjs、@cocos/module-system 模板与 systemjs 源、typescript/lib/*.d.ts、7 个 Rust+WASM crate 入口与 wasm），不带完整 npm 依赖。',
        ],
    };
    const manifestOut = path.join(path.dirname(pkgDir), 'release-manifest.json');
    fs.writeFileSync(manifestOut, JSON.stringify(manifest, null, 2), 'utf8');
    mark(`DONE packageDir=${pkgDir} total=${totalStats.mib} MB (${totalStats.files} files) manifest=${manifestOut}`);
}

main().catch((e) => {
    console.error('[build-release-bundle] FAILED:', (e && e.stack) || e);
    process.exit(1);
});

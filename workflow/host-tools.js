'use strict';

const fs = require('node:fs');
const { crc32 } = require('node:zlib');

const adbEntry = /^((?:.*\/)?node_modules\/adb-driver\/bin\/)([^/]+)\//;
const adbDirectory = platform => platform === 'win32' ? 'window' : 'mac';

// Compatibility only for raw local checkouts and packages predating cocosPlatformTool.
// New tool definitions belong in cocos-platform-protection.
const legacyTools = new Map([
    ['oppo-mini-game', { archive: 'tools/quickgame-toolkit.zip', entry: 'lib/bin/index.js',
        extraCaches: ['dist/builder/oppo-mini-game/remote'] }],
    ['huawei-quick-game', { archive: 'tools/huawei-rpk-tools.zip', entry: 'index.js' }],
    ['honor-mini-game', { archive: 'tools/honor-pack-tools.zip', entry: 'package.json', scripts: ['build', 'release'] }],
]);

function requiredQuickGameTool(manifest, directory) {
    const builder = manifest.contributes?.builder;
    if (builder?.register !== true) return;
    const legacy = !Object.hasOwn(manifest, 'cocosPlatformTool');
    const tool = legacy ? legacyTools.get(builder.platform) : manifest.cocosPlatformTool;
    if (legacy && !tool) return;
    const { archive, entry, scripts, extraCaches = [] } = tool ?? {};
    // Cache paths are also passed to globbing code. Only literal relative names are allowed.
    const literal = value => typeof value === 'string' && value.split('/').every(part =>
        /^[\w-][\w.-]*$/.test(part) && !part.endsWith('.'));
    const validArchive = literal(archive) && /^tools\/[^/]+\.zip$/.test(archive) && !archive.endsWith('..zip');
    const validCaches = Array.isArray(extraCaches) && extraCaches.every(cache =>
        literal(cache) && cache.startsWith('dist/builder/') && cache.split('/').length >= 4);
    const validScripts = scripts === undefined || (entry === 'package.json' && Array.isArray(scripts)
        && scripts.every(script => typeof script === 'string' && /^[\w:-]+$/.test(script)));
    if (!validArchive || !literal(entry) || !validCaches || !validScripts) {
        throw new Error('Invalid cocosPlatformTool for ' + directory);
    }
    const caches = [archive.slice(0, -4), ...extraCaches].map(cache => cache.toLowerCase());
    return { path: 'packages/platforms/' + directory + '/' + archive, entry, scripts, caches, legacy };
}

function isQuickGameCache(relative, tool) {
    if (!tool) return false;
    const name = relative.toLowerCase();
    return tool.caches.some(cache => name === cache || name.startsWith(cache + '/'));
}

// Check the shipped tree, not require.resolve() from the developer's checkout.
// v-unzip 1.x uses the system unzip on macOS and its bundled executable on Windows.
function assertQuickGameUnzip(directory, hasFile) {
    const segments = directory.split('/');
    do {
        const root = [...segments, 'node_modules', 'v-unzip', ''].join('/');
        if (hasFile(root + 'package.json')) {
            if (!hasFile(root + 'dist/index.js')) throw new Error('Missing ' + root + 'dist/index.js');
            if (process.platform === 'win32' && !hasFile(root + 'bin/unzip.exe')) throw new Error('Missing ' + root + 'bin/unzip.exe');
            return;
        }
    } while (segments.pop());
    throw new Error('Missing v-unzip runtime for ' + directory);
}

async function validateToolEntry(zip, { entry, scripts: requiredScripts }) {
    const file = zip.file(entry);
    if (!file || file.unsafeOriginalName !== entry || (file.unixPermissions & 0o170000) === 0o120000) {
        throw new Error('Missing regular file ' + entry);
    }
    const bytes = await file.async('nodebuffer');
    const content = bytes.toString('utf8');
    if (!content.trim()) throw new Error('Empty ' + entry);
    // JSZip 3 stores the signed CRC on the compressed entry. Its checkCRC32
    // option would inflate every dependency just to validate this entry.
    const expected = file._data?.crc32;
    if (!Number.isInteger(expected) || crc32(bytes) !== (expected >>> 0)) {
        throw new Error('CRC mismatch for ' + entry);
    }
    if (requiredScripts) {
        const { scripts } = JSON.parse(content);
        for (const script of requiredScripts) {
            if (typeof scripts?.[script] !== 'string' || !scripts[script].trim()) throw new Error('Missing npm script ' + script);
        }
    }
}

// Only host executables belong here. Build targets, CMake platform modules,
// platform JS dispatchers and the separate Engine SDK must stay portable.
function foreignHostTool(file, platform, source, content) {
    if (platform !== 'win32' && platform !== 'darwin') return false;
    const windows = platform === 'win32';
    if (file.startsWith('packages/engine/')) return false;
    if (file.startsWith('static/tools/cmake/bin/')) {
        return windows ? !/\/(cmake|cmcldeps)\.exe$/.test(file) : !file.endsWith('/cmake');
    }
    if (file.includes('node_modules/')) {
        // adb-driver bundles binaries for all three hosts.
        const adb = /\/adb-driver\/bin\/([^/]+)\//.exec(file);
        if (adb) return adb[1] !== adbDirectory(platform);
        const prebuild = /\/prebuilds\/(darwin|win32|ios|linux|android)-[^/]+\/.*\.(bare|node)$/.exec(file);
        if (prebuild) return prebuild[1] !== platform;
        // gl bundles both Linux architectures alongside its Windows and macOS libraries.
        if (/(?:^|\/)node_modules\/gl\/deps\/linux(?:-arm64)?\/so\/[^/]+\.so$/.test(file)) return true;
        // Packages such as clipboardy and v-unzip bundle Windows fallbacks on Mac.
        if (/\.(dll|exe)$/i.test(file)) return !windows;
        if (/\.dylib$/i.test(file)) return windows;
        if (windows && /\/@cocos\/(?:fbx2gltf|fbx-gltf-conv)\/bin\/darwin\/[^.]/i.test(file)) return true;
        if (!/\.(node|bare)$/i.test(file)) return false;
    } else {
        if (!/^packages\/platforms\/[^/]+\/tools\//.test(file)) return false;
        if (/\/[^/]+_darwin\//i.test(file) || /\.dylib$/i.test(file)) return windows;
        if (/\/[^/]+_win32\//i.test(file) || /\.(exe|dll)$/i.test(file)) return !windows;
        if (/\.[^/]+$/.test(file) && !file.endsWith('.node')) return false;
    }
    // Some plugins ship a Windows .exe beside an extensionless Mac executable.
    let header = typeof content === 'string' ? Buffer.from(content.slice(0, 8)) : content;
    if (header == null) {
        header = Buffer.alloc(8);
        const fd = fs.openSync(source, 'r');
        try { fs.readSync(fd, header, 0, 8, 0); } finally { fs.closeSync(fd); }
    }
    const magic = Buffer.from(header.subarray(0, 8)).toString('hex');
    return windows ? /^(?:cffaedfe|cefaedfe|feedfacf|feedface|cafebab[ef]0000000[1-9])/.test(magic)
        : magic.startsWith('4d5a');
}

// Some plugins (notably Honor) extract their own npm toolchain at build time.
// Filter the ZIP in memory so neither the checkout nor the verified download
// changes. Leave unrelated archives byte-for-byte intact.
async function hostToolArchive(file, source, content, platform = process.platform, requiredTool) {
    if (!/^packages\/platforms\/[^/]+\/tools\/.+\.zip$/i.test(file)) return;
    const bytes = content ?? await fs.promises.readFile(source);
    const checkAdb = bytes.includes('node_modules/adb-driver/bin/');
    if (!requiredTool && !checkAdb) return;
    // Local releases can bypass the protection extension. Check the same ZIP we filter.
    let zip;
    try {
        zip = await require('jszip').loadAsync(bytes);
        if (requiredTool) await validateToolEntry(zip, requiredTool);
    } catch (error) {
        throw new Error('Invalid platform tool ZIP ' + file + ': ' + error.message, { cause: error });
    }
    if (!checkAdb) return;
    // All publishers must classify this ZIP alike, even when using the original bytes.
    if (platform !== 'win32' && platform !== 'darwin') {
        const hasAdb = Object.keys(zip.files).some(name => !name.startsWith('__MACOSX/') && adbEntry.test(name));
        return hasAdb ? bytes : undefined;
    }
    const { hasAdb, changed } = filterArchiveAdb(zip, file, platform);
    if (!hasAdb) return;
    // A signed staging archive may already have the right binaries and mode.
    if (!changed) return bytes;
    return generateToolArchive(zip, file);
}

function filterArchiveAdb(zip, file, platform) {
    const host = adbDirectory(platform);
    const roots = new Set();
    let changed = false;
    for (const name of Object.keys(zip.files)) {
        // The original Honor ZIP has > 65,535 entries including AppleDouble
        // metadata. JSZip writes classic ZIPs, so omit those duplicate entries.
        if (name.startsWith('__MACOSX/') || /(^|\/)\.DS_Store$/.test(name)) {
            delete zip.files[name];
            changed = true;
            continue;
        }
        const match = adbEntry.exec(name);
        if (!match) continue;
        roots.add(match[1]);
        if (match[2] !== host) {
            delete zip.files[name];
            changed = true;
        }
    }
    for (const root of roots) {
        const executable = root + (platform === 'win32' ? 'window/adb.exe' : 'mac/adb');
        const adb = zip.file(executable);
        if (!adb) throw new Error('Missing ' + executable + ' in ' + file);
        if (platform === 'darwin' && adb.unixPermissions !== 0o100755) {
            adb.unixPermissions = 0o100755;
            changed = true;
        }
    }
    return { hasAdb: roots.size > 0, changed };
}

function generateToolArchive(zip, file) {
    if (Object.keys(zip.files).length >= 0xffff) throw new Error('Too many ZIP entries in ' + file);
    return zip.generateAsync({ type: 'nodebuffer', platform: 'UNIX', compression: 'DEFLATE' });
}

module.exports = { isQuickGameCache, requiredQuickGameTool, assertQuickGameUnzip, foreignHostTool, hostToolArchive, filterArchiveAdb, generateToolArchive };

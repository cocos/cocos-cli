'use strict';

const fs = require('node:fs');
const { crc32 } = require('node:zlib');

const adbEntry = /^((?:.*\/)?node_modules\/adb-driver\/bin\/)([^/]+)\//;
const adbDirectory = platform => platform === 'win32' ? 'window' : 'mac';

// Match the registered builder, including partner directories with an @ suffix.
const quickGameTools = new Map([
    ['oppo-mini-game', { name: 'quickgame-toolkit', entry: 'lib/bin/index.js' }],
    ['huawei-quick-game', { name: 'huawei-rpk-tools', entry: 'index.js' }],
    ['honor-mini-game', { name: 'honor-pack-tools', entry: 'package.json' }],
]);

function requiredQuickGameTool(manifest, directory) {
    const builder = manifest.contributes?.builder;
    const tool = builder?.register === true && quickGameTools.get(builder.platform);
    if (!tool) return;
    const cache = 'tools/' + tool.name;
    const caches = [cache];
    // OPPO moves the game's remote assets here until RPK packaging succeeds.
    if (builder.platform === 'oppo-mini-game') caches.push('dist/builder/oppo-mini-game/remote');
    return { path: 'packages/platforms/' + directory + '/' + cache + '.zip', entry: tool.entry, caches };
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

async function validateToolEntry(zip, entry) {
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
    if (entry === 'package.json') {
        const { scripts } = JSON.parse(content);
        for (const script of ['build', 'release']) {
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
async function hostToolArchive(file, source, content, platform = process.platform, requiredEntry) {
    if (!/^packages\/platforms\/[^/]+\/tools\/.+\.zip$/i.test(file)) return;
    const bytes = content ?? await fs.promises.readFile(source);
    const checkAdb = bytes.includes('node_modules/adb-driver/bin/');
    if (!requiredEntry && !checkAdb) return;
    // Local releases can bypass the protection extension. Check the same ZIP we filter.
    let zip;
    try {
        zip = await require('jszip').loadAsync(bytes);
        if (requiredEntry) await validateToolEntry(zip, requiredEntry);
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

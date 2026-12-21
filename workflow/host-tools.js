'use strict';

const fs = require('node:fs');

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
        // Even the host-specific Xiaomi packages contain all three adb builds.
        const adb = /\/adb-driver\/bin\/([^/]+)\//.exec(file);
        if (adb) return adb[1] !== (windows ? 'window' : 'mac');
        const prebuild = /\/prebuilds\/(darwin|win32|ios|linux|android)-[^/]+\/.*\.(bare|node)$/.exec(file);
        if (prebuild) return prebuild[1] !== platform;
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

module.exports = { foreignHostTool };

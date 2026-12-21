'use strict';

class MissingPinkEntryError extends Error {
    constructor(platform, file) {
        super('Missing PinK platform entry: ' + platform + '/' + file);
        this.file = file;
    }
}

// Check the files selected for this host, not the source checkout or the list of encrypted module IDs.
function assertPinkBuildEntries(manifest, platform, hasFile) {
    const { contributes } = manifest;
    if (!contributes) return;
    for (const group of ['pinkBuildPlatforms', 'pinkBuildPlugins']) {
        const items = contributes[group];
        if (items === undefined) continue;
        if (!Array.isArray(items)) throw new Error('Expected an array for ' + platform + '/' + group);
        for (const item of items) {
            if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Invalid entry in ' + group);
            for (const field of ['config', 'hooks', 'editorHooks']) {
                if (!Object.hasOwn(item, field)) continue;
                const value = item[field];
                const file = typeof value === 'string' && value.replaceAll('\\', '/').replace(/^\.\//, '');
                if (!file || /[:\x00-\x1f]/.test(file) || file.split('/').some(part => !part || part === '.' || part === '..')) {
                    throw new Error('Invalid ' + group + ' ' + field + ' in ' + platform);
                }
                // A dot can be part of the module name, as in ./dist/pink.config.
                if (hasFile(file) || (!/\.(?:js|cjs)$/.test(file) && hasFile(file + '.js'))) continue;
                throw new MissingPinkEntryError(platform, file);
            }
        }
    }
    if (contributes.pinkConfiguration && /"%[^"%]+%"/.test(JSON.stringify(contributes.pinkConfiguration)) && !hasFile('package.nls.json')) {
        throw new MissingPinkEntryError(platform, 'package.nls.json');
    }
}

module.exports = { assertPinkBuildEntries, MissingPinkEntryError };

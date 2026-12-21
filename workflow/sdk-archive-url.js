function downloadRoot(base, variable = 'DOWNLOAD_BASE_URL') {
    const root = new URL(base);
    if (!['https:', 'ftps:'].includes(root.protocol) || root.username || root.password || root.search || root.hash) {
        throw new Error(variable + ' must be an anonymous HTTPS or FTPS directory URL');
    }
    const directory = decodeURIComponent(root.pathname);
    if (/[\\\x00-\x1f\x7f]/.test(directory) || /%2f/i.test(root.pathname)) {
        throw new Error('Invalid ' + variable + ' directory');
    }
    root.pathname = root.pathname.replace(/\/+$/, '') + '/';
    return root;
}

function sdkArchiveRoot(base, kind) {
    const directories = {
        nodejs: 'CocosSDK/', electron: 'pink/cli-sdk/', engine: 'pink/engine-sdk/',
        'npm-components': 'npm/component/', 'npm-parts': 'npm/component/',
    };
    if (!Object.hasOwn(directories, kind)) throw new Error(`Unknown SDK release target: ${kind}`);
    return new URL(directories[kind], downloadRoot(base));
}

function cliIconUrl(base) {
    if (!base) return '';
    const root = downloadRoot(base);
    return root.protocol === 'https:' ? new URL('pink/icons/cocos-icon-for-pink.png', root).href : '';
}

function sdkArchiveUrl(base, kind, name) {
    if (!base || !name) return '';
    if (!/\.zip$/i.test(name) || /[\\/\x00-\x1f]/.test(name)) throw new Error(`Invalid ${kind} ZIP filename`);
    return new URL(encodeURIComponent(name), sdkArchiveRoot(base, kind)).href;
}

function enginePartsFilename(releaseName, engineVersion) {
    const match = /^cocos-(?:cli|sdk)-((?:mac|win)-\d{12})-/.exec(releaseName);
    if (!match) return releaseName + '-npm-parts.zip';
    if (!engineVersion || !/^[\w.+-]+$/.test(engineVersion)) throw new Error('Invalid engine version for npm parts');
    return `cocos-engine-${match[1]}-${engineVersion}-npm-parts.zip`;
}

module.exports = { downloadRoot, sdkArchiveRoot, sdkArchiveUrl, cliIconUrl, enginePartsFilename };

function downloadRoot(base) {
    const root = new URL(base);
    if (!['https:', 'ftps:'].includes(root.protocol) || root.username || root.password || root.search || root.hash) {
        throw new Error('DOWNLOAD_BASE_URL must be an anonymous HTTPS or FTPS directory URL');
    }
    const directory = decodeURIComponent(root.pathname);
    if (/[\\\x00-\x1f\x7f]/.test(directory) || /%2f/i.test(root.pathname)) {
        throw new Error('Invalid DOWNLOAD_BASE_URL directory');
    }
    root.pathname = root.pathname.replace(/\/+$/, '') + '/';
    return root;
}

function sdkArchiveRoot(base, kind) {
    const directories = { nodejs: 'CocosSDK/', electron: 'pink/cli-sdk/', engine: 'pink/engine-sdk/', platformNpm: 'pink/npm/v1/' };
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

module.exports = { sdkArchiveRoot, sdkArchiveUrl, cliIconUrl };

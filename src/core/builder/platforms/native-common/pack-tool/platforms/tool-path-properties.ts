import * as fs from 'fs-extra';
import * as path from 'path';

function updateProperties(file: string, updates: Record<string, string | undefined>): void {
    const active = Object.entries(updates).filter((entry): entry is [string, string] => entry[1] !== undefined);
    if (!active.length) return;
    // Keep ownership separate from user properties; clear only unchanged injected lines.
    const ownershipFile = `${file}.cocos-tool-paths.json`;
    const owned: Record<string, string> = fs.existsSync(ownershipFile) ? fs.readJSONSync(ownershipFile) : {};
    const original = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    const eol = original.includes('\r\n') ? '\r\n' : '\n';
    let lines = original.split(/\r?\n/);
    for (const [key, value] of active) {
        const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const pattern = new RegExp(`^\\s*${escaped}\\s*[=:]`);
        if (!value) {
            if (owned[key]) lines = lines.filter(line => line !== owned[key]);
            delete owned[key];
            continue;
        }
        lines = lines.filter(line => !pattern.test(line));
        if (value) {
            // Java properties interpret backslashes and separators as escapes.
            const encoded = value.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/\r/g, '\\r').replace(/\n/g, '\\n');
            owned[key] = `${key}=${encoded}`;
            lines.push(owned[key]);
        }
    }
    const updated = lines.join(eol);
    if (updated !== original) fs.writeFileSync(file, updated);
    if (Object.keys(owned).length || fs.existsSync(ownershipFile)) fs.writeJSONSync(ownershipFile, owned);
}

/** Refresh only tool settings before Make, preserving unrelated generated/user properties. */
export function refreshToolPathProperties(root: string, options: { sdkPath?: string; ndkPath?: string }, android = true): void {
    updateProperties(path.join(root, 'local.properties'), {
        'sdk.dir': options.sdkPath,
        ...(android ? { 'ndk.dir': options.ndkPath } : {}),
    });
    const gradle = path.join(root, 'gradle.properties');
    if (android && options.ndkPath !== undefined && fs.existsSync(gradle)) {
        const source = options.ndkPath && path.join(options.ndkPath, 'source.properties');
        const version = source && fs.existsSync(source)
            ? fs.readFileSync(source, 'utf8').match(/^Pkg\.Revision\s*=\s*(.*)$/m)?.[1].trim() || ''
            : '';
        updateProperties(gradle, { PROP_NDK_PATH: options.ndkPath, PROP_NDK_VERSION: version });
    }
}

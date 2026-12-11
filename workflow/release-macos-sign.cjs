'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const MACHO_MAGICS = new Set([
    0xfeedface, // MH_MAGIC (32-bit big-endian)
    0xcefaedfe, // MH_CIGAM (32-bit little-endian)
    0xfeedfacf, // MH_MAGIC_64 (64-bit big-endian)
    0xcffaedfe, // MH_CIGAM_64 (64-bit little-endian)
]);

const FAT_BE_MAGICS = new Set([
    0xcafebabe, // FAT_MAGIC (32-bit)
    0xcafebabf, // FAT_MAGIC_64 (64-bit)
]);

const FAT_LE_MAGICS = new Set([
    0xbebafeca, // FAT_CIGAM (32-bit)
    0xbfbafeca, // FAT_CIGAM_64 (64-bit)
]);

const BUNDLE_EXTENSIONS = new Set(['.framework', '.app']);
const SKIPPED_DIR_NAMES = new Set(['.git']);
const SKIPPED_ROOT_RELATIVES = new Set(['packages/engine']);

const DEFAULT_SIGN_MAX_ATTEMPTS = 3;
const DEFAULT_SIGN_RETRY_DELAY_MS = 2000;

const RETRYABLE_CODESIGN_PATTERNS = [
    /timestamp/i,
    /timed?\s*out/i,
    /temporarily unavailable/i,
    /could not resolve host/i,
    /network/i,
    /connection reset/i,
];

async function isMachOBinary(filePath) {
    // Java .class files share the 0xCAFEBABE magic with universal Mach-O binaries.
    if (path.extname(filePath).toLowerCase() === '.class') {
        return false;
    }

    let handle;
    try {
        handle = await fs.open(filePath, 'r');
        const header = Buffer.alloc(8);
        const { bytesRead } = await handle.read(header, 0, 8, 0);
        if (bytesRead < 4) {
            return false;
        }
        const magic = header.readUInt32BE(0);
        if (MACHO_MAGICS.has(magic)) {
            return true;
        }
        if (bytesRead < 8) {
            return false;
        }
        if (FAT_BE_MAGICS.has(magic)) {
            const nfatArch = header.readUInt32BE(4);
            // Java class files encode minor/major version (>= 45) here; Fat Mach-O holds a small arch count.
            return nfatArch >= 1 && nfatArch <= 32;
        }
        if (FAT_LE_MAGICS.has(magic)) {
            const nfatArch = header.readUInt32LE(4);
            return nfatArch >= 1 && nfatArch <= 32;
        }
        return false;
    } catch {
        return false;
    } finally {
        if (handle) {
            await handle.close().catch(() => {});
        }
    }
}

function sortSigningTargets(targets) {
    return [...new Set(targets)].sort((a, b) => {
        const depthDiff = b.split(path.sep).length - a.split(path.sep).length;
        if (depthDiff !== 0) {
            return depthDiff;
        }
        return a.localeCompare(b);
    });
}

/**
 * Recursively scan a release directory for all Mach-O binaries and nested
 * macOS bundles (.framework / .app) that require code signing, ordered
 * deepest-first as required by Apple codesign.
 */
async function findNativeBinaries(extensionDir) {
    const resolvedRoot = path.resolve(extensionDir);
    try {
        const rootStat = await fs.stat(resolvedRoot);
        if (!rootStat.isDirectory()) {
            return [];
        }
    } catch {
        return [];
    }

    const targets = [];

    async function walk(dirPath) {
        const entries = await fs.readdir(dirPath, { withFileTypes: true });
        let foundInside = false;

        for (const entry of entries) {
            if (entry.isSymbolicLink()) {
                continue;
            }
            const fullPath = path.join(dirPath, entry.name);
            if (entry.isDirectory()) {
                if (SKIPPED_DIR_NAMES.has(entry.name)) {
                    continue;
                }
                const rel = path.relative(resolvedRoot, fullPath).split(path.sep).join('/');
                if (SKIPPED_ROOT_RELATIVES.has(rel)) {
                    continue;
                }
                const childFound = await walk(fullPath);
                if (childFound) {
                    foundInside = true;
                    if (BUNDLE_EXTENSIONS.has(path.extname(entry.name))) {
                        targets.push(fullPath);
                    }
                }
            } else if (entry.isFile()) {
                if (await isMachOBinary(fullPath)) {
                    targets.push(fullPath);
                    foundInside = true;
                }
            }
        }

        return foundInside;
    }

    await walk(resolvedRoot);
    return sortSigningTargets(targets);
}

function getCodesignErrorOutput(error) {
    const parts = [
        error && error.message,
        error && error.stderr ? String(error.stderr) : '',
        error && error.stdout ? String(error.stdout) : '',
    ].filter(Boolean);
    return parts.join('\n');
}

function isRetryableCodesignError(error) {
    const text = getCodesignErrorOutput(error);
    return RETRYABLE_CODESIGN_PATTERNS.some(pattern => pattern.test(text));
}

function defaultSleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Sign a single native Mach-O binary or macOS bundle with Hardened Runtime
 * and a secure timestamp, retrying transient TSA/network failures.
 */
async function signBinaryFile(filePath, identity, options = {}) {
    const maxAttempts = options.maxAttempts ?? DEFAULT_SIGN_MAX_ATTEMPTS;
    const retryDelayMs = options.retryDelayMs ?? DEFAULT_SIGN_RETRY_DELAY_MS;
    const execFile = options.execFileSync ?? execFileSync;
    const sleep = options.sleep ?? defaultSleep;
    const label = options.rootDir ? path.relative(options.rootDir, filePath) : path.basename(filePath);
    const args = ['--force', '--timestamp', '--options', 'runtime', '--sign', identity, filePath];

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            console.log(`Signing: ${label}`);
            execFile('codesign', args, { stdio: 'pipe' });
            console.log(`Signing completed: ${label}`);
            return;
        } catch (error) {
            const detail = getCodesignErrorOutput(error);
            if (attempt < maxAttempts && isRetryableCodesignError(error)) {
                const waitMs = retryDelayMs * attempt;
                console.warn(`Codesign attempt ${attempt}/${maxAttempts} failed for ${label} (retrying in ${waitMs}ms): ${detail}`);
                await sleep(waitMs);
                continue;
            }
            console.error(`Failed to sign ${label}:`, detail);
            throw error;
        }
    }
}

/**
 * Deduplicate targets before copying into a notarization staging archive:
 * when a bundle directory (.framework / .app) is already included, omit its
 * descendants so the bundle is copied once with symlinks preserved.
 */
function selectNotarizationTargets(targets) {
    const unique = [...new Set(targets.map(target => path.resolve(target)))];
    unique.sort((a, b) => a.length - b.length || a.localeCompare(b));

    const selected = [];
    for (const candidate of unique) {
        const coveredByParent = selected.some(parent =>
            candidate.startsWith(parent + path.sep)
        );
        if (!coveredByParent) {
            selected.push(candidate);
        }
    }
    return selected;
}

module.exports = {
    isMachOBinary,
    findNativeBinaries,
    signBinaryFile,
    isRetryableCodesignError,
    selectNotarizationTargets,
    sortSigningTargets,
};

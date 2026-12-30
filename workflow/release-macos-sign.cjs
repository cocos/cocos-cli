'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const childProcess = require('node:child_process');
const { filterArchiveAdb, generateToolArchive } = require('./host-tools');

const MACHO_BE_MAGICS = new Set([
    0xfeedface, // MH_MAGIC (32-bit big-endian)
    0xfeedfacf, // MH_MAGIC_64 (64-bit big-endian)
]);

const MACHO_LE_MAGICS = new Set([
    0xcefaedfe, // MH_CIGAM (32-bit little-endian)
    0xcffaedfe, // MH_CIGAM_64 (64-bit little-endian)
]);

const FAT_MAGIC = 0xcafebabe; // 32-bit fat header (big-endian)
const FAT_CIGAM = 0xbebafeca; // 32-bit fat header (little-endian)
const FAT_MAGIC_64 = 0xcafebabf; // 64-bit fat header (big-endian)
const FAT_CIGAM_64 = 0xbfbafeca; // 64-bit fat header (little-endian)

// Signable Mach-O image file types from <mach-o/loader.h>.
// Relocatable object files (MH_OBJECT = 1), core files (4), and dSYM (10) are excluded.
const SIGNABLE_MACHO_FILETYPES = new Set([
    2, // MH_EXECUTE
    5, // MH_PRELOAD
    6, // MH_DYLIB
    7, // MH_DYLINKER
    8, // MH_BUNDLE
]);

const MACHO_HEADER_MIN_BYTES = 16;
const MAX_FAT_ARCH_COUNT = 32;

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

function isSignableSingleMachOHeader(header) {
    if (header.length < MACHO_HEADER_MIN_BYTES) {
        return false;
    }
    const magic = header.readUInt32BE(0);
    if (MACHO_BE_MAGICS.has(magic)) {
        return SIGNABLE_MACHO_FILETYPES.has(header.readUInt32BE(12));
    }
    if (MACHO_LE_MAGICS.has(magic)) {
        return SIGNABLE_MACHO_FILETYPES.has(header.readUInt32LE(12));
    }
    return false;
}

async function isSignableFatMachO(handle, magic, header, fileSize) {
    const is64 = magic === FAT_MAGIC_64 || magic === FAT_CIGAM_64;
    const isLE = magic === FAT_CIGAM || magic === FAT_CIGAM_64;
    const nfatArch = isLE ? header.readUInt32LE(4) : header.readUInt32BE(4);
    if (nfatArch < 1 || nfatArch > MAX_FAT_ARCH_COUNT) {
        return false;
    }

    const entrySize = is64 ? 32 : 20;
    const tableSize = nfatArch * entrySize;
    if (8 + tableSize > fileSize) {
        return false;
    }

    const table = Buffer.alloc(tableSize);
    const { bytesRead } = await handle.read(table, 0, tableSize, 8);
    if (bytesRead < tableSize) {
        return false;
    }

    const sliceHeader = Buffer.alloc(MACHO_HEADER_MIN_BYTES);
    for (let i = 0; i < nfatArch; i++) {
        const entryOffset = i * entrySize;
        let sliceOffset;
        if (is64) {
            const rawOffset = isLE
                ? table.readBigUInt64LE(entryOffset + 8)
                : table.readBigUInt64BE(entryOffset + 8);
            if (rawOffset > BigInt(Number.MAX_SAFE_INTEGER)) {
                return false;
            }
            sliceOffset = Number(rawOffset);
        } else {
            sliceOffset = isLE
                ? table.readUInt32LE(entryOffset + 8)
                : table.readUInt32BE(entryOffset + 8);
        }

        if (sliceOffset + MACHO_HEADER_MIN_BYTES > fileSize) {
            return false;
        }
        const readResult = await handle.read(sliceHeader, 0, MACHO_HEADER_MIN_BYTES, sliceOffset);
        if (readResult.bytesRead < MACHO_HEADER_MIN_BYTES || !isSignableSingleMachOHeader(sliceHeader)) {
            return false;
        }
    }

    return true;
}

async function isMachOBinary(filePath) {
    // Java .class files share the 0xCAFEBABE magic with universal Mach-O binaries.
    if (path.extname(filePath).toLowerCase() === '.class') {
        return false;
    }

    let handle;
    try {
        handle = await fs.open(filePath, 'r');
        const stat = await handle.stat();
        if (stat.size < MACHO_HEADER_MIN_BYTES) {
            return false;
        }
        const header = Buffer.alloc(MACHO_HEADER_MIN_BYTES);
        const { bytesRead } = await handle.read(header, 0, MACHO_HEADER_MIN_BYTES, 0);
        if (bytesRead < MACHO_HEADER_MIN_BYTES) {
            return false;
        }
        const magic = header.readUInt32BE(0);
        if (MACHO_BE_MAGICS.has(magic) || MACHO_LE_MAGICS.has(magic)) {
            return isSignableSingleMachOHeader(header);
        }
        if (magic === FAT_MAGIC || magic === FAT_CIGAM || magic === FAT_MAGIC_64 || magic === FAT_CIGAM_64) {
            return await isSignableFatMachO(handle, magic, header, stat.size);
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
 * Recursively scan a release directory for all signable Mach-O binaries and nested
 * macOS bundles (.framework / .app) that require code signing, ordered
 * deepest-first as required by Apple codesign.
 */
async function findNativeBinaries(extensionDir, { archives, platformsDir = path.join(extensionDir, 'packages/platforms') } = {}) {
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
                if (archives && /\.zip$/i.test(entry.name)) {
                    const relative = path.relative(platformsDir, fullPath).split(path.sep).join('/');
                    if (/^(?!\.\.\/)[^/]+\/tools\//.test(relative)) archives.push(fullPath);
                }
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
    const execFile = options.execFileSync ?? childProcess.execFileSync;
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

function hasDeveloperSignature(file) {
    const verification = childProcess.spawnSync('codesign', ['--verify', '--strict', file]);
    if (verification.status !== 0) return false;
    const details = childProcess.spawnSync('codesign', ['--display', '--verbose=4', file], { encoding: 'utf8' });
    return details.status === 0 && /^Authority=Developer ID Application:/m.test(details.stderr);
}

async function signPlatformBinaries(plugin, binaries, identity) {
    for (const file of binaries) {
        // Keep a vendor's valid signature on bundled tools. Always sign the Node loaders here.
        if (path.extname(file) !== '.node' && hasDeveloperSignature(file)) continue;
        await signBinaryFile(file, identity, { rootDir: plugin });
        if (!hasDeveloperSignature(file)) {
            throw new Error('Expected a valid Developer ID Application signature on ' + path.relative(plugin, file));
        }
    }
}

// Only the staged tool ZIP is modified. Never extract a ZIP path to disk.
// Give each binary its own directory so names cannot collide across partners.
async function signToolArchive(file, workspace, signed, identity) {
    const zip = await require('jszip').loadAsync(await fs.readFile(file));
    // Raw npm plugins may still contain other hosts and AppleDouble metadata.
    filterArchiveAdb(zip, file, 'darwin');
    let modified = false;
    for (const entry of Object.values(zip.files)) {
        if (entry.dir || /\.class$/i.test(entry.name)) continue;
        const bytes = await entry.async('nodebuffer');
        const magic = bytes.length >= 4 && bytes.readUInt32BE(0);
        const fat = [FAT_MAGIC, FAT_CIGAM, FAT_MAGIC_64, FAT_CIGAM_64].includes(magic);
        const adb = /(?:^|\/)node_modules\/adb-driver\/bin\/mac\/adb$/.test(entry.name);
        if (!adb && !fat && !isSignableSingleMachOHeader(bytes)) continue;

        const directory = await fs.mkdtemp(path.join(workspace, 'tool-'));
        const target = path.join(directory, path.posix.basename(entry.name).replace(/[^a-zA-Z0-9_.-]/g, '_'));
        await fs.writeFile(target, bytes, { mode: 0o755, flag: 'wx' });
        if (!await isMachOBinary(target)) {
            if (adb) throw new Error('Invalid macOS adb in ' + file);
            continue;
        }
        console.log('Checking archived binary: ' + path.basename(file) + ' / ' + entry.name);
        await signPlatformBinaries(workspace, [target], identity);
        zip.file(entry.name, await fs.readFile(target), {
            date: entry.date, comment: entry.comment, unixPermissions: 0o100755, createFolders: false,
        });
        signed.push(target);
        modified = true;
    }
    if (modified) await fs.writeFile(file, await generateToolArchive(zip, file));
}

// Submit the very same signed files with the loose binaries in one request.
// The temporary copies must be gone before the release directory is packaged.
async function signArchivesAndNotarize(root, binaries, archives, identity, { notarize, required = false }) {
    const workspace = archives.length ? await fs.mkdtemp(path.join(root, 'platform-tools-')) : undefined;
    const signed = [];
    try {
        for (const archive of archives) {
            try {
                await signToolArchive(archive, workspace, signed, identity);
            } catch (error) {
                throw new Error('Failed to sign ' + path.relative(root, archive) + ': ' + error.message, { cause: error });
            }
        }
        const targets = [...binaries, ...signed];
        if (notarize && targets.length) await notarizeNativeBinaries(root, targets, { required });
    } finally {
        if (workspace) await fs.rm(workspace, { recursive: true, force: true });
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

function hasNotarizationCredentials(env) {
    return ['APPLE_ID', 'APPLE_PASSWORD', 'APPLE_TEAM_ID'].every(name => env[name]?.trim());
}

async function notarizeNativeBinaries(extensionDir, binaryFiles, { required = false } = {}) {
    if (!hasNotarizationCredentials(process.env)) {
        if (required) throw new Error('Missing Apple notarization credentials');
        console.log('Skipping notarization (not configured)');
        return;
    }
    const { APPLE_ID: appleId, APPLE_PASSWORD: appPassword, APPLE_TEAM_ID: teamId } = process.env;
    const { create7ZipArchive } = require('./utils');
    console.log('Starting notarization for native binaries...');
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'cocos-notarize-'));
    const tempZipPath = path.join(workspace, 'binaries.zip');
    const tempDir = path.join(workspace, 'files');

    try {
        await fs.mkdir(tempDir);
        const notarizationTargets = selectNotarizationTargets(binaryFiles);
        for (const binaryFile of notarizationTargets) {
            const relativePath = path.relative(extensionDir, binaryFile);
            const targetPath = path.join(tempDir, relativePath);
            await fs.mkdir(path.dirname(targetPath), { recursive: true });
            await fs.cp(binaryFile, targetPath, { recursive: true, verbatimSymlinks: true });
        }

        await create7ZipArchive(tempDir, tempZipPath, {
            compressionLevel: 9,
            format: 'zip',
            exclude: ['*.DS_Store'],
            preserveSymlinks: true
        });

        console.log('Submitting notarization request...');
        // Never include the password-bearing command line in an exception or CI log.
        const result = childProcess.spawnSync('xcrun', ['notarytool', 'submit', tempZipPath, '--apple-id', appleId,
            '--password', appPassword, '--team-id', teamId, '--wait', '--output-format', 'json'],
        { stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8', timeout: 6000000 });
        if (result.status !== 0) throw new Error('notarytool failed: ' + (result.error?.code ?? result.signal ?? result.status));

        let status;
        try { status = JSON.parse(result.stdout).status; } catch { throw new Error('Invalid notarytool response'); }
        if (status !== 'Accepted') throw new Error('notarytool status: ' + status);
        console.log('Native binary notarization completed');
    } catch (error) {
        throw new Error('Notarization failed: ' + error.message, { cause: error });
    } finally {
        await fs.rm(workspace, { recursive: true, force: true });
    }
}

module.exports = {
    hasNotarizationCredentials,
    notarizeNativeBinaries,
    isMachOBinary,
    findNativeBinaries,
    signBinaryFile,
    signPlatformBinaries,
    signArchivesAndNotarize,
    isRetryableCodesignError,
    selectNotarizationTargets,
    sortSigningTargets,
};

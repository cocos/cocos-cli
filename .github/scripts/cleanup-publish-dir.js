#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const { createHash } = require('node:crypto');
const { enginePartsFilename } = require('../../workflow/sdk-archive-url');

function readRecord(file) {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > 64 * 1024) return;
    // A busy receipt must keep its release directory intact for the next cleanup.
    const contents = fs.readFileSync(file, 'utf8');
    try { return JSON.parse(contents); } catch { return undefined; }
}

function npmArchiveFiles(publishDir, name, type, zipFilename) {
    const record = readRecord(path.join(publishDir, name, type + '.json'));
    if (record?.zipFilename !== zipFilename || !/^[a-f0-9]{64}$/.test(record.zipSha256)) return [];
    const archive = path.join(publishDir, zipFilename);
    if (!fs.lstatSync(archive, { throwIfNoEntry: false })?.isFile()) return [];
    const hash = createHash('sha256');
    const file = fs.openSync(archive, 'r');
    try {
        const buffer = Buffer.alloc(1024 * 1024);
        for (let bytes = fs.readSync(file, buffer); bytes; bytes = fs.readSync(file, buffer)) hash.update(buffer.subarray(0, bytes));
    } finally {
        fs.closeSync(file);
    }
    if (hash.digest('hex') !== record.zipSha256) return [];
    const files = [zipFilename];
    const infoFilename = zipFilename.replace(/\.zip$/, '.json');
    const receipt = readRecord(path.join(publishDir, infoFilename));
    // A retry needs the ZIP to verify ownership of its receipt.
    if (receipt?.zipFilename === zipFilename && receipt.zipSha256 === record.zipSha256) files.unshift(infoFilename);
    return files;
}

// Only completed releases with matching metadata are eligible for cleanup.
function releaseGroups(publishDir) {
    const entries = new Map(fs.readdirSync(publishDir, { withFileTypes: true }).map(item => [item.name, item]));
    const groups = [];
    for (const [name, entry] of entries) {
        const match = /^cocos-(cli|sdk)-(win|mac)-(?:\d{8}|\d{12})-(.+)$/.exec(name);
        if (!match || !entry.isDirectory() || entry.isSymbolicLink()) continue;
        const [, kind, host, version] = match;
        const dir = path.join(publishDir, name);
        try {
            const info = path.join(dir, `cli-info-${host}.json`);
            const stat = fs.lstatSync(info);
            if (!stat.isFile()) continue;
            const cli = JSON.parse(fs.readFileSync(info, 'utf8'));
            if (cli.version !== version || cli.releaseType !== (kind === 'cli' ? 'nodejs' : 'electron')
                || cli.platform !== (host === 'win' ? 'win32' : 'darwin')) continue;
            const engine = JSON.parse(fs.readFileSync(path.join(dir, `engine-info-${host}.json`), 'utf8'));
            const files = [];
            if (/^sha256:[a-f0-9]{64}$/.test(cli.hash)) {
                files.push(name + '.zip');
                // Only claim the MD5 sidecar written by the release workflow.
                const sidecar = name + '.txt';
                if (entries.get(sidecar)?.isFile() && fs.statSync(path.join(publishDir, sidecar)).size === 32
                    && /^[a-f0-9]{32}$/.test(fs.readFileSync(path.join(publishDir, sidecar), 'utf8'))) {
                    files.push(sidecar);
                }
            }
            if (/^[a-f0-9]{64}$/.test(engine.sha256)) {
                files.push(`cocos-engine-sdk-${engine.engineVersion}-${engine.platform}-${engine.arch}-node${engine.nodeAbi}-${engine.sha256}.zip`);
            }
            // Resolve only direct, regular children from the directory listing.
            groups.push({ mtime: stat.mtimeMs, name, engineVersion: engine.engineVersion, files: files.filter(file => entries.get(file)?.isFile()) });
        } catch {
            // Leave incomplete or unrecognized releases alone.
        }
    }
    return groups.sort((a, b) => b.mtime - a.mtime);
}

function cleanupOldPublishFiles(publishDir, keepCount = 6) {
    try {
        if (!Number.isSafeInteger(keepCount) || keepCount < 0) throw new Error('Invalid release retention count');
        fs.mkdirSync(publishDir, { recursive: true });
        if (!fs.lstatSync(publishDir).isDirectory()) throw new Error('Expected a release directory');
        const retained = new Set();
        const obsolete = new Set();
        // Keep each directory with its ZIPs, including Engine ZIPs shared by multiple targets.
        for (const [index, { name, files, engineVersion }] of releaseGroups(publishDir).entries()) {
            const target = index < keepCount ? retained : obsolete;
            for (const file of files) target.add(file);
            if (target === obsolete) {
                for (const file of npmArchiveFiles(publishDir, name, 'npm-components', name + '-npm-components.zip')) target.add(file);
                if (typeof engineVersion === 'string' && /^[\w.+-]+$/.test(engineVersion)) {
                    for (const file of npmArchiveFiles(publishDir, name, 'npm-parts', enginePartsFilename(name, engineVersion))) target.add(file);
                }
            }
            // Keep the ownership records until all related archives have been removed.
            target.add(name);
        }
        for (const name of obsolete) {
            if (retained.has(name)) continue;
            const file = path.join(publishDir, name);
            const stat = fs.lstatSync(file);
            if (stat.isDirectory() && !name.endsWith('.zip')) fs.rmSync(file, { recursive: true });
            else if (stat.isFile() && /(?:\.zip|\.txt|-npm-(?:components|parts)\.json)$/.test(name)) fs.unlinkSync(file);
            else continue;
            console.log('已清理旧发布产物 ' + name);
        }
    } catch (error) {
        console.log('清理旧发布产物失败，继续执行发布 ' + error.message);
    }
}

/**
 * 主函数
 */
function main() {
    const publishDir = process.argv[2] || process.env.PUBLISH_DIR || 'e2e/server/.publish';
    const keepCount = parseInt(process.argv[3] || process.env.KEEP_COUNT || '6', 10);
    
    console.log(`🧹 开始清理发布目录: ${publishDir}`);
    console.log(`📊 保留数量: ${keepCount}\n`);
    
    cleanupOldPublishFiles(publishDir, keepCount);
}

// 运行
if (require.main === module) {
    main();
}

module.exports = {
    cleanupOldPublishFiles,
};


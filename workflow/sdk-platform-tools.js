/* Validate cached platform tools before allowing the downloader to reuse them. */
const fs = require('node:fs');
const path = require('node:path');
const { assertToolDirectory, inventory, writeManifest } = require('./tool-integrity');
function inventoryDifference(expected, actual) {
    if (!Array.isArray(expected)) return 'missing inventory';
    const before = new Map(expected.map(file => [file.path, file]));
    const after = new Map(actual.map(file => [file.path, file]));
    for (const [name, file] of before) {
        if (!after.has(name)) return 'missing file: ' + name;
        for (const field of ['link', 'size', 'mode', 'sha256']) {
            if (file[field] !== after.get(name)[field]) return name + ': ' + field + ' changed (' + file[field] + ' -> ' + after.get(name)[field] + ')';
        }
    }
    for (const name of after.keys()) if (!before.has(name)) return 'unexpected file: ' + name;
    return null;
}
async function prepare(downloader, output = process.env.GITHUB_OUTPUT, minimal = process.env.MINIMAL_DOWNLOAD_TOOLS === 'true') {
    const started = Date.now();
    const root = path.resolve(downloader.toolsDir);
    assertToolDirectory(downloader.projectRoot, root);
    // Test SDKs may omit optional platform packagers; cache modes must not mix.
    downloader.minimal = minimal;
    const mode = minimal ? 'minimal' : 'full';
    const manifestFile = path.join(root, '.sdk-tool-integrity.json');
    let previous = {};
    try { previous = JSON.parse(fs.readFileSync(manifestFile, 'utf8')); } catch { /* Cold or invalid cache. */ }
    const records = {}, counts = { reused: 0, downloaded: 0, failed: 0 };
    const processTool = downloader.processTool.bind(downloader);
    downloader.processTool = async (tool, index, total) => {
        const target = path.resolve(root, tool.dist);
        // Only a configured direct child of this workspace's tools directory can be replaced.
        if (path.dirname(target) !== root) throw Error('Invalid tool destination');
        assertToolDirectory(downloader.projectRoot, target);
        let valid = false, cachedFiles, reason;
        try {
            if (previous.schemaVersion !== 1 || previous.mode !== mode || previous.platform !== process.platform || previous.arch !== process.arch) reason = 'cache schema, mode or platform mismatch';
            else if (previous.tools?.[tool.dist]?.url !== tool.url || downloader.manifest?.[tool.dist]?.url !== tool.url) reason = 'tool URL or download record mismatch';
            else reason = inventoryDifference(previous.tools[tool.dist].files, cachedFiles = await inventory(target));
            valid = !reason;
        } catch (error) { reason = error.message; }
        if (!valid) {
            console.log('[Platform tools] Rebuild ' + tool.dist + ': ' + reason);
            // Pinned downloaders replace only after verification. Older candidates need a cold directory.
            if (!tool.sha256 && fs.existsSync(target)) {
                assertToolDirectory(downloader.projectRoot, target);
                fs.rmSync(target, { recursive: true, force: true });
            }
            delete downloader.manifest[tool.dist];
        }
        const result = await processTool(tool, index, total);
        if (!result.success) { counts.failed++; return result; }
        // A newly required entry can invalidate a previously consistent cache inventory.
        const reused = valid && result.skipped;
        records[tool.dist] = { url: tool.url, files: reused ? cachedFiles : await inventory(target) };
        if (reused) counts.reused++; else counts.downloaded++;
        return result;
    };
    await downloader.run();
    if (counts.failed || !Object.keys(records).length) throw Error('Incomplete platform tools; refusing to save cache');
    assertToolDirectory(downloader.projectRoot, root);
    writeManifest(manifestFile, JSON.stringify({ schemaVersion: 1, mode, platform: process.platform, arch: process.arch, tools: records }));
    const durationMs = Date.now() - started;
    console.log('[Platform tools] ' + JSON.stringify({ ...counts, durationMs }));
    if (output) fs.appendFileSync(output, `changed=${counts.downloaded > 0}\n`);
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
        `### Platform tools\n\nReused: ${counts.reused}; downloaded: ${counts.downloaded}; elapsed: ${(durationMs / 1000).toFixed(1)} seconds.\n`);
    return { ...counts, durationMs };
}
if (require.main === module) {
    const candidate = path.resolve(process.argv[2]);
    process.env.COCOS_STRICT_TOOL_DOWNLOADS = 'true';
    const { ToolDownloader } = require(path.join(candidate, 'workflow/download-tools.js'));
    prepare(new ToolDownloader()).catch(error => { console.error(error); process.exitCode = 1; });
}
module.exports = { inventory, inventoryDifference, prepare };

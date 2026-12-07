const fs = require('node:fs/promises');
const path = require('node:path');
const { copy } = require('fs-extra');
const { globby } = require('globby');
const { getToolsForPlatform, platformVariantToolDirs } = require('./download-tools');

const privateFiles = ['**/.npmrc', '**/.env', '**/.env.*', 'workflow/test/**', 'workflow/*.test.cjs'];
const toolsDir = 'static/tools';
const toolManifestPath = `${toolsDir}/manifest.json`;
const platformsDir = 'packages/platforms';
const platformRuntimeDirs = ['dist', 'static', 'i18n', 'tools', 'webgame'];
const platformPatterns = [...platformRuntimeDirs.map(dir => `${dir}/**`), 'node_modules/**', 'package.json', 'README*', 'LICENSE*', 'NOTICE*']
    .map(pattern => `${platformsDir}/*/${pattern}`);
const platformSourceMapPatterns = platformRuntimeDirs.map(dir => `${platformsDir}/*/${dir}/**/*.{cjs,css,js,jsx,mjs,ts,tsx}.map`);
const inlineSourceMap = /^[\t ]*\/\/[#@][\t ]*sourceMappingURL[\t ]*=[\t ]*data:[^\r\n]*$|\/\*[#@][\t ]*sourceMappingURL[\t ]*=[\t ]*data:[^*\r\n]*\*\/[\t ]*$/gm;

async function collectReleaseFiles(rootDir, ignore, platform = process.platform) {
    ignore = [...ignore, ...privateFiles];
    const tools = getToolsForPlatform(platform);
    const toolPatterns = tools.flatMap(({ dist }) => [`${toolsDir}/${dist}`, `${toolsDir}/${dist}/**`]);
    const options = { cwd: rootDir, dot: true, onlyFiles: true, expandDirectories: false, ignore };
    const projectIgnore = [...ignore, `${toolsDir}/**`, `${platformsDir}/**`, 'packages/engine/**', '.temp/**', 'temp/engine-sdk/**', 'config.local.json'];
    const [projectFiles, toolFiles, platformFiles] = await Promise.all([
        globby(['**/*'], { ...options, ignore: projectIgnore }),
        globby([...toolPatterns, toolManifestPath], options),
        globby(platformPatterns, { ...options, ignore: [...ignore, ...platformSourceMapPatterns] }),
    ]);
    const files = [...projectFiles, ...toolFiles, ...platformFiles];
    const sourceManifest = toolFiles.includes(toolManifestPath)
        ? JSON.parse(await fs.readFile(path.join(rootDir, toolManifestPath), 'utf8')) : {};
    const installed = new Set(toolFiles.map(file => file.split('/')[2]));
    const toolManifest = {};
    for (const { dist, url } of tools) {
        if (!installed.has(dist)) continue;
        const record = sourceManifest[dist];
        if (platformVariantToolDirs.has(dist) && record?.url !== url) {
            throw new Error(`Tool ${dist} has no matching download record for ${platform}. Check the setup:dev tool download log.`);
        }
        if (record) toolManifest[dist] = record;
    }
    return { files, toolManifest };
}

async function copyReleaseFile(source, destination, file) {
    if (file.startsWith(`${platformsDir}/`) && platformRuntimeDirs.includes(file.split('/', 4)[3]) && /\.(?:[cm]?js|css)$/i.test(file)) {
        const text = await fs.readFile(source, 'utf8');
        const contents = text.replace(inlineSourceMap, '');
        if (contents !== text) {
            const { mode } = await fs.stat(source);
            await fs.writeFile(destination, contents, { mode: mode & 0o777 });
            return;
        }
    }
    await copy(source, destination);
}

// npm install and rebuild may add files that weren't present during the initial scan.
// Never traverse workspace links or alter a verified embedded Engine SDK.
async function removePrivateReleaseFiles(dir) {
    const files = await globby(privateFiles, {
        cwd: dir, dot: true, caseSensitiveMatch: false, followSymbolicLinks: false, expandDirectories: false,
    });
    for (const file of files) {
        if (file.startsWith('packages/engine/')) throw new Error('Private configuration in Engine SDK: ' + file);
        await fs.unlink(path.join(dir, file));
    }
}

// setup-dev writes references to the temporary Engine SDK into the developer's workspace.
// Restore the original bytes even if the build subprocess exits unsuccessfully.
async function withTemporaryCcDeclaration(root, build) {
    const file = path.join(root, 'packages/cc-module/cc.d.ts');
    const stat = await fs.lstat(file).catch(error => {
        if (error.code !== 'ENOENT') throw error;
    });
    if (stat && !stat.isFile()) throw new Error('Expected a regular cc declaration file: ' + file);
    const original = stat && await fs.readFile(file);
    try {
        await build();
    } finally {
        if (original) await fs.writeFile(file, original);
        else await fs.rm(file, { force: true });
    }
}

module.exports = { collectReleaseFiles, copyReleaseFile, removePrivateReleaseFiles, withTemporaryCcDeclaration, toolManifestPath };

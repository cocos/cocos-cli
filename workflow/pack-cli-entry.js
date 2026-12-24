/**
 * 单独打 npm 命令入口包（只有 entry + commander/tar）。
 * 不跑组件 registry，也不挂进 pack:cli-components / 旧 dailybuild（release、pack:*-sdk）。
 */
'use strict';

const path = require('node:path');
const { parseArgs } = require('node:util');
const { planCliComponents, packEntry, cliRevision, requirePublishedRevision } = require('./pack-cli-components');

const asRegistry = (value) => {
    if (!value) return undefined;
    return /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : path.resolve(value);
};

/** 一份按机器分开的入口标记。键是 darwin、win32，或 darwin-arm64 这种 <系统>-<架构>。 */
function readEntryPlatforms(file) {
    const platforms = JSON.parse(require('node:fs').readFileSync(file, 'utf8'));
    if (!platforms || typeof platforms !== 'object' || Array.isArray(platforms)) throw new Error(`${file} must be an object of host releases`);
    return platforms;
}

async function packCliEntry(options) {
    const source = options.source || path.join(__dirname, '..');
    const output = path.resolve(options.output || path.join(source, '.publish', 'cli-registry'));
    const planned = await planCliComponents({ source, platforms: options.platforms, dryRun: Boolean(options.dryRun),
        preparedRelease: options.preparedRelease, platformLockSha256: options.platformLockSha256 });
    if (options.dryRun) {
        return { cliVersion: planned.version, output, dryRun: true };
    }
    const revision = await cliRevision(planned, options.platformLockSha256);
    // 按机器分开的入口里，别的机器的修订号往往不在这台机器的输出目录里
    if (!options.allowUnpublished && !options.entryPlatforms) await requirePublishedRevision(output, planned, revision);
    const platforms = options.entryPlatforms ? readEntryPlatforms(options.entryPlatforms) : undefined;
    const entry = await packEntry({
        planned, revision,
        registry: asRegistry(options.registry),
        engineRegistry: asRegistry(options.engineRegistry),
        name: options.name, version: options.packageVersion, output, force: options.force,
        platforms,
    });
    return { cliVersion: planned.version, revision, output, entry };
}

async function main() {
    const { values } = parseArgs({ options: {
        source: { type: 'string' }, output: { type: 'string' }, registry: { type: 'string' },
        'engine-registry': { type: 'string' }, name: { type: 'string' }, 'package-version': { type: 'string' },
        platforms: { type: 'string' }, 'entry-platforms': { type: 'string' }, 'allow-unpublished': { type: 'boolean' }, force: { type: 'boolean' },
        'dry-run': { type: 'boolean' }, help: { type: 'boolean' },
    } });
    if (values.help) {
        console.log('node workflow/pack-cli-entry.js [--source CLI] [--output DIRECTORY] [--registry URL] [--engine-registry URL]\n'
            + '    [--name NAME] [--package-version VERSION] [--platforms DIRECTORY] [--entry-platforms FILE]\n'
            + '    [--allow-unpublished] [--force] [--dry-run]\n'
            + 'Builds only the npm command-entry tarball (npm/<name>-<version>.tgz) under the output directory.\n'
            + 'The components of this revision must already be published in the output directory (npm run pack:cli-components),\n'
            + '    with the archive of the runtime in it: the entry looks for exactly that revision.\n'
            + '    --allow-unpublished skips the check when they are published or stored elsewhere.\n'
            + 'A tarball of the same name with other contents is not replaced unless --force is given.\n'
            + 'Separate from pack:cli-components so existing dailybuild / release / pack:*-sdk flows stay unchanged.\n'
            + '--registry and --engine-registry are written into cli-entry.json as default download sources.\n'
            + '--entry-platforms writes one revision and download source per host, for a release whose Mac and Windows registries differ.\n'
            + '--name is both the npm package name and the CLI command name (default: package.json name / cocos).\n'
            + '--package-version overrides the npm package version when it should differ from the CLI version.');
        return;
    }
    const root = path.join(__dirname, '..');
    const summary = await packCliEntry({
        source: values.source || root,
        output: values.output || path.join(root, '.publish', 'cli-registry'),
        registry: values.registry, engineRegistry: values['engine-registry'],
        name: values.name, packageVersion: values['package-version'],
        platforms: values.platforms, entryPlatforms: values['entry-platforms'], dryRun: values['dry-run'],
        allowUnpublished: values['allow-unpublished'], force: values.force,
    });
    console.log(JSON.stringify(summary, null, 2));
}

if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { packCliEntry };

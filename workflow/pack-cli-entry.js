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

async function packCliEntry(options) {
    const source = options.source || path.join(__dirname, '..');
    const output = path.resolve(options.output || path.join(source, '.publish', 'cli-registry'));
    // 入口只要修订号；加密的平台包不进修订号，设了 COCOS_NPM_URL 也不去下载平台发布
    const planned = await planCliComponents({ source, platforms: options.platforms, dryRun: Boolean(options.dryRun), platformPackages: false });
    if (options.dryRun) {
        return { cliVersion: planned.version, output, dryRun: true };
    }
    const revision = await cliRevision(planned);
    if (!options.allowUnpublished) await requirePublishedRevision(output, planned, revision);
    const entry = await packEntry({
        planned, revision,
        registry: asRegistry(options.registry),
        engineRegistry: asRegistry(options.engineRegistry),
        name: options.name, version: options.packageVersion, output, force: options.force,
    });
    return { cliVersion: planned.version, revision, output, entry };
}

async function main() {
    const { values } = parseArgs({ options: {
        source: { type: 'string' }, output: { type: 'string' }, registry: { type: 'string' },
        'engine-registry': { type: 'string' }, name: { type: 'string' }, 'package-version': { type: 'string' },
        platforms: { type: 'string' }, 'allow-unpublished': { type: 'boolean' }, force: { type: 'boolean' },
        'dry-run': { type: 'boolean' }, help: { type: 'boolean' },
    } });
    if (values.help) {
        console.log('node workflow/pack-cli-entry.js [--source CLI] [--output DIRECTORY] [--registry URL] [--engine-registry URL]\n'
            + '    [--name NAME] [--package-version VERSION] [--platforms DIRECTORY] [--allow-unpublished] [--force] [--dry-run]\n'
            + 'Builds only the npm command-entry tarball (npm/<name>-<version>.tgz) under the output directory.\n'
            + 'The components of this revision must already be published in the output directory (npm run pack:cli-components),\n'
            + '    with the archive of the runtime in it: the entry looks for exactly that revision.\n'
            + '    --allow-unpublished skips the check when they are published or stored elsewhere.\n'
            + 'A tarball of the same name with other contents is not replaced unless --force is given.\n'
            + 'Separate from pack:cli-components so existing dailybuild / release / pack:*-sdk flows stay unchanged.\n'
            + '--registry and --engine-registry are written into cli-entry.json as default download sources.\n'
            + '--name is both the npm package name and the CLI command name (default: package.json name / cocos).\n'
            + 'Protected platform packages are not part of the revision: with COCOS_NPM_URL set the platform release is not downloaded,\n'
            + '    and one entry serves the packages of every partner published into the registry.\n'
            + '--package-version overrides the npm package version when it should differ from the CLI version.');
        return;
    }
    const root = path.join(__dirname, '..');
    const summary = await packCliEntry({
        source: values.source || root,
        output: values.output || path.join(root, '.publish', 'cli-registry'),
        registry: values.registry, engineRegistry: values['engine-registry'],
        name: values.name, packageVersion: values['package-version'],
        platforms: values.platforms, dryRun: values['dry-run'],
        allowUnpublished: values['allow-unpublished'], force: values.force,
    });
    console.log(JSON.stringify(summary, null, 2));
}

if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { packCliEntry };

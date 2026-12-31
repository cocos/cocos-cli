'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const engines = require('./engine-selection.cjs');

const majorOf = value => typeof value === 'string' && /^(\d+)\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(value)
    ? Number(value.split('.')[0]) : null;

function metadata(project, name) {
    const file = path.join(project, name);
    if (!engines.statIfPresent(file)?.isFile()) return {};
    return engines.readJson(file);
}

// The game's package.version is a game release number, never an editor version.
// Prefer modern metadata over leftover files from an earlier migration.
function identify(project) {
    const pkg = metadata(project, 'package.json');
    const creator = pkg.creator?.version;
    if (majorOf(creator)) return { major: majorOf(creator), version: creator, origin: 'package.creator.version' };
    if (pkg.pink?.from === 'pink') return { major: 4, origin: 'pink' };
    const legacy = metadata(project, 'project.json');
    if (majorOf(legacy.version) === 2 && (legacy.engine === 'cocos-creator' || legacy.id || legacy.uuid)) {
        return { major: 2, version: legacy.version, origin: 'project.json' };
    }
    return { major: null, origin: 'unknown' };
}

function inspect(project, options = {}) {
    const detected = identify(project);
    const legacy = [2, 3].includes(detected.major);
    const result = { ...detected, mode: 'inspect', knowledge: ['common'] };
    let engine = options.engine;
    // Do not infer Creator's engine from a nearby 4.x CLI or provision any SDK.
    if (detected.major === 4) {
        result.knowledge.push('cocos-4');
        try {
            result.sceneFormat = engines.projectSceneFormat(project, { strict: true });
        } catch (error) {
            result.diagnostic = error.message.slice(0, 320);
            return result;
        }
    }
    if (!detected.major || detected.major === 4) {
        try {
            const saved = engines.readToolProfile(project);
            const [sdk] = engines.selectCliSdk(project, { sdk: options.sdk, fallback: options['default-sdk'], profile: saved });
            if (sdk) {
                const binding = engines.sameSdk(saved, sdk) && saved.engine;
                const override = engines.engineOverrideFor(sdk, engine, binding);
                const selection = engines.selectedEngine(project, sdk, engines.selectToolPaths(saved).node, override.value);
                engine = selection.path;
                result.selected = selection.version;
                result.cli = sdk;
            }
        } catch (error) {
            result.diagnostic = error.message.slice(0, 320);
        }
    }
    if (engine) {
        const version = metadata(path.resolve(engine), 'package.json').version;
        result.selected ??= version;
        if (!majorOf(result.selected) || (version && majorOf(version) !== majorOf(result.selected))) {
            result.diagnostic = '无法确认引擎目录版本。';
        } else if (detected.major && majorOf(result.selected) !== detected.major) {
            result.diagnostic = '工程与引擎主版本不同，停止跨版本套用 API。';
        } else if (legacy && detected.version !== result.selected) {
            result.diagnostic = 'Creator 版本不一致，请用该项目的引擎验证。';
        }
    }
    if (legacy) {
        result.knowledge.push('creator-' + detected.major);
        if (!result.diagnostic) result.mode = 'creator';
    } else if (detected.major === 4) {
        if (result.cli && majorOf(result.selected) === 4 && !result.diagnostic) result.mode = 'cli';
    }
    if (!detected.major) result.diagnostic = '缺少工程版本，先核对项目元数据。';
    else if (!legacy && detected.major !== 4) result.diagnostic = '未登记的工程主版本。';
    return result;
}

function guide(project, profile) {
    const roots = [path.resolve(__dirname, '../../../game-agent/cocos-game-development'),
        ...['docs/game-agent', '.agents/skills'].map(name => path.join(project, name, 'cocos-game-development'))];
    return profile.knowledge.map(name => {
        const file = roots.map(dir => path.join(dir, 'references/versions', name + '.md')).find(file => fs.existsSync(file));
        if (!file) throw new Error('缺少版本指引 ' + name);
        return fs.readFileSync(file, 'utf8').trim();
    }).join('\n\n');
}

function main(args) {
    const text = { type: 'string' };
    const { values } = parseArgs({ args, options: { project: text, sdk: text, engine: text, 'default-sdk': text,
        guide: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } });
    if (values.help) return console.log('Usage: cocos tools profile [--project DIR] [--engine DIR] [--sdk DIR] [--guide]');
    const project = fs.realpathSync.native(path.resolve(values.project || '.'));
    const profile = inspect(project, values);
    console.log(JSON.stringify(profile));
    if (values.guide) console.log(guide(project, profile));
    if (profile.mode === 'inspect') process.exitCode = 2;
}

if (require.main === module) {
    try { main(process.argv.slice(2)); }
    catch (error) { console.error(error.message); process.exitCode = 2; }
}
module.exports = { identify, inspect, guide };

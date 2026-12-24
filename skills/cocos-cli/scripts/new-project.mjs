#!/usr/bin/env node
// Create a Cocos project that previews and builds right away.
//
//   node <skill>/scripts/new-project.mjs <dir> [--type 2d|3d]
//
// `cocos create` writes the project skeleton and no assets directory. A project
// without a scene cannot be built. This script runs create, then copies the
// engine's default scene for the project type into assets/scene.scene and adds
// a root tsconfig.json so typecheck.mjs can see the `cc` types.
import fs from 'node:fs';
import path from 'node:path';

import { doctor, ensureRootTsconfig, findCocos, runCocos } from './lib.mjs';

function usage(message) {
    if (message) console.error(message);
    console.error('usage: new-project.mjs <dir> [--type 2d|3d]');
    process.exit(2);
}

function parseArgs(argv) {
    let dir;
    let type = '2d';
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--type' || argv[i] === '-t') {
            type = argv[++i];
        } else if (argv[i] === '-h' || argv[i] === '--help') {
            usage();
        } else if (!dir) {
            dir = argv[i];
        } else {
            usage(`unexpected argument: ${argv[i]}`);
        }
    }
    if (!dir) usage();
    if (type !== '2d' && type !== '3d') usage('--type must be 2d or 3d');
    return { dir, type };
}

function isProject(dir) {
    return fs.existsSync(path.join(dir, 'package.json')) && fs.existsSync(path.join(dir, 'settings'));
}

function findScenes(dir) {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir, { recursive: true }).filter((f) => String(f).endsWith('.scene'));
}

function main() {
    const { dir, type } = parseArgs(process.argv.slice(2));
    const project = path.resolve(dir);
    const cocos = findCocos(process.cwd(), path.dirname(project));

    if (isProject(project)) {
        console.error(`${dir} is already a Cocos project; only adding what is missing.`);
    } else {
        if (fs.existsSync(project) && fs.readdirSync(project).length > 0) {
            usage(`${dir} exists and is not empty; pick a new directory for the project`);
        }
        const created = runCocos(cocos, ['create', '-j', project, '-t', type, '--no-interactive']);
        if (created.status !== 0 || !isProject(project)) {
            console.error(`cocos create failed (exit ${created.status}).`);
            process.exit(1);
        }
    }

    const report = doctor(cocos, project);
    const enginePath = report.engine && report.engine.path;
    if (!enginePath) throw new Error('cocos doctor did not report an engine path');

    const assets = path.join(project, 'assets');
    fs.mkdirSync(assets, { recursive: true });
    let scene = findScenes(assets)[0];
    let sceneAdded = false;
    if (!scene) {
        const template = path.join(enginePath, 'editor', 'assets', 'default_file_content', 'scene', `${type}.scene`);
        if (!fs.existsSync(template)) throw new Error(`the engine has no default ${type} scene`);
        fs.copyFileSync(template, path.join(assets, 'scene.scene'));
        scene = 'scene.scene';
        sceneAdded = true;
    }

    const tsconfigAdded = ensureRootTsconfig(project);

    console.log(JSON.stringify({
        project: path.relative(process.cwd(), project) || '.',
        type,
        engine: report.engine.version,
        scene: `assets/${String(scene).split(path.sep).join('/')}`,
        sceneAdded,
        tsconfigAdded,
    }));
}

main();

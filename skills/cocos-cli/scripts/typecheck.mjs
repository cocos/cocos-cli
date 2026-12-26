#!/usr/bin/env node
// Type-check the TypeScript under assets/ with the TypeScript that ships with the CLI.
//
//   node <skill>/scripts/typecheck.mjs <project>
//
// `cocos build` does not stop on type errors in game scripts (types are
// stripped), so run this before every build. Exit code 1 means errors
// were found; they are printed as `assets/...ts(line,col): error TSxxxx: ...`.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { doctor, ensureRootTsconfig, findCocos } from './lib.mjs';

const dir = process.argv[2];
if (!dir || dir === '-h' || dir === '--help') {
    console.error('usage: typecheck.mjs <project>');
    process.exit(2);
}
const project = path.resolve(dir);
if (!fs.existsSync(path.join(project, 'package.json'))) {
    console.error(`not a project directory: ${dir}`);
    process.exit(2);
}
ensureRootTsconfig(project);

const report = doctor(findCocos(process.cwd(), project), project);
const tsc = path.join(report.cli.path, 'node_modules', 'typescript', 'bin', 'tsc');
if (!fs.existsSync(tsc)) {
    console.error('the installed CLI has no TypeScript; cannot type-check');
    process.exit(2);
}

// The first build writes temp/tsconfig.cocos.json; until then point straight at the engine's declarations.
let config = 'tsconfig.json';
if (!fs.existsSync(path.join(project, 'temp', 'tsconfig.cocos.json'))) {
    const declarations = path.join(report.engine.path, 'bin', '.declarations', 'cc.d.ts');
    const fallbackDir = path.join(project, 'temp', 'typecheck');
    fs.mkdirSync(fallbackDir, { recursive: true });
    fs.writeFileSync(path.join(fallbackDir, 'tsconfig.json'), JSON.stringify({
        compilerOptions: {
            target: 'ES2015',
            module: 'ES2015',
            moduleResolution: 'node',
            experimentalDecorators: true,
            isolatedModules: true,
            strict: false,
            noEmit: true,
            types: [],
        },
        files: [declarations],
        include: ['../../assets/**/*.ts'],
    }, null, 2));
    config = path.join('temp', 'typecheck', 'tsconfig.json');
}

const result = spawnSync(process.execPath, [tsc, '--noEmit', '--skipLibCheck', '-p', config], {
    cwd: project,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
});
const output = `${result.stdout || ''}${result.stderr || ''}`;

// Keep only diagnostics that start in the project's own assets/ (plus their continuation lines).
const kept = [];
let keep = false;
for (const line of output.split(/\r?\n/)) {
    if (/^\S.*\(\d+,\d+\): error TS\d+/.test(line) || /^error TS\d+/.test(line)) {
        keep = /^assets[\\/]/.test(line);
    }
    if (keep && line.trim()) kept.push(line);
}

if (kept.length) {
    console.log(kept.join('\n'));
    console.log(`\n${kept.filter((l) => /error TS\d+/.test(l)).length} TypeScript error(s) in assets/`);
    process.exit(1);
}
console.log('OK: no TypeScript errors in assets/');

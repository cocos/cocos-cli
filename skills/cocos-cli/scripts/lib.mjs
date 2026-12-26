// Shared helpers for the scripts of this skill. No dependencies beyond Node.js.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

// The cocos command installed by npm: the nearest node_modules/.bin/cocos above
// the given directories, then whatever `cocos` is on PATH.
export function findCocos(...startDirs) {
    const bin = process.platform === 'win32' ? 'cocos.cmd' : 'cocos';
    for (const start of startDirs) {
        let dir = path.resolve(start);
        for (;;) {
            const candidate = path.join(dir, 'node_modules', '.bin', bin);
            if (fs.existsSync(candidate)) return candidate;
            const parent = path.dirname(dir);
            if (parent === dir) break;
            dir = parent;
        }
    }
    return bin;
}

export function runCocos(cocos, args, { capture = false } = {}) {
    const options = {
        stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
    };
    // .cmd shims only run through the shell on Windows, so quote everything ourselves.
    const result = process.platform === 'win32'
        ? spawnSync([cocos, ...args].map((a) => `"${a}"`).join(' '), { ...options, shell: true })
        : spawnSync(cocos, args, options);
    if (result.error) {
        throw new Error(`could not run cocos (${result.error.message}). Install @cocos/cocos-cli first.`);
    }
    return result;
}

export function doctor(cocos, project) {
    const result = runCocos(cocos, ['doctor', '-j', project, '--json'], { capture: true });
    const text = (result.stdout || '').trim();
    const start = text.indexOf('{');
    if (start < 0) {
        throw new Error(`cocos doctor printed no report:\n${result.stdout}${result.stderr}`);
    }
    return JSON.parse(text.slice(start));
}

export const ROOT_TSCONFIG = `{
  "extends": "./temp/tsconfig.cocos.json",
  "compilerOptions": {
    "strict": false
  }
}
`;

export function ensureRootTsconfig(project) {
    const file = path.join(project, 'tsconfig.json');
    if (fs.existsSync(file)) return false;
    fs.writeFileSync(file, ROOT_TSCONFIG);
    return true;
}

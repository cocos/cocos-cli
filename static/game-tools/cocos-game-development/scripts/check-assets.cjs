#!/usr/bin/env node
'use strict';

const { execFileSync } = require('node:child_process');
const { extname, resolve } = require('node:path');
const { parseArgs } = require('node:util');

const paired = new Set(['.scene', '.prefab', '.effect', '.mtl', '.ts', '.js', '.cjs', '.mjs', '.json', '.anim',
    '.png', '.jpg', '.jpeg', '.fbx', '.gltf', '.glb', '.mp3', '.wav']);
const lfsHeader = Buffer.from('version https://git-lfs.github.com/spec/v1\n');

function git(project, ...args) {
    return execFileSync('git', ['-C', project, ...args], { windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
}

function paths(project, ...args) {
    return new Set(git(project, ...args).toString('utf8').split('\0').filter(Boolean));
}

function checkReferences(items) {
    const pending = [...items];
    while (pending.length) {
        const value = pending.pop();
        if (!value || typeof value !== 'object') continue;
        if (!Array.isArray(value) && Object.keys(value).length === 1 && Object.hasOwn(value, '__id__')) {
            if (!Number.isInteger(value.__id__) || value.__id__ < 0 || value.__id__ >= items.length) {
                throw new Error(`局部对象引用 ${JSON.stringify(value.__id__)} 超出序列化对象表范围，重新导入并检查引用`);
            }
        } else {
            for (const child of Object.values(value)) pending.push(child);
        }
    }
}

function check(project) {
    const changed = paths(project, 'diff', '--cached', '--relative', '--no-renames', '--name-only', '-z', '--', 'assets');
    const tracked = paths(project, 'ls-files', '--cached', '-z', '--', 'assets');
    const issues = new Set();
    for (const path of [...changed].sort()) {
        const asset = path.endsWith('.meta') ? path.slice(0, -5) : path;
        if (paired.has(extname(asset).toLowerCase()) && tracked.has(asset) !== tracked.has(`${asset}.meta`)) {
            issues.add(`${asset} 与其 .meta 未成对进入暂存区；先完成导入或同步移动/删除`);
        }
        if (!tracked.has(path) || !/\.(?:meta|scene|prefab)$/.test(path)) continue;
        const raw = git(project, 'cat-file', 'blob', `:./${path}`);
        if (raw.subarray(0, lfsHeader.length).equals(lfsHeader)) {
            console.log(`跳过 LFS 指针内容：${path}`);
            continue;
        }
        try {
            const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
            if (path.endsWith('.meta')) {
                if (!data || Array.isArray(data) || typeof data.uuid !== 'string' || !data.uuid.trim()) {
                    throw new Error('缺少非空 uuid，请用项目导入器检查 meta');
                }
            } else if (Array.isArray(data)) checkReferences(data);
        } catch (error) { issues.add(`${path}：${error.message}`); }
    }
    for (const issue of issues) console.error(issue);
    console.log(`检查了 assets/ 下 ${changed.size} 个暂存路径`);
    return issues.size ? 1 : 0;
}

function main(args) {
    const { values } = parseArgs({ args, options: { project: { type: 'string' }, help: { type: 'boolean', short: 'h' } } });
    if (values.help) {
        console.log('Usage: cocos tools check-assets [--project <game>]');
        return 0;
    }
    return check(resolve(values.project ?? '.'));
}

if (require.main === module) {
    try { process.exitCode = main(process.argv.slice(2)); }
    catch (error) { console.error(error.message); process.exitCode = 2; }
}
module.exports = { check, main };

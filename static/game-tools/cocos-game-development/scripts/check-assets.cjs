#!/usr/bin/env node
'use strict';

const { execFileSync } = require('node:child_process');
const { extname, posix, resolve } = require('node:path');
const { parseArgs } = require('node:util');

// The installed pre-commit hook runs without an SDK. Cover the concrete
// extensions in assetHandlerInfos plus Spine's companion atlas, never '*'.
const paired = new Set([
    '.scene', '.tscene', '.fire', '.prefab', '.tprefab', '.terrain', '.tmx', '.bin',
    '.ts', '.tsx', '.js', '.cjs', '.mjs', '.json', '.txt', '.html', '.htm', '.xml', '.css', '.less', '.scss',
    '.stylus', '.yaml', '.ini', '.csv', '.proto', '.md', '.markdown',
    '.effect', '.chunk', '.mtl', '.pmtl', '.material', '.rpp', '.stg', '.flow',
    '.jpg', '.png', '.jpeg', '.webp', '.tga', '.hdr', '.bmp', '.psd', '.tif', '.tiff', '.exr', '.znt',
    '.texture', '.cubemap', '.rt', '.plist', '.pac', '.labelatlas', '.ttf', '.fnt',
    '.fbx', '.gltf', '.glb', '.mesh', '.skeleton', '.animation', '.anim', '.animgraph', '.animgraphvari',
    '.animask', '.skel', '.atlas', '.dbbin', '.mp3', '.wav', '.ogg', '.aac', '.pcm', '.m4a', '.mp4',
]);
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

// Git tracks files, not folders. Infer each directory once from its indexed
// descendants, including nested files and paths with no known asset suffix.
function directories(files) {
    const result = new Set();
    for (const file of files) {
        let dir = posix.dirname(file);
        while (dir !== 'assets' && dir !== '.' && !result.has(dir)) {
            result.add(dir);
            dir = posix.dirname(dir);
        }
    }
    return result;
}

function check(project) {
    const changed = paths(project, 'diff', '--cached', '--relative', '--no-renames', '--name-only', '-z', '--', 'assets');
    const tracked = paths(project, 'ls-files', '--cached', '-z', '--', 'assets');
    const stagedDirs = directories(tracked);
    const inspect = new Set(changed);
    for (const dir of directories(changed)) {
        // Moving the last child can strand an unchanged bundle declaration.
        const sidecar = dir + '.meta';
        if (!stagedDirs.has(dir) && tracked.has(sidecar)) inspect.add(sidecar);
    }
    const issues = new Set();
    for (const path of [...inspect].sort()) {
        const meta = path.endsWith('.meta');
        const asset = meta ? path.slice(0, -5) : path;
        const directory = stagedDirs.has(asset);
        const staged = tracked.has(path);
        const validate = staged && changed.has(path);
        if (!directory && changed.has(path) && paired.has(extname(asset).toLowerCase())
            && tracked.has(asset) !== tracked.has(`${asset}.meta`)) {
            issues.add(`${asset} 与其 .meta 未成对进入暂存区；先完成导入或同步移动/删除`);
        }
        // Only a deleted sidecar with surviving children needs the old blob.
        // Never consult the working tree, which can differ from both snapshots.
        if (!staged && !(meta && directory)) continue;
        if (!meta && !/\.(?:scene|fire|prefab)$/.test(path)) continue;
        const raw = git(project, 'cat-file', 'blob', `${staged ? '' : 'HEAD'}:./${path}`);
        if (raw.subarray(0, lfsHeader.length).equals(lfsHeader)) {
            console.log(`跳过 LFS 指针内容：${path}`);
            continue;
        }
        try {
            const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
            if (meta) {
                if (data?.userData?.isBundle && !tracked.has(asset) && directory !== staged) {
                    issues.add(`Asset Bundle 目录 ${asset} 与 ${path} 未成对进入暂存区，请同步移动或删除`);
                }
                if (validate && (!data || Array.isArray(data) || typeof data.uuid !== 'string' || !data.uuid.trim())) {
                    throw new Error('缺少非空 uuid，请用项目导入器检查 meta');
                }
            } else if (Array.isArray(data)) checkReferences(data);
        } catch (error) {
            // Validate content only for new or edited blobs, not old metadata being removed.
            if (validate) issues.add(`${path}：${error.message}`);
        }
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

'use strict';

const { lstatSync, realpathSync } = require('node:fs');
const { basename, dirname, extname, isAbsolute, join, relative, sep } = require('node:path');
const { readHook, emitHook } = require('./hook-io.cjs');

const { projectSceneFormat } = require('../scripts/engine-selection.cjs');

const hints = new Map([
    ['.scene', '重新打开场景，按稳定 ID 读回改动节点的父子关系、组件与资源引用。'],
    ['.prefab', '重新加载 Prefab，并用一个实例核对根节点、组件和实例覆盖。'],
    ['.tscene', '对修改的 .tscene 运行 tscene-validate，核对节点路径、组件挂载和资源引用。'],
    ['.tprefab', '对修改的 .tprefab 运行 tscene-validate，核对根节点和场景中的实例覆盖。'],
    ['.meta', '核对资源与 .meta 成对存在或成对移除；移动资源时保留 UUID，并复查引用方。'],
]);

function realLocation(path) {
    try { return realpathSync(path); }
    catch (error) {
        const parent = dirname(path);
        if (error.code !== 'ENOENT' || parent === path || lstatSync(path, { throwIfNoEntry: false })) throw error;
        return join(realLocation(parent), basename(path));
    }
}

function assetGuidance(event, project) {
    if (event?.hook_event_name !== 'PostToolUse' || !project || !isAbsolute(project)) return '';
    const { tool_name: tool, tool_input: input, tool_response: response } = event;
    let paths;
    if (['Write', 'Edit', 'MultiEdit'].includes(tool) && input && typeof response !== 'string') paths = [input.file_path];
    else if (tool === 'Bash' && Array.isArray(response?.bashEditDiff?.changedFiles)) paths = response.bashEditDiff.changedFiles;
    else return '';
    const assets = join(realpathSync(project), 'assets');
    if (!lstatSync(assets, { throwIfNoEntry: false })?.isDirectory()) return '';
    const kinds = new Set();
    for (const path of paths) {
        if (typeof path !== 'string' || !isAbsolute(path)) continue;
        const kind = extname(path).toLowerCase();
        if (!hints.has(kind)) continue;
        try {
            const name = relative(assets, realLocation(path));
            if (name && name !== '..' && !name.startsWith(`..${sep}`) && !isAbsolute(name)) kinds.add(kind);
        } catch { /* An unresolvable path cannot establish an edit in this project. */ }
    }
    const text = projectSceneFormat(project) === 'text';
    const guidance = new Set();
    for (const [kind, hint] of hints) {
        if (!kinds.has(kind)) continue;
        if (text && (kind === '.scene' || kind === '.prefab')) {
            guidance.add('本工程使用文本格式，请改写对应的 .tscene/.tprefab，不要新增 JSON 场景或预制体。');
        } else if (!text && (kind === '.tscene' || kind === '.tprefab')) {
            guidance.add('本工程使用 JSON 格式，请改写对应的 .scene/.prefab，不要新增文本场景或预制体。');
        } else guidance.add(hint);
    }
    if (text && (kinds.has('.tscene') || kinds.has('.tprefab'))) {
        guidance.add('未连接 MCP 时运行 cocos validate --project . --fix --json <file>。');
    }
    return [...guidance].join('');
}

if (require.main === module) {
    try {
        const additionalContext = assetGuidance(readHook(), process.env.CLAUDE_PROJECT_DIR);
        if (additionalContext) emitHook({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext } });
    } catch { /* An optional guide cannot block a workspace operation. */ }
}
module.exports = { assetGuidance };

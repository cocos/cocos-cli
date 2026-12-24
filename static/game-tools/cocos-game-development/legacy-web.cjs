'use strict';

const fs = require('node:fs');
const path = require('node:path');
const base = require('./install.cjs');

const toolDir = `${base.TOOLS_PATH}/web-playtest`;
const previewHook = '.github/hooks/cocos-game-development-preview.json';
const guide = '.cocos-agent/web-playtest.md';

// Old standalone installs have no ownership receipt. Identify known releases by their static bytes.
const releases = [
    {
        client: 'bench-preview.py', request: '.cocos-agent/web-request.py', source: '.cocos-agent/web_source.py',
        launcher: 'd05bd4a22a1e2baf6dd0bb266c521217a00a0ad6507d3ba18a3920f62e59158c',
        requestHash: 'c1d397c5a34ba84434307fbcab55f5b8187051cf03a7a958274054541c823eea',
        guideHash: '2b25b7933c4e4a97c50c9dc45463dcaeda19bda5f2dd42b6460fbd1cd6a5db9c',
    },
    {
        client: `${toolDir}/bench-preview.py`, request: `${toolDir}/web-request.py`, source: `${toolDir}/web_source.py`,
        launcher: 'bef5c7f238c966eb62451b09afc7849dbd8ad5285893d3d5059d86f349ce7237',
        requestHash: 'd0a35c201cb6c88f16eaf7a88ec9bd62246c3597aa47e2bde871a9d199374a91',
        guideHash: '01bf469f126ce1e892de703e6eeb62c9a2f556904c90f69a11e7db8b3404499e',
    },
];
const sourceHash = 'e849f73b3da9fb66eb9334414f5a50eaeb7029633dbda020a9be257687d270d8';

// The Python and Node hosts share a pin. Keeping the old files alone would break Python --serve.
function checkPreviewScripts(project, retired) {
    const scripts = base.readJSON(path.join(project, 'package.json')).scripts;
    if (!base.isRecord(scripts)) return;
    for (const [name, command] of Object.entries(scripts)) {
        if (typeof command !== 'string') continue;
        const words = command.replaceAll('\\', '/').toLowerCase().split(/[\s"'=;&|()<>]+/).map(path.posix.normalize);
        const entry = retired.find(file => words.some(word => word === file || word.endsWith(`/${file}`)));
        if (entry) {
            throw new Error(`package.json 的 scripts.${name} 仍引用 ${entry}。已保留旧试玩工具。请将该脚本迁移到 cocos tools playtest 后重新运行 cocos agent install --upgrade --cleanup-legacy。`);
        }
    }
}

function parseBindings(literal) {
    const allowed = new Set(['sdk', 'node', 'playwright', 'chrome', 'engine_override']);
    const fields = Object.create(null);
    const quoted = String.raw`('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")`;
    const entry = new RegExp(String.raw`\s*${quoted}\s*:\s*${quoted}\s*(?:,|$)`, 'gy');
    const escapes = { '\\': '\\', "'": "'", '"': '"', n: '\n', r: '\r', t: '\t' };
    const unquote = value => value.slice(1, -1).replace(/\\(x[0-9a-f]{2}|u[0-9a-f]{4}|U[0-9a-f]{8}|.)/g, (original, escaped) => {
        if (Object.hasOwn(escapes, escaped)) return escapes[escaped];
        if (escaped.length > 1) return String.fromCodePoint(Number.parseInt(escaped.slice(1), 16));
        throw new Error('旧试玩客户端的工具路径包含无法识别的转义，请核对旧配置。');
    });
    const body = literal.slice(1, -1);
    let offset = 0;
    while (offset < body.length) {
        const match = entry.exec(body);
        if (!match) throw new Error('无法读取旧试玩客户端的工具配置，请核对旧配置。');
        const key = unquote(match[1]);
        const value = unquote(match[2]);
        if (!allowed.has(key) || Object.hasOwn(fields, key) || value.includes('\0')) {
            throw new Error('旧试玩客户端的工具配置含意外字段或无效路径。');
        }
        fields[key] = value;
        offset = entry.lastIndex;
    }
    if (!fields.sdk || !fields.node || !fields.playwright || !Object.hasOwn(fields, 'chrome')) {
        throw new Error('旧试玩客户端缺少 SDK、Node 或浏览器工具配置。');
    }
    return fields;
}

function legacyBoundWeb(project) {
    const check = name => base.checkedPath(project, name);
    const currentStop = base.fileHash(check(previewHook));
    if (currentStop === null) return null;
    const events = [['UserPromptSubmit', 75], ['Stop', 570]];
    const release = releases.find(version => currentStop === base.digest(
        base.hookConfig(events, timeout => base.legacyAction(version.request, timeout))));
    if (!release) return null;
    const mismatched = name => new Error(`保留已有自定义文件，不能自动迁移旧试玩客户端：${name}`);
    const expected = [[release.request, release.requestHash], [release.source, sourceHash], [guide, release.guideHash]];
    const auxiliary = expected.map(([file, hash]) => {
        const filename = check(file);
        if (!base.lstat(filename)?.isFile()) throw mismatched(file);
        const current = fs.readFileSync(filename);
        // A Windows SDK checkout may have copied the original text with CRLF line endings.
        const normalized = current.toString('utf8').replaceAll('\r\n', '\n');
        if (base.digest(normalized) !== hash) throw mismatched(file);
        return [file, base.digest(current)];
    });
    const clientPath = check(release.client);
    const clientInfo = base.lstat(clientPath);
    if (!clientInfo?.isFile() || clientInfo.size > 2 * 1024 * 1024) throw mismatched(release.client);
    const source = fs.readFileSync(clientPath);
    const hash = base.digest(source);
    const pinHash = base.digest(`${hash}\n`);
    if (base.fileHash(check(base.PREVIEW_PIN)) !== pinHash) throw mismatched(base.PREVIEW_PIN);
    const text = source.toString('utf8');
    const matches = [...text.matchAll(/^TOOLS = (\{[^\r\n]*\})$/gm)];
    if (matches.length !== 1 || base.digest(text.replace(/^TOOLS = \{[^\r\n]*\}$/m, 'TOOLS = LEGACY_BINDINGS')) !== release.launcher) {
        throw mismatched(release.client);
    }
    checkPreviewScripts(project, [release.client, release.request, release.source]);
    return {
        tools: parseBindings(matches[0][1]),
        files: Object.fromEntries([...auxiliary, [release.client, hash], [previewHook, currentStop], [base.PREVIEW_PIN, pinHash]]),
    };
}

module.exports = { checkPreviewScripts, legacyBoundWeb };

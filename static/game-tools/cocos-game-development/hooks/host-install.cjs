'use strict';

const fs = require('node:fs');
const { join } = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const base = require('../install.cjs');

const config = { codex: '.codex/hooks.json', claude: '.claude/settings.json' };
const bridge = base.TOOLS_PATH + '/hooks/host-bridge.cjs';
const owned = /(?:host-bridge|pink-startup-check|pink-preview-feedback|pink-delivery-stop|web-request)\.cjs\b/;

function registrations(host, mode) {
    // Codex starts in the session directory. Do not cross a nested checkout or
    // use a machine-specific absolute path in a shared hooks.json.
    const action = base.hookAction(bridge, 0, [host, mode]);
    const handler = host === 'codex' ? {
        type: 'command',
        command: 'while [ ! -f .codex/hooks.json ]; do [ ! -e .git ] && [ "$PWD" != / ] && cd .. || exit 1; done; ' + action.command,
        // Codex can use cmd.exe on Windows. The existing launcher is PowerShell.
        commandWindows: 'powershell.exe -NoProfile -NonInteractive -Command "'
            + 'while (!(Test-Path -LiteralPath .codex/hooks.json -PathType Leaf)) { '
            + 'if ((Test-Path -LiteralPath .git) -or !(Split-Path -Parent (Get-Location).Path)) { exit 1 }; '
            + 'Set-Location .. -ErrorAction Stop }; ' + action.windows + '"',
    } : {
        // Claude Code expands this as one argument even for paths containing shell metacharacters.
        type: 'command', command: 'node',
        args: ['--disable-warning=ExperimentalWarning', '${CLAUDE_PROJECT_DIR}/' + bridge, host, mode],
    };
    const shell = host === 'codex' ? '^Bash$' : '^(Bash|PowerShell)$';
    const group = (timeout, matcher) => ({ ...(matcher && { matcher }), hooks: [{ ...handler, timeout }] });
    return {
        UserPromptSubmit: group(120),
        PreToolUse: group(5, shell),
        PostToolUse: group(5, host === 'claude' ? '^(Bash|PowerShell|Write|Edit|MultiEdit)$' : shell),
        ...(host === 'claude' && { PostToolUseFailure: group(5, shell) }),
        Stop: group(570),
    };
}

function checkRuntime(project, host, custom) {
    const hooks = ['host-bridge', 'hook-io', 'pink-startup-check', 'pink-command-preview', 'pink-project-preview',
        'pink-preview-feedback', 'pinned-preview', 'project-role'];
    if (custom) hooks.push('pink-delivery-stop');
    if (host === 'claude') hooks.push('claude-asset-review');
    const files = hooks.map(name => ['hooks/' + name + '.cjs']);
    files.push(['scripts/agent-release.cjs']);
    if (!custom) files.push(['web-playtest/web-request.cjs', 'web-playtest/request-hook.cjs'], ['web-playtest/web-source.cjs'],
        ['web-playtest/portable-tools.cjs'], ['web-playtest/build-inputs.cjs'], ['scripts/game-goal.cjs'], ['scripts/game-qa.cjs'], ['scripts/playtest-identity.cjs']);
    for (const [name, source = name] of files) {
        const target = base.checkedPath(project, base.TOOLS_PATH + '/' + name);
        const expected = base.fileHash(join(base.HERE, source));
        if (!expected || !base.matchesRelease(target, base.fileHash(target), expected, true)) {
            throw new Error('保留本地修改，无法登记缺失或不同版本的 Hook 依赖：' + target);
        }
    }
}

function planHost(project, host, { custom = false } = {}) {
    if (!Object.hasOwn(config, host)) throw new Error('未知 Hook 宿主：' + host);
    const target = base.checkedPath(project, config[host]);
    const previous = base.fileHash(target);
    const data = previous ? base.readJSON(target) : {};
    const conflict = () => { throw new Error('保留已有配置，请核对重复、修改过或无效的 Hook：' + target); };
    if (!base.isRecord(data) || Object.hasOwn(data, 'hooks') && !base.isRecord(data.hooks)) conflict();
    if (!data.hooks) data.hooks = {};
    const extra = base.checkedPath(project, host === 'codex' ? '.codex/config.toml' : '.claude/settings.local.json');
    if (base.lstat(extra)?.isFile() && owned.test(fs.readFileSync(extra, 'utf8'))) {
        throw new Error('保留已有 Hook，请核对另一份配置中的 Cocos 命令：' + extra);
    }
    const managed = registrations(host, custom ? 'custom' : 'web');
    let changed = false;
    for (const [name, group] of Object.entries(managed)) {
        const groups = data.hooks[name] === undefined ? [] : data.hooks[name];
        if (!Array.isArray(groups) || groups.some(item => !Array.isArray(item?.hooks))) conflict();
        const matches = groups.filter(item => owned.test(JSON.stringify(item)));
        if (matches.length > 1 || matches.length && !isDeepStrictEqual(matches[0], group)) conflict();
        if (!matches.length) {
            data.hooks[name] = [...groups, group];
            changed = true;
        }
    }
    return (write = base.writeFile) => {
        checkRuntime(project, host, custom);
        if (changed) {
            const mode = previous ? base.lstat(target).mode & 0o777 : 0o644;
            write(target, base.jsonBytes(data), mode, previous);
        } else if (base.fileHash(target) !== previous) conflict();
    };
}

module.exports = { planHost };

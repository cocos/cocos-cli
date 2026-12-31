'use strict';

const fs = require('node:fs');
const { join } = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const base = require('../install.cjs');

const config = { codex: '.codex/hooks.json', claude: '.claude/settings.json' };
const bridge = base.TOOLS_PATH + '/hooks/host-bridge.cjs';
const owned = /(?:host-bridge|pink-startup-check|pink-preview-feedback|pink-delivery-stop|web-request)\.cjs\b/;

// Codex starts in the session directory. An unrelated child .codex directory
// is not an installation. Stop at the same boundaries as playtestProject()
// before reading a project-local Node executable, even with no Node on PATH.
function codexLauncher(action, legacy) {
    const boundaries = ['.git', 'package.json', 'project.json', 'cocos.config.json'];
    const markers = ['package.json', '.cocos-agent/agent-release.json', config.codex];
    const shell = legacy
        ? 'while [ ! -f .codex/hooks.json ]; do [ ! -e .git ] && [ "$PWD" != / ] && cd .. || exit 1; done; '
        : 'while [ ! -e .cocos-agent ] && [ ! -L .cocos-agent ]; do '
            + 'if [ "$PWD" = / ] || ' + boundaries.map(name => '[ -e ' + name + ' ] || [ -L ' + name + ' ]').join(' || ')
            + "; then echo '{}'; exit 0; fi; cd -P .. || exit 1; done; "
            + 'if [ -L .cocos-agent ] || ' + markers.map(name => '[ ! -f ' + name + ' ]').join(' || ')
            + "; then echo '{}'; exit 0; fi; ";
    const windows = legacy
        ? 'while (!(Test-Path -LiteralPath .codex/hooks.json -PathType Leaf)) { '
            + 'if ((Test-Path -LiteralPath .git) -or !(Split-Path -Parent (Get-Location).Path)) { exit 1 }; '
            + 'Set-Location .. -ErrorAction Stop }; '
        : 'while (!(Test-Path -LiteralPath .cocos-agent)) { '
            + 'if ((Test-Path -LiteralPath ' + boundaries.join(',') + ') -contains $true -or !(Split-Path -Parent (Get-Location).Path)) '
            + "{ Write-Output '{}'; exit 0 }; Set-Location .. -ErrorAction Stop }; "
            + 'if ((Test-Path -LiteralPath ' + markers.join(',') + " -PathType Leaf) -contains $false) { Write-Output '{}'; exit 0 }; ";
    return {
        type: 'command',
        command: shell + action.command,
        commandWindows: 'powershell.exe -NoProfile -NonInteractive -Command "' + windows + action.windows + '"',
    };
}

function registrations(host, mode, legacy = false) {
    const action = base.hookAction(bridge, 0, [host, mode]);
    const handler = host === 'codex' ? codexLauncher(action, legacy) : {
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

// Only replace an exact previously shipped registration. Keep the preview
// mode, locally edited groups, removed events and unrelated commands intact.
function migrateCodex(data) {
    if (!base.isRecord(data?.hooks)) return false;
    const variants = ['web', 'custom'].map(mode => ({
        original: registrations('codex', mode, true), current: registrations('codex', mode),
    }));
    let changed = false;
    for (const event of Object.keys(variants[0].original)) {
        const groups = data.hooks[event];
        if (!Array.isArray(groups)) continue;
        const matches = groups.filter(group => owned.test(JSON.stringify(group)));
        if (!matches.length) continue;
        const variant = matches.length === 1 && variants.find(v => isDeepStrictEqual(matches[0], v.original[event]));
        if (variant) {
            groups[groups.indexOf(matches[0])] = variant.current[event];
            changed = true;
        } else if (matches.length > 1 || !variants.some(v => isDeepStrictEqual(matches[0], v.current[event]))) {
            console.warn('保留自定义 Codex Hook，请核对 ' + config.codex + ' 的 ' + event + ' 启动命令。');
        }
    }
    return changed;
}

function planCodexUpgrade(project, hosts) {
    if (!hosts?.includes('codex')) return;
    const target = base.checkedPath(project, config.codex);
    if (!base.lstat(target)?.isFile()) return;
    const previous = base.fileHash(target);
    let data;
    try { data = base.readJSON(target); } catch (error) {
        if (error instanceof SyntaxError) {
            console.warn('保留无法解析的 Codex Hook，请核对 ' + config.codex + '。');
            return;
        }
        throw error;
    }
    if (!migrateCodex(data)) return;
    const mode = base.lstat(target).mode & 0o777;
    return write => write(target, base.jsonBytes(data), mode, previous);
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
    let changed = host === 'codex' && migrateCodex(data);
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

module.exports = { planHost, planCodexUpgrade };

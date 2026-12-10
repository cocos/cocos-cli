'use strict';

const { spawnSync } = require('node:child_process');
const { realPath } = require('./engine-selection.cjs');
const { sha256 } = require('./engine-format.cjs');

const OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const ERRORS = {
    unavailable: '查询超时或远端不可访问，请核对网络和本机已有的访问权限',
    missing: '远端没有公布当前跟踪分支',
    invalid: '远端返回的跟踪分支信息不完整',
};

function git(root, args, remote = false) {
    const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_ASKPASS: '',
        SSH_ASKPASS: '', SSH_ASKPASS_REQUIRE: 'never', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' };
    for (const key of Object.keys(env)) {
        if (key.startsWith('GIT_TRACE') || key === 'GIT_CURL_VERBOSE') delete env[key];
    }
    const options = [];
    if (remote) {
        env.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o UpdateHostKeys=no -o ConnectTimeout=5';
        options.push('-c', 'credential.interactive=false', '-c', 'core.askPass=', '-c', 'protocol.allow=never');
        for (const protocol of ['file', 'ssh', 'https', 'http', 'git']) options.push('-c', `protocol.${protocol}.allow=always`);
    }
    const result = spawnSync('git', ['-C', root, ...options, ...args], {
        env, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', timeout: remote ? 8_000 : 4_000,
    });
    return result.error ? undefined : result;
}

function output(root, ...args) {
    const result = git(root, args);
    return result?.status === 0 ? result.stdout.replace(/\r?\n$/, '') : '';
}

function tracking(root) {
    const top = output(root, 'rev-parse', '--show-toplevel');
    if (!top || realPath(top) !== root) throw new Error('当前来源没有独立的 Git 工作树');
    const branch = output(root, 'symbolic-ref', '--quiet', 'HEAD');
    if (!branch.startsWith('refs/heads/')) throw new Error('当前来源没有检出本地分支');
    const format = '%(objectname)%00%(upstream:remotename)%00%(upstream:remoteref)';
    const parts = output(root, 'for-each-ref', `--format=${format}`, branch).split('\0');
    const [head, remote, ref] = parts;
    if (parts.length !== 3 || !OID.test(head) || !remote || remote === '.' || !ref.startsWith('refs/heads/')) {
        throw new Error('当前分支没有跟踪远端分支');
    }
    const url = output(root, 'remote', 'get-url', '--', remote);
    if (!url) throw new Error('无法解析跟踪分支的 Git 远端');
    return { head, remote, ref, key: sha256([root, branch, remote, ref, url].join('\0')) };
}

function query(root, remote, ref) {
    const result = git(root, ['ls-remote', '--refs', '--exit-code', '--', remote, ref], true);
    if (!result || ![0, 2].includes(result.status)) return { error: 'unavailable' };
    if (result.status === 2) return { error: 'missing' };
    for (const line of result.stdout.split(/\r?\n/)) {
        const [id, name] = line.split('\t');
        if (name === ref && OID.test(id)) return { id };
    }
    return { error: 'invalid' };
}

function inspectUpstream(sources, settings, previous, now = Date.now() / 1000) {
    const cache = {};
    const notices = [];
    for (const source of ['engine', 'cli']) {
        if (!Object.hasOwn(settings, source)) continue;
        const unavailable = reason => notices.push({ source, status: 'UNAVAILABLE', reason });
        const interval = settings[source]?.interval;
        if (!Number.isInteger(interval) || interval <= 0) {
            unavailable('远端检查间隔须为正整数秒');
            continue;
        }
        if (!sources[source]?.root) {
            unavailable('尚未定位到已配置的来源');
            continue;
        }
        let root, head, remote, ref, key;
        try {
            root = realPath(sources[source].root);
            ({ head, remote, ref, key } = tracking(root));
        } catch (error) {
            unavailable(error.code ? '无法读取当前来源的工作树' : error.message);
            continue;
        }
        let item = previous[source] || {};
        const valid = Object.hasOwn(item, 'error') ? typeof item.error === 'string' && Object.hasOwn(ERRORS, item.error)
            : typeof item.id === 'string' && OID.test(item.id);
        const fresh = Number.isFinite(item.checked) && 0 <= now - item.checked && now - item.checked < interval
            && item.key === key && valid;
        if (!fresh) item = { key, checked: now, ...query(root, remote, ref) };
        cache[source] = item;
        if (item.error) {
            unavailable(ERRORS[item.error]);
        } else if (head !== item.id) {
            const known = git(root, ['cat-file', '-e', item.id]);
            if (!known || ![0, 1].includes(known.status)) {
                unavailable('无法检查本地提交历史');
                continue;
            }
            if (known.status === 0) {
                const ancestor = git(root, ['merge-base', '--is-ancestor', item.id, head]);
                if (!ancestor || ![0, 1].includes(ancestor.status)) {
                    unavailable('无法检查本地提交历史');
                    continue;
                }
                if (ancestor.status === 0) continue;
            }
            notices.push({ source, status: 'REMOTE', id: item.id });
        }
    }
    return { cache, notices };
}

module.exports = { inspectUpstream };

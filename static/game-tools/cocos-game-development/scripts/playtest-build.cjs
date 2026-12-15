'use strict';

const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');

// A stable preview URL can serve several builds. Capture the bytes the player actually loaded.
// Only recheck same-origin static GETs. Never replay API calls or forward browser credentials.
const staticTypes = new Set(['document', 'script', 'stylesheet', 'font', 'image']);
const asset = /\.(?:[cm]?js|json|wasm|bin|cconb?|png|webp|jpe?g|ktx2?|pvr|astc|atlas|skel|css)$/i;
const codeType = /^(?:application\/wasm|(?:text|application)\/(?:x-)?(?:java|ecma)script)(?:;|$)/i;
const maxFiles = 4096;
const timeout = 6000;
const changed = 2;

function trackBuild(targets, entry) {
    const pages = Array.isArray(targets) ? targets : [targets];
    const { origin } = new URL(entry);
    const files = new Map();
    const pending = [];
    let error;
    function observe(response) {
        const request = response.request();
        const url = new URL(response.url());
        if (error || !response.ok() || request.method() !== 'GET' || !['http:', 'https:'].includes(url.protocol)) return;
        if (!staticTypes.has(request.resourceType()) && !asset.test(url.pathname) &&
            !codeType.test(response.headers()['content-type'])) return;
        // A missing digest would let status accept a different build served by a CDN.
        // Never follow arbitrary hosts from a report or expose signed resource URLs.
        if (url.origin !== origin) {
            error = new Error('无法复核跨域构建资源，请将游戏资源与预览入口部署到同一来源后重新试玩');
            return;
        }
        const key = url.pathname + url.search;
        if (pending.length >= maxFiles * pages.length) {
            error = new Error('预览构建的资源数量超过可复核上限');
            return;
        }
        pending.push(response.body().then(bytes => {
            const digest = createHash('sha256').update(bytes).digest('hex');
            if (files.has(key) && files.get(key) !== digest) throw new Error('试玩期间预览构建发生变化');
            files.set(key, digest);
        }).catch(reason => { error ??= reason; }));
    }
    for (const page of pages) page.on('response', observe);
    return async () => {
        for (const page of pages) page.off('response', observe);
        await Promise.all(pending);
        if (error) throw error;
        if (files.size > maxFiles) throw new Error('预览构建的资源数量超过可复核上限');
        return { complete: true, files: Object.fromEntries(files) };
    };
}

// The standalone gate and Stop hook are synchronous. Keep networking bounded and outside their process.
function verifyBuild(entry, report) {
    const url = new URL(entry);
    if (report.build?.complete !== true) throw new Error('缺少完整的预览构建记录，请重新试玩');
    const files = report.build.files;
    if (url.href !== report.url || !Object.hasOwn(files ?? {}, url.pathname + url.search)) {
        throw new Error('缺少本次预览构建的入口摘要，请重新试玩');
    }
    const result = spawnSync(process.execPath, [__filename], {
        input: JSON.stringify({ entry, files }), encoding: 'utf8', windowsHide: true, timeout: timeout + 500,
    });
    if (result.status === changed) throw new Error('预览构建内容已改变，请重新试玩');
    if (result.status !== 0) throw new Error('无法复核预览构建，请确认原预览服务和资源可用后重试');
}

async function check({ entry, files }) {
    const base = new URL(entry);
    const queue = Object.entries(files);
    if (!['http:', 'https:'].includes(base.protocol) || !queue.length || queue.length > maxFiles) throw new Error();
    const signal = AbortSignal.timeout(timeout);
    async function worker() {
        while (queue.length) {
            const [file, digest] = queue.pop();
            const url = new URL(file, base);
            if (url.origin !== base.origin || url.pathname + url.search !== file || !/^[0-9a-f]{64}$/.test(digest)) throw new Error();
            const response = await fetch(url, { signal, redirect: 'error', cache: 'no-store' });
            if (!response.ok || !response.body) throw new Error();
            const hash = createHash('sha256');
            for await (const chunk of response.body) hash.update(chunk);
            if (hash.digest('hex') !== digest) process.exit(changed);
        }
    }
    await Promise.all(Array.from({ length: Math.min(6, queue.length) }, worker));
}

if (require.main === module) {
    check(JSON.parse(fs.readFileSync(0, 'utf8'))).catch(() => process.exit(1));
}

module.exports = { trackBuild, verifyBuild };

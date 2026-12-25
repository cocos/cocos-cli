'use strict';

const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');

// A stable preview URL can serve several builds. Capture the bytes the player actually loaded.
// Only recheck same-origin static GETs. Never replay API calls or forward browser credentials.
const staticTypes = new Set(['document', 'script', 'stylesheet', 'font', 'image', 'media', 'manifest']);
const asset = /\.(?:[cm]?js|json|wasm|bin|cconb?|png|webp|jpe?g|ktx2?|pvr|astc|atlas|skel|css)$/i;
const codeType = /^(?:application\/wasm|(?:text|application)\/(?:x-)?(?:java|ecma)script)(?:;|$)/i;
const maxFiles = 4096;
const timeout = 6000;
const changed = 2;
const responseChanged = 3;
// Previous reports could skip movement and jump frames or count CSS letterboxing.
const captureVersion = 7;

// Keep the decoded body hash comparable with the on-disk build proof. The
// same bytes can execute differently under a new MIME type or document policy.
const executionHeaders = [
    'content-type', 'x-content-type-options', 'content-disposition', 'content-security-policy',
    'cross-origin-embedder-policy', 'cross-origin-opener-policy', 'cross-origin-resource-policy',
    'permissions-policy', 'document-policy', 'integrity-policy', 'referrer-policy', 'origin-agent-cluster', 'x-frame-options',
    'link', 'refresh', 'service-worker-allowed', 'x-cocos-static',
];

function responseDigest(status, headers) {
    // Both Playwright allHeaders() and Fetch combine repeated fields under
    // lowercase names. Keep values case sensitive and never persist raw headers.
    // Compression is transparent after decoding. A credential-free Node GET
    // cannot reproduce other browser-specific negotiated representations.
    if (headers.vary?.split(',').some(name => name.trim().toLowerCase() !== 'accept-encoding')) {
        throw new Error('无法复核由 Vary 选择的预览资源，请用 cocos tools serve-web 提供静态构建后重新试玩');
    }
    return createHash('sha256').update(JSON.stringify([status, ...executionHeaders.map(name => headers[name])])).digest('hex');
}

function networkUrl(address) {
    const url = new URL(address);
    if (url.protocol === 'http:' || url.protocol === 'https:') return url;
}

// Both clients need the same boundary. A live result is observable, but a static
// proof cannot reproduce an API call, a message stream or a worker's response.
function monitorRuntime(pages, entry, { requested, observe } = {}) {
    const { origin } = new URL(entry);
    let reason;
    const socket = () => { reason ??= '无法复核 WebSocket 消息'; };
    const worker = () => { reason ??= '无法复核 Service Worker 提供的运行时数据'; };
    const popup = () => { reason ??= '无法复核额外窗口的运行时数据'; };
    function eligible(request, address) {
        const url = networkUrl(address);
        if (!url || reason) return;
        if (url.origin !== origin) reason = '无法复核跨域构建资源，请将游戏资源与预览入口部署到同一来源后重新试玩';
        else if (request.method() !== 'GET') reason = '无法复核非 GET 运行时请求，验收不会重放接口调用';
        else if (request.resourceType() === 'eventsource') reason = '无法复核 EventSource 消息';
        else if (request.serviceWorker?.()) worker();
        else return url;
    }
    function onRequest(request) {
        if (eligible(request, request.url())) requested?.(request);
    }
    function onResponse(response) {
        if (response.fromServiceWorker?.()) worker();
        const request = response.request();
        const url = eligible(request, response.url());
        if (url) observe?.(response, request, url);
    }
    // Include requests made by workers and controls, once per browser context.
    const contexts = new Set(pages.map(page => page.context?.() ?? page));
    for (const context of contexts) {
        context.on('request', onRequest);
        context.on('response', onResponse);
        context.on('serviceworker', worker);
        if (context.serviceWorkers?.().length) worker();
    }
    for (const page of pages) {
        page.on('websocket', socket);
        page.on('popup', popup);
    }
    return () => {
        for (const context of contexts) {
            context.off('request', onRequest);
            context.off('response', onResponse);
            context.off('serviceworker', worker);
        }
        for (const page of pages) {
            page.off('websocket', socket);
            page.off('popup', popup);
        }
        return reason;
    };
}

// The managed server serves a disposable local build. Unverifiable runtime
// inputs prevent reuse, but don't discard the results of this live replay.
function trackLocalBuild(pages, entry) {
    const finish = monitorRuntime(pages, entry);
    return () => !finish();
}

function trackBuild(targets, entry) {
    const pages = Array.isArray(targets) ? targets : [targets];
    const files = new Map();
    const responses = new Map();
    const pending = [];
    const waiting = new Set();
    let error;
    function observe(response, request, url) {
        waiting.delete(request);
        if (error) return;
        // A digest of the final URL cannot prove that the original URL still points there.
        const status = response.status();
        if (request.redirectedFrom?.() || status >= 300 && status < 400) {
            error = new Error('预览资源发生重定向，请使用最终静态资源地址重新试玩');
            return;
        }
        if (!response.ok()) return;
        const headers = response.headers();
        const type = request.resourceType();
        if (!staticTypes.has(type) && !asset.test(url.pathname) && !codeType.test(headers['content-type']) &&
            headers['x-cocos-static'] !== '1') {
            // An extensionless fetch might be a rules file or an API. Only a static
            // server can disambiguate these without reissuing an arbitrary request.
            error = new Error('无法确认同源请求是否为静态构建资源，请用 cocos tools serve-web 提供构建目录后重新试玩');
            return;
        }
        const key = url.pathname + url.search;
        if (pending.length >= maxFiles * pages.length) {
            error = new Error('预览构建的资源数量超过可复核上限');
            return;
        }
        pending.push(Promise.all([response.body(), response.allHeaders()]).then(([bytes, actual]) => {
            const digest = createHash('sha256').update(bytes).digest('hex');
            const metadata = responseDigest(status, actual);
            if (files.has(key) && (files.get(key) !== digest || responses.get(key) !== metadata)) {
                throw new Error('试玩期间预览构建发生变化');
            }
            files.set(key, digest);
            responses.set(key, metadata);
        }).catch(reason => { error ??= reason; }));
    }
    const finish = monitorRuntime(pages, entry, { requested: request => waiting.add(request), observe });
    return async () => {
        const reason = finish();
        if (reason) throw new Error(reason);
        if (error) throw error;
        if (waiting.size) throw new Error('预览构建资源尚未收到完整响应，请检查网络后重新试玩');
        let timer;
        try {
            await Promise.race([Promise.all(pending), new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error('预览构建资源采集超时，请检查网络后重新试玩')), timeout);
            })]);
        } finally { clearTimeout(timer); }
        if (error) throw error;
        if (files.size > maxFiles) throw new Error('预览构建的资源数量超过可复核上限');
        return { complete: true, version: captureVersion, files: Object.fromEntries(files), responses: Object.fromEntries(responses) };
    };
}

// The standalone gate and Stop hook are synchronous. Keep networking bounded and outside their process.
function verifyBuild(entry, report) {
    const url = new URL(entry);
    if (report.build?.complete !== true || report.build.version !== captureVersion) throw new Error('缺少完整的预览构建记录，请重新试玩');
    const { files, responses } = report.build;
    if (url.href !== report.url || !Object.hasOwn(files ?? {}, url.pathname + url.search)) {
        throw new Error('缺少本次预览构建的入口摘要，请重新试玩');
    }
    if (!responses || Object.keys(files).length !== Object.keys(responses).length ||
        Object.keys(files).some(file => !/^[0-9a-f]{64}$/.test(responses[file]))) {
        throw new Error('缺少完整的预览构建响应摘要，请重新试玩');
    }
    const result = spawnSync(process.execPath, [__filename], {
        input: JSON.stringify({ entry, files, responses }), encoding: 'utf8', windowsHide: true, timeout: timeout + 500,
    });
    if (result.status === changed) throw new Error('预览构建内容已改变，请重新试玩');
    if (result.status === responseChanged) throw new Error('预览构建的响应状态或响应头已改变，请核对 MIME、CSP 等配置后重新试玩');
    if (result.status !== 0) throw new Error('无法复核预览构建，请确认原预览服务和资源可用后重试');
}

async function check({ entry, files, responses }) {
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
            // Node 22 fetch returns raw bytes for unknown encodings, even if
            // the browser would attempt to decompress them and fail.
            const encoding = response.headers.get('content-encoding')?.toLowerCase();
            if (encoding && encoding !== 'identity' && encoding.split(',').some(value =>
                !['gzip', 'x-gzip', 'br', 'deflate'].includes(value.trim()))) throw new Error();
            if (responseDigest(response.status, Object.fromEntries(response.headers)) !== responses[file]) process.exit(responseChanged);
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

module.exports = { trackBuild, trackLocalBuild, verifyBuild };

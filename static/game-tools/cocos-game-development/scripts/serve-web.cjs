#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { parseArgs } = require('node:util');

const types = Object.freeze({
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.map': 'application/json',
    '.wasm': 'application/wasm', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
    '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.ogg': 'audio/ogg', '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
    '.mp4': 'video/mp4', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
});

function under(root, file) {
    const relative = path.relative(root, file);
    return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function serveFiles(root) {
    let origin;
    return http.createServer((request, response) => {
        try {
            // A playtest can reserve this port before the SDK has created its output directory.
            origin ??= fs.realpathSync.native(root);
            if (!['GET', 'HEAD'].includes(request.method)) {
                response.writeHead(405, { Allow: 'GET, HEAD' }).end();
                return;
            }
            const url = decodeURIComponent(new URL(request.url, 'http://127.0.0.1').pathname);
            const candidate = path.resolve(origin, `.${url.endsWith('/') ? `${url}index.html` : url}`);
            if (!under(origin, candidate)) throw new Error('Invalid asset path');
            if (url === '/favicon.ico' && !fs.lstatSync(candidate, { throwIfNoEntry: false })) {
                response.writeHead(204).end();
                return;
            }
            const file = fs.realpathSync.native(candidate);
            const info = fs.statSync(file);
            if (!under(origin, file) || !info.isFile()) throw new Error('Invalid asset path');
            response.writeHead(200, { 'X-Cocos-Static': '1',
                'Content-Type': types[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
                'Content-Length': info.size });
            if (request.method === 'HEAD') response.end();
            else fs.createReadStream(file).on('error', () => response.destroy()).pipe(response);
        } catch { response.writeHead(404).end(); }
    });
}

function main(args) {
    const { values } = parseArgs({ args, options: { dir: { type: 'string' }, port: { type: 'string' }, help: { type: 'boolean', short: 'h' } } });
    if (values.help) { console.log('Usage: cocos tools serve-web --dir <build directory> [--port <port>]'); return; }
    if (!values.dir) throw new Error('--dir 必须指定已构建的 Web 目录');
    const root = fs.realpathSync.native(values.dir);
    const port = Number(values.port ?? 8765);
    if (!fs.statSync(root).isDirectory() || !Number.isInteger(port) || port < 0 || port > 65535) throw new Error('无效的预览目录或端口');
    const server = serveFiles(root);
    server.on('error', error => { console.error(error.message); process.exitCode = 1; });
    server.listen(port, '127.0.0.1', () => console.log(`http://127.0.0.1:${server.address().port}/`));
}

if (require.main === module) {
    try { main(process.argv.slice(2)); }
    catch (error) { console.error(error.message); process.exitCode = 2; }
}
module.exports = { serveFiles };

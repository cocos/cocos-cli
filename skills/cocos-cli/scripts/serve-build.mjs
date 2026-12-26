#!/usr/bin/env node
// Serve a build folder over HTTP in the background, and stop it again.
// Works the same from bash, zsh, PowerShell and cmd.
//
//   node <skill>/scripts/serve-build.mjs start <build dir> [--port <n>]
//   node <skill>/scripts/serve-build.mjs stop [<build dir>]
//
// start: picks the first free port from --port (default 8080), checks that the page
//        answering there is this server, and prints {"url","pid","port","title"}.
//        Servers started this way are recorded in .serve-build.json in the current directory.
// stop:  stops the servers for <build dir>, or every server recorded in the current directory.
//        A recorded pid is killed only after the port still answers with that server's token.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const STATE = path.resolve('.serve-build.json');
const TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.wasm': 'application/wasm',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.mp3': 'audio/mpeg',
    '.ogg': 'audio/ogg',
    '.wav': 'audio/wav',
    '.ttf': 'font/ttf',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
};

function usage(message) {
    if (message) console.error(message);
    console.error('usage: serve-build.mjs start <build dir> [--port <n>]');
    console.error('       serve-build.mjs stop [<build dir>]');
    process.exit(2);
}

function readState() {
    try {
        return JSON.parse(fs.readFileSync(STATE, 'utf8'));
    } catch {
        return [];
    }
}

function writeState(entries) {
    if (entries.length) fs.writeFileSync(STATE, `${JSON.stringify(entries, null, 2)}\n`);
    else fs.rmSync(STATE, { force: true });
}

function isRunning(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

function samePath(left, right) {
    const a = path.resolve(left);
    const b = path.resolve(right);
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function portIsFree(port) {
    return new Promise((resolve) => {
        const probe = net.createServer();
        probe.once('error', () => resolve(false));
        probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
    });
}

function get(url) {
    return new Promise((resolve, reject) => {
        const request = http.get(url, (response) => {
            let body = '';
            response.setEncoding('utf8');
            response.on('data', (chunk) => { body += chunk; });
            response.on('end', () => resolve({ headers: response.headers, body }));
        });
        request.setTimeout(2000, () => request.destroy(new Error('timeout')));
        request.on('error', reject);
    });
}

async function isOurServer(entry) {
    if (!entry || !entry.token || !entry.port) return false;
    try {
        const { headers } = await get(`http://127.0.0.1:${entry.port}/`);
        return headers['x-serve-build'] === entry.token;
    } catch {
        return false;
    }
}

function serve(root, port, token) {
    const server = http.createServer((request, response) => {
        const urlPath = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
        let file = path.join(root, urlPath);
        if (file !== root && !file.startsWith(root + path.sep)) {
            response.writeHead(403).end();
            return;
        }
        if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
        fs.readFile(file, (error, data) => {
            if (error) {
                response.writeHead(404, { 'X-Serve-Build': token }).end('not found');
                return;
            }
            response.writeHead(200, {
                'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
                'Cache-Control': 'no-store',
                'X-Serve-Build': token,
            });
            response.end(data);
        });
    });
    server.on('error', () => process.exit(1));
    server.listen(port, '127.0.0.1');
}

async function start(dir, firstPort) {
    const root = path.resolve(dir);
    if (!fs.existsSync(path.join(root, 'index.html'))) usage(`${dir} has no index.html; pass the build folder, for example game/build/web-mobile`);

    for (let port = firstPort; port < firstPort + 20; port++) {
        if (!(await portIsFree(port))) continue;
        const result = await tryPort(root, port);
        if (result) {
            const entries = [];
            for (const entry of readState()) {
                if (await isOurServer(entry)) entries.push(entry);
            }
            entries.push({ pid: result.pid, port, dir: root, token: result.token });
            writeState(entries);
            console.log(JSON.stringify({ url: result.url, pid: result.pid, port, title: result.title }));
            return;
        }
    }
    console.error(`could not serve ${dir} on any port from ${firstPort} to ${firstPort + 19}`);
    process.exit(1);
}

// Starts a server on the port and checks that the page answering there is ours.
async function tryPort(root, port) {
    const token = crypto.randomBytes(8).toString('hex');
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'serve', root, String(port), token], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
    });
    let exited = false;
    child.on('exit', () => { exited = true; });
    child.unref();

    const url = `http://127.0.0.1:${port}/`;
    for (let i = 0; i < 40 && !exited; i++) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        try {
            const { headers, body } = await get(url);
            if (headers['x-serve-build'] !== token) break;
            const title = (body.match(/<title>([^<]*)<\/title>/i) || [])[1] || '';
            return { url, pid: child.pid, title, token };
        } catch {
            // not listening yet
        }
    }
    if (!exited) process.kill(child.pid);
    return null;
}

async function stop(dir) {
    const root = dir && path.resolve(dir);
    const entries = readState();
    const stopped = [];
    const kept = [];
    for (const entry of entries) {
        if (root && !samePath(entry.dir, root)) {
            kept.push(entry);
            continue;
        }
        if (await isOurServer(entry)) {
            if (isRunning(entry.pid)) process.kill(entry.pid);
            stopped.push(entry.port);
        }
    }
    writeState(kept);
    console.log(JSON.stringify({ stopped }));
}

const [mode, ...args] = process.argv.slice(2);
if (mode === 'serve') {
    serve(args[0], Number(args[1]), args[2]);
} else if (mode === 'start') {
    let dir;
    let port = 8080;
    for (let i = 0; i < args.length; i++) {
        if (args[i] === '--port' || args[i] === '-p') port = Number(args[++i]);
        else if (!dir) dir = args[i];
        else usage(`unexpected argument: ${args[i]}`);
    }
    if (!dir) usage();
    await start(dir, port);
} else if (mode === 'stop') {
    await stop(args[0]);
} else {
    usage();
}

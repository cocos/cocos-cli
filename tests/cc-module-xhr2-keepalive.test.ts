import { spawn, type ChildProcess } from 'child_process';
import { configureNodeXMLHttpRequest } from '../packages/cc-module/src/preload';

function startShortKeepAliveServer(): Promise<{ proc: ChildProcess; port: number }> {
    return new Promise((resolve, reject) => {
        const script = `
            const http = require('http');
            const server = http.createServer((req, res) => {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: true, url: req.url }));
            });
            server.keepAliveTimeout = 50;
            server.listen(0, '127.0.0.1', () => {
                process.stdout.write(String(server.address().port) + '\\n');
            });
        `;
        const proc = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        proc.stdout.on('data', (chunk) => {
            stdout += chunk.toString();
            const nl = stdout.indexOf('\n');
            if (nl !== -1) {
                const port = Number(stdout.slice(0, nl).trim());
                if (Number.isFinite(port) && port > 0) {
                    resolve({ proc, port });
                } else {
                    reject(new Error(`Invalid server port output: ${stdout}`));
                }
            }
        });
        proc.stderr.on('data', (chunk) => {
            stderr += chunk.toString();
        });
        proc.once('error', reject);
        proc.once('exit', (code) => {
            if (!stdout.includes('\n')) {
                reject(new Error(`Server exited early with code ${code}: ${stderr}`));
            }
        });
    });
}

function sendGet(XMLHttpRequestCtor: any, url: string): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequestCtor();
        xhr.open('GET', url, true);
        xhr.onload = () => resolve({ status: xhr.status, body: xhr.responseText });
        xhr.onerror = () => reject(new Error(`download failed: ${url}, status: ${xhr.status}(error)`));
        xhr.send(null);
    });
}

function blockEventLoop(ms: number) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        // Intentional synchronous stall simulating long worker shader compilation.
    }
}

describe('cc-module xhr2 keep-alive configuration', () => {
    it('does not reuse server-closed sockets after a synchronous event-loop stall', async () => {
        const { proc, port } = await startShortKeepAliveServer();
        try {
            const XMLHttpRequest = configureNodeXMLHttpRequest();
            const first = await sendGet(XMLHttpRequest, `http://127.0.0.1:${port}/first.json`);
            expect(first.status).toBe(200);

            blockEventLoop(200);

            const second = await sendGet(XMLHttpRequest, `http://127.0.0.1:${port}/second.json`);
            expect(second.status).toBe(200);
            expect(JSON.parse(second.body)).toEqual({ ok: true, url: '/second.json' });
        } finally {
            proc.kill();
        }
    });
});

import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createServer, get } from 'http';
import { ServerService } from '../../src/server/server';
jest.mock('../../src/server/socket', () => ({ socketService: { startup: jest.fn(), closeTransports: jest.fn() } }));
jest.mock('../../src/server/console-log', () => ({
    consoleLogService: { startup: jest.fn(), disconnect: jest.fn(), injectMiddleware: (_req: unknown, _res: unknown, next: () => void) => next() },
}));
jest.mock('../../src/server/middleware', () => {
    const express = require('express');
    return { middlewareService: { router: express.Router(), staticRouter: express.Router() } };
});
import { clearBuildPaths, getBuildUrlPath, registerBuildPath } from '../../src/core/builder/build.middleware';
import { SchemaOtherPlatformBuildOption } from '../../src/api/builder/schema';

const requestResource = (url: string, options: RequestInit = {}) => fetch(url, { ...options, headers: { ...options.headers, Connection: 'close' } });

describe('shared server build resources', () => {
    let root: string;
    let service: ServerService;
    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'cli-resources-'));
        service = new ServerService();
        clearBuildPaths();
    });
    afterEach(async () => {
        await service.stop();
        clearBuildPaths();
        rmSync(root, { recursive: true, force: true });
    });

    it('keeps boolean input in the generic platform API schema and rejects strings', () => {
        for (const useBuiltinServer of [true, false]) {
            expect(SchemaOtherPlatformBuildOption.parse({ platform: 'wechatgame', useBuiltinServer }).useBuiltinServer).toBe(useBuiltinServer);
        }
        expect(SchemaOtherPlatformBuildOption.parse({}).useBuiltinServer).toBeUndefined();
        expect(SchemaOtherPlatformBuildOption.safeParse({ useBuiltinServer: 'false' }).success).toBe(false);
    });

    it('serves actual resources with encoded names, HEAD and CORS; excludes control APIs and writes', async () => {
        mkdirSync(join(root, 'remote'));
        writeFileSync(join(root, 'remote', '测试 file.json'), '{"bundle":true}');
        registerBuildPath('wechatgame', '测试 output', root);
        await service.start(undefined, '127.0.0.1');
        const urls = [service.url];
        expect(service.isRunning).toBe(true);
        const url = `${urls[0]}/build/wechatgame/${encodeURIComponent('测试 output')}/remote/${encodeURIComponent('测试 file.json')}`;
        const response = await requestResource(url, { headers: { Origin: 'https://servicewechat.com' } });
        expect(await response.json()).toEqual({ bundle: true });
        expect(response.headers.get('access-control-allow-origin')).toBe('*');
        expect((await requestResource(url, { method: 'HEAD' })).status).toBe(200);
        expect((await requestResource(url, { method: 'POST', headers: { Origin: 'https://servicewechat.com' } })).status).toBe(403);
        expect((await requestResource(`${urls[0]}/mcp`, { headers: { Origin: 'https://servicewechat.com' } })).status).toBe(403);
        const rejectedHost = await new Promise<number | undefined>((resolve, reject) => {
            get(url, { headers: { Host: 'untrusted.example', Connection: 'close' } }, response => {
                response.resume();
                resolve(response.statusCode);
            }).on('error', reject);
        });
        expect(rejectedHost).toBe(403);
        expect((await requestResource(`${urls[0]}/mcp`)).status).toBe(404);
        await service.stop();
        expect(service.isRunning).toBe(false);
        expect(getBuildUrlPath(root)).toBeUndefined();
        await expect(requestResource(url)).rejects.toThrow();
    });

    it('rejects traversal and junction escapes', async () => {
        const output = join(root, 'output');
        const outside = join(root, 'outside');
        mkdirSync(output); mkdirSync(outside);
        writeFileSync(join(outside, 'secret.txt'), 'private');
        symlinkSync(outside, join(output, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
        registerBuildPath('wechatgame', 'game', output);
        await service.start(undefined, '127.0.0.1');
        const url = service.url;
        for (const file of ['escape/secret.txt', '..%2Foutside%2Fsecret.txt', '..%5Coutside%5Csecret.txt']) {
            expect((await requestResource(`${url}/build/wechatgame/game/${file}`)).status).toBe(404);
        }
    });

    it('cleans stale mappings and preserves registered paths', () => {
        registerBuildPath('wechatgame', 'game', root);
        expect(getBuildUrlPath(root)).toBe('wechatgame/game');
        registerBuildPath('wechatgame', 'game', join(root, 'new'));
        expect(getBuildUrlPath(root)).toBeUndefined();
        expect(getBuildUrlPath(join(root, 'new'))).toBe('wechatgame/game');
        expect(() => registerBuildPath('wechatgame', '../escape', root)).toThrow();
        clearBuildPaths();
        expect(getBuildUrlPath(join(root, 'new'))).toBeUndefined();
    });

    it('uses the actual available port when the preferred port is occupied', async () => {
        const occupied = createServer();
        await new Promise<void>(resolve => occupied.listen(0, '127.0.0.1', resolve));
        const address = occupied.address() as { port: number };
        try {
            await service.start(address.port, '127.0.0.1');
            expect(service.port).not.toBe(address.port);
            expect(new URL(service.url).port).toBe(String(service.port));
        } finally {
            await new Promise<void>((resolve, reject) => occupied.close(error => error ? reject(error) : resolve()));
        }
    });

});

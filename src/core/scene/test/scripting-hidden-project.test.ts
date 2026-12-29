import express from 'express';
import { mkdtemp, mkdir, writeFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { once } from 'events';

let mockSystemJsHomeDir = '';
let mockWhenSystemJsReady: () => Promise<void> = async () => {};
jest.mock('../../scripting/programming/FacetInstance', () => ({
    waitForProgrammingFacet: async () => ({
        systemJsHomeDir: mockSystemJsHomeDir,
        whenSystemJsReady: () => mockWhenSystemJsReady(),
    }),
}));

import { scriptingRoutes } from '../runtime/resources/scripting-routes';

async function serveAndFetch(pathname: string): Promise<{ status: number; body: string }> {
    const route = scriptingRoutes.find(item => item.url instanceof RegExp && item.url.source === '^\\/scripting\\/systemjs')!;
    const app = express();
    app.get(route.url, route.handler);
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('Missing test server address');
        const response = await fetch(`http://127.0.0.1:${address.port}${pathname}`);
        return { status: response.status, body: await response.text() };
    } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
}

describe('scripting resources in hidden project directories', () => {
    afterEach(() => {
        mockWhenSystemJsReady = async () => {};
    });

    it('serves SystemJS from an isolated .agent project', async () => {
        const root = await mkdtemp(join(tmpdir(), 'cocos-hidden-project-'));
        mockSystemJsHomeDir = join(root, '.agent', 'temp', 'programming', 'preview', 'systemjs');
        await mkdir(mockSystemJsHomeDir, { recursive: true });
        await writeFile(join(mockSystemJsHomeDir, 'system.js'), 'globalThis.System = {};');
        try {
            const result = await serveAndFetch('/scripting/systemjs/system.js');
            expect(result.status).toBe(200);
            expect(result.body).toBe('globalThis.System = {};');
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('waits for SystemJS readiness gate before reading from systemJsHomeDir', async () => {
        const root = await mkdtemp(join(tmpdir(), 'cocos-systemjs-gate-'));
        mockSystemJsHomeDir = join(root, 'preview', 'systemjs');
        await mkdir(mockSystemJsHomeDir, { recursive: true });
        mockWhenSystemJsReady = async () => {
            await new Promise<void>(resolve => setTimeout(resolve, 150));
            await writeFile(join(mockSystemJsHomeDir, 'system.js'), 'globalThis.System = { ready: true };');
        };
        try {
            const result = await serveAndFetch('/scripting/systemjs/system.js');
            expect(result.status).toBe(200);
            expect(result.body).toBe('globalThis.System = { ready: true };');
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
});

import { mkdirSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { registerBuildPath, clearBuildPaths } from '../build.middleware';
const mockServer = { isRunning: false, url: 'http://192.168.1.10:12345' };
jest.mock('../../../server/server', () => ({ serverService: mockServer }));

const mockBuilderConfig = { projectRoot: '' };
jest.mock('../share/builder-config', () => ({ __esModule: true, default: mockBuilderConfig }));
jest.mock('../share/texture-compress', () => ({}));
jest.mock('../../base/i18n', () => ({ __esModule: true, default: {} }));
jest.mock('../../base/utils', () => ({ __esModule: true, default: { Path: { resolveToRaw: (path: string) => path } } }));

it('generates an encoded resource root only for existing registered paths and a running service', async () => {
    const { getServerUrl } = await import('../share/utils');
    const root = mkdtempSync(join(tmpdir(), 'cli-url-'));
    const base = mockServer.url;
    try {
        await expect(getServerUrl(join(root, 'absent'))).rejects.toThrow('Build path not found');
        await expect(getServerUrl(root)).rejects.toThrow('not running');
        mockServer.isRunning = true;
        await expect(getServerUrl(root)).rejects.toThrow('not registered');
        registerBuildPath('wechatgame', '中文 output', root);
        expect(await getServerUrl(root)).toBe(`${base}/build/wechatgame/${encodeURIComponent('中文 output')}/`);
        mockServer.url = 'https://192.168.1.10:18443';
        expect(await getServerUrl(root)).toBe(`${mockServer.url}/build/wechatgame/${encodeURIComponent('中文 output')}/`);
        mockServer.url = 'http://0.0.0.0:9527';
        await expect(getServerUrl(root)).rejects.toThrow('PinK settings');
    } finally {
        mockServer.url = base;
        mockServer.isRunning = false;
        clearBuildPaths();
        rmSync(root, { recursive: true, force: true });
    }
});

it('encodes web preview directories before and after registration', async () => {
    const { getPreviewUrl } = await import('../platforms/web-common/utils');
    const root = mkdtempSync(join(tmpdir(), 'cli-preview-'));
    const name = '夜航 体验#3';
    const dest = join(root, 'build', name);
    const expected = `${mockServer.url}/build/web-mobile/${encodeURIComponent(name)}/index.html`;
    try {
        mockBuilderConfig.projectRoot = root;
        mkdirSync(dest, { recursive: true });

        await expect(getPreviewUrl(dest)).resolves.toBe(
            `${mockServer.url}/build/${encodeURIComponent(name)}/index.html`,
        );
        await expect(getPreviewUrl(dest, 'web-mobile')).resolves.toBe(expected);
        await expect(getPreviewUrl(dest)).resolves.toBe(expected);
    } finally {
        mockBuilderConfig.projectRoot = '';
        clearBuildPaths();
        rmSync(root, { recursive: true, force: true });
    }
});

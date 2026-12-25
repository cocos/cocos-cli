const mockQueryAssetInfo = jest.fn();
const mockReadFile = jest.fn();
const mockPathExists = jest.fn();
const mockAssetDBInfo: Record<string, { library: string }> = {
    internal: { library: '/proj/internal-library' },
    assets: { library: '/proj/assets-library' },
};

jest.mock('../../assets', () => ({
    assetManager: {
        queryAssetInfo: (...args: unknown[]) => mockQueryAssetInfo(...args),
    },
    assetDBManager: {
        assetDBInfo: mockAssetDBInfo,
    },
}));

jest.mock('fs-extra', () => ({
    readFile: (...args: unknown[]) => mockReadFile(...args),
    pathExists: (...args: unknown[]) => mockPathExists(...args),
}));

import { refreshPerfSwitchCache } from '../../base/perf-switches';
import sceneMiddleware from '../scene.middleware';

const route2 = sceneMiddleware.get!.find((item) => item.url === '/:dir/:uuid.:ext')!;
const route3 = sceneMiddleware.get!.find((item) => item.url === '/:dir/:uuid/:nativeName.:ext')!;

function createResponse() {
    const response = {
        setHeader: jest.fn(),
        status: jest.fn(),
        send: jest.fn(),
        json: jest.fn(),
    };
    response.status.mockReturnValue(response);
    return response;
}

describe('SceneMiddleware pass-through under sceneTwoStageGate', () => {
    const envKey = 'COCOS_PERF_SCENE_TWO_STAGE_GATE';
    let saved: string | undefined;

    beforeEach(() => {
        saved = process.env[envKey];
        jest.clearAllMocks();
        mockQueryAssetInfo.mockReturnValue(undefined);
        mockPathExists.mockResolvedValue(false);
        mockReadFile.mockResolvedValue(Buffer.from('{}'));
        refreshPerfSwitchCache();
    });

    afterEach(() => {
        if (saved === undefined) delete process.env[envKey];
        else process.env[envKey] = saved;
        refreshPerfSwitchCache();
    });

    it('keeps original 404 behavior for /preview/settings.js when switch OFF', async () => {
        process.env[envKey] = '0';
        refreshPerfSwitchCache();
        const res = createResponse();
        const next = jest.fn();
        await (route2.handler as any)({ params: { dir: 'preview', uuid: 'settings', ext: 'js' }, query: {}, headers: {}, url: '/preview/settings.js' }, res, next);
        expect(next).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(404);
    });

    it('passes preview/scene/settings.js/chunks namespaces straight to next() when ON', async () => {
        process.env[envKey] = '1';
        refreshPerfSwitchCache();
        for (const [dir, uuid, ext] of [
            ['preview', 'settings', 'js'],
            ['scene', 'current', 'json'],
            ['scene', '7e19a498-25fb-4539-83c0-8c1d1898495e', 'json'],
            ['assets', 'internal', 'config.json'],
        ]) {
            const res = createResponse();
            const next = jest.fn();
            await (route2.handler as any)({ params: { dir, uuid, ext }, query: {}, headers: {}, url: `/${dir}/${uuid}.${ext}` }, res, next);
            expect(next).toHaveBeenCalledTimes(1);
            expect(res.status).not.toHaveBeenCalled();
        }
        expect(mockQueryAssetInfo).not.toHaveBeenCalled();

        const res3 = createResponse();
        const next3 = jest.fn();
        await (route3.handler as any)({ params: { dir: 'scene-editor', uuid: 'assets', nativeName: 'config', ext: 'json' }, query: {}, headers: {}, url: '/scene-editor/assets/x/config.json' }, res3, next3);
        expect(next3).toHaveBeenCalledTimes(1);
        expect(res3.status).not.toHaveBeenCalled();
    });

    it('falls through via next() on unresolved non-namespace path when ON instead of swallowing with 404', async () => {
        process.env[envKey] = '1';
        refreshPerfSwitchCache();
        const res = createResponse();
        const next = jest.fn();
        await (route2.handler as any)({ params: { dir: 'ab', uuid: 'custom-virtual-module', ext: 'js' }, query: {}, headers: {}, url: '/ab/custom-virtual-module.js' }, res, next);
        expect(next).toHaveBeenCalledTimes(1);
        expect(res.status).not.toHaveBeenCalled();
    });

    it('still serves real library asset bytes and does not next() when ON', async () => {
        process.env[envKey] = '1';
        refreshPerfSwitchCache();
        const uuid = '84ac6f69-3086-455a-86a4-561da8ee710b';
        const fp = '/proj/internal-library/84/84ac6f69-3086-455a-86a4-561da8ee710b.json';
        mockQueryAssetInfo.mockReturnValue({ library: { '.json': fp } });
        mockReadFile.mockResolvedValue(Buffer.from('{"ok":true}'));
        const res = createResponse();
        const next = jest.fn();
        await (route2.handler as any)({
            params: { dir: '84', uuid, ext: 'json' },
            query: { isBrowser: 'true' },
            headers: { 'user-agent': 'Mozilla/5.0' },
            url: `/${dirOr(uuid)}/${uuid}.json`,
        }, res, next);
        expect(next).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(200);
    });

    function dirOr(u: string) { return u.slice(0, 2); }
});

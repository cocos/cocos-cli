import { refreshPerfSwitchCache } from '../../base/perf-switches';
const mockExecFile = jest.fn();
const mockExecSync = jest.fn();

jest.mock('child_process', () => ({
    execFile: (...args: unknown[]) => mockExecFile(...args),
    execSync: (...args: unknown[]) => mockExecSync(...args),
}));
jest.mock('@ffprobe-installer/ffprobe', () => ({ path: '/fake/ffprobe' }), { virtual: true });
jest.mock('../../base/i18n', () => ({ __esModule: true, default: { t: (k: string) => k } }));
jest.mock('../../base/utils', () => ({ __esModule: true, default: {} }));
jest.mock('../../engine/editor-extends/missing-reporter/missing-class-reporter', () => ({ MissingClass: class {} }));
jest.mock('@cocos/asset-db', () => ({
    setDistributedImportExecHandler: jest.fn(), Asset: class {} }));

import { getMediaDuration } from '../asset-handler/utils';

describe('getMediaDuration', () => {
    beforeEach(() => {
        mockExecFile.mockReset();
        mockExecSync.mockReset();
        delete process.env.COCOS_PERF_ASYNC_MEDIA_DURATION;
        refreshPerfSwitchCache();
    });

    it('uses execFile with argument array without shell and returns parsed duration', async () => {
        mockExecFile.mockImplementation((bin: string, args: string[], opts: unknown, cb: (e: Error | null, out: string) => void) => {
            setImmediate(() => cb(null, '3.250000\n'));
            return {} as any;
        });
        const file = `/tmp/cyberpunk audio/${Math.random()}.wav`;
        const duration = await getMediaDuration(file);
        expect(duration).toBe(3.25);
        expect(mockExecFile).toHaveBeenCalledWith(
            '/fake/ffprobe',
            ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file],
            expect.objectContaining({ encoding: 'utf8' }),
            expect.any(Function),
        );
        expect(mockExecSync).not.toHaveBeenCalled();
    });

    it('limits concurrent ffprobe processes to at most 8', async () => {
        let active = 0;
        let peak = 0;
        mockExecFile.mockImplementation((bin: string, args: string[], opts: unknown, cb: (e: Error | null, out: string) => void) => {
            active++;
            peak = Math.max(peak, active);
            setTimeout(() => { active--; cb(null, '1.5\n'); }, 15);
            return {} as any;
        });
        const results = await Promise.all(Array.from({ length: 40 }, (_, i) => getMediaDuration(`/tmp/bulk-test-${i}-${Date.now()}.wav`)));
        expect(results.every(r => r === 1.5)).toBe(true);
        expect(peak).toBeLessThanOrEqual(8);
        expect(peak).toBeGreaterThan(1);
    });

    it('falls back to execSync when disabled via env and wraps errors', async () => {
        process.env.COCOS_PERF_ASYNC_MEDIA_DURATION = '0';
        refreshPerfSwitchCache();
        mockExecSync.mockReturnValue(Buffer.from('2.5\n'));
        const d = await getMediaDuration('/tmp/sync-test.wav');
        expect(d).toBe(2.5);
        expect(mockExecFile).not.toHaveBeenCalled();

        delete process.env.COCOS_PERF_ASYNC_MEDIA_DURATION;
        refreshPerfSwitchCache();
        mockExecFile.mockImplementation((bin: string, args: string[], opts: unknown, cb: (e: Error | null, out: string) => void) => {
            cb(new Error('bad file'), '');
            return {} as any;
        });
        await expect(getMediaDuration('/tmp/bad-test.wav')).rejects.toThrow('获取媒体时长失败: bad file');
    });
});

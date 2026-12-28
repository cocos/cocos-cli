import sharp from 'sharp';
import { preparePng } from '../distributed/png-stage-entry';
import { setPreparedPng, consumePreparedPng } from '../distributed/png-stage';
import { imageAdmissionScore } from '../distributed/add-files-lpt';
import { getImageStage, ImageStartupStage } from '../distributed/image-stage-startup';
import { handleImageUserData } from '../asset-handler/assets/image/utils';

jest.mock('cc', () => ({}), { virtual: true });
jest.mock('../asset-handler/utils', () => ({}));
jest.mock('../asset-handler/assets/texture-base', () => ({}));

const input = async (alpha: number) => sharp(Buffer.from([1, 2, 3, alpha, 9, 8, 7, 255]), {
    raw: { width: 2, height: 1, channels: 4 },
}).png().toBuffer();

it.each([0, 1, 254, 255])('checks processed bytes and single use, alpha=%s', async alpha => {
    const bytes = await input(alpha);
    const prepared = await preparePng(bytes);
    expect(prepared).toBeDefined();
    const asset = { userData: { fixAlphaTransparencyArtifacts: true } } as unknown as Parameters<typeof handleImageUserData>[0];
    const original = await handleImageUserData(asset, bytes, '.png');
    setPreparedPng(asset, prepared!);
    const steps: string[] = [];
    expect(await handleImageUserData(asset, bytes, '.png', step => steps.push(step))).toEqual(original);
    expect(steps).toContain('image-alpha-staged');
    expect(consumePreparedPng(asset, bytes)).toBeUndefined();
    if (alpha === 0) {
        expect(await sharp(original).raw().toBuffer()).toEqual(Buffer.from([9, 8, 7, 0, 9, 8, 7, 255]));
    }
});

it('rejects stale content and unsupported layouts', async () => {
    const first = await input(0);
    const prepared = await preparePng(first);
    const asset = {};
    setPreparedPng(asset, prepared!);
    expect(consumePreparedPng({}, first)).toBeUndefined();
    expect(consumePreparedPng(asset, await input(19))).toBeUndefined();
    expect(consumePreparedPng(asset, first)).toBeUndefined();
    expect(await preparePng(await sharp(first).removeAlpha().png().toBuffer())).toBeUndefined();
    expect(await preparePng(Buffer.alloc(0))).toBeUndefined();
});

it('never substitutes the unflipped result after a vertical flip', async () => {
    const bytes = await input(0);
    const asset = { userData: { fixAlphaTransparencyArtifacts: true, flipVertical: true } } as unknown as Parameters<typeof handleImageUserData>[0];
    setPreparedPng(asset, (await preparePng(bytes))!);
    const steps: string[] = [];
    await handleImageUserData(asset, bytes, '.png', step => steps.push(step));
    expect(steps).not.toContain('image-alpha-staged');
    expect(steps).toContain('image-alpha-encode');
});

it('does not leak a cancelled stage into the next startup', async () => {
    const db = {};
    const stage = new ImageStartupStage(db);
    stage.start(['missing.hdr'], '', true, false);
    expect(stage.takeHdr('other.hdr')).toBeUndefined();
    const next = new ImageStartupStage(db);
    expect(getImageStage(db)).toBe(stage);
    next.start([], '', false, true);
    await stage.dispose();
    expect(getImageStage(db)).toBe(next);
    expect(stage.takeHdr('missing.hdr')).toBeUndefined();
    await next.dispose();
    await next.dispose();
    expect(getImageStage(db)).toBeUndefined();
});

it('keeps conversion work ahead of prepared PNGs without changing unrelated scores', () => {
    const task = { source: 'a.PNG', meta: { importer: 'image', userData: { fixAlphaTransparencyArtifacts: true } } };
    expect(imageAdmissionScore(task, 1200, false)).toBeGreaterThan(imageAdmissionScore(task, 1200, true));
    const model = { source: 'a.fbx', meta: { importer: 'fbx' } };
    expect(imageAdmissionScore(model, 1200, false)).toBe(imageAdmissionScore(model, 1200, true));
});

it('binds cached alpha bytes to the actual PNG, keeping asset flags independent', async () => {
    const fs = await import('node:fs');
    const dir = fs.mkdtempSync((await import('node:path')).join((await import('node:os')).tmpdir(), 'alpha-check-'));
    const saved = [process.env.COCOS_PERF_CAS_DIR, process.env.COCOS_PERF_CAS_ALPHA];
    const processPng = async (bytes: Buffer, uuid: string, flags = {}) => {
        const ticks: string[] = [];
        const asset = { uuid, userData: { fixAlphaTransparencyArtifacts: true, ...flags } };
        const output = await handleImageUserData(asset as unknown as Parameters<typeof handleImageUserData>[0],
            bytes, '.png', step => ticks.push(step));
        return { output, ticks, asset };
    };
    try {
        const bytes = await input(0);
        process.env.COCOS_PERF_CAS_DIR = dir;
        process.env.COCOS_PERF_CAS_ALPHA = '0';
        const plain = await processPng(bytes, 'a');
        const green = await processPng(bytes, 'a', { flipGreenChannel: true });
        process.env.COCOS_PERF_CAS_ALPHA = '1';
        const first = await processPng(bytes, 'a');
        const hit = await processPng(bytes, 'b');
        expect(first.ticks).toContain('image-alpha-encode');
        expect(hit.ticks).toContain('image-alpha-restored');
        expect(hit.output).toEqual(plain.output);
        expect(hit.asset.uuid).toBe('b');
        expect((await processPng(bytes, 'c', { flipGreenChannel: true })).output).toEqual(green.output);
        for (const flags of [{ flipVertical: true }, { fixAlphaTransparencyArtifacts: false }]) {
            expect((await processPng(bytes, 'd', flags)).ticks).not.toContain('image-alpha-restored');
        }
        expect((await processPng(await input(1), 'd')).ticks).not.toContain('image-alpha-restored');
    } finally {
        ['COCOS_PERF_CAS_DIR', 'COCOS_PERF_CAS_ALPHA'].forEach((key, i) => {
            if (saved[i] === undefined) delete process.env[key];
            else process.env[key] = saved[i];
        });
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

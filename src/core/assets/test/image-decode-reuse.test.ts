import Sharp from 'sharp';
import { refreshPerfSwitchCache } from '../../base/perf-switches';
import { convertTGA, type ConvertedTga } from '../asset-handler/assets/image/image-mics';
import { handleImageUserData } from '../asset-handler/assets/image/utils';

jest.mock('cc', () => ({
    Rect: class {
        constructor(public x: number, public y: number, public width: number, public height: number) {}
        get xMax() { return this.x + this.width; }
        get yMax() { return this.y + this.height; }
    },
}), { virtual: true });
jest.mock('../asset-handler/utils', () => ({}));
jest.mock('../asset-handler/assets/texture-base', () => ({}));

const rgba = Buffer.from([4, 120, 1, 0, 7, 5, 1, 255, 0, 1, 2, 128, 42, 0, 3, 255]);
const create = () => Sharp(rgba, { raw: { width: 2, height: 2, channels: 4 } });
const key = 'COCOS_PERF_IMAGE_DECODE_REUSE';
const encoder = 'COCOS_PERF_SHARP_TGA_ENCODE';
const original = new Map([key, encoder].map(name => [name, process.env[name]] as const));

async function compare(data: Buffer, ext: string, flags: Record<string, boolean>, tga?: ConvertedTga) {
    const processImage = async (enabled: boolean) => {
        process.env[key] = enabled ? '1' : '0';
        refreshPerfSwitchCache();
        const userData = { fixAlphaTransparencyArtifacts: true, ...flags };
        const asset = { userData } as unknown as Parameters<typeof handleImageUserData>[0];
        const steps: string[] = [];
        const output = await handleImageUserData(asset, data, ext, step => steps.push(step), tga);
        return { output, userData, steps };
    };
    const before = await processImage(false);
    const after = await processImage(true);
    expect(after.userData).toEqual(before.userData);
    expect(after.output.equals(before.output)).toBe(true);
    expect((await Sharp(after.output).raw().toBuffer()).equals(await Sharp(before.output).raw().toBuffer())).toBe(true);
    return after.steps;
}

describe('task-local image metadata and TGA pixel reuse', () => {
    afterEach(() => {
        for (const [name, value] of original) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
        refreshPerfSwitchCache();
    });

    it('shares metadata for unchanged transparent PNG and preserves the green-channel transform', async () => {
        const steps = await compare(await create().png().toBuffer(), '.png', { flipGreenChannel: true });
        expect(steps).toContain('image-alpha-metadata-reuse');
        expect(steps).toContain('image-alpha-bleed');
        expect(steps).toContain('image-green-invert');
    });

    it('keeps JPEG and HDR-converted PNG without alpha repair on the normal path', async () => {
        const jpeg = await compare(await create().jpeg().toBuffer(), '.jpg', {});
        const rgbe = await compare(await create().png().toBuffer(), '.png', { fixAlphaTransparencyArtifacts: false, isRGBE: true });
        expect(jpeg).toEqual(['image-metadata']);
        expect(rgbe).toEqual(['image-metadata']);
    });

    it.each(['0', '1'])('reuses exact TGA pixels until flip or replacement, sharp encoder %s', async enabled => {
        process.env[encoder] = enabled;
        refreshPerfSwitchCache();
        const header = Buffer.alloc(18);
        header[2] = 2;
        header.writeUInt16LE(2, 12);
        header.writeUInt16LE(2, 14);
        header[16] = 32;
        header[17] = 0x28;
        const tga = await convertTGA(Buffer.concat([header, rgba]), true);
        expect(tga.rgba).toEqual(await Sharp(tga.data).raw().toBuffer());
        expect(await compare(tga.data, '.png', {}, tga)).toContain('image-alpha-decode-reuse');
        expect(await compare(tga.data, '.png', { flipVertical: true }, tga)).toContain('image-alpha-decode');
        expect(await compare(Buffer.from(tga.data), '.png', {}, tga)).toContain('image-alpha-decode');
    });
});

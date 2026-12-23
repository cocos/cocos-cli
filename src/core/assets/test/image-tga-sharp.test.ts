import { convertTGA } from '../asset-handler/assets/image/image-mics';
import { refreshPerfSwitchCache } from '../../base/perf-switches';
import Sharp from 'sharp';

function makeTinyTga(): Buffer {
    const w = 4, h = 4;
    const header = Buffer.alloc(18);
    header[2] = 2; // uncompressed true-color
    header.writeUInt16LE(w, 12);
    header.writeUInt16LE(h, 14);
    header[16] = 32; // 32bpp BGRA
    header[17] = 8 | 0x20; // 8 alpha bits, top-left origin
    const pixels = Buffer.alloc(w * h * 4);
    for (let i = 0; i < w * h; i++) {
        pixels[i * 4 + 0] = (i * 17) & 255;
        pixels[i * 4 + 1] = (i * 31) & 255;
        pixels[i * 4 + 2] = (i * 47) & 255;
        pixels[i * 4 + 3] = 255 - (i * 5) & 255;
    }
    return Buffer.concat([header, pixels]);
}

describe('sharp TGA encode switch', () => {
    afterEach(() => {
        delete process.env.COCOS_PERF_SHARP_TGA_ENCODE;
        refreshPerfSwitchCache();
    });

    it('produces identical decoded RGBA pixels with switch on and off', async () => {
        process.env.COCOS_PERF_SHARP_TGA_ENCODE = '0';
        refreshPerfSwitchCache();
        const legacy = await convertTGA(makeTinyTga());
        process.env.COCOS_PERF_SHARP_TGA_ENCODE = '1';
        refreshPerfSwitchCache();
        const fast = await convertTGA(makeTinyTga());
        expect(fast.extName).toBe('.png');
        expect(legacy.extName).toBe('.png');
        const [ra, rb] = await Promise.all([Sharp(legacy.data).raw().toBuffer(), Sharp(fast.data).raw().toBuffer()]);
        expect(ra.equals(rb)).toBe(true);
    });
});

import { mkdtempSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import sharp from 'sharp';
import {
    encodeProjectedFacesBounded, prepareBakedFacesBounded, prepareBakedFacesParallel,
} from '../asset-handler/assets/utils/cubemap-face-encode';

const names = ['right', 'left', 'top', 'bottom', 'front', 'back'] as const;

function faces(size: number) {
    return names.map((_name, face) => {
        const storage = new Uint8Array(size * size * 4 + 32);
        const data = storage.subarray(11, 11 + size * size * 4);
        for (let i = 0; i < data.length; i++) data[i] = (face * 31 + i) % 256;
        return { data };
    });
}

it('matches serial PNG bytes, RGBA and orientation of all six subarray views', async () => {
    const size = 64;
    const pixels = faces(size);
    const outputs = await encodeProjectedFacesBounded(pixels, size, 'png');
    expect(Object.keys(outputs)).toEqual(names);
    for (const [i, name] of names.entries()) {
        const rgba = Buffer.from(pixels[i].data);
        const expected = await sharp(rgba, { raw: { width: size, height: size, channels: 4 } }).png().toBuffer();
        expect(outputs[name].equals(expected)).toBe(true);
        expect((await sharp(outputs[name]).raw().toBuffer()).equals(rgba)).toBe(true);
    }
});

it('rejects missing or truncated projected faces', async () => {
    const pixels = faces(32);
    await expect(encodeProjectedFacesBounded(pixels.slice(1), 32, 'png')).rejects.toThrow();
    pixels[0].data = new Uint8Array(0);
    await expect(encodeProjectedFacesBounded(pixels, 32, 'png')).rejects.toThrow();
});

it('keeps atlas order, dimensions and bytes and rejects moved sources', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cube-atlas-'));
    try {
        const prefix = join(dir, 'mipmap');
        for (const [i, face] of faces(32).entries()) {
            await sharp(face.data, { raw: { width: 32, height: 32, channels: 4 } })
                .extract({ left: 0, top: 0, width: 32 - i, height: 25 }).png().toFile(`${prefix}_${i}.png`);
        }
        const baseline = await prepareBakedFacesParallel(prefix, names);
        expect(await prepareBakedFacesBounded(prefix)).toEqual(baseline);
        renameSync(prefix + '_2.png', prefix + '_moved.png');
        await expect(prepareBakedFacesBounded(prefix)).rejects.toThrow();
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

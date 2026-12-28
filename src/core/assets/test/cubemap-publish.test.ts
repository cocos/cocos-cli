import fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { imageSourceStamp, publishCubemap } from '../asset-handler/assets/utils/cubemap-publish';

let root: string;
let source: string;
let prefix: string;
let destination: string;
const names = Array.from({ length: 6 }, (_, i) => `mipmap_${i}.png`);

beforeEach(() => {
    root = fs.mkdtempSync(join(tmpdir(), 'cubemap-publish-'));
    source = join(root, 'sky.hdr');
    destination = join(root, 'sky_convolution');
    prefix = join(root, 'mipmap');
    fs.writeFileSync(source, 'sky');
    for (const name of names) fs.writeFileSync(join(root, name), name);
});

afterEach(() => {
    jest.restoreAllMocks();
    try {
        expect(fs.readdirSync(root).filter(n => n.startsWith('.cube-'))).toEqual([]);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

it('publishes six original files together only after subassets succeed', async () => {
    await publishCubemap(source, imageSourceStamp(source), prefix, destination, async () => {
        expect(fs.existsSync(destination)).toBe(false);
    });
    for (const name of names) expect(fs.readFileSync(join(destination, name), 'utf8')).toBe(name);
});

it.each(['cancel', 'move', 'edit'])('discards staging files on %s before publication', async mode => {
    await expect(publishCubemap(source, imageSourceStamp(source), prefix, destination, async () => {
        if (mode === 'cancel') throw Object.assign(new Error('cancelled'), { name: 'AbortError' });
        if (mode === 'move') fs.renameSync(source, source + '.moved');
        if (mode === 'edit') fs.writeFileSync(source, 'edited');
    })).rejects.toThrow();
    expect(fs.existsSync(destination)).toBe(false);
});

it('preserves project sidecars and old files on a short write, then repairs all six faces', async () => {
    fs.mkdirSync(destination);
    const sidecar = join(destination, 'mipmap_0.png.meta');
    const old = join(destination, names[0]);
    fs.writeFileSync(sidecar, 'stable');
    fs.writeFileSync(old, 'previous');
    const copy = fs.copyFileSync;
    const spy = jest.spyOn(fs, 'copyFileSync').mockImplementation((from, to, flags) => {
        if (from === join(root, names[4])) {
            fs.writeFileSync(to, 'short');
            throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
        }
        copy(from, to, flags);
    });
    const consume = jest.fn(async () => {});
    await expect(publishCubemap(source, imageSourceStamp(source), prefix, destination, consume)).rejects.toThrow('disk full');
    expect(consume).not.toHaveBeenCalled();
    expect(fs.readFileSync(old, 'utf8')).toBe('previous');
    expect(fs.readdirSync(destination).length).toBe(2);
    spy.mockRestore();
    await publishCubemap(source, imageSourceStamp(source), prefix, destination, consume);
    for (const name of names) expect(fs.readFileSync(join(destination, name), 'utf8')).toBe(name);
    expect(fs.readFileSync(sidecar, 'utf8')).toBe('stable');
});

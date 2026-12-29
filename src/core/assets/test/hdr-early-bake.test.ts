import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { quickSpawn } from '../../base/utils/process';
import { cmftBakeParams, hasBakeCapacity, disposeHdrBake, getHdrBake, prepareHdrBake, setHdrBake } from '../distributed/hdr-early-bake';
import type { DistributedImportJob } from '../distributed/types';

jest.mock('../../base/utils/process', () => ({ quickSpawn: jest.fn() }));

const spawn = jest.mocked(quickSpawn);
let root: string;
let job: DistributedImportJob;

function faces(prefix: string) {
    for (let i = 0; i < 6; i++) writeFileSync(prefix + '_' + i + '.png', String(i));
}

beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'hdr-test-'));
    job = {
        id: 1, dbName: 'assets', source: join(root, 'sky.hdr'), importerName: 'image',
        imported: false, invalid: false, versionCode: 0, init: false, action: 0, dirty: true, size: 3,
        meta: {
            uuid: 'img', userData: { type: 'texture cube' },
            subMetas: {
                cube: {
                    importer: 'erp-texture-cube', uuid: 'img@cube',
                    userData: { imageDatabaseUri: 'img', isRGBE: true, mipBakeMode: 2 },
                },
            },
        },
    };
    writeFileSync(job.source, 'hdr');
    spawn.mockReset().mockImplementation(async (_cmd, args) => {
        faces(args[args.length - 1]);
        return true;
    });
});

afterEach(() => {
    rmSync(root, { recursive: true, force: true });
});

it('limits speculative work to one bake and rejects mismatched assets or source changes', async () => {
    const pending = prepareHdrBake(job, root);
    await expect(prepareHdrBake(job, root)).resolves.toBeUndefined();
    const bake = (await pending)!;
    expect(bake).toBeDefined();
    try {
        expect(spawn).toHaveBeenCalledTimes(1);
        const parent = {};
        setHdrBake(parent, bake);
        expect(getHdrBake(parent, job.source, 'img@cube')).toBe(bake.prefix);
        expect(getHdrBake({}, job.source, 'img@cube')).toBeUndefined();
        expect(getHdrBake(parent, job.source, 'img@other')).toBeUndefined();
        writeFileSync(job.source, 'edited');
        expect(getHdrBake(parent, job.source, 'img@cube')).toBeUndefined();
    } finally {
        disposeHdrBake(bake);
    }
    expect(existsSync(dirname(bake.prefix))).toBe(false);
});

it('avoids speculative work for non-baked inputs or existing mipmaps', async () => {
    await expect(prepareHdrBake({ ...job, meta: {} }, root)).resolves.toBeUndefined();
    const existing = join(root, 'sky_convolution');
    mkdirSync(existing);
    faces(join(existing, 'mipmap'));
    await expect(prepareHdrBake(job, root)).resolves.toBeUndefined();
    expect(spawn).not.toHaveBeenCalled();
});

it('discards partial output and leaves the input for ordinary import', async () => {
    spawn.mockResolvedValueOnce(true);
    await expect(prepareHdrBake(job, root)).resolves.toBeUndefined();
    const args = spawn.mock.calls[0][1];
    expect(existsSync(dirname(args[args.length - 1]))).toBe(false);
    expect(existsSync(job.source)).toBe(true);
});

it('keeps the original cmft options for HDR, EXR and RGBM sources', () => {
    const expected = [
        '--srcFaceSize', '768', '--mipatlas', '--filter', 'radiance', '--lightingModel', 'ggx',
        '--excludeBase', 'true', '--output0params', 'png,rgbm,facelist', '--input', 'sky', '--output0', 'prefix',
    ];
    for (const ext of ['.hdr', '.exr']) expect(cmftBakeParams('sky', 'prefix', true, ext)).toEqual(expected);
    expect(cmftBakeParams('sky', 'prefix', true, '.png')).toEqual(['--rgbm', ...expected]);
    expect(cmftBakeParams('sky', 'prefix', false, '.png')).toContain('png,bgra8,facelist');
});

it('defers speculative work without two idle cores or reliable CPU samples', () => {
    const sample = (user: number, idle: number, count = 8) => Array.from({ length: count }, () => ({
        model: 'sample', speed: 1, times: { user, idle, sys: 0, nice: 0, irq: 0 },
    }));
    expect(hasBakeCapacity(sample(0, 0), sample(30, 10))).toBe(true);
    expect(hasBakeCapacity(sample(0, 0), sample(31, 9))).toBe(false);
    expect(hasBakeCapacity(sample(0, 0, 4), sample(30, 10, 4))).toBe(false);
    expect(hasBakeCapacity(sample(0, 0), sample(0, 0))).toBe(false);
    expect(hasBakeCapacity(sample(2, 0), sample(0, 40))).toBe(false);
    expect(hasBakeCapacity([], [])).toBe(false);
});

it('cleans temporary output when the converter exits abnormally', async () => {
    spawn.mockRejectedValueOnce(new Error('cmft interrupted'));
    await expect(prepareHdrBake(job, root)).resolves.toBeUndefined();
    const args = spawn.mock.calls[0][1];
    expect(existsSync(dirname(args[args.length - 1]))).toBe(false);
});

it.each([0, 1, 2, 3, 4, 5])('discards a bake with missing face %i', async index => {
    spawn.mockImplementationOnce(async (_cmd, args) => {
        const prefix = args[args.length - 1];
        faces(prefix);
        rmSync(prefix + '_' + index + '.png');
        return true;
    });
    await expect(prepareHdrBake(job, root)).resolves.toBeUndefined();
    const params = spawn.mock.calls[0][1];
    expect(existsSync(dirname(params[params.length - 1]))).toBe(false);
});

it.each(['truncated', 'cancelled', 'modified'])('cleans a %s bake and releases the next job', async scenario => {
    spawn.mockImplementationOnce(async (_cmd, args) => {
        const prefix = args[args.length - 1];
        faces(prefix);
        if (scenario === 'truncated') writeFileSync(prefix + '_3.png', '');
        if (scenario === 'cancelled') throw Object.assign(new Error('aborted'), { name: 'AbortError' });
        if (scenario === 'modified') writeFileSync(job.source, 'edited while baking');
        return true;
    });
    await expect(prepareHdrBake(job, root)).resolves.toBeUndefined();
    const params = spawn.mock.calls[0][1];
    expect(existsSync(dirname(params[params.length - 1]))).toBe(false);
    const retry = await prepareHdrBake(job, root);
    expect(retry).toBeDefined();
    if (retry) disposeHdrBake(retry);
});

it('only sets a valid explicit CMFT CPU budget, leaving filter and sample settings unchanged', () => {
    const key = 'COCOS_PERF_CMFT_THREADS';
    const old = process.env[key];
    try {
        delete process.env[key];
        const args = () => cmftBakeParams('sky', 'out', true, '.hdr');
        const baseline = args();
        for (const invalid of ['-1', '0', '2.5', '1x', '9999']) {
            process.env[key] = invalid;
            expect(args()).toEqual(baseline);
        }
        process.env[key] = '1';
        expect(args()).toEqual([...baseline, '--numCpuProcessingThreads', '1']);
    } finally {
        if (old === undefined) delete process.env[key];
        else process.env[key] = old;
    }
});

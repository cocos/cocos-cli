import { ensureSymlink, mkdtemp, outputFile, remove } from 'fs-extra';
import { realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { GlobalPaths } from '../../../global';
import config from '../platforms/google-play/src/config';
import { onAfterInit } from '../platforms/google-play/src/hooks';
import { createPinKPlatformConfig } from '../share/pink-platform-config';

jest.mock('../platforms/native-common/hooks', () => ({ onAfterInit: jest.fn() }));
jest.mock('../platforms/google-play/src/custom-icon', () => ({ getCustomIconInfo: jest.fn() }));
jest.mock('../platforms/google-play/src/utils', () => ({
    generateAndroidOptions: (options: { packages: Record<string, unknown> }) => options.packages['google-play'],
    checkAndroidAPILevels: () => ({ valid: true }),
}));

it('exposes both keystore sources in the Google Play schema', () => {
    expect(createPinKPlatformConfig(config, 'google-play').schema.properties?.keystorePath).toMatchObject({
        editPresentation: 'filepath',
        editPresentationOptions: { protocols: ['project', 'file'] },
    });
});

async function signingPath(projectRoot: string, keystorePath: string, useDebugKeystore = false) {
    const options = {
        packages: { 'google-play': { useDebugKeystore, keystorePath } },
        includeModules: [],
        cocosParams: { platformParams: { keystorePath: '' }, cMakeConfig: {} },
    };
    await onAfterInit.call({} as never, options as never, { paths: { projectRoot } } as never, {} as never);
    expect(options.packages['google-play'].keystorePath).toBe(keystorePath);
    return options.cocosParams.platformParams.keystorePath;
}

it('resolves Google Play signing paths only for packaging and rejects project escapes', async () => {
    const dir = await mkdtemp(join(await realpath(tmpdir()), 'google-play-'));
    try {
        const root = join(dir, 'project');
        const file = join(root, 'keys', '发布 key.keystore');
        await outputFile(file, 'fixture');
        for (const path of ['project://keys/发布 key.keystore', pathToFileURL(file).href, file]) {
            await expect(signingPath(root, path)).resolves.toBe(file);
        }
        await expect(signingPath(root, 'project://missing', true)).resolves.toBe(
            join(GlobalPaths.staticDir, 'tools/keystore/debug.keystore'),
        );
        await outputFile(join(dir, 'outside.key'), 'fixture');
        await ensureSymlink(dir, join(root, 'link'), 'junction');
        for (const path of ['project://missing', 'project://keys', 'project://../outside.key', 'project://link/outside.key']) {
            await expect(signingPath(root, path)).rejects.toThrow();
        }
    } finally {
        await remove(dir);
    }
});

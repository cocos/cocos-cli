import { mkdtemp, outputJson, remove } from 'fs-extra';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveAndroidFilePath } from '../platforms/native-common/file-path';
import { importAgconnectConfig } from '../platforms/huawei-agc/src/utils';
import android from '../platforms/android/src/config';
import agc from '../platforms/huawei-agc/src/config';
import { createPinKPlatformConfig } from '../share/pink-platform-config';

it('keeps project and file pickers in the packaged Android and AGC schemas', () => {
    const picker = { editPresentation: 'filepath', editPresentationOptions: { protocols: ['project', 'file'] } };
    expect(createPinKPlatformConfig(android, 'android').schema.properties?.keystorePath).toMatchObject(picker);
    const fields = createPinKPlatformConfig(agc, 'huawei-agc').schema.properties;
    expect(fields?.keystorePath).toMatchObject(picker);
    expect(fields?.serviceConfigPath).toMatchObject({ ...picker, verifyRules: ['required'] });
});

it('resolves keystore URLs and preserves raw paths', () => {
    const root = tmpdir();
    const path = join(root, 'keys', 'release key.keystore');
    expect(resolveAndroidFilePath('project://keys/release key.keystore', root)).toBe(path);
    expect(resolveAndroidFilePath(pathToFileURL(path).href, root)).toBe(path);
    expect(resolveAndroidFilePath(path, root)).toBe(path);
    expect(resolveAndroidFilePath('', root)).toBe('');
    expect(() => resolveAndroidFilePath('project://../outside', root)).toThrow();
});

it('imports AGC services from project and file URLs', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agc-'));
    try {
        const source = join(root, 'config', 'services.json');
        await outputJson(source, { client: { package_name: 'com.example.game' } });
        for (const path of ['project://config/services.json', pathToFileURL(source).href]) {
            expect(await importAgconnectConfig(path, root)).toEqual({
                path: join(root, 'settings', 'agconnect-services.json'),
                packageName: 'com.example.game',
            });
        }
    } finally {
        await remove(root);
    }
});

jest.mock('../platforms/native-common/hooks', () => ({ onAfterInit: jest.fn() }));
jest.mock('../platforms/android/src/utils', () => ({
    generateAndroidOptions: (options: { packages: { android: unknown } }) => options.packages.android,
    checkAndroidAPILevels: () => ({ valid: true }),
}));

import { onAfterInit as initAndroid } from '../platforms/android/src/hooks';
import { onAfterInit as initAgc } from '../platforms/huawei-agc/src/hooks';
import { GlobalPaths } from '../../../global';

describe.each(['android', 'huawei-agc'])('%s signing', (platform) => {
    it.each([true, false])('passes the resolved keystore to the pack tool (debug=%s)', async (useDebugKeystore) => {
        const init = platform === 'android' ? initAndroid : initAgc;
        const root = tmpdir();
        const options = {
            packages: { [platform]: { useDebugKeystore, keystorePath: 'project://release.keystore' } },
            cocosParams: { platformParams: {}, cMakeConfig: {} },
        };
        await init.call({} as never, options as never, { paths: { projectRoot: root } } as never, {} as never);
        expect(options.cocosParams.platformParams).toMatchObject({
            keystorePath: useDebugKeystore
                ? join(GlobalPaths.staticDir, 'tools/keystore/debug.keystore')
                : join(root, 'release.keystore'),
        });
    });
});

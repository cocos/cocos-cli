import { userTemplateMenu } from '../create-menu';
import i18n from '../../base/i18n';
import { assetManager } from '..';
import assetHandlerManager from '../manager/asset-handler';
import { ImageHandler } from '../asset-handler/assets/image';
import type { AssetHandler, IUerDataConfigItem } from '../@types/protected/asset-handler';

describe('asset config map i18n', () => {
    beforeAll(() => {
        i18n.registerLanguagePatch('en', 'assets.assetConfigMapTest', {
            asset: 'Localized Asset',
            description: 'Localized Description',
            mode: 'Import Mode',
            modeHelp: 'Mode Help',
            fast: 'Fast Mode',
            nested: 'Nested Setting',
            nestedHelp: 'Nested Help',
            lazyAsset: 'Lazy Asset',
        });
        i18n.registerLanguagePatch('zh', 'assets.assetConfigMapTest', {
            asset: 'ZH Asset',
            description: 'ZH Description',
            mode: 'ZH Mode',
            modeHelp: 'ZH Mode Help',
            fast: 'ZH Fast',
            nested: 'ZH Nested',
            nestedHelp: 'ZH Nested Help',
            lazyAsset: 'ZH Lazy Asset',
        });
    });

    beforeEach(async () => {
        resetAssetHandlerManager();
        await i18n.setLanguage('en');
    });

    afterEach(async () => {
        resetAssetHandlerManager();
        await i18n.setLanguage('en');
    });

    it('localizes asset display fields and nested userDataConfig without mutating raw handler config', async () => {
        const rawUserDataConfig = createUserDataConfig();
        addAssetHandler(createAssetHandler('localized-asset', {
            displayName: 'i18n:assets.assetConfigMapTest.asset',
            description: 'i18n:assets.assetConfigMapTest.description',
            userDataConfig: {
                default: rawUserDataConfig,
            },
        }));

        const configMap = await assetManager.queryAssetConfigMap();
        const config = configMap['localized-asset'];
        const modeConfig = config.userDataConfig?.mode;
        const arrayChild = (modeConfig?.itemConfigs as IUerDataConfigItem[])[0];
        const objectChild = (config.userDataConfig?.texture.itemConfigs as Record<string, IUerDataConfigItem>).wrapMode;

        expect(config.displayName).toBe('Localized Asset');
        expect(config.description).toBe('Localized Description');
        expect(modeConfig?.label).toBe('Import Mode');
        expect(modeConfig?.description).toBe('Mode Help');
        expect(modeConfig?.render?.items?.[0].label).toBe('Fast Mode');
        expect(arrayChild.label).toBe('Nested Setting');
        expect(arrayChild.description).toBe('Nested Help');
        expect(objectChild.label).toBe('Nested Setting');
        expect(config.userDataConfig?.unknown.label).toBe('assets.assetConfigMapTest.missing');

        expect(config.userDataConfig).not.toBe(rawUserDataConfig);
        expect(rawUserDataConfig.mode.label).toBe('i18n:assets.assetConfigMapTest.mode');
        expect(rawUserDataConfig.mode.render?.items?.[0].label).toBe('i18n:assets.assetConfigMapTest.fast');
        expect((rawUserDataConfig.mode.itemConfigs as IUerDataConfigItem[])[0].label).toBe('i18n:assets.assetConfigMapTest.nested');
    });

    it('returns language-specific labels from the existing queryAssetConfigMap path', async () => {
        addAssetHandler(createAssetHandler('localized-asset', {
            displayName: 'i18n:assets.assetConfigMapTest.asset',
            userDataConfig: {
                default: createUserDataConfig(),
            },
        }));

        await i18n.setLanguage('zh');
        const configMap = await assetManager.queryAssetConfigMap();

        expect(configMap['localized-asset'].displayName).toBe('ZH Asset');
        expect(configMap['localized-asset'].userDataConfig?.mode.label).toBe('ZH Mode');
        expect(configMap['localized-asset'].userDataConfig?.mode.render?.items?.[0].label).toBe('ZH Fast');
    });

    it('keeps raw i18n keys available through queryRawAssetConfigMap', async () => {
        const rawUserDataConfig = createUserDataConfig();
        addAssetHandler(createAssetHandler('localized-asset', {
            displayName: 'i18n:assets.assetConfigMapTest.asset',
            description: 'i18n:assets.assetConfigMapTest.description',
            userDataConfig: {
                default: rawUserDataConfig,
            },
        }));

        const rawConfigMap = await assetHandlerManager.queryRawAssetConfigMap();

        expect(rawConfigMap['localized-asset'].displayName).toBe('i18n:assets.assetConfigMapTest.asset');
        expect(rawConfigMap['localized-asset'].description).toBe('i18n:assets.assetConfigMapTest.description');
        expect(rawConfigMap['localized-asset'].userDataConfig).toBe(rawUserDataConfig);
        expect(rawConfigMap['localized-asset'].userDataConfig?.mode.label).toBe('i18n:assets.assetConfigMapTest.mode');
    });

    it('activates lazy asset handlers before building the config map', async () => {
        assetHandlerManager.register('asset-config-map-test', [{
            name: 'lazy-asset',
            extensions: ['.lazy'],
            load: async () => createAssetHandler('lazy-asset', {
                displayName: 'i18n:assets.assetConfigMapTest.lazyAsset',
            }),
        }] as any, true);

        const configMap = await assetManager.queryAssetConfigMap();

        expect(configMap['lazy-asset'].displayName).toBe('Lazy Asset');
        expect(assetHandlerManager.name2handler['lazy-asset']).toBeDefined();
    });

    it('translates nested menu labels without modifying the template identifiers or the source menu', async () => {
        addAssetHandler(createAssetHandler('custom', {}));
        i18n.registerLanguagePatch('en', 'ENGINE.assets', { customLabel: 'Engine item' });
        const name = 'i18n:assets.create_asset.material';
        const leaf = { label: 'i18n:ENGINE.assets.customLabel', name, fullFileName: 'original.asset' };
        const template = userTemplateMenu(name + '.ts');
        const child = { name: 'group', label: 'i18n:assets.assetConfigMapTest.mode', fullFileName: '', submenu: [leaf, template] };
        const menu = { name: 'root', label: 'Root', fullFileName: '', submenu: [child] };
        const query = jest.spyOn(assetHandlerManager, 'getCreateMenuByName').mockResolvedValueOnce([menu]);
        try {
            const [result] = await assetManager.getCreateMap();
            expect(result.submenu?.[0].label).toBe('Import Mode');
            expect(result.submenu?.[0].submenu).toEqual([{ ...leaf, label: 'Engine item' }, { name, label: name, fullFileName: name, template: name + '.ts' }]);
            expect(child.label).toBe('i18n:assets.assetConfigMapTest.mode');
            expect(leaf.label).toBe('i18n:ENGINE.assets.customLabel');
        } finally {
            query.mockRestore();
        }
    });

    it.each([
        ['$t(ENGINE.shared.label, {"name":"纹理"})', '翻转纹理'],
        ['$t(ENGINE.shared.flip, {"lng":"en"})', 'Flip'],
        ['', ''],
    ])('keeps the image config and schema aligned for Engine translation "%s"', async (term, expected) => {
        addAssetHandler(ImageHandler);
        await i18n.setLanguage('zh');
        i18n.registerLanguagePatch('zh', 'ENGINE.shared', { label: '翻转{name}', flip: '翻转' });
        i18n.registerLanguagePatch('en', 'ENGINE.shared', { flip: 'Flip' });
        i18n.registerLanguagePatch('en', 'ENGINE.assets.image', { flipVertical: 'English fallback' });
        i18n.registerLanguagePatch('zh', 'ENGINE.assets.image', { flipVertical: term });

        const image = (await assetManager.queryAssetConfigMap()).image;
        const schema = await assetManager.queryPropertySchema('image');
        expect(image.userDataConfig?.flipVertical.label).toBe(expected);
        expect(schema.flipVertical.title).toBe(expected);
        expect(image.userDataConfig?.flipVertical.description).toBe('ENGINE.assets.image.flipVerticalTip');
        expect(schema.flipVertical.description).toBe('i18n:ENGINE.assets.image.flipVerticalTip');
        expect(image.userDataConfig?.type.default).toBe('sprite-frame');
        expect(image.userDataConfig?.type.render?.items?.map(item => item.value)).toEqual(schema.type.enum);
        expect(ImageHandler.userDataConfig?.default.flipVertical.label).toBe('i18n:ENGINE.assets.image.flipVertical');
        expect(ImageHandler.propertySchemaConfig?.flipVertical.title).toBe('i18n:ENGINE.assets.image.flipVertical');
    });

    it.each(['en', 'zh'])('uses Engine terms and the CLI image description in %s', async language => {
        addAssetHandler(ImageHandler);
        await i18n.setLanguage(language);
        const label = 'Engine flip ' + language;
        i18n.registerLanguagePatch(language, 'ENGINE.assets.image', { flipVertical: label, description: 'Engine description' });
        const image = (await assetManager.queryAssetConfigMap()).image;
        const schema = await assetManager.queryPropertySchema('image');
        expect(image.description).toBe(i18n.t('importer.property_schema.image.description'));
        expect(image.userDataConfig?.flipVertical.label).toBe(label);
        expect(schema.flipVertical.title).toBe(label);
        expect(schema.type.default).toBe('sprite-frame');
        expect(image.userDataConfig?.type.render?.items?.map(item => item.value)).toEqual(schema.type.enum);
        expect(ImageHandler.userDataConfig?.default.flipVertical.label).toBe('i18n:ENGINE.assets.image.flipVertical');
    });
});

function resetAssetHandlerManager(): void {
    const manager = assetHandlerManager as any;
    assetHandlerManager.clear();
    manager.type2handler = {};
    manager.name2importer = {};
    manager._userDataCache = {};
    manager._defaultUserData = {};
}

function addAssetHandler(handler: AssetHandler): void {
    assetHandlerManager.name2handler[handler.name] = handler;
}

function createAssetHandler(
    name: string,
    overrides: Partial<AssetHandler> = {}
): AssetHandler {
    return {
        name,
        importer: {
            version: '1.0.0',
            import: async () => true,
        },
        ...overrides,
    } as AssetHandler;
}

function createUserDataConfig(): Record<string, IUerDataConfigItem> {
    return {
        mode: {
            label: 'i18n:assets.assetConfigMapTest.mode',
            description: 'i18n:assets.assetConfigMapTest.modeHelp',
            default: 'fast',
            render: {
                ui: 'ui-select',
                items: [
                    { label: 'i18n:assets.assetConfigMapTest.fast', value: 'fast' },
                ],
            },
            itemConfigs: [
                {
                    key: 'nested',
                    label: 'i18n:assets.assetConfigMapTest.nested',
                    description: 'i18n:assets.assetConfigMapTest.nestedHelp',
                    default: true,
                    render: { ui: 'ui-checkbox' },
                },
            ],
        },
        texture: {
            label: 'Texture',
            default: {},
            itemConfigs: {
                wrapMode: {
                    label: 'i18n:assets.assetConfigMapTest.nested',
                    default: 'repeat',
                    render: { ui: 'ui-input' },
                },
            },
        },
        unknown: {
            label: 'i18n:assets.assetConfigMapTest.missing',
            default: '',
            render: { ui: 'ui-input' },
        },
    };
}

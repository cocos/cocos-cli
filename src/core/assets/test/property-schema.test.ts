jest.mock('../asset-handler/assets/gltf/material', () => ({
    dumpMaterial: jest.fn(),
}));
jest.mock('../asset-handler/assets/gltf/reader-manager', () => ({
    glTfReaderManager: {
        delete: jest.fn(),
        getOrCreate: jest.fn(),
    },
}));
jest.mock('../asset-handler/assets/gltf/meshSimplify', () => ({
    getDefaultSimplifyOptions: () => ({
        targetRatio: 1,
        enableSmartLink: true,
        agressiveness: 7,
        maxIterationCount: 100,
    }),
}));
jest.mock('../asset-handler/assets/utils/gltf-converter', () => ({
    GltfConverter: jest.fn(),
    GltfSubAsset: jest.fn(),
}));
jest.mock('../manager/query', () => ({
    __esModule: true,
    default: {},
}));
jest.mock('../asset-config', () => ({
    __esModule: true,
    default: {},
}));

import { createAssetPropertySchemaMap } from '../property-schema';
import AutoAtlasHandler from '../asset-handler/assets/auto-atlas';
import { FbxHandler } from '../asset-handler/assets/fbx';
import { GltfHandler } from '../asset-handler/assets/gltf';
import { ImageHandler } from '../asset-handler/assets/image';
import { SpriteFrameHandler } from '../asset-handler/assets/sprite-frame';
import { TextureHandler } from '../asset-handler/assets/texture';
import type { AssetPropertySchemaMap } from '../@types/public';
import type { ICocosConfigurationPropertySchema } from '../../configuration/script/metadata';
import i18n from '../../base/i18n';
import { TestGlobalEnv } from '../../../tests/global-env';
import { join } from 'path';

describe('asset property schema map', () => {
    afterEach(async () => {
        await i18n.setLanguage('en');
    });

    it('keeps asset property schema aligned with configuration property schema', () => {
        const schema = createAssetPropertySchemaMap({
            meshType: {
                title: 'Mesh Type',
                type: 'number',
                default: 0,
                enum: [0, 1],
                enumDescriptions: ['Rect', 'Polygon'],
            },
            textureSetting: {
                title: 'Texture Setting',
                type: 'object',
                default: {
                    anisotropy: 0,
                },
                properties: {
                    anisotropy: {
                        title: 'Anisotropy',
                        type: 'number',
                        default: 0,
                        minimum: 0,
                        step: 1,
                    },
                },
            },
        });

        expect(schema.meshType).toEqual({
            title: 'Mesh Type',
            type: 'number',
            default: 0,
            enum: [0, 1],
            enumDescriptions: ['Rect', 'Polygon'],
        });
        expect(schema.textureSetting.properties?.anisotropy).toEqual({
            title: 'Anisotropy',
            type: 'number',
            default: 0,
            minimum: 0,
            step: 1,
        });
        expect(schema.meshType).not.toHaveProperty('label');
        expect(schema.meshType).not.toHaveProperty('options');
        expect(schema.meshType).not.toHaveProperty('raw');
    });

    it('returns an empty map when a handler has no explicit property schema config', () => {
        expect(createAssetPropertySchemaMap(undefined)).toEqual({});
    });

    it('localizes config-style display fields before returning the property schema', async () => {
        i18n.registerLanguagePatch('en', 'assets.propertySchemaTest', {
            field: 'Localized Field',
            help: 'Localized Help',
            option: 'Localized Option',
        });
        i18n.registerLanguagePatch('zh', 'assets.propertySchemaTest', {
            field: 'ZH Field',
            help: 'ZH Help',
            option: 'ZH Option',
        });

        const config = {
            localized: {
                title: 'i18n:assets.propertySchemaTest.field',
                description: 'i18n:assets.propertySchemaTest.help',
                type: 'string' as const,
                default: 'enabled',
                enum: ['enabled'],
                enumDescriptions: ['i18n:assets.propertySchemaTest.option'],
            },
        };

        await i18n.setLanguage('en');
        expect(createAssetPropertySchemaMap(config).localized).toMatchObject({
            title: 'Localized Field',
            description: 'Localized Help',
            enumDescriptions: ['Localized Option'],
        });

        await i18n.setLanguage('zh');
        expect(createAssetPropertySchemaMap(config).localized).toMatchObject({
            title: 'ZH Field',
            description: 'ZH Help',
            enumDescriptions: ['ZH Option'],
        });
    });

    it('keeps nested schema values and missing references intact when localizing labels', async () => {
        await i18n.setLanguage('en');
        const reference = 'i18n:ENGINE.assets.schemaTest.option';
        i18n.registerLanguagePatch('en', 'ENGINE.assets.schemaTest', { option: 'Engine option' });
        const field = {
            type: 'string' as const,
            title: 'i18n:assets.create_asset.material',
            description: 'i18n:ENGINE.assets.schemaTest.missing',
            default: reference,
            enum: [reference, 'other'],
            enumDescriptions: [reference, 'i18n:assets.missingOption'],
        };
        const { nested } = createAssetPropertySchemaMap({
            nested: { type: 'object', properties: { field }, additionalProperties: field, items: [field] },
        });
        const expected = {
            ...field,
            title: 'Material',
            enumDescriptions: ['Engine option', 'i18n:assets.missingOption'],
        };
        expect(nested.properties?.field).toEqual(expected);
        expect(nested.additionalProperties).toEqual(expected);
        expect(nested.items).toEqual([expected]);
        expect(field.enumDescriptions[0]).toBe(reference);
    });

    it('builds config-style property schema from built-in asset handler declarations', () => {
        const imageSchema = createAssetPropertySchemaMap(ImageHandler.propertySchemaConfig);
        const spriteFrameSchema = createAssetPropertySchemaMap(SpriteFrameHandler.propertySchemaConfig);

        expect(imageSchema.type).toMatchObject({
            type: 'string',
            default: 'sprite-frame',
            enum: ['raw', 'texture', 'normal map', 'sprite-frame', 'texture cube'],
        });
        expect(imageSchema.type).not.toHaveProperty('label');
        expect(imageSchema.type).not.toHaveProperty('options');

        expect(spriteFrameSchema.trimType).toMatchObject({
            type: 'string',
            default: 'auto',
            enum: ['auto', 'custom', 'none'],
        });
        expect(spriteFrameSchema.trimThreshold).toMatchObject({
            type: 'number',
            minimum: 0,
            step: 1,
        });
        expect(spriteFrameSchema.trimType).not.toHaveProperty('raw');
    });

    it('keeps the Chinese AutoAtlas schema wording aligned with Creator', async () => {
        await i18n.setLanguage('zh');
        const autoAtlasSchema = createAssetPropertySchemaMap(AutoAtlasHandler.propertySchemaConfig);

        expect(autoAtlasSchema).toMatchObject({
            maxWidth: {
                title: '最大宽度',
                description: '单张图集最大宽度，超出将自动合成多张图像或无法合图',
            },
            maxHeight: {
                title: '最大高度',
                description: '单张图集最大高度，超出将自动合成多张图像或无法合图',
            },
            padding: {
                title: '间距',
                description: '图集中碎图之间的间距',
            },
            allowRotation: {
                title: '允许旋转',
                description: '是否允许旋转碎图',
            },
            forceSquared: {
                title: '输出大小为正方形',
                description: '是否强制将图集长宽大小设置成正方形',
            },
            powerOfTwo: {
                title: '二次幂',
                description: '是否将图集长宽大小设置为二次方倍数',
            },
            algorithm: {
                title: '算法',
                description: '合图策略，目前暂时只有一个选项',
            },
            paddingBleed: {
                title: '扩边',
                description: '在碎图的边框外扩展出一像素外框，并复制相邻碎图像素到外框中。该功能也称作 Extrude',
            },
            filterUnused: {
                title: '剔除未使用的图片',
                description: '仅被使用的图片会被合并进图集（仅构建阶段生效）',
            },
            removeTextureInBundle: {
                title: '剔除在 Bundle 内未被使用的 Texture2D',
                description: '剔除在 Bundle 内未被使用的 Texture2D',
            },
            removeImageInBundle: {
                title: '剔除在 Bundle 内未被使用的 ImageAsset',
                description: '剔除在 Bundle 内未被使用的 ImageAsset',
            },
            removeSpriteAtlasInBundle: {
                title: '剔除在 Bundle 内未被使用的 Sprite Atlas',
                description: '剔除在 Bundle 内未被使用的 Sprite Atlas',
            },
        });
    });

    it('keeps every built-in asset property schema description non-empty', async () => {
        const handlerSchemas: Array<[string, AssetPropertySchemaMap | undefined]> = [
            ['auto-atlas', AutoAtlasHandler.propertySchemaConfig],
            ['image', ImageHandler.propertySchemaConfig],
            ['gltf', GltfHandler.propertySchemaConfig],
            ['fbx', FbxHandler.propertySchemaConfig],
            ['sprite-frame', SpriteFrameHandler.propertySchemaConfig],
            ['texture', TextureHandler.propertySchemaConfig],
        ];
        const missingDescriptions: string[] = [];

        for (const [handlerName, schema] of handlerSchemas) {
            missingDescriptions.push(
                ...findMissingDescriptions(schema).map((path) => `raw:${handlerName}.${path}`),
            );
        }

        for (const language of ['en', 'zh']) {
            await i18n.setLanguage(language);
            for (const [handlerName, schema] of handlerSchemas) {
                const localizedSchema = createAssetPropertySchemaMap(schema);
                missingDescriptions.push(
                    ...findMissingDescriptions(localizedSchema).map((path) => `${language}:${handlerName}.${path}`),
                );
            }
        }

        expect(missingDescriptions).toEqual([]);
    });

    it.each(['en', 'zh'])('resolves built-in asset metadata from the selected Engine and CLI in %s', language => {
        const resources = {
            ENGINE: require(join(TestGlobalEnv.engineRoot, 'editor', 'i18n', language, 'assets.js')),
            importer: require(join(__dirname, '../../../../static/i18n', language, 'importer.json')),
        };
        const handlers = [AutoAtlasHandler, ImageHandler, GltfHandler, FbxHandler, SpriteFrameHandler, TextureHandler];
        const missingKeys: string[] = [];
        for (const handler of handlers) {
            const labels = [handler.displayName, handler.description];
            visitProperties(handler.propertySchemaConfig, schema => {
                labels.push(schema.title, schema.description, ...(schema.enumDescriptions ?? []));
            });
            for (const item of Object.values(handler.userDataConfig?.default ?? {})) {
                labels.push(item.label, item.description);
                for (const option of item.render?.items ?? []) labels.push(option.label);
            }
            for (const label of labels) {
                if (label?.startsWith('i18n:') && typeof readNestedValue(resources, label.slice(5)) !== 'string') {
                    missingKeys.push(handler.name + ': ' + label);
                }
            }
        }
        expect(missingKeys).toEqual([]);
    });
});

function readNestedValue(value: unknown, key: string): unknown {
    return key.split('.').reduce<unknown>((result, segment) => {
        if (!result || typeof result !== 'object') {
            return undefined;
        }
        return (result as Record<string, unknown>)[segment];
    }, value);
}

function findMissingDescriptions(schemaMap: AssetPropertySchemaMap | undefined): string[] {
    const missingDescriptions: string[] = [];
    visitProperties(schemaMap, (schema, path) => {
        if (typeof schema.description !== 'string' || !schema.description.trim()) {
            missingDescriptions.push(path);
        }
    });
    return missingDescriptions;
}

function visitProperties(
    schemaMap: AssetPropertySchemaMap | undefined,
    callback: (schema: ICocosConfigurationPropertySchema, path: string) => void,
) {
    function visit(schema: ICocosConfigurationPropertySchema, path: string) {
        callback(schema, path);
        for (const [key, property] of Object.entries(schema.properties ?? {})) {
            visit(property, `${path}.${key}`);
        }

        const items = Array.isArray(schema.items) ? schema.items : schema.items ? [schema.items] : [];
        items.forEach((item, index) => visit(item, `${path}.items[${index}]`));

        if (schema.additionalProperties && typeof schema.additionalProperties !== 'boolean') {
            visit(schema.additionalProperties, `${path}.additionalProperties`);
        }
    }

    for (const [key, schema] of Object.entries(schemaMap ?? {})) {
        visit(schema, key);
    }
}

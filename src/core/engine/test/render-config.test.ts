import fs from 'fs';
import { join } from 'path';
import i18n from '../../base/i18n';
import { TestGlobalEnv } from '../../../tests/global-env';
import { Engine } from '..';
import { getEngineDynamicConfigDefaults, getEngineDynamicConfigMetadata } from '../dynamic-metadata';
import { createEngineMetadataNodes } from '../metadata';

describe('engine render-config localization', () => {
    beforeAll(async () => {
        await Engine.init(TestGlobalEnv.engineRoot);
    });

    afterEach(async () => {
        await i18n.setLanguage('en');
    });

    it.each(['en', 'zh'])('translates categories, features, options and flags in %s', async (language) => {
        const localization = require(join(TestGlobalEnv.engineRoot, 'editor', 'i18n', language, 'localization.js'));
        await i18n.setLanguage(language);
        const config = Engine.queryLocalizedRenderConfig();
        const physics = config.features.physics;
        if (!('options' in physics)) throw new Error('Expected a physics feature group');

        expect(config.features.base.label).toBe(localization.features.core.label);
        expect(config.features.base.description).toBe(localization.features.core.description);
        expect(physics.options['physics-ammo'].label).toBe(localization.features.physics_ammo.label);
        expect(physics.options['physics-ammo'].flags.LOAD_BULLET_MANUALLY.description)
            .toBe(localization.features.flags.bullet.loadManual.description);
        expect(config.categories.graphics.label).toBe(localization.features.graphics.label);
    });

    it('uses the same registered feature text in engine details and project settings', () => {
        const original = Engine.queryLocalizedRenderConfig().features.base.label!;
        const label = 'Registered core label';
        try {
            i18n.registerLanguagePatch('en', 'ENGINE.features.core', { label });
            const details = Engine.queryLocalizedRenderConfig().features.base;
            const metadata = getEngineDynamicConfigMetadata({
                engineRoot: TestGlobalEnv.engineRoot,
                fallbackConfig: Engine.getConfig(true),
            });
            const items = metadata.includeModules.items;
            if (!items || Array.isArray(items)) throw new Error('Expected module options');
            expect(details.label).toBe(label);
            expect(items.enumDescriptions?.[items.enum!.indexOf('base')]).toBe(label + ' - ' + details.description);
        } finally {
            i18n.registerLanguagePatch('en', 'ENGINE.features.core', { label: original });
        }
    });

    it('only localizes display fields and preserves unresolved display references', () => {
        const marker = 'i18n:ENGINE.features.core.label';
        const feature = {
            label: 'i18n:features.core.label',
            description: 'i18n:ENGINE.missingDescription',
            default: true,
            dependencies: [marker],
            envCondition: marker,
        };
        const input = { version: '1', migrationScript: marker, features: { base: feature }, categories: {} };
        const label = Engine.queryLocalizedRenderConfig().features.base.label;
        const read = jest.spyOn(fs, 'readFileSync').mockReturnValueOnce(JSON.stringify(input));
        try {
            expect(Engine.queryLocalizedRenderConfig()).toEqual({
                ...input, features: { base: { ...feature, label } },
            });
        } finally {
            read.mockRestore();
        }
    });

    it('computes defaults from raw data even when a display category is invalid', () => {
        const options = { engineRoot: TestGlobalEnv.engineRoot, fallbackConfig: { includeModules: ['fallback-only'], flags: {} } };
        const expected = getEngineDynamicConfigDefaults(options);
        expect(expected.includeModules).not.toContain('fallback-only');
        const input = Engine.queryRenderConfig();
        const damaged = JSON.stringify({ ...input, categories: { ...input.categories, broken: null } });
        const read = jest.spyOn(fs, 'readFileSync').mockReturnValueOnce(damaged);
        const translate = jest.spyOn(i18n.instance, 't');
        try {
            expect(getEngineDynamicConfigDefaults(options)).toEqual(expected);
            expect(translate).not.toHaveBeenCalled();
            read.mockReturnValueOnce(damaged);
            expect(Engine.queryLocalizedRenderConfig().categories.broken).toBeNull();
        } finally {
            translate.mockRestore();
            read.mockRestore();
        }
    });

    it('resolves Engine display references and preserves nested translation behavior', async () => {
        await i18n.setLanguage('zh');
        expect(i18n.transI18nName('i18n:common.save')).toBe('保存');
        i18n.registerLanguagePatch('en', 'ENGINE.common', {
            save: 'Engine save',
            reviewLiteral: 'i18n:common.save',
            reviewNested: '$t(ENGINE.common.save) / $t(common.save)',
        });
        const config = Engine.queryRenderConfig();
        const base = config.features.base;
        if ('options' in base) throw new Error('Expected a single base feature');
        config.features.base = {
            ...base,
            label: 'i18n:common.save',
            description: 'i18n:common.reviewNested',
            flags: {
                ...base.flags,
                scopeTest: {
                    ['ui-type']: 'checkbox',
                    default: true,
                    label: 'i18n:common.reviewLiteral',
                    description: 'i18n:common.cancel',
                },
            },
        };
        const filename = join(TestGlobalEnv.engineRoot, 'editor', 'engine-features', 'render-config.json');
        const raw = JSON.stringify(config);
        const readFile = fs.readFileSync;
        const read = jest.spyOn(fs, 'readFileSync').mockImplementation((...args) => (
            args[0] === filename ? raw : Reflect.apply(readFile, fs, args)
        ));
        try {
            const details = Engine.queryLocalizedRenderConfig();
            expect(details.features.base.label).toBe('Engine save');
            expect(details.features.base.description).toBe('Engine save / 保存');
            const moduleConfig = createEngineMetadataNodes({
                engineRoot: TestGlobalEnv.engineRoot,
                defaultConfig: Engine.getConfig(true),
            }).find((node) => node.id === 'engine.moduleConfig');
            const options = moduleConfig?.properties['engine.configs'].additionalProperties;
            if (!options || typeof options === 'boolean') throw new Error('Expected module options');
            const items = options.properties?.includeModules.items;
            if (!items || Array.isArray(items)) throw new Error('Expected module choices');
            expect(items.enumDescriptions?.[items.enum!.indexOf('base')]).toBe('Engine save - Engine save / 保存');
            expect(options.properties?.flags.properties?.scopeTest).toMatchObject({
                title: 'i18n:common.save',
                description: 'i18n:common.cancel',
                default: true,
            });
        } finally {
            read.mockRestore();
        }
    });
});

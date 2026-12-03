import fs from 'fs';
import { join } from 'path';
import i18n from '../../base/i18n';
import { TestGlobalEnv } from '../../../tests/global-env';
import { Engine } from '..';
import { getEngineDynamicConfigContribution } from '../dynamic-metadata';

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
            const { metadata } = getEngineDynamicConfigContribution({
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
});

import host, { I18n } from '../../base/i18n';
import type { IProperty } from '../../base/property';
import { localizePropertyDisplay, translateEngineDisplayText, translateEngineKey } from '../i18n';

describe('Engine display metadata', () => {
    const i18n = new I18n(host.instance.cloneInstance({ forkResourceStore: true }));

    beforeAll(async () => {
        await i18n.setLanguage('zh');
        i18n.registerLanguagePatch('zh', 'label', { font_size: 'CLI label', only_cli: 'CLI only' });
        i18n.registerLanguagePatch('zh', 'ENGINE.label', { font_size: 'Engine tooltip' });
        i18n.registerLanguagePatch('zh', 'ENGINE.classes.cc.Label.properties.fontSize', {
            displayName: 'Font size',
            tooltip: 'Automatic tooltip',
        });
    });

    it('resolves historical tooltip formats only in the owning dictionary', () => {
        const literal = '文字尺寸，以 point 为单位';
        expect(translateEngineDisplayText(i18n, literal)).toBe(literal);
        expect(translateEngineDisplayText(i18n, 'i18n:label.font_size')).toBe('Engine tooltip');
        expect(translateEngineDisplayText(i18n, 'i18n:ENGINE.label.font_size')).toBe('Engine tooltip');
        expect(translateEngineDisplayText(i18n, 'i18n:label.only_cli')).toBe('i18n:label.only_cli');
        expect(translateEngineKey(i18n, 'label.only_cli')).toBeUndefined();
    });

    it.each([
        ['', ''],
        ['i18n:label.font_size', 'CLI label'],
        ['i18n:ENGINE.label.font_size', 'Engine tooltip'],
    ])('respects explicit mixed-source tooltip "%s" and keeps the source intact', (tooltip, expected) => {
        const attributes = Object.freeze({ tooltip });
        const owner = { fontSize: 16 };
        const dump: IProperty = { ...attributes, path: 'fontSize', name: 'fontSize', value: 16, default: 0 };
        localizePropertyDisplay(i18n, dump, attributes, owner, () => 'cc.Label');

        expect(dump).toEqual({
            path: 'fontSize', name: 'fontSize', value: 16, default: 0,
            displayName: 'Font size', tooltip: expected,
        });
        expect(attributes.tooltip).toBe(tooltip);
    });

    it('interpolates a zero index without modifying frozen Engine parameters', () => {
        i18n.registerLanguagePatch('zh', 'ENGINE', { poses: 'Pose {elementIndex} / $t(ENGINE.label.font_size)' });
        const parameters = Object.freeze({ elementIndex: 0 });
        expect(translateEngineKey(i18n, 'poses', parameters)).toBe('Pose 0 / Engine tooltip');
        expect(parameters).toEqual({ elementIndex: 0 });
    });
});

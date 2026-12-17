import host, { I18n } from '../../base/i18n';
import type { IProperty } from '../../base/property';
import {
    localizePropertyDisplay, resolveComponentHelp,
    translateEngineDisplayText, translateEngineKey, translateMixedDisplayText,
} from '../i18n';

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

    it('keeps user parameters opaque while resolving nested catalog templates', () => {
        i18n.registerLanguagePatch('zh', 'ENGINE.probe', {
            child: '使用 {name}',
            title: '$t(ENGINE.probe.child) / $t(ENGINE.label.font_size) / {name} {index}',
            same: 'ENGINE.probe.same',
        });
        for (const name of ['$&', '$t(common.save)', '{index}', 'Walk/Run']) {
            const args = Object.freeze({ name, index: 0 });
            expect(translateEngineKey(i18n, 'probe.title', args)).toBe(`使用 ${name} / Engine tooltip / ${name} 0`);
        }
        expect(translateEngineKey(i18n, 'probe.same')).toBe('ENGINE.probe.same');
        expect(translateEngineKey(i18n, 'missing.$t(common.save)')).toBeUndefined();
    });

    it('distinguishes missing, empty, group and broken references and tries the next language', () => {
        i18n.registerLanguagePatch('zh', 'ENGINE.limit', {
            group: { x: 'X', __extends__: 'not a label' }, empty: '', bad: '$t(ENGINE.limit.group)',
            cycle: '$t(ENGINE.limit.cycle)', fallback: { x: 'X' }, nested: '$t(ENGINE.limit.missing)',
        });
        i18n.registerLanguagePatch('en', 'ENGINE.limit', { fallback: 'Fallback', nested: 'Usable', empty: 'Do not show' });
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            for (const [suffix, expected] of Object.entries({
                group: undefined, bad: undefined, cycle: undefined, missing: 'i18n:ENGINE.limit.missing',
                empty: '', fallback: 'Fallback', nested: 'Usable', 'group.x': 'X',
            })) {
                const attributes = { tooltip: 'i18n:ENGINE.limit.' + suffix };
                const dump = { ...attributes, value: 1, path: 'p' };
                localizePropertyDisplay(i18n, dump, attributes, {}, () => '');
                expect(dump.tooltip).toBe(expected);
            }
            expect(warn).toHaveBeenCalled();
            expect(translateEngineKey(i18n, 'limit.group.__extends__')).toBeUndefined();
            expect(resolveComponentHelp(i18n, 'i18n:ENGINE.limit.group')).toBe('');
        } finally {
            warn.mockRestore();
        }
    });

    it('accepts the Engine help forms, never exposing missing keys as clickable links', () => {
        const url = 'https://example.org/zh/bloom';
        i18n.registerLanguagePatch('zh', 'ENGINE.help.cc', { Bloom: url });
        for (const value of ['cc.Bloom', 'i18n:cc.Bloom', 'i18n:ENGINE.help.cc.Bloom', url]) {
            expect(resolveComponentHelp(i18n, value)).toBe(url);
        }
        for (const value of ['cc.Missing', 'i18n:COMPONENT.help_url.missing', undefined]) {
            expect(resolveComponentHelp(i18n, value)).toBe('');
        }
    });

    it('uses the original DragonBones key when present and only aliases known legacy references', () => {
        const reference = 'i18n:ENGINE.COMPONENT.dragon_bones.armature_name';
        i18n.registerLanguagePatch('zh', 'ENGINE.dragon_bones', { armature_name: '骨架' });
        expect(translateMixedDisplayText(i18n, reference)).toBe('骨架');
        i18n.registerLanguagePatch('zh', 'ENGINE.COMPONENT.dragon_bones', { armature_name: '显式' });
        expect(translateMixedDisplayText(i18n, reference)).toBe('显式');
        expect(translateMixedDisplayText(i18n, 'i18n:ENGINE.COMPONENT.label.font_size')).toBe('i18n:ENGINE.COMPONENT.label.font_size');
    });

    it('leaves absent implicit metadata absent when a catalog lacks the property', () => {
        const dump: IProperty = { path: 'missing', name: 'missing', value: 1 };
        localizePropertyDisplay(i18n, dump, {}, { missing: 1 }, () => 'cc.Label');
        expect(dump).toEqual({ path: 'missing', name: 'missing', value: 1 });
    });

    it('looks up inherited fields on the concrete component before falling back to the declaring class', () => {
        const renderer = { color: 0 };
        const label = Object.create(renderer);
        i18n.registerLanguagePatch('zh', 'ENGINE.classes.cc.UIRenderer.properties.color', {
            displayName: 'Renderer color', tooltip: 'Shared hint',
        });
        i18n.registerLanguagePatch('zh', 'ENGINE.classes.cc.Label.properties.color', { displayName: 'Label color' });
        const dump: IProperty = { path: 'color', name: 'color', value: 0 };
        localizePropertyDisplay(i18n, dump, {}, label, value => value === label ? 'cc.Label' : 'cc.UIRenderer');
        expect(dump).toMatchObject({ displayName: 'Label color', tooltip: 'Shared hint', value: 0 });
    });
});

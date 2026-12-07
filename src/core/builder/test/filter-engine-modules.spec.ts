import { filterModulesByEnvironment } from '../../engine/filter-modules';

describe('filterModulesByEnvironment', () => {
    it('replaces unsupported modules, removes modules without fallback and deduplicates', () => {
        const modules = ['base', 'native', 'native', 'web', 'unsupported'];
        const result = filterModulesByEnvironment(modules, {
            native: { envList: ['NATIVE'], fallback: 'web' },
            unsupported: { envList: ['EDITOR'] },
        }, { NATIVE: false, EDITOR: false });
        expect(result).toEqual({
            includeModules: ['base', 'web'], moduleToFallBack: { native: 'web', unsupported: '' },
        });
        expect(modules).toEqual(['base', 'native', 'native', 'web', 'unsupported']);
    });

    it('keeps modules when any allowed environment is active', () => {
        expect(filterModulesByEnvironment(['native'], {
            native: { envList: ['NATIVE', 'EDITOR'], fallback: 'web' },
        }, { EDITOR: true })).toEqual({ includeModules: ['native'], moduleToFallBack: {} });
    });
});

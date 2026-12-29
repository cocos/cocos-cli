import { join, resolve } from 'path';
import { pathToFileURL } from 'url';
import { orderPrerequisiteImports } from '../packer-driver/prerequisite-imports';

describe('script prerequisite entry order', () => {
    it.each(['a-engine', 'z-engine'])('is independent of the engine location (%s) and discovery order', (engine) => {
        const project = resolve('project #1', 'assets');
        const internal = resolve(engine, 'editor', 'assets');
        const extension = resolve('a-extension');
        const roots = [
            { dbID: 'internal', target: internal },
            { dbID: 'plugin', target: extension },
            { dbID: 'assets', target: project },
        ];
        const expected = [
            join(project, 'a.ts'), join(project, 'z.ts'),
            join(extension, 'a.ts'), join(internal, 'a.ts'),
        ].map(file => pathToFileURL(file).href);
        expect(orderPrerequisiteImports(new Set([...expected].reverse()), roots)).toEqual(expected);
        expect(orderPrerequisiteImports(expected, [...roots].reverse())).toEqual(expected);
    });

    it('matches whole directory names and uses the nearest nested database', () => {
        const dir = resolve('assets');
        const roots = [
            { dbID: 'assets', target: dir },
            { dbID: 'nested', target: join(dir, 'a') },
        ];
        const expected = [
            pathToFileURL(join(dir, 'z.ts')).href,
            pathToFileURL(join(dir, 'a', 'a.ts')).href,
            'custom:/other',
            pathToFileURL(join(dir + '-outside', 'other.ts')).href,
        ];
        expect(orderPrerequisiteImports([...expected].reverse(), roots)).toEqual(expected);
    });
});

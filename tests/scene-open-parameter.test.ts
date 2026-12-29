import { z } from 'zod';
import { param } from '../src/api/decorator/decorator';

it('keeps the scene-open wire key when bundling renames local arguments', () => {
    const api = { open(options2: string, other: string) { return [options2, other]; } };
    param(z.string(), 'options')(api, 'open', 0);
    param(z.string())(api, 'open', 1);
    expect(Reflect.getOwnMetadata('tool:paramSchemas:open', api)).toMatchObject([
        { index: 0, name: 'options' },
        { index: 1, name: 'other' },
    ]);
});

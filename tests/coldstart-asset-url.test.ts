import { SchemaUrl, SchemaUrlOrUUIDOrPath } from '../src/api/base/schema-identifier';

it('preserves a literal plus in asset names during first import and reimport', () => {
    const url = 'db://assets/resources/icons/txt_score_a+.png';
    expect(SchemaUrl.parse(url)).toEqual(url);
    expect(SchemaUrlOrUUIDOrPath.parse(url)).toEqual(url);
    for (const invalid of ['?x', '#x', '%2F']) {
        expect(SchemaUrl.safeParse(url + invalid).success).toBe(false);
    }
});

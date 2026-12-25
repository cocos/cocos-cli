import { execFileSync, spawnSync } from 'node:child_process';
import { installImport } from '../manager/import-transaction';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import { tmpdir } from 'node:os';
import * as Assets from '../../../lib/assets/assets';
import { assetDBManager, assetManager, planAssetImportRemap, resetAssetImportPlans, type AssetImportSelection } from '../index';
import { remapTsceneClassIds } from '../../tscene/asset-paths';
import { assetFragment } from '../../tscene/common';
import { tsceneToSceneJson } from '../../tscene/decode';
import utils from '../../base/utils';

jest.mock('@cocos/asset-db', () => ({ ...jest.requireActual('@cocos/asset-db'), refresh: jest.fn() }));

const main = '10000000-0000-4000-8000-000000000001';
const hero = '20000000-0000-4000-8000-000000000002';
const dest = '30000000-0000-4000-8000-000000000003';
const script = '40000000-0000-4000-8000-000000000004';
const child = '50000000-0000-4000-8000-000000000005';
const texture = (uuid: string, alias: string, suffix = '@a@b') => ({
    uuid, importer: 'image', userData: { alias }, subMetas: {
        first: { id: 'a', uuid: uuid + '@a', subMetas: { b: { uuid: uuid + suffix } } },
    },
});
function put(root: string, name: string, body: string, meta?: object) {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
    if (meta) writeFileSync(path + '.meta', JSON.stringify(meta));
}
function bytes(root: string, prefix = ''): unknown[] {
    return readdirSync(join(root, prefix), { withFileTypes: true }).map(entry => {
        const path = join(prefix, entry.name);
        return [path, entry.isSymbolicLink() ? 'link' : entry.isDirectory() ? bytes(root, path) : readFileSync(join(root, path))];
    });
}

it('exposes the import planner through the compiled host assets subpath', () => {
    // Use Node's package self-reference resolution outside Jest's TypeScript resolver.
    execFileSync(process.execPath, ['-e', `
        const assert = require('node:assert/strict');
        const entry = 'cocos-cli/host/core/assets/index';
        assert.equal(require.resolve(entry), require('node:path').resolve('dist/core/assets/index.js'));
        assert.equal(typeof require(entry).planAssetImportRemap, 'function');
    `], { cwd: join(__dirname, '../../../..') });
});

describe('host batch import', () => {
    let root: string;
    let sourceRoot: string;
    let assetsRoot: string;
    const selections = [{ source: 'A', target: 'Scenes' }, { source: 'B', target: 'Art' }];
    const plan = (items: AssetImportSelection[] = selections, overwrite = false) =>
        planAssetImportRemap({ sourceRoot, assetsRoot, selections: items, overwrite });
    async function ready(items = selections, overwrite = false) {
        const result = await plan(items, overwrite);
        if (!result.ok) throw new Error(JSON.stringify(result.conflicts));
        return result.plan;
    }
    const read = (name: string) => readFileSync(join(assetsRoot, name), 'utf8');
    const dbRef = 'db://assets/B/child.tprefab#' + assetFragment('db://assets/B/child.tprefab', child);
    const typeTable = (uuid: string) => `$types: {Y: ${utils.UUID.compressUUID(uuid, false)}, Z: ${utils.UUID.compressUUID(uuid, true)}}`;
    const scene = [
        'format: tscene', 'image: asset://hero@a@b', 'child: ' + dbRef, 'script: uuid://' + script,
        'nested: uuid://' + hero + '@a@b', 'frame: uuid://' + hero + '@spriteFrame',
        'path: db://assets/B/image.png@spriteFrame', typeTable(script), 'plain: "prefix asset://hero"', '# asset://hero',
        '$raw: {x: asset://hero}', '',
    ].join('\n');

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'asset-remap-'));
        sourceRoot = join(root, 'zip');
        assetsRoot = join(root, 'assets');
        put(root, 'settings/cocos.config.json', '{"sceneFormat":"text"}');
        put(sourceRoot, 'A/Main.tscene', scene, { uuid: main, userData: { alias: 'entry' } });
        put(sourceRoot, 'B/child.tprefab', 'format: tprefab\nref: uuid://' + main, { uuid: child });
        put(sourceRoot, 'B/image.png', 'pixels', texture(hero, 'hero'));
        put(sourceRoot, 'B/user.ts', 'export {}', { uuid: script, importer: 'typescript', userData: { alias: 'strip' } });
        put(sourceRoot, 'A/old.prefab', JSON.stringify([hero, ...[true, false].map(min => utils.UUID.compressUUID(script, min))]));
        put(assetsRoot, 'existing.png', 'target', { uuid: dest, userData: { alias: 'hero' } });
    });
    describe('non-recursive parent metadata', () => {
        const directory = { importer: 'directory', uuid: 'parent', userData: { isBundle: true } };
        const item = { source: 'B/image.png', target: 'Art/image.png' };
        const options = () => ({ sourceRoot, assetsRoot, selections: [item], includeParentDirectoryMeta: true });
        beforeEach(() => put(sourceRoot, 'B.meta', JSON.stringify(directory)));

        it('indexes new ancestors and mixed file and directory selections after refresh', async () => {
            const dbApi = jest.requireActual<typeof import('@cocos/asset-db')>('@cocos/asset-db');
            const db = dbApi.create({ name: 'assets', target: assetsRoot, library: join(root, 'library'),
                temp: join(root, 'temp'), level: 0, ignoreFiles: [], readonly: false });
            const refresh = require('@cocos/asset-db').refresh as jest.Mock;
            refresh.mockImplementation(dbApi.refresh);
            const top = utils.UUID.generate(false);
            const nested = utils.UUID.generate(false);
            put(sourceRoot, 'Pack.meta', JSON.stringify({ importer: 'directory', uuid: top }));
            put(sourceRoot, 'Pack/Nested.meta', JSON.stringify({ importer: 'directory', uuid: nested }));
            put(sourceRoot, 'Pack/Nested/file.txt', 'file', { uuid: main });
            put(sourceRoot, 'Pack/Nested/Tree.meta', JSON.stringify({ importer: 'directory', uuid: child }));
            put(sourceRoot, 'Pack/Nested/Tree/leaf.txt', 'leaf', { uuid: script });
            put(sourceRoot, 'Pack/Nested/skip.ts', 'skip');
            try {
                await db.start();
                jest.replaceProperty(assetDBManager, 'ready', true);
                jest.replaceProperty(assetDBManager, 'assetDBMap', { assets: db });
                jest.replaceProperty(assetDBManager, 'assetDBInfo', {
                    assets: { ...db.options, state: 'startup', visible: true, preImportExtList: [] },
                });
                const selections = ['Pack/Nested/file.txt', 'Pack/Nested/Tree'].map(source => ({ source, target: source }));
                const result = await planAssetImportRemap({ ...options(), selections });
                if (!result.ok) throw new Error(JSON.stringify(result.conflicts));
                const { uuidMap } = result.plan;
                expect(await result.plan.apply({ refresh: true })).toMatchObject({ ok: true, refreshed: true });
                for (const [path, uuid] of Object.entries({
                    Pack: top, 'Pack/Nested': nested, 'Pack/Nested/file.txt': uuidMap[main],
                    'Pack/Nested/Tree': uuidMap[child], 'Pack/Nested/Tree/leaf.txt': uuidMap[script],
                })) {
                    expect(assetManager.queryUUID('db://assets/' + path)).toBe(uuid);
                }
                expect(readdirSync(join(assetsRoot, 'Pack/Nested'))).not.toContain('skip.ts');
            } finally {
                refresh.mockReset();
                await db.stop();
            }
        });

        describe.each(['A', 'Z'])('multiple owners with matching parent %s', parent => {
            it.each([
                ['uuid', false], ['uuid', true], ['alias', false], ['alias', true],
            ] as const)('rejects every other %s holder with overwrite=%s', async (identity, overwrite) => {
                const matching = { ...directory, userData: { alias: 'shared' } };
                put(sourceRoot, parent + '.meta', JSON.stringify(matching));
                put(sourceRoot, parent + '/x', 'plain');
                const others = ['A', 'M', 'Z'].filter(name => name !== parent);
                for (const name of [parent, ...others]) {
                    put(assetsRoot, name + '/keep', 'existing');
                    const other = identity === 'uuid' ? directory : { ...matching, uuid: 'other-' + name };
                    put(assetsRoot, name + '.meta', JSON.stringify(name === parent ? matching : other));
                }
                const before = bytes(root);
                const path = parent + '/x';
                const result = await planAssetImportRemap({ ...options(), selections: [{ source: path, target: path }], overwrite });
                expect(result).toMatchObject({ ok: false, conflicts: others.map(relatedPath => ({
                    path: parent + '.meta', relatedPath, code: identity === 'uuid' ? 'DUPLICATE_UUID' : 'DUPLICATE_ALIAS',
                })) });
                expect(bytes(root)).toEqual(before);
            });
        });

        it('includes only missing parents once and leaves siblings and scripts untouched', async () => {
            const plain = await ready([item]);
            expect(plain.files.map(file => file.target)).toEqual(['Art/image.png.meta', 'Art/image.png']);
            put(sourceRoot, 'B/Sub.meta', JSON.stringify({ ...directory, uuid: 'sub' }));
            put(sourceRoot, 'B/Sub/a.txt', 'a');
            put(sourceRoot, 'B/Sub/b.txt', 'b');
            const result = await Assets.planAssetImportRemap({ ...options(), selections: [
                item, { source: 'B/Sub/a.txt', target: 'Art/Sub/a.txt' },
            ] });
            if (!result.ok) throw new Error(JSON.stringify(result.conflicts));
            const paths = ['Art.meta', 'Art/Sub.meta', 'Art/image.png.meta', 'Art/image.png', 'Art/Sub/a.txt'];
            expect(result.plan.files.map(file => file.target)).toEqual(paths);
            expect(result.plan.files[0]).toEqual({ source: 'B.meta', target: 'Art.meta', operation: 'create', rewritten: false });
            expect(await Assets.applyAssetImportRemap(result.planToken)).toMatchObject({ ok: true, writtenFiles: paths });
            expect(JSON.parse(read('Art.meta'))).toEqual(directory);
            expect(readdirSync(join(assetsRoot, 'Art')).sort()).toEqual(['Sub', 'Sub.meta', 'image.png', 'image.png.meta']);
            expect(readdirSync(join(assetsRoot, 'Art/Sub'))).toEqual(['a.txt']);
        });

        it('stops at the target root and imports a selected subtree', async () => {
            put(sourceRoot, 'B/Sub/a.txt', 'a');
            const result = await planAssetImportRemap({ ...options(), selections: [{ source: 'B/Sub', target: 'Sub' }] });
            if (!result.ok) throw new Error(JSON.stringify(result.conflicts));
            expect(result.plan.files.map(file => file.target)).toEqual(['Sub/a.txt']);
        });

        it('creates a missing sidecar on an existing directory without inventing outer metadata', async () => {
            put(assetsRoot, 'Outer/Art/keep', 'keep');
            const result = await planAssetImportRemap({ ...options(), selections: [{ ...item, target: 'Outer/Art/image.png' }] });
            if (!result.ok) throw new Error(JSON.stringify(result.conflicts));
            expect(result.plan.files.map(file => file.target)).toEqual(['Outer/Art.meta', 'Outer/Art/image.png.meta', 'Outer/Art/image.png']);
            expect(await result.plan.apply()).toMatchObject({ ok: true });
            expect(read('Outer/Art/keep')).toBe('keep');
        });

        it('rejects an orphan destination sidecar without replacing it', async () => {
            put(assetsRoot, 'Art.meta', JSON.stringify(directory));
            const before = bytes(root);
            expect(await planAssetImportRemap({ ...options(), overwrite: true })).toMatchObject({
                ok: false, conflicts: [{ code: 'INVALID_META', path: 'Art.meta' }],
            });
            expect(bytes(root)).toEqual(before);
        });

        it('reports UUID and alias owners outside the destination', async () => {
            put(sourceRoot, 'B.meta', JSON.stringify({ ...directory, uuid: dest, userData: { alias: 'hero' } }));
            expect(await planAssetImportRemap(options())).toMatchObject({
                ok: false, conflicts: [
                    { code: 'DUPLICATE_UUID', path: 'Art.meta', relatedPath: 'existing.png' },
                    { code: 'DUPLICATE_ALIAS', path: 'Art.meta', relatedPath: 'existing.png' },
                ],
            });
        });

        it('reuses compatible parents and distinguishes overwrite from creation', async () => {
            put(assetsRoot, 'Art.meta', JSON.stringify({ ...directory, userData: {} }));
            put(assetsRoot, item.target, 'old', texture('old', 'kept'));
            const result = await planAssetImportRemap({ ...options(), overwrite: true });
            if (!result.ok) throw new Error(JSON.stringify(result.conflicts));
            expect(result.plan.files.map(file => file.operation)).toEqual(['overwrite', 'overwrite']);
            expect(await result.plan.apply()).toMatchObject({ ok: true });
            expect(JSON.parse(read('Art.meta')).userData).toEqual({});
        });

        it.each([
            [{ uuid: 'other' }, 'DUPLICATE_UUID'],
            [{ userData: { alias: 'different' } }, 'DUPLICATE_ALIAS'],
            [{ importer: 'image' }, 'INVALID_META'],
        ] as const)('rejects incompatible ancestors even with overwrite %j', async (change, code) => {
            put(assetsRoot, 'Art/keep', 'old');
            put(assetsRoot, 'Art.meta', JSON.stringify({ ...directory, ...change }));
            const before = bytes(root);
            expect(await planAssetImportRemap({ ...options(), overwrite: true })).toMatchObject({
                ok: false, conflicts: [{ path: 'Art.meta', code, message: expect.any(String) }],
            });
            expect(bytes(root)).toEqual(before);
        });

        it.each(['source', 'target'])('rejects stale %s parents', async side => {
            put(assetsRoot, 'Art/keep', 'old');
            put(assetsRoot, 'Art.meta', JSON.stringify(directory));
            const result = await planAssetImportRemap(options());
            if (!result.ok) throw new Error(JSON.stringify(result.conflicts));
            if (side === 'source') put(sourceRoot, 'B.meta', '{}');
            else put(assetsRoot, 'Art.meta', '{}');
            const before = bytes(root);
            expect(await result.plan.apply()).toMatchObject({ ok: false, conflicts: [{ code: 'STALE_PLAN' }] });
            expect(bytes(root)).toEqual(before);
        });

        it('rolls back new sidecars and directories when payload installation fails', async () => {
            const result = await planAssetImportRemap(options());
            if (!result.ok) throw new Error(JSON.stringify(result.conflicts));
            const before = bytes(root);
            const fs = require('node:fs/promises');
            const link = fs.link;
            jest.spyOn(fs, 'link').mockImplementation((from, to) => {
                if (basename(String(to)) === 'image.png') throw new Error('install failed');
                return link(from, to);
            });
            await expect(result.plan.apply()).rejects.toMatchObject({
                writtenFiles: ['Art.meta', 'Art/image.png.meta'], rollback: 'complete', backupPaths: [],
            });
            expect(bytes(root)).toEqual(before);
        });
    });

    it('returns only cloneable import data and checks the requested project format', async () => {
        const options = { sourceRoot, assetsRoot, selections };
        const failure = await Assets.planAssetImportRemap({ ...options, checkProjectFormat: true });
        expect(structuredClone(failure)).toMatchObject({ ok: false, conflicts: [{ code: 'FORMAT_MISMATCH' }] });
        const result = await Assets.planAssetImportRemap(options);
        if (!result.ok) throw new Error(JSON.stringify(result.conflicts));
        const clone = structuredClone(result);
        expect(clone.plan).not.toHaveProperty('apply');
        expect(clone.planToken).toEqual(clone.plan.planToken);
        expect(clone.plan.uuidMap[main]).toBeTruthy();
        await expect(Assets.applyAssetImportRemap(clone.planToken)).resolves.toMatchObject({ ok: true });
        expect(read('Art/image.png')).toBe('pixels');
        await expect(Assets.applyAssetImportRemap(clone.planToken)).resolves.toEqual(invalidToken);
    });

    const invalidToken = { ok: false, conflicts: [{
        code: 'STALE_PLAN', path: '', message: 'Import plan token is invalid, expired, or already applied',
    }] };

    it.each([true, false])('consumes before freshness checks, even on failure (internal first: %s)', async internal => {
        const entry = await ready();
        const apply = () => Assets.applyAssetImportRemap(entry.planToken);
        const pending = internal ? entry.apply() : apply();
        await expect(internal ? apply() : entry.apply()).resolves.toEqual(invalidToken);
        resetAssetImportPlans();
        await expect(pending).resolves.toEqual(invalidToken);
        expect(readdirSync(assetsRoot)).toHaveLength(2);
        await expect(apply()).resolves.toEqual(invalidToken);
    });

    it('evicts the oldest plan at capacity and invalidates retained handles on reset', async () => {
        const entries = [];
        for (let i = 0; i < 33; i++) entries.push(await ready([{ source: 'B/image.png', target: 'new.png' }]));
        await expect(entries[0].apply()).resolves.toEqual(invalidToken);
        await expect(entries[1].apply()).resolves.toMatchObject({ ok: true });
        resetAssetImportPlans();
        await expect(entries[32].apply()).resolves.toEqual(invalidToken);
        await expect(Assets.applyAssetImportRemap('unknown')).resolves.toEqual(invalidToken);
    });

    it('expires both forms of the plan after ten minutes', async () => {
        jest.useFakeTimers();
        try {
            const entry = await ready();
            jest.advanceTimersByTime(10 * 60_000);
            await expect(entry.apply()).resolves.toEqual(invalidToken);
            await expect(Assets.applyAssetImportRemap(entry.planToken)).resolves.toEqual(invalidToken);
        } finally {
            jest.useRealTimers();
        }
    });

    afterEach(() => {
        resetAssetImportPlans();
        jest.restoreAllMocks();
        rmSync(root, { recursive: true, force: true });
    });

    it('maps cycles, nested references, fragments and both compressed script ids across roots', async () => {
        const before = bytes(root);
        const batch = await ready();
        expect(bytes(root)).toEqual(before);
        const { uuidMap: ids, aliasMap } = batch;
        expect(JSON.parse(JSON.stringify(ids))).toEqual(ids);
        expect(aliasMap.hero).not.toBe('hero');
        expect(aliasMap.entry).toBe('entry');
        expect(ids[hero + '@a@b']).toBe(ids[hero] + '@a@b');
        expect(batch.externalRefs).toEqual([]);
        const original = bytes(sourceRoot);
        expect(await batch.apply()).toEqual({ ok: true, refreshed: false, writtenFiles: batch.files.map(f => f.target) });
        expect(bytes(sourceRoot)).toEqual(original);
        const text = read('Scenes/Main.tscene');
        expect(text).toContain('image: asset://' + aliasMap.hero + '@a@b');
        expect(text).toContain('uuid://' + ids[hero] + '@spriteFrame');
        expect(text).toContain('uuid://' + ids[hero + '@a@b']);
        expect(text).toContain('script: uuid://' + ids[script]);
        expect(text).toContain(typeTable(ids[script]));
        expect(text).toContain('db://assets/Art/image.png@spriteFrame');
        expect(text).toContain('db://assets/Art/child.tprefab#' + assetFragment('db://assets/Art/child.tprefab', ids[child]));
        expect(text.slice(text.indexOf('plain:'))).toBe(scene.slice(scene.indexOf('plain:')));
        expect(read('Art/child.tprefab')).toContain('uuid://' + ids[main]);
        expect(JSON.parse(read('Art/user.ts.meta')).userData.alias).toBeUndefined();
        expect(JSON.parse(read('Scenes/old.prefab'))).toEqual([ids[hero], ...[true, false].map(min => utils.UUID.compressUUID(ids[script], min))]);
        expect(await batch.apply()).toMatchObject({ ok: false, conflicts: [{ code: 'STALE_PLAN' }] });
    });

    it.each([false, true])('remaps compressed sub-assets and undeclared suffixes in JSON (overwrite %s)', async overwrite => {
        const image = (uuid: string, suffix: string) => {
            const meta = texture(uuid, 'hero', suffix);
            return { ...meta, subMetas: { ...meta.subMetas, f9941: { uuid: uuid + '@f9941' } } };
        };
        const references = (uuid: string, nested: string) => [false, true].flatMap(min => {
            const compressed = utils.UUID.compressUUID(uuid, min);
            expect(compressed).toHaveLength(min ? 22 : 23);
            return [compressed + '@f9941', compressed + nested, compressed + '@spriteFrame', uuid + '@fallback'];
        });
        put(sourceRoot, 'B/image.png', 'pixels', image(hero, '@a@b'));
        put(sourceRoot, 'A/old.prefab', JSON.stringify(references(hero, '@a@b')));
        if (overwrite) put(assetsRoot, 'Art/image.png', 'old', image(dest, '@existing'));
        const batch = await ready(selections, overwrite);
        await expect(batch.apply()).resolves.toMatchObject({ ok: true });
        expect(JSON.parse(read('Scenes/old.prefab'))).toEqual(references(batch.uuidMap[hero], overwrite ? '@existing' : '@a@b'));
    });

    it('sniffs JSON in custom assets while preserving BOM, whitespace, and unrelated text', async () => {
        const data = (uuid: string) => '\uFEFF \r\n\t{"__uuid__": "' + uuid + '"}\r\n';
        put(sourceRoot, 'A/config.custom', data(hero), { uuid: 'custom', importer: 'custom' });
        put(sourceRoot, 'A/array.custom', ' [' + JSON.stringify(hero) + ']');
        put(sourceRoot, 'A/unrelated.custom', JSON.stringify({ text: 'literal ' + hero }));
        const batch = await ready();
        expect(batch.unremappedRefs).toEqual([]);
        await expect(batch.apply()).resolves.toMatchObject({ ok: true });
        expect(read('Scenes/config.custom')).toBe(data(batch.uuidMap[hero]));
        expect(read('Scenes/array.custom')).toBe(' [' + JSON.stringify(batch.uuidMap[hero]) + ']');
        expect(read('Scenes/unrelated.custom')).toBe(JSON.stringify({ text: 'literal ' + hero }));
    });

    it('reports internal UUIDs in opaque payloads and copies the bytes unchanged', async () => {
        const text = 'export const ref = "' + hero + '@a@b"; // unrelated ' + dest;
        const invalid = '{"ref":"' + hero + '",}';
        // UTF-8 replacement decoding would incorrectly turn this into valid, rewritable JSON.
        const binary = Buffer.from('{"data":"\xff","ref":"' + hero + '"}', 'latin1');
        put(sourceRoot, 'A/data.ts', text);
        put(sourceRoot, 'A/invalid.custom', invalid);
        writeFileSync(join(sourceRoot, 'A/raw.bin'), binary);
        const batch = await ready();
        expect(batch.unremappedRefs).toEqual([
            { target: 'Scenes/data.ts', ref: hero + '@a@b' },
            { target: 'Scenes/invalid.custom', ref: hero },
            { target: 'Scenes/raw.bin', ref: hero },
        ]);
        await expect(batch.apply()).resolves.toMatchObject({ ok: true });
        expect(read('Scenes/data.ts')).toBe(text);
        expect(read('Scenes/invalid.custom')).toBe(invalid);
        expect(readFileSync(join(assetsRoot, 'Scenes/raw.bin'))).toEqual(binary);
    });

    it('preserves anchors, comments and opaque fields while remapping selected scalars', async () => {
        const original = '\uFEFFformat: tscene\r\none: &ref {image: asset://hero@a@b} # keep\r\ntwo: *ref\r\n$raw: {image: asset://hero}\r\n';
        put(sourceRoot, 'A/Main.tscene', original);
        const batch = await ready();
        await batch.apply();
        expect(read('Scenes/Main.tscene')).toBe(original.replace('hero@a@b', batch.aliasMap.hero + '@a@b'));
    });

    it('remaps class selectors in scenes and prefabs while preserving anchors, BOM, CRLF and opaque data', async () => {
        const cid = (uuid: string) => utils.UUID.compressUUID(uuid, false);
        const prefab = (id: string) => `format: tprefab\n.:\n  name: Card\n  ${id}: {id: cardLogic}\n`;
        const document = (uuid: string, card: string) => [
            '\uFEFFformat: tscene',
            '.: {name: Main}',
            'Holder:',
            '  User:',
            `    link: &link {$ref: {node: Other, component: ${cid(uuid)}~2}} # 保留引用`,
            '    copy: *link',
            `    config: {$inline: ${uuid}, type: ${script}}`,
            `    assets: [{__uuid__: icon, type: ${cid(uuid)}}, {__path__: icon, __expectedType__: ${uuid}}]`,
            `    click: {$inline: cc.ClickEvent, component: ${cid(uuid)}, handler: onClick}`,
            '    data: {$ref: {object: state}}',
            `    opaque: {$raw: {$type: ${cid(script)}, component: ${cid(script)}}}`,
            'Other:',
            `  ${cid(uuid)}: {}`,
            `  ${cid(uuid)}~2: {}`,
            'First:',
            `  instance: &card uuid://${card}`,
            `  -Components: [${cid(uuid)}]`,
            `  +${cid(uuid)}~tag: {}`,
            'Second:',
            '  instance: *card',
            `  -Components: {${cid(uuid)}: cardLogic}`,
            '$types:',
            `  User: &classId ${cid(uuid)} # ${cid(script)}`,
            `  ${cid(uuid)}: *classId`,
            '$objects:',
            `  state: {$type: ${cid(uuid)}, value: ${cid(script)}}`,
            '',
        ].join('\r\n');
        put(sourceRoot, 'A/Main.tscene', document(script, child));
        put(sourceRoot, 'B/child.tprefab', prefab(cid(script)));
        const batch = await ready();
        const ids = batch.uuidMap;
        await expect(batch.apply()).resolves.toMatchObject({ ok: true });
        const imported = read('Scenes/Main.tscene');
        expect(imported).toBe(document(ids[script], ids[child]));
        expect(read('Art/child.tprefab')).toBe(prefab(cid(ids[script])));

        const card = tsceneToSceneJson(read('Art/child.tprefab'), { kind: 'prefab', sceneUuid: ids[child] });
        if (!card.ok) throw new Error(JSON.stringify(card.diagnostics));
        expect(card.objects).toContainEqual(expect.objectContaining({ __type__: cid(ids[script]) }));
        const decoded = tsceneToSceneJson(imported, {
            kind: 'scene', sceneUuid: ids[main], prefabLoader: key => key === ids[child] ? card.objects : undefined,
        });
        if (!decoded.ok) throw new Error(JSON.stringify(decoded.diagnostics));
        expect([...card.diagnostics, ...decoded.diagnostics].filter(d => d.code === 'TYPE_UNKNOWN')).toEqual([]);
        expect(decoded.objects.find(o => o.click)).toMatchObject({
            __type__: cid(ids[script]), click: { _componentId: cid(ids[script]) },
        });
    });

    it('edits each anchored class identifier once, without cascading mappings or changing aliases', () => {
        const original = `format: tscene\nOne: &block {&key ${script}: {component: &id ${script}}}\nTwo: *block\nThree: {*key : {component: *id}}\n`;
        const map = new Map([[script, main], [main, dest]]);
        expect(remapTsceneClassIds(original, map)).toEqual({ text: original.split(script).join(main), count: 2 });
        expect(remapTsceneClassIds(original, new Map([[script, script]]))).toEqual({ text: original, count: 0 });
        expect(remapTsceneClassIds('[', new Map())).toEqual({ text: '[', count: 0 });
        expect(remapTsceneClassIds('[', map)).toBeUndefined();
        expect(remapTsceneClassIds('[]', map)).toBeUndefined();
    });

    it('leaves external references intact even when their aliases exist in the target project', async () => {
        const batch = await ready([selections[0]]);
        expect(batch.externalRefs.map(ref => ref.ref)).toEqual(['asset://hero@a@b', dbRef, 'uuid://' + script,
            'uuid://' + hero + '@a@b', 'uuid://' + hero + '@spriteFrame', 'db://assets/B/image.png@spriteFrame']);
        await batch.apply();
        expect(read('Scenes/Main.tscene')).toBe(scene);
    });

    it.each([true, false])('distinguishes omitted dependencies from external refs (same UUID %s)', async same => {
        const target = 'Scenes/Main.tscene';
        const conflict = same ? {} : { conflictingTargetUuid: dest };
        put(sourceRoot, 'A/Main.tscene', scene + 'external: asset://outside\n');
        put(assetsRoot, 'existing.png', 'target', { uuid: same ? hero : dest, userData: { alias: 'hero' } });
        put(assetsRoot, 'b/child.tprefab', 'target', { uuid: same ? child : dest });
        put(assetsRoot, 'B/image.png', 'target', { uuid: same ? hero : dest });
        const batch = await ready([selections[0]]);
        expect(batch.externalRefs).toEqual([
            { target, ref: 'asset://hero@a@b', sourceOwner: 'B/image.png', sourceUuid: hero, ...conflict },
            { target, ref: dbRef, sourceOwner: 'B/child.tprefab', sourceUuid: child, ...conflict },
            { target, ref: 'uuid://' + script, sourceOwner: 'B/user.ts', sourceUuid: script },
            { target, ref: 'uuid://' + hero + '@a@b', sourceOwner: 'B/image.png', sourceUuid: hero },
            { target, ref: 'uuid://' + hero + '@spriteFrame', sourceOwner: 'B/image.png', sourceUuid: hero },
            { target, ref: 'db://assets/B/image.png@spriteFrame', sourceOwner: 'B/image.png', sourceUuid: hero, ...conflict },
            { target, ref: 'asset://outside' },
        ]);
    });

    it.each(['A', 'Z'])('rejects ambiguous unselected source aliases with duplicate in %s', async folder => {
        put(sourceRoot, 'one.tscene', 'format: tscene\nref: asset://hero\n');
        const selection = [{ source: 'one.tscene', target: 'one.tscene' }];
        const unique = await ready(selection);
        expect(unique.externalRefs).toEqual([{
            target: 'one.tscene', ref: 'asset://hero', sourceOwner: 'B/image.png', sourceUuid: hero, conflictingTargetUuid: dest,
        }]);
        put(sourceRoot, folder + '/duplicate.png', 'other', texture(dest, 'hero'));
        const before = bytes(root);
        expect(await plan(selection)).toMatchObject({
            ok: false, conflicts: [{ code: 'AMBIGUOUS_REFERENCE', path: 'one.tscene', message: expect.stringContaining('asset://hero') }],
        });
        expect(bytes(root)).toEqual(before);
    });

    it('merges directories and preserves existing main, nested and prefab identities and aliases', async () => {
        put(sourceRoot, 'B.meta', JSON.stringify({ uuid: 'source-folder', importer: 'directory' }));
        put(assetsRoot, 'Art.meta', JSON.stringify({ uuid: 'target-folder', importer: 'directory' }));
        put(assetsRoot, 'Art/image.png', 'old', texture('texture', 'kept', '@existing'));
        put(assetsRoot, 'Art/child.tprefab', 'old', { uuid: dest, userData: { alias: 'oldPrefab' } });
        put(assetsRoot, 'Art/keep.txt', 'unrelated');
        const batch = await ready(selections, true);
        expect(batch.uuidMap[hero + '@a@b']).toBe('texture@existing');
        expect(batch.aliasMap.hero).toBe('kept');
        await batch.apply();
        expect(read('Art/keep.txt')).toBe('unrelated');
        expect(JSON.parse(read('Art.meta')).uuid).toBe('target-folder');
        expect(JSON.parse(read('Art/image.png.meta'))).toEqual(texture('texture', 'kept', '@existing'));
        expect(JSON.parse(read('Art/child.tprefab.meta'))).toEqual({ uuid: dest, userData: { alias: 'oldPrefab' } });
        expect(read('Scenes/Main.tscene')).toContain('uuid://texture@existing');
    });

    it('rejects distinct spellings of a shared ancestor before creating directories', async () => {
        const items = [{ source: 'B/image.png', target: 'UI/icons/a.png' }, { source: 'B/user.ts', target: 'ui/scripts/b.ts' }];
        const before = bytes(root);
        expect(await plan(items)).toMatchObject({
            ok: false, conflicts: [{ code: 'TARGET_COLLISION', path: 'ui', relatedPath: 'UI' }],
        });
        expect(bytes(root)).toEqual(before);
        items[1].target = 'UI/scripts/b.ts';
        expect(await plan(items)).toMatchObject({ ok: true });
    });

    it('only reports occupancy when overwrite is disabled and destination sub-assets differ', async () => {
        put(sourceRoot, 'flat.png', 'new', { uuid: hero });
        put(assetsRoot, 'existing.png', 'old', texture(dest, 'kept'));
        expect(await plan([{ source: 'flat.png', target: 'existing.png' }])).toMatchObject({
            ok: false, conflicts: [{ code: 'TARGET_EXISTS', path: 'existing.png' }],
        });
    });

    it.each([
        ['text', 'A', 'old.prefab'],
        ['json', 'B', 'child.tprefab'],
    ])('checks expanded members against a %s project only when requested', async (mode, source, name) => {
        put(root, 'settings/cocos.config.json', JSON.stringify({ sceneFormat: mode }));
        const items = [{ source, target: 'Group' }];
        const before = bytes(root);
        await expect(plan(items)).resolves.toMatchObject({ ok: true });
        await expect(planAssetImportRemap({ sourceRoot, assetsRoot, selections: items, checkProjectFormat: true })).resolves.toMatchObject({
            ok: false, conflicts: [{ code: 'FORMAT_MISMATCH', path: 'Group/' + name, relatedPath: source + '/' + name }],
        });
        expect(bytes(root)).toEqual(before);
    });

    it.each([true, false])('rechecks project format for a mounted assets directory (logical project %s)', async logical => {
        const project = logical ? join(root, 'linked') : root;
        const mount = logical ? join(project, 'assets') : join(root, 'alias');
        if (logical) {
            put(project, 'settings/cocos.config.json', '{"sceneFormat":"text"}');
            put(root, 'settings/cocos.config.json', '{"sceneFormat":"json"}');
        }
        symlinkSync(assetsRoot, mount, 'junction');
        const result = await planAssetImportRemap({
            sourceRoot, assetsRoot: mount, selections: [selections[1]], checkProjectFormat: true,
        });
        if (!result.ok) throw new Error(JSON.stringify(result.conflicts));
        put(project, 'settings/cocos.config.json', '{"sceneFormat":"json"}');
        const before = bytes(assetsRoot);
        await expect(result.plan.apply()).resolves.toMatchObject({ ok: false, conflicts: [{ code: 'STALE_PLAN' }] });
        expect(bytes(assetsRoot)).toEqual(before);
    });

    describe.each([false, true])('scene import format checks (overwrite %s)', overwrite => {
        const incoming = { uuid: '60000000-0000-4000-8000-000000000006' };
        const previous = { uuid: '70000000-0000-4000-8000-000000000007' };

        it.each([
            ['Foo.tprefab', 'Foo.prefab', 'format: tprefab'],
            ['Foo.prefab', 'Foo.tprefab', '[]'],
            ['Main.tscene', 'Main.scene', 'format: tscene'],
            ['Main.scene', 'Main.tscene', '[]'],
            ['Main.tscene', 'Main.tprefab', 'format: tscene'],
            ['Main.tprefab', 'Main.tscene', 'format: tprefab'],
            ['Main.tscene', 'Main.json', 'format: tscene'],
            ['Main.json', 'Main.tscene', '[]'],
        ])('rejects %s to %s before writing', async (source, target, body) => {
            put(sourceRoot, source, body, incoming);
            if (overwrite) put(assetsRoot, target, 'existing', previous);
            const before = bytes(root);
            expect(await plan([{ source, target }], overwrite)).toMatchObject({
                ok: false, conflicts: [{ code: 'TARGET_COLLISION', path: target, relatedPath: source }],
            });
            expect(bytes(root)).toEqual(before);
        });

        it('allows legacy .fire to .scene imports', async () => {
            put(sourceRoot, 'Main.fire', '[]', incoming);
            if (overwrite) put(assetsRoot, 'Main.scene', 'existing', previous);
            const batch = await ready([{ source: 'Main.fire', target: 'Main.scene' }], overwrite);
            await expect(batch.apply()).resolves.toMatchObject({ ok: true });
            expect(read('Main.scene')).toBe('[]');
        });
    });

    it.each([
        ['item.custom', 'custom-a', 'custom-b'],
        ['item.plist', 'particle', 'sprite-atlas'],
    ])('rejects incompatible importers for %s before writing', async (name, incoming, previous) => {
        put(sourceRoot, name, 'incoming', { uuid: main, importer: incoming });
        put(assetsRoot, name, 'existing', { uuid: dest, importer: previous });
        const before = bytes(root);
        await expect(plan([{ source: name, target: name }], true)).resolves.toMatchObject({
            ok: false, conflicts: [{
                code: 'TARGET_COLLISION', path: name, relatedPath: name,
                message: `Incompatible asset importer (${previous} -> ${incoming})`,
            }],
        });
        expect(bytes(root)).toEqual(before);
    });

    it.each([['custom', 'custom'], ['*', 'custom'], ['custom', '*'], [undefined, 'custom'], ['custom', undefined]])(
        'allows compatible or unspecified importers (%s, %s)', async (incoming, previous) => {
            const name = 'item.custom';
            put(sourceRoot, name, 'incoming', { uuid: main, importer: incoming });
            put(assetsRoot, name, 'existing', { uuid: dest, importer: previous });
            const batch = await ready([{ source: name, target: name }], true);
            await expect(batch.apply()).resolves.toMatchObject({ ok: true });
            expect(read(name)).toBe('incoming');
            expect(JSON.parse(read(name + '.meta')).uuid).toBe(dest);
        });

    it('refuses to overwrite an asset with a file missing source metadata', async () => {
        put(sourceRoot, 'flat.png', 'new');
        put(assetsRoot, 'existing.png', 'old', texture(dest, 'kept'));
        const before = bytes(root);
        expect(await plan([{ source: 'flat.png', target: 'existing.png' }], true)).toMatchObject({
            ok: false, conflicts: [{
                code: 'INVALID_META', path: 'flat.png.meta', message: 'Overwrite of an existing asset requires source metadata',
            }],
        });
        expect(bytes(root)).toEqual(before);
    });

    it.each(['traversal', 'absolute', 'link', 'target link', 'sidecar', 'overlap', 'case', 'occupied', 'orphan',
        'sibling', 'batch', 'metadata', 'uuid', 'alias', 'fragment', 'text', 'lost child', 'category'])(
        'reports %s before writing', async kind => {
            let items = [...selections];
            const codes: Record<string, string> = {
                overlap: 'OVERLAPPING_SELECTION', case: 'OVERLAPPING_SELECTION', occupied: 'TARGET_EXISTS', orphan: 'TARGET_EXISTS',
                sibling: 'TARGET_COLLISION', batch: 'TARGET_COLLISION', metadata: 'INVALID_META', uuid: 'DUPLICATE_UUID',
                alias: 'DUPLICATE_ALIAS', fragment: 'AMBIGUOUS_REFERENCE', text: 'INVALID_TEXT',
                'lost child': 'TARGET_COLLISION', category: 'TARGET_COLLISION',
            };
            if (kind === 'traversal') items = [{ source: '../A', target: 'x' }];
            if (kind === 'absolute') items = [{ source: 'A', target: root }];
            if (kind === 'link') symlinkSync(root, join(sourceRoot, 'A/escape'));
            if (kind === 'target link') symlinkSync(root, join(assetsRoot, 'Art'));
            if (kind === 'sidecar') items = [{ source: 'A/Main.tscene.meta', target: 'x' }];
            if (kind === 'overlap') items.push({ source: 'A/Main.tscene', target: 'main' });
            if (kind === 'case') items[1] = { source: 'B', target: 'SCENES/folder' };
            if (kind === 'occupied') put(assetsRoot, 'Scenes', 'taken');
            if (kind === 'orphan') put(assetsRoot, 'Scenes.meta', '{}');
            if (kind === 'sibling') put(assetsRoot, 'Scenes/old.tprefab', 'exists');
            if (kind === 'batch') put(sourceRoot, 'A/Old.tprefab', 'format: tprefab');
            if (kind === 'metadata') put(sourceRoot, 'A/Main.tscene.meta', '[]');
            if (kind === 'uuid') put(sourceRoot, 'B/copy', '', { uuid: main });
            if (kind === 'alias') put(sourceRoot, 'B/copy', '', { uuid: 'other', userData: { alias: 'hero' } });
            if (kind === 'fragment') put(sourceRoot, 'A/Main.tscene', scene.replace('B/child.tprefab', 'B/image.png'));
            if (kind === 'text') {
                put(sourceRoot, 'invalid.tscene', 'format: [');
                items = [{ source: 'invalid.tscene', target: 'invalid.tscene' }];
            }
            if (kind === 'lost child') put(assetsRoot, 'Art/child.tprefab', 'old', texture(dest, 'old'));
            if (kind === 'category') items = [{ source: 'B/user.ts', target: 'existing.png' }];
            const before = bytes(root);
            expect(await plan(items, ['lost child', 'category'].includes(kind))).toMatchObject({
                ok: false, conflicts: expect.arrayContaining([expect.objectContaining({ code: codes[kind] ?? 'INVALID_PATH' })]),
            });
            expect(bytes(root)).toEqual(before);
        });

    it.each(['source', 'meta', 'alias', 'occupancy'])('rejects stale %s before creating any staging files', async kind => {
        put(assetsRoot, 'Art/image.png', 'old', texture('original', 'old'));
        const batch = await ready(selections, true);
        if (kind === 'source') put(sourceRoot, 'B/image.png', 'edited');
        if (kind === 'meta') put(assetsRoot, 'Art/image.png.meta', '{}');
        if (kind === 'alias') put(assetsRoot, 'new', '', { uuid: 'extra', userData: { alias: 'entry' } });
        if (kind === 'occupancy') put(assetsRoot, 'Scenes', 'taken');
        const before = bytes(root);
        expect(await batch.apply()).toMatchObject({ ok: false, conflicts: [{ code: 'STALE_PLAN' }] });
        expect(bytes(root)).toEqual(before);
    });

    it.each(['New', 'Edited scene', 'deleted', 'directory'])('rejects a changed overwrite target (%s) before staging', async change => {
        const target = 'Scenes/Main.tscene';
        put(assetsRoot, target, 'Old', { uuid: 'existing' });
        const batch = await ready(selections, true);
        if (change === 'deleted' || change === 'directory') {
            rmSync(join(assetsRoot, target));
            if (change === 'directory') mkdirSync(join(assetsRoot, target));
        } else {
            put(assetsRoot, target, change);
        }
        const before = bytes(root);
        await expect(batch.apply()).resolves.toMatchObject({ ok: false, conflicts: [{ code: 'STALE_PLAN' }] });
        expect(bytes(root)).toEqual(before);
    });

    it('ignores edits to unrelated siblings when merging into an existing directory', async () => {
        put(assetsRoot, 'Art/image.png', 'old', texture('original', 'old'));
        put(assetsRoot, 'Art/keep.txt', 'unrelated');
        const batch = await ready(selections, true);
        put(assetsRoot, 'Art/keep.txt', 'edited');
        await expect(batch.apply()).resolves.toMatchObject({ ok: true });
        expect(read('Art/keep.txt')).toBe('edited');
        expect(read('Art/image.png')).toBe('pixels');
    });

    it('retains the original backup when lstat fails after publishing the replacement', async () => {
        const fs = require('node:fs/promises');
        const path = join(assetsRoot, 'payload');
        writeFileSync(path, 'original');
        const lstat = fs.lstat;
        jest.spyOn(fs, 'lstat').mockImplementation((file, options) => {
            if (file === path && read('payload') === 'new') throw new Error('ownership unavailable');
            return lstat(file, options);
        });
        const failure = await installImport(assetsRoot, new Set(), new Map([['payload', Buffer.from('new')]]),
            new Map([['payload', 'file']])).catch((error: Error) => error);
        const backup = readdirSync(assetsRoot).find(name => name.startsWith('.import-backup-'))!;
        expect(failure).toMatchObject({ writtenFiles: ['payload'], rollback: 'incomplete', backupPaths: [join(assetsRoot, backup)] });
        expect(read('payload')).toBe('new');
        expect(read(backup)).toBe('original');
        expect(readdirSync(assetsRoot).some(name => name.startsWith('.import-stage-'))).toBe(false);
        renameSync(path, path + '.unverified');
        renameSync(join(assetsRoot, backup), path);
        expect(read('payload')).toBe('original');
        expect(read('payload.unverified')).toBe('new');
    });

    it('preserves a readable backup on abrupt child exit before installation', () => {
        const path = join(assetsRoot, 'payload');
        writeFileSync(path, 'original');
        const child = spawnSync(process.execPath, ['-e', `
            const fs = require('node:fs/promises');
            const rename = fs.rename;
            fs.rename = async (from, to) => {
                await rename(from, to);
                if (require('node:path').basename(to).startsWith('.import-backup-')) process.exit(73);
            };
            const { installImport } = require('./dist/core/assets/manager/import-transaction');
            installImport(process.argv[1], new Set(), new Map([['payload', Buffer.from('new')]]), new Map([['payload', 'file']]))
                .catch(() => process.exit(1));
        `, assetsRoot], { cwd: join(__dirname, '../../../..'), timeout: 15000 });
        expect(child.status).toBe(73);
        const files = readdirSync(assetsRoot);
        expect(files).not.toContain('payload');
        const backup = files.find(name => name.startsWith('.import-backup-'))!;
        const stage = files.find(name => name.startsWith('.import-stage-'))!;
        expect(read(backup)).toBe('original');
        expect(read(stage)).toBe('new');
        renameSync(join(assetsRoot, backup), path);
        expect(read('payload')).toBe('original');
    });

    it.each(['before', 'after'])('preserves a concurrent write immediately %s the backup rename', async phase => {
        const target = 'Scenes/Main.tscene';
        put(assetsRoot, target, 'Old', { uuid: 'existing' });
        const batch = await ready(selections, true);
        const before = readdirSync(assetsRoot);
        const scenes = join(assetsRoot, 'Scenes');
        const original = readdirSync(scenes);
        const fs = require('node:fs/promises');
        const rename = fs.rename;
        // The installer resolves mount aliases (including macOS /var) and uses native Windows separators.
        const canonicalRoot = realpathSync.native(assetsRoot);
        let backup = '';
        jest.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
            const member = relative(canonicalRoot, String(from)).split(sep).join('/');
            if (member !== target || !basename(String(to)).startsWith('.import-backup-')) {
                return rename(from, to);
            }
            backup = String(to);
            if (phase === 'before') writeFileSync(String(from), 'concurrent');
            await rename(from, to);
            if (phase === 'after') writeFileSync(String(from), 'concurrent', { flag: 'wx' });
        });
        if (phase === 'before') {
            await expect(batch.apply()).resolves.toMatchObject({ ok: false, conflicts: [{ code: 'STALE_PLAN' }] });
            expect(readdirSync(scenes)).toEqual(original);
        } else {
            const result = batch.apply();
            await expect(result).rejects.toThrow('rollback incomplete');
            await expect(result).rejects.toThrow(backup);
            expect(readFileSync(backup, 'utf8')).toBe('Old');
            expect(readdirSync(scenes).sort()).toEqual([...original, basename(backup)].sort());
        }
        expect(read(target)).toBe('concurrent');
        expect(readdirSync(assetsRoot)).toEqual(before);
    });

    describe.each([false, true])('rollback after a concurrent change (overwrite %s)', overwrite => {
        async function failAfterImage(change: (path: string) => void) {
            if (overwrite) put(assetsRoot, 'image.png', 'original', texture(dest, 'kept'));
            const batch = await ready([
                { source: 'B/image.png', target: 'image.png' },
                { source: 'A/old.prefab', target: 'fail.prefab' },
            ], overwrite);
            const fs = require('node:fs/promises');
            const link = fs.link;
            const canonicalRoot = realpathSync.native(assetsRoot);
            const path = join(canonicalRoot, 'image.png');
            jest.spyOn(fs, 'link').mockImplementation((from, to) => {
                if (basename(String(to)) === 'fail.prefab') {
                    change(path);
                    throw new Error('install failed');
                }
                return link(from, to);
            });
            const failure = await batch.apply().catch((error: Error) => error);
            if (!(failure instanceof Error)) throw new Error('Expected rollback failure');
            expect(failure.message).toContain('rollback incomplete');
            expect(failure).toMatchObject({ rollback: 'incomplete', backupPaths: overwrite ? [expect.any(String)] : [] });
            expect(failure.message).toContain(path);
            const backups = readdirSync(assetsRoot).filter(name => name.startsWith('.import-backup-'));
            expect(backups).toHaveLength(overwrite ? 1 : 0);
            if (overwrite) {
                expect(read(backups[0])).toBe('original');
                expect(failure.message).toContain(join(canonicalRoot, backups[0]));
            }
            expect(readdirSync(assetsRoot).filter(name => name.startsWith('.import-stage-'))).toEqual([]);
            return failure.message;
        }

        it.each(['rename', 'in-place'])('preserves a same-size %s edit', async kind => {
            await failAfterImage(path => {
                // Both "writer" and the installed "pixels" are six bytes.
                if (kind === 'in-place') writeFileSync(path, 'writer');
                else {
                    writeFileSync(path + '.new', 'writer');
                    renameSync(path + '.new', path);
                }
            });
            expect(read('image.png')).toBe('writer');
            expect(readdirSync(assetsRoot).filter(name => name.startsWith('.import-undo-'))).toEqual([]);
        });

        it('distinguishes identical replacements by full 64-bit file index', async () => {
            const fs = require('node:fs/promises');
            const lstat = fs.lstat;
            jest.spyOn(fs, 'lstat').mockImplementation(async (path, options) => {
                const stat = await lstat(path, options);
                // These two values are indistinguishable after conversion to Number.
                const index = (value: bigint) => typeof stat.ino === 'bigint' ? value : Number(value);
                const name = basename(String(path));
                if (name === 'image.png') stat.ino = index(2n ** 53n);
                if (name.startsWith('.import-undo-') && Number(stat.size) === 6) stat.ino = index(2n ** 53n + 1n);
                // The unchanged sidecar still rolls back on a volume lacking an inode.
                if (name === 'image.png.meta') stat.ino = index(0n);
                return stat;
            });
            await failAfterImage(path => {
                writeFileSync(path + '.new', 'pixels');
                renameSync(path + '.new', path);
            });
            expect(read('image.png')).toBe('pixels');
        });

        it.each(['EPERM', 'EBUSY'])('leaves a locked file in place on %s', async code => {
            const fs = require('node:fs/promises');
            const rename = fs.rename;
            jest.spyOn(fs, 'rename').mockImplementation((from, to) => {
                if (basename(String(from)) === 'image.png' && basename(String(to)).startsWith('.import-undo-')) {
                    throw Object.assign(new Error('locked'), { code });
                }
                return rename(from, to);
            });
            await failAfterImage(path => writeFileSync(path, 'writer'));
            expect(read('image.png')).toBe('writer');
        });

        it('keeps both versions if another writer reclaims the original path during verification', async () => {
            const fs = require('node:fs/promises');
            const rename = fs.rename;
            let retained = '';
            jest.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
                await rename(from, to);
                if (basename(String(from)) === 'image.png' && basename(String(to)).startsWith('.import-undo-')) {
                    retained = String(to);
                    writeFileSync(String(from), 'second', { flag: 'wx' });
                }
            });
            const message = await failAfterImage(path => writeFileSync(path, 'first'));
            expect(read('image.png')).toBe('second');
            expect(readFileSync(retained, 'utf8')).toBe('first');
            expect(message).toContain(retained);
        });
    });

    it.each([true, false])('restores bytes and directories on install failure (overwrite %s)', async overwrite => {
        if (overwrite) put(assetsRoot, 'Scenes/Main.tscene', 'old', { uuid: 'existing' });
        const batch = await ready(selections, overwrite);
        const before = bytes(root);
        const fs = require('node:fs/promises');
        const link = fs.link;
        const cause = new Error('install failed');
        jest.spyOn(fs, 'link').mockImplementation((from, to) => {
            if (String(to).endsWith('old.prefab')) throw cause;
            return link(from, to);
        });
        await expect(batch.apply()).rejects.toMatchObject({ cause, message: expect.stringContaining('old.prefab') });
        expect(bytes(root)).toEqual(before);
    });

    it.each([false, true])('preserves a file created after stamp validation (cross-device %s)', async crossDevice => {
        const batch = await ready([{ source: 'B/image.png', target: 'new.png' }]);
        const fs = require('node:fs/promises');
        const link = fs.link;
        jest.spyOn(fs, 'link').mockImplementation((from, to) => {
            if (String(to).endsWith('new.png.meta')) {
                writeFileSync(String(to), 'concurrent', { flag: 'wx' });
                if (crossDevice) throw Object.assign(new Error('cross-device'), { code: 'EXDEV' });
            }
            return link(from, to);
        });
        const before = readdirSync(assetsRoot);
        await expect(batch.apply()).rejects.toMatchObject({ cause: { code: 'EEXIST' } });
        expect(read('new.png.meta')).toBe('concurrent');
        expect(readdirSync(assetsRoot).sort()).toEqual([...before, 'new.png.meta'].sort());
    });

    it.each(['ENOTSUP', 'EINVAL'])('uses exclusive copies on %s during overwrite and rollback', async code => {
        const fs = require('node:fs/promises');
        const copy = jest.spyOn(fs, 'copyFile');
        jest.spyOn(fs, 'link').mockImplementation((from, to) => {
            if (basename(String(to)) === 'fail.prefab') throw new Error('second asset failed');
            throw Object.assign(new Error('unsupported'), { code });
        });
        const image = { source: 'B/image.png', target: 'existing.png' };
        const before = bytes(assetsRoot);
        const failing = await ready([image, { source: 'A/old.prefab', target: 'fail.prefab' }], true);
        await expect(failing.apply()).rejects.toThrow('fail.prefab');
        expect(bytes(assetsRoot)).toEqual(before);
        const batch = await ready([image], true);
        await expect(batch.apply()).resolves.toMatchObject({ ok: true });
        expect(read(image.target)).toBe('pixels');
        expect(readdirSync(assetsRoot).sort()).toEqual(['existing.png', 'existing.png.meta']);
        expect(copy.mock.calls.length).toBeGreaterThanOrEqual(6);
        for (const [, , flags] of copy.mock.calls) expect(flags).toBe(require('node:fs').constants.COPYFILE_EXCL);
    });

    it('publishes the planned sidecar first and holds direct and lazy refreshes until install completes', async () => {
        jest.replaceProperty(assetDBManager, 'ready', true);
        jest.replaceProperty(assetDBManager, 'assetDBInfo', { assets: { target: assetsRoot } } as any);
        const batch = await ready([{ source: 'B/image.png', target: 'new.png' }]);
        const targets = ['new.png.meta', 'new.png'];
        expect(batch.files.map(file => file.target)).toEqual(targets);
        const refresh = require('@cocos/asset-db').refresh as jest.Mock;
        const observations: string[] = [];
        refresh.mockImplementation(async () => {
            observations.push(read('new.png'), JSON.parse(read('new.png.meta')).uuid);
            return 1;
        });
        const fs = require('node:fs/promises');
        const link = fs.link;
        const installed: string[] = [];
        let pending!: Promise<unknown>;
        jest.spyOn(fs, 'link').mockImplementation(async (from, to) => {
            const name = basename(String(to));
            installed.push(name);
            if (name === 'new.png') {
                expect(JSON.parse(read('new.png.meta')).uuid).toBe(batch.uuidMap[hero]);
                pending = Promise.all([
                    assetManager.refreshAsset(join(assetsRoot, 'new.png')),
                    assetDBManager.autoRefreshAssetLazy(assetsRoot),
                ]);
                await new Promise(resolve => setTimeout(resolve, 130));
                expect(refresh).not.toHaveBeenCalled();
            }
            await link(from, to);
        });
        await expect(batch.apply()).resolves.toMatchObject({ ok: true, writtenFiles: targets });
        await pending;
        expect(installed).toEqual(targets);
        expect(observations.length).toBeGreaterThanOrEqual(4);
        expect(observations).toEqual(Array(observations.length / 2).fill(['pixels', batch.uuidMap[hero]]).flat());
        expect(JSON.parse(read('new.png.meta')).uuid).toBe(batch.uuidMap[hero]);
    });

    it('refreshes committed files and attempts remaining cleanup when a backup cannot be deleted', async () => {
        const batch = await ready([{ source: 'B/image.png', target: 'existing.png' }], true);
        jest.replaceProperty(assetDBManager, 'ready', true);
        jest.replaceProperty(assetDBManager, 'assetDBInfo', { assets: { target: assetsRoot } } as any);
        const refresh = jest.spyOn(assetManager, 'refreshAsset').mockResolvedValue(1);
        const cleanup = jest.spyOn(require('node:fs/promises'), 'rm').mockRejectedValueOnce(new Error('busy'));
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        await expect(batch.apply({ refresh: true })).resolves.toMatchObject({ ok: true, refreshed: true });
        expect(read('existing.png')).toBe('pixels');
        expect(JSON.parse(read('existing.png.meta')).uuid).toBe(dest);
        expect(refresh).toHaveBeenCalledWith(join(assetsRoot, 'existing.png'));
        expect(cleanup).toHaveBeenCalledTimes(2);
        expect(readdirSync(assetsRoot).filter(name => name.startsWith('.import-backup-'))).toHaveLength(1);
    });

    it.each([true, false])('reserves live aliases and refreshes using the mounted spelling (symlinked input %s)', async aliasInput => {
        const alias = join(root, 'alias');
        symlinkSync(assetsRoot, alias, 'junction');
        const mounted = aliasInput ? assetsRoot : alias;
        if (aliasInput) assetsRoot = alias;
        const live = { meta: { userData: { alias: 'entry' } } };
        jest.replaceProperty(assetDBManager, 'ready', true);
        jest.replaceProperty(assetDBManager, 'assetDBInfo', { assets: { target: mounted } } as any);
        jest.replaceProperty(assetDBManager, 'assetDBMap', {
            assets: { options: { target: mounted }, path2asset: new Map([['live', live]]) },
        } as any);
        const refresh = jest.spyOn(assetManager, 'refreshAsset').mockResolvedValue(1);
        const batch = await ready();
        expect(batch.aliasMap.entry).not.toBe('entry');
        await expect(batch.apply({ refresh: true })).resolves.toMatchObject({ ok: true, refreshed: true });
        expect(refresh.mock.calls).toEqual(selections.map(item => [join(mounted, item.target)]));
    });

    it('reports committed files and continues refreshing other roots after a refresh failure', async () => {
        const batch = await ready();
        jest.replaceProperty(assetDBManager, 'ready', true);
        jest.replaceProperty(assetDBManager, 'assetDBInfo', { assets: { target: assetsRoot } } as any);
        const refresh = jest.spyOn(assetManager, 'refreshAsset')
            .mockRejectedValueOnce(new Error('dirty document')).mockResolvedValueOnce(0);
        await expect(batch.apply({ refresh: true })).resolves.toEqual({
            ok: true, writtenFiles: batch.files.map(f => f.target), refreshed: false,
            refreshFailures: [{ target: 'Scenes', path: join(assetsRoot, 'Scenes'), message: 'dirty document' }],
        });
        expect(refresh.mock.calls).toEqual(selections.map(item => [join(assetsRoot, item.target)]));
        expect(read('Scenes/Main.tscene')).toContain('format: tscene');
        expect(read('Art/image.png')).toBe('pixels');
        await expect(batch.apply()).resolves.toMatchObject({ ok: false, conflicts: [{ code: 'STALE_PLAN' }] });
    });

    it.each([true, false])('refreshes only selected roots for the mounted project (matching %s)', async matching => {
        const batch = await ready();
        const old = assetDBManager.assetDBInfo.assets;
        const readyBefore = assetDBManager.ready;
        const refresh = jest.spyOn(assetManager, 'refreshAsset').mockResolvedValue(0);
        try {
            assetDBManager.ready = true;
            assetDBManager.assetDBInfo.assets = { target: matching ? assetsRoot : root } as any;
            const result = await batch.apply({ refresh: true });
            expect(result).toMatchObject({ ok: true, refreshed: matching });
            expect(result).not.toHaveProperty('refreshFailures');
            expect(refresh.mock.calls).toEqual(matching ? selections.map(item => [join(assetsRoot, item.target)]) : []);
        } finally {
            assetDBManager.ready = readyBefore;
            if (old) assetDBManager.assetDBInfo.assets = old;
            else delete assetDBManager.assetDBInfo.assets;
        }
    });
});

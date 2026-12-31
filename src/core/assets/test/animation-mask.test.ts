import { Asset } from '@cocos/asset-db';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SchemaAnimationMaskDump } from '../../../api/assets/schema';
import { importAnimationMaskSkeleton } from '../animation-mask';
import assetManager from '../manager/asset';
import {
    applyJointChanges,
    extractPrefabJointPaths,
    jointMasksToDump,
    normalizeJointMasks,
    parseAnimationMaskSource,
} from '../animation-mask-utils';

jest.mock('../manager/asset', () => ({
    __esModule: true,
    default: { queryAsset: jest.fn(), queryAssetProperty: jest.fn(), saveAsset: jest.fn() },
}));

test.each(['tprefab', 'prefab'])('imports the skeleton of a .%s into an animation mask', async extension => {
    const dir = mkdtempSync(join(tmpdir(), 'cocos-mask-'));
    try {
        const mask = join(dir, 'mask.animask');
        const source = join(dir, `model.${extension}`);
        const library = join(dir, 'compiled');
        const prefab = JSON.stringify([
            { __type__: 'cc.Prefab' },
            { __type__: 'cc.Node', _name: 'Root', _children: [{ __id__: 2 }] },
            { __type__: 'cc.Node', _name: 'Hips', _children: [] },
        ]);
        writeFileSync(mask, JSON.stringify({ __type__: 'cc.animation.AnimationMask', _jointMasks: [] }));
        writeFileSync(source, extension === 'tprefab' ? 'format: tprefab\n.: {name: Root}\nHips: {}\n' : prefab);
        if (extension === 'tprefab') writeFileSync(`${library}.json`, prefab);
        jest.mocked(assetManager.queryAsset)
            .mockReturnValueOnce(Object.create(Asset.prototype, { uuid: { value: 'mask' }, source: { value: mask } }))
            .mockReturnValueOnce(Object.create(Asset.prototype, {
                source: { value: source }, library: { value: library }, meta: { value: { importer: 'prefab' } },
            }));
        jest.mocked(assetManager.queryAssetProperty).mockReturnValueOnce('cc.AnimationMask').mockReturnValueOnce('cc.Prefab');
        const result = await importAnimationMaskSkeleton('mask', 'model');
        expect(result.joints).toEqual([{ path: 'Hips', enabled: true }]);
        expect(assetManager.saveAsset).toHaveBeenLastCalledWith('mask', expect.stringContaining('"Hips"'));
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

describe('animation mask helpers', () => {
    test('extractPrefabJointPaths skips the prefab root and keeps Creator path semantics', () => {
        const prefab = [
            { __type__: 'cc.Prefab' },
            { __type__: 'cc.Node', _name: 'Root', _children: [{ __id__: 2 }, { __id__: 5 }] },
            { __type__: 'cc.Node', _name: 'Hips', _children: [{ __id__: 3 }, { __id__: 4 }] },
            { __type__: 'cc.Node', _name: 'Spine', _children: [] },
            { __type__: 'cc.Node', _name: 'Leg', _children: [] },
            { __type__: 'cc.Node', _name: 'Arm', _children: [] },
        ];

        expect(extractPrefabJointPaths(prefab)).toEqual([
            'Hips',
            'Hips/Spine',
            'Hips/Leg',
            'Arm',
        ]);
    });

    test('extractPrefabJointPaths rejects duplicate paths', () => {
        const prefab = [
            { __type__: 'cc.Prefab' },
            { __type__: 'cc.Node', _name: 'Root', _children: [{ __id__: 2 }, { __id__: 3 }] },
            { __type__: 'cc.Node', _name: 'Bone', _children: [] },
            { __type__: 'cc.Node', _name: 'Bone', _children: [] },
        ];

        expect(() => extractPrefabJointPaths(prefab)).toThrow('Duplicate skeleton joint path: Bone');
    });

    test('jointMasksToDump builds a tree from explicit parent paths only', () => {
        const dump = jointMasksToDump('mask-uuid', normalizeJointMasks([
            { path: 'Root/Child', enabled: false },
            { path: 'Root', enabled: true },
            { path: 'Orphan/Leaf', enabled: true },
        ]));

        expect(dump).toEqual({
            version: 1,
            assetUuid: 'mask-uuid',
            joints: [
                { path: 'Orphan/Leaf', enabled: true },
                {
                    path: 'Root',
                    enabled: true,
                    children: [
                        { path: 'Root/Child', enabled: false },
                    ],
                },
            ],
        });
    });

    test('applyJointChanges defaults to non-recursive and supports explicit recursive updates', () => {
        const masks = normalizeJointMasks([
            { path: 'Root', enabled: true },
            { path: 'Root/Child', enabled: true },
            { path: 'Other', enabled: true },
        ]);

        expect(applyJointChanges(masks, [{ path: 'Root', enabled: false }])).toEqual([
            { __type__: 'cc.JointMask', path: 'Root', enabled: false },
            { __type__: 'cc.JointMask', path: 'Root/Child', enabled: true },
            { __type__: 'cc.JointMask', path: 'Other', enabled: true },
        ]);

        expect(applyJointChanges(masks, [{ path: 'Root', enabled: false, recursive: true }])).toEqual([
            { __type__: 'cc.JointMask', path: 'Root', enabled: false },
            { __type__: 'cc.JointMask', path: 'Root/Child', enabled: false },
            { __type__: 'cc.JointMask', path: 'Other', enabled: true },
        ]);
    });
});

describe('AnimationMask serialization', () => {
    const joint = { __type__: 'cc.JointMask', path: 'Root', enabled: false, custom: 42 };
    const root = { __type__: 'cc.animation.AnimationMask', _name: 'test' };

    test('edits references in place, preserving table indices and appending imported joints', () => {
        const source = [{ ...root, _jointMasks: [{ __id__: 2 }] }, { other: true }, { ...joint }];
        const mask = parseAnimationMaskSource(source);
        const changed = applyJointChanges(mask.joints, [{ path: 'Root', enabled: true }]);
        const added = { ...joint, path: 'Root/Child' };
        const saved = mask.serialize([...changed, added]);
        expect(saved).toEqual([
            { ...root, _jointMasks: [{ __id__: 2 }, { __id__: 3 }] },
            { other: true },
            { ...joint, enabled: true },
            added,
        ]);
        const reopened = parseAnimationMaskSource(saved);
        expect(reopened.joints).toHaveLength(2);
        expect(parseAnimationMaskSource(reopened.serialize([])).joints).toEqual([]);
    });

    test.each([true, false])('reports an explicit root state of %s without an editable root', (enabled) => {
        const mask = parseAnimationMaskSource([{ ...root, _jointMasks: [{ __id__: 1 }] }, { ...joint, path: '', enabled }]);
        const dump = jointMasksToDump('mask', mask.joints);
        expect(dump).toStrictEqual({ version: 1, assetUuid: 'mask', joints: [], rootEnabled: enabled });
        expect(SchemaAnimationMaskDump.parse(dump)).toStrictEqual(dump);
        expect(jointMasksToDump('mask', [joint])).not.toHaveProperty('rootEnabled');
    });

    test('edits only the enabled flag and preserves source paths, omitted fields and unknown metadata', () => {
        const child = { __type__: 'cc.JointMask', path: ' Root//Leg ', extra: 7 };
        const untouched = { path: 'Other', metadata: { x: 1 } };
        const source = [{ ...root, _jointMasks: [{ ...untouched }, { __id__: 1 }] }, { ...child }];
        const mask = parseAnimationMaskSource(source);
        expect(mask.serialize(mask.joints)).toStrictEqual([{ ...root, _jointMasks: [untouched, { __id__: 1 }] }, child]);
        expect(mask.serialize(applyJointChanges(mask.joints, [{ path: 'Root/Leg', enabled: false }]))).toStrictEqual([
            { ...root, _jointMasks: [untouched, { __id__: 1 }] }, { ...child, enabled: false },
        ]);
        expect(parseAnimationMaskSource({ ...root }).serialize([])).toStrictEqual(root);
    });

    test.each([{ ...joint, enabled: 0 }, { ...joint, __type__: 'cc.Node' }, { __id__: 1, path: 'Other' }])(
        'rejects ambiguous joint data before modifying any source fields: %j', (entry) => {
            const source = [{ ...root, _jointMasks: [entry] }, joint];
            const original = JSON.stringify(source);
            expect(() => parseAnimationMaskSource(source)).toThrow();
            expect(JSON.stringify(source)).toBe(original);
        },
    );

    test('keeps an empty root path through inline saves and hides it from the editable tree', () => {
        const rootJoint = { ...joint, path: '' };
        const mask = parseAnimationMaskSource({ ...root, _jointMasks: [{ ...rootJoint }] });
        expect(jointMasksToDump('mask', mask.joints).joints).toEqual([]);
        expect(mask.serialize(mask.joints)).toEqual({ ...root, _jointMasks: [rootJoint] });
        expect(mask.serialize([])).toEqual({ ...root, _jointMasks: [] });
    });

    test('preserves root references on edits and does not grow tables across clear/import cycles', () => {
        const rootJoint = { ...joint, path: '' };
        const source = [{ ...root, _jointMasks: [{ ...joint }, { __id__: 1 }] }, { ...rootJoint }];
        const mask = parseAnimationMaskSource(source);
        expect(mask.serialize(applyJointChanges(mask.joints, [{ path: 'Root', enabled: true }]))).toEqual([
            { ...root, _jointMasks: [{ ...joint, enabled: true }, { __id__: 1 }] }, rootJoint,
        ]);
        for (let i = 0; i < 3; ++i) {
            expect(parseAnimationMaskSource(source).serialize([])).toEqual([{ ...root, _jointMasks: [] }]);
            expect(parseAnimationMaskSource(source).serialize([{ ...joint }])).toEqual([
                { ...root, _jointMasks: [{ __id__: 1 }] }, joint,
            ]);
        }
    });

    test('clearing leaves shared joints and unrelated table indices intact', () => {
        const other = { nested: [{ __id__: 2 }] };
        const source = [{ ...root, _jointMasks: [{ __id__: 2 }, { __id__: 3 }] }, other, { ...joint }, { ...joint, path: 'Leg' }];
        expect(parseAnimationMaskSource(source).serialize([])).toEqual([{ ...root, _jointMasks: [] }, other, joint]);
    });

    test('retains inline object shape', () => {
        const source = { ...root, _jointMasks: [{ ...joint }] };
        const mask = parseAnimationMaskSource(source);
        expect(mask.serialize(mask.joints)).toEqual({ ...root, _jointMasks: [joint] });
    });

    test.each([0, -1, 1.5, 2, '1'])('rejects invalid reference %s', (id) => {
        expect(() => parseAnimationMaskSource([{ ...root, _jointMasks: [{ __id__: id }] }, joint])).toThrow('reference');
    });
});

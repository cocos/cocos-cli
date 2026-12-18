import {
    applyJointChanges,
    extractPrefabJointPaths,
    jointMasksToDump,
    normalizeJointMasks,
    parseAnimationMaskSource,
} from '../animation-mask-utils';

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

    test('retains inline object shape', () => {
        const source = { ...root, _jointMasks: [{ ...joint }] };
        const mask = parseAnimationMaskSource(source);
        expect(mask.serialize(mask.joints)).toEqual({ ...root, _jointMasks: [joint] });
    });

    test.each([0, -1, 1.5, 2, '1'])('rejects invalid reference %s', (id) => {
        expect(() => parseAnimationMaskSource([{ ...root, _jointMasks: [{ __id__: id }] }, joint])).toThrow('reference');
    });
});

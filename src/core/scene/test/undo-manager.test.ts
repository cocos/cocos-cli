import { SceneUndoManager } from '../scene-process/service/undo/scene-undo-manager';
import type { IUndoCommand, IUndoCommandMeta, IUndoRedoResult } from '../common';
import { snapshotMapsEqual } from '../scene-process/service/undo/commands/command-utils-shared';

class FakeCommand implements IUndoCommand {
    meta = {
        id: 'cmd-1',
        label: 'Fake',
        type: 'test:fake',
        scope: {},
        timestamp: 1,
    };

    async undo(): Promise<IUndoRedoResult> {
        return { success: true, commandId: this.meta.id, label: this.meta.label };
    }

    async redo(): Promise<IUndoRedoResult> {
        return { success: true, commandId: this.meta.id, label: this.meta.label };
    }
}

describe('SceneUndoManager', () => {
    it('counts history mutations even when the current checkpoint returns to the same command', async () => {
        const manager = new SceneUndoManager({
            snapshotAdapter: { capture: () => new Map(), equals: () => true, apply: () => ({ success: true }) },
        });
        const recording = manager.beginRecording('a');
        expect(manager.hasOnlyActiveRecording(recording)).toBe(true);
        const nested = manager.beginRecording('b');
        expect(manager.hasOnlyActiveRecording(recording)).toBe(false);
        manager.cancelRecording(nested);
        const group = manager.beginGroup();
        expect(manager.hasOnlyActiveRecording(recording)).toBe(false);
        expect(manager.getHistoryRevision()).toBe(0);
        manager.endGroup(group);
        manager.cancelRecording(recording);
        expect(manager.getHistoryRevision()).toBe(1);
        const start = manager.createCheckpoint();
        manager.push(new FakeCommand());
        await manager.undo();
        expect(manager.createCheckpoint()).toEqual(start);
        await manager.redo();
        expect(manager.getHistoryRevision()).toBe(4);
        await manager.discardScopedChangesAfterCheckpoint(start, {});
        expect(manager.getHistoryRevision()).toBe(5);
        const batch = manager.beginGroup();
        manager.push(new FakeCommand());
        manager.pushWithPrevious(new FakeCommand(), { type: 'test', scope: {}, previousScope: {} });
        manager.endGroup(batch);
        expect(manager.getHistoryRevision()).toBe(8);
        manager.reset();
        expect(manager.getHistoryRevision()).toBe(9);
    });

    it('never confuses a trimmed save point with the undo floor', async () => {
        const manager = new SceneUndoManager();
        const empty = manager.createCheckpoint();
        manager.push(new ControlledCommand('0'));
        manager.markSaved();
        const saved = manager.createCheckpoint();
        for (let i = 1; i <= 101; ++i) manager.push(new ControlledCommand(String(i)));
        for (let i = 0; i < 100; ++i) await manager.undo();
        expect(manager.canUndo()).toBe(false);
        expect(manager.isDirty()).toBe(true);
        for (const stale of [empty, saved]) {
            manager.markSaved(stale);
            expect(manager.isDirty()).toBe(true);
        }
        manager.markSaved();
        expect(manager.isDirty()).toBe(false);
    });

    it('marks only the serialized checkpoint and rejects a replaced branch or generation', async () => {
        const manager = new SceneUndoManager();
        manager.push(new ControlledCommand('a'));
        const saved = manager.createCheckpoint();
        manager.push(new ControlledCommand('b'));
        manager.markSaved(saved);
        expect(manager.isDirty()).toBe(true);
        await manager.undo();
        expect(manager.isDirty()).toBe(false);
        await manager.undo();
        manager.push(new ControlledCommand('c'));
        manager.markSaved(saved);
        await manager.undo();
        expect(manager.isDirty()).toBe(true);
        manager.reset();
        manager.markSaved(saved);
        expect(manager.isDirty()).toBe(true);
    });

    it('compares snapshot maps by key instead of insertion order', () => {
        const before = new Map<string, any>([
            ['node-1', { x: 1 }],
            ['node-2', { x: 2 }],
        ]);
        const after = new Map<string, any>([
            ['node-2', { x: 2 }],
            ['node-1', { x: 1 }],
        ]);

        expect(snapshotMapsEqual(before, after)).toBe(true);
    });

    it('pushes a command and exposes canUndo/canRedo', () => {
        const manager = new SceneUndoManager();

        manager.push(new FakeCommand());

        expect(manager.canUndo()).toBe(true);
        expect(manager.canRedo()).toBe(false);
    });

    it('undoes and redoes commands by moving the cursor only on success', async () => {
        const manager = new SceneUndoManager();
        const command = new ControlledCommand('cmd-1');

        manager.push(command);

        await expect(manager.undo()).resolves.toMatchObject({ success: true, commandId: 'cmd-1' });
        expect(command.calls).toEqual(['undo:cmd-1']);
        expect(manager.canUndo()).toBe(false);
        expect(manager.canRedo()).toBe(true);

        await expect(manager.redo()).resolves.toMatchObject({ success: true, commandId: 'cmd-1' });
        expect(command.calls).toEqual(['undo:cmd-1', 'redo:cmd-1']);
        expect(manager.canUndo()).toBe(true);
        expect(manager.canRedo()).toBe(false);
    });

    it('keeps the cursor unchanged when undo fails', async () => {
        const manager = new SceneUndoManager();

        manager.push(new ControlledCommand('cmd-1', false));

        await expect(manager.undo()).resolves.toMatchObject({ success: false, reason: 'fail' });
        expect(manager.canUndo()).toBe(true);
        expect(manager.canRedo()).toBe(false);
    });

    it('clears the redo branch when a new command is pushed after undo', async () => {
        const manager = new SceneUndoManager();

        manager.push(new ControlledCommand('cmd-1'));
        manager.push(new ControlledCommand('cmd-2'));

        await manager.undo();
        expect(manager.canRedo()).toBe(true);

        manager.push(new ControlledCommand('cmd-3'));
        expect(manager.canRedo()).toBe(false);
    });

    it('tracks dirty state against the saved cursor', async () => {
        const manager = new SceneUndoManager();

        expect(manager.isDirty()).toBe(false);

        manager.push(new ControlledCommand('cmd-1'));
        expect(manager.isDirty()).toBe(true);

        manager.markSaved();
        expect(manager.isDirty()).toBe(false);

        await manager.undo();
        expect(manager.isDirty()).toBe(true);

        await manager.redo();
        expect(manager.isDirty()).toBe(false);
    });

    it('checks scoped differences on both sides of an undo checkpoint', async () => {
        const manager = new SceneUndoManager();
        const sceneCommand = new ControlledCommand('scene-command', true, { editorType: 'scene', mode: 'general' }, 'node:create');
        const animationCommand = new ControlledCommand('animation-command', true, { editorType: 'animation', mode: 'animation', assetUuid: 'clip-1' }, 'animation:clip-snapshot');

        manager.push(sceneCommand);
        const baseline = manager.createCheckpoint();
        expect(manager.hasScopedDifference(baseline, { editorType: 'animation', mode: 'animation', assetUuid: 'clip-1' })).toBe(false);

        manager.push(animationCommand);
        expect(manager.hasScopedDifference(baseline, { editorType: 'animation', mode: 'animation', assetUuid: 'clip-1' })).toBe(true);
        const savedAnimation = { ...manager.createCheckpoint(), includeCheckpointCommand: true };
        expect(manager.hasScopedDifference(savedAnimation, { editorType: 'animation', mode: 'animation', assetUuid: 'clip-1' })).toBe(false);

        await manager.undo({ scope: { editorType: 'animation', mode: 'animation' } });
        expect(manager.hasScopedDifference(savedAnimation, { editorType: 'animation', mode: 'animation', assetUuid: 'clip-1' })).toBe(true);
        expect(manager.hasScopedDifference(baseline, { editorType: 'animation', mode: 'animation', assetUuid: 'clip-1' })).toBe(false);
        expect(manager.hasScopedDifferenceAfterCheckpoint(savedAnimation, { editorType: 'animation', mode: 'animation', assetUuid: 'clip-1' })).toBe(false);
        expect(manager.hasScopedDifferenceAfterCheckpoint(baseline, { editorType: 'animation', mode: 'animation', assetUuid: 'clip-1' })).toBe(false);
    });

    it('does not expose an already-undone saved command as discard work', async () => {
        const manager = new SceneUndoManager();
        const animationCommand = new ControlledCommand('saved-animation', true, { editorType: 'animation', mode: 'animation', assetUuid: 'clip-1' }, 'animation:clip-snapshot');

        manager.push(animationCommand);
        const savedCheckpoint = { ...manager.createCheckpoint(), includeCheckpointCommand: true };
        await manager.undo({ scope: { editorType: 'animation', mode: 'animation' } });

        expect(manager.hasScopedDifference(savedCheckpoint, { editorType: 'animation', mode: 'animation', assetUuid: 'clip-1' })).toBe(true);
        expect(manager.hasScopedDifferenceAfterCheckpoint(savedCheckpoint, { editorType: 'animation', mode: 'animation', assetUuid: 'clip-1' })).toBe(false);
    });

    it('discards scoped changes while preserving interleaved commands', async () => {
        const manager = new SceneUndoManager();
        const baselineCommand = new ControlledCommand('baseline', true, { editorType: 'scene', mode: 'general' }, 'node:set-property');
        const firstAnimationCommand = new ControlledCommand('animation-1', true, { editorType: 'animation', mode: 'animation', assetUuid: 'clip-1' }, 'animation:clip-snapshot');
        const interleavedSceneCommand = new ControlledCommand('scene-1', true, { editorType: 'scene', mode: 'general' }, 'node:set-property');
        const secondAnimationCommand = new ControlledCommand('animation-2', true, { editorType: 'animation', mode: 'animation', assetUuid: 'clip-1' }, 'animation:clip-snapshot');

        manager.push(baselineCommand);
        const baseline = manager.createCheckpoint();
        manager.push(firstAnimationCommand);
        manager.push(interleavedSceneCommand);
        manager.push(secondAnimationCommand);

        await expect(manager.discardScopedChangesAfterCheckpoint(
            baseline,
            { editorType: 'animation', mode: 'animation', assetUuid: 'clip-1' },
        )).resolves.toMatchObject({ success: true });

        expect(firstAnimationCommand.calls).toEqual(['undo:animation-1']);
        expect(secondAnimationCommand.calls).toEqual(['undo:animation-2']);
        expect(interleavedSceneCommand.calls).toEqual(['undo:scene-1', 'redo:scene-1']);
        expect(manager.getHistoryForTesting().map(command => command.meta.id)).toEqual(['baseline', 'scene-1']);
        expect(manager.canUndo()).toBe(true);

        await manager.undo();
        expect(interleavedSceneCommand.calls).toEqual(['undo:scene-1', 'redo:scene-1', 'undo:scene-1']);
    });

    it('does not treat animation changes before the session baseline as current session dirty', async () => {
        const manager = new SceneUndoManager();
        const previousAnimationCommand = new ControlledCommand('previous-animation', true, { editorType: 'animation', mode: 'animation', assetUuid: 'clip-1' }, 'animation:clip-snapshot');
        const sessionAnimationCommand = new ControlledCommand('session-animation', true, { editorType: 'animation', mode: 'animation', assetUuid: 'clip-1' }, 'animation:clip-snapshot');

        manager.push(previousAnimationCommand);
        const baseline = manager.createCheckpoint();
        manager.push(sessionAnimationCommand);
        await manager.undo();
        await manager.undo();

        expect(manager.hasScopedDifference(baseline, { editorType: 'animation', mode: 'animation', assetUuid: 'clip-1' })).toBe(true);
        expect(manager.hasScopedDifferenceAfterCheckpoint(baseline, { editorType: 'animation', mode: 'animation', assetUuid: 'clip-1' })).toBe(false);
    });

    it('groups child commands into one composite command', async () => {
        const manager = new SceneUndoManager();
        const first = new ControlledCommand('cmd-1');
        const second = new ControlledCommand('cmd-2');

        const groupId = manager.beginGroup({ label: 'Grouped' });
        expect(manager.isGroupActive()).toBe(true);

        manager.push(first);
        manager.push(second);

        expect(manager.canUndo()).toBe(false);

        expect(manager.endGroup(groupId)).toMatchObject({ success: true });
        expect(manager.isGroupActive()).toBe(false);
        expect(manager.canUndo()).toBe(true);

        await manager.undo();
        expect(first.calls).toEqual(['undo:cmd-1']);
        expect(second.calls).toEqual(['undo:cmd-2']);

        await manager.redo();
        expect(first.calls).toEqual(['undo:cmd-1', 'redo:cmd-1']);
        expect(second.calls).toEqual(['undo:cmd-2', 'redo:cmd-2']);
    });

    it('rejects nested groups and can cancel an active group', () => {
        const manager = new SceneUndoManager();

        const groupId = manager.beginGroup({ label: 'Grouped' });

        expect(() => manager.beginGroup()).toThrow(/group/i);
        expect(manager.cancelGroup(groupId)).toMatchObject({ success: true });
        expect(manager.isGroupActive()).toBe(false);
        expect(manager.canUndo()).toBe(false);
    });

    it('trims old commands when maxStackSize is reached', () => {
        const manager = new SceneUndoManager({ maxStackSize: 2 });

        manager.push(new ControlledCommand('cmd-1'));
        manager.push(new ControlledCommand('cmd-2'));
        manager.push(new ControlledCommand('cmd-3'));

        expect(manager.canUndo()).toBe(true);
        expect(manager.getHistoryForTesting().map(item => item.meta.id)).toEqual(['cmd-2', 'cmd-3']);
    });

    it('serializes concurrent undo calls', async () => {
        const manager = new SceneUndoManager();
        const first = new DelayedCommand('cmd-1');
        const second = new DelayedCommand('cmd-2');

        manager.push(first);
        manager.push(second);

        const undoSecond = manager.undo();
        await second.waitForUndoStart();
        const undoFirst = manager.undo();

        second.resolveUndo();
        await undoSecond;
        await first.waitForUndoStart();
        first.resolveUndo();
        await undoFirst;

        expect(second.calls).toEqual(['undo:cmd-2']);
        expect(first.calls).toEqual(['undo:cmd-1']);
        expect(manager.canUndo()).toBe(false);
        expect(manager.canRedo()).toBe(true);
    });

    it('records a changed snapshot for only the requested uuids', async () => {
        const snapshots = new Map<string, any>([
            ['node-1', { x: 0 }],
            ['node-2', { x: 10 }],
        ]);
        const applied: any[] = [];
        const manager = new SceneUndoManager({
            snapshotAdapter: {
                capture: async (uuids: string[]) => new Map(uuids.map(uuid => [uuid, { ...snapshots.get(uuid) }])),
                apply: async (data: Map<string, any>) => {
                    applied.push([...data.entries()]);
                    return { success: true };
                },
                equals: (before: Map<string, any>, after: Map<string, any>) => JSON.stringify([...before]) === JSON.stringify([...after]),
            },
        });

        const recordingId = manager.beginRecording(['node-1'], {
            label: 'Move Node',
            scope: { editorType: 'scene', nodePath: 'Canvas/Hero', propPath: 'position' },
        });
        snapshots.set('node-1', { x: 1 });
        snapshots.set('node-2', { x: 20 });

        expect(await manager.endRecording(recordingId)).toBe(true);
        expect(manager.canUndo()).toBe(true);
        expect(manager.getHistoryForTesting()[0].meta.scope).toEqual({
            editorType: 'scene',
            nodePath: 'Canvas/Hero',
            propPath: 'position',
        });

        await manager.undo();
        expect(applied).toEqual([[['node-1', { x: 0 }]]]);

        await manager.redo();
        expect(applied).toEqual([
            [['node-1', { x: 0 }]],
            [['node-1', { x: 1 }]],
        ]);
    });

    it('matches only the primary scope while restoring every property in the snapshot', async () => {
        const snapshots = new Map<string, any>([[
            'box-node',
            { size: { width: 10, height: 20 }, offset: { x: 0, y: 0 } },
        ]]);
        const manager = new SceneUndoManager({
            snapshotAdapter: {
                capture: async (uuids: string[]) => new Map(uuids.map(uuid => [uuid, JSON.parse(JSON.stringify(snapshots.get(uuid)))])),
                apply: async (data: Map<string, any>) => {
                    for (const [uuid, snapshot] of data) {
                        snapshots.set(uuid, JSON.parse(JSON.stringify(snapshot)));
                    }
                    return { success: true };
                },
                equals: (before: Map<string, any>, after: Map<string, any>) => JSON.stringify([...before]) === JSON.stringify([...after]),
            },
        });
        const checkpoint = manager.createCheckpoint();
        const sizePath = '__comps__.0.size';
        const offsetPath = '__comps__.0.offset';
        const recordingId = manager.beginRecording(['box-node'], {
            label: 'Resize BoxCollider2D',
            scope: {
                editorType: 'scene',
                nodePath: 'Canvas/Box',
                propPath: sizePath,
            },
        });
        snapshots.set('box-node', {
            size: { width: 14, height: 20 },
            offset: { x: 2, y: 0 },
        });

        expect(await manager.endRecording(recordingId)).toBe(true);
        expect(manager.getHistoryForTesting()).toHaveLength(1);
        expect(manager.hasScopedDifference(checkpoint, { propPath: sizePath })).toBe(true);
        expect(manager.hasScopedDifference(checkpoint, { propPath: offsetPath })).toBe(false);
        expect(manager.canUndo({ scope: { propPath: sizePath } })).toBe(true);
        expect(manager.canUndo({ scope: { propPath: offsetPath } })).toBe(false);

        await expect(manager.undo({ scope: { propPath: offsetPath } })).resolves.toMatchObject({ success: false });
        await expect(manager.undo({ scope: { propPath: sizePath } })).resolves.toMatchObject({ success: true });
        expect(snapshots.get('box-node')).toEqual({
            size: { width: 10, height: 20 },
            offset: { x: 0, y: 0 },
        });
        expect(manager.canRedo({ scope: { propPath: offsetPath } })).toBe(false);
        await expect(manager.redo({ scope: { propPath: sizePath } })).resolves.toMatchObject({ success: true });
        expect(snapshots.get('box-node')).toEqual({
            size: { width: 14, height: 20 },
            offset: { x: 2, y: 0 },
        });

        await expect(manager.discardScopedChangesAfterCheckpoint(checkpoint, { propPath: sizePath }))
            .resolves.toMatchObject({ success: true });
        expect(snapshots.get('box-node')).toEqual({
            size: { width: 10, height: 20 },
            offset: { x: 0, y: 0 },
        });
        expect(manager.getHistoryForTesting()).toHaveLength(0);
    });

    it('does not push unchanged or cancelled recordings', async () => {
        const snapshots = new Map<string, any>([['node-1', { x: 0 }]]);
        const manager = new SceneUndoManager({
            snapshotAdapter: {
                capture: async (uuids: string[]) => new Map(uuids.map(uuid => [uuid, { ...snapshots.get(uuid) }])),
                apply: async () => ({ success: true }),
                equals: (before: Map<string, any>, after: Map<string, any>) => JSON.stringify([...before]) === JSON.stringify([...after]),
            },
        });

        const unchangedId = manager.beginRecording(['node-1'], { label: 'Move Node' });
        expect(await manager.endRecording(unchangedId)).toBe(false);
        expect(manager.canUndo()).toBe(false);

        const cancelledId = manager.beginRecording(['node-1'], { label: 'Move Node' });
        snapshots.set('node-1', { x: 1 });
        expect(manager.cancelRecording(cancelledId)).toBe(true);
        expect(manager.canUndo()).toBe(false);
    });

    it('keeps active recording lookup correct for overlapping uuids', async () => {
        const snapshots = new Map<string, any>([['node-1', { x: 0 }]]);
        const manager = new SceneUndoManager({
            snapshotAdapter: {
                capture: (uuids: string[]) => new Map(uuids.map(uuid => [uuid, { ...snapshots.get(uuid) }])),
                apply: async () => ({ success: true }),
                equals: (before: Map<string, any>, after: Map<string, any>) => JSON.stringify([...before]) === JSON.stringify([...after]),
            },
        });

        const firstId = manager.beginRecording(['node-1'], { label: 'First' });
        const secondId = manager.beginRecording(['node-1'], { label: 'Second' });

        expect(manager.hasActiveRecording('node-1')).toBe(true);

        expect(manager.cancelRecording(firstId)).toBe(true);
        expect(manager.hasActiveRecording('node-1')).toBe(true);

        expect(await manager.endRecording(secondId)).toBe(false);
        expect(manager.hasActiveRecording('node-1')).toBe(false);
    });

    it('releases active recording state when ending a snapshot recording throws', async () => {
        let captureCount = 0;
        const manager = new SceneUndoManager({
            snapshotAdapter: {
                capture: (uuids: string[]) => {
                    captureCount++;
                    if (captureCount === 2) {
                        throw new Error('capture after failed');
                    }
                    return new Map(uuids.map(uuid => [uuid, { x: 0 }]));
                },
                apply: async () => ({ success: true }),
                equals: () => false,
            },
        });

        const recordingId = manager.beginRecording(['node-1'], { label: 'Move Node' });
        expect(manager.hasActiveRecording('node-1')).toBe(true);

        await expect(manager.endRecording(recordingId)).rejects.toThrow('capture after failed');
        expect(manager.hasActiveRecording('node-1')).toBe(false);
    });

    it('honors custom commands when a snapshot adapter is configured', async () => {
        const customCommand = new ControlledCommand('custom-recording');
        const manager = new SceneUndoManager({
            snapshotAdapter: {
                capture: async () => new Map(),
                apply: async () => ({ success: true }),
                equals: () => true,
            },
        });

        const recordingId = manager.beginRecording(['node-1'], { label: 'Custom Recording', customCommand });

        expect(manager.hasActiveRecording('node-1')).toBe(true);

        expect(await manager.endRecording(recordingId)).toBe(true);
        expect(manager.hasActiveRecording('node-1')).toBe(false);
        expect(manager.canUndo()).toBe(true);

        await manager.undo();
        await manager.redo();

        expect(customCommand.calls).toEqual(['undo:custom-recording', 'redo:custom-recording']);
    });

    it('does not undo the stack top when it is outside the requested scope', async () => {
        const manager = new SceneUndoManager();
        const animationCommand = new ControlledCommand('animation-command', true, { editorType: 'animation', mode: 'animation' });
        const sceneCommand = new ControlledCommand('scene-command', true, { editorType: 'scene', mode: 'general' });

        manager.push(animationCommand);
        manager.push(sceneCommand);

        await expect(manager.undo({ scope: { editorType: 'animation', mode: 'animation' } })).resolves.toMatchObject({
            success: false,
            reason: 'Cannot undo',
        });
        expect(animationCommand.calls).toEqual([]);
        expect(sceneCommand.calls).toEqual([]);

        await expect(manager.undo()).resolves.toMatchObject({ success: true, commandId: 'scene-command' });
        expect(sceneCommand.calls).toEqual(['undo:scene-command']);

        await expect(manager.undo({ scope: { editorType: 'animation', mode: 'animation' } })).resolves.toMatchObject({
            success: true,
            commandId: 'animation-command',
        });
        expect(animationCommand.calls).toEqual(['undo:animation-command']);

        await expect(manager.redo({ scope: { editorType: 'animation', mode: 'animation' } })).resolves.toMatchObject({
            success: true,
            commandId: 'animation-command',
        });
        expect(animationCommand.calls).toEqual(['undo:animation-command', 'redo:animation-command']);
    });

    it('merges a consumed scene property command into the animation undo scope', async () => {
        const manager = new SceneUndoManager();
        const sceneCommand = new ControlledCommand('scene-property-command', true, { editorType: 'scene', mode: 'general' }, 'node:set-property');
        const animationCommand = new ControlledCommand('animation-command', true, { editorType: 'animation', mode: 'animation' }, 'animation:clip-snapshot');

        manager.push(sceneCommand);
        manager.pushWithPrevious(animationCommand, {
            label: 'Animation Property Commit',
            type: 'animation:property-commit',
            scope: { editorType: 'animation', mode: 'animation' },
            previousScope: { editorType: 'scene' },
            previousTypes: ['node:set-property', 'component:set-property'],
        });

        expect(manager.canUndo({ scope: { editorType: 'animation', mode: 'animation' } })).toBe(true);
        expect(manager.getHistoryForTesting()).toHaveLength(1);

        await expect(manager.undo({ scope: { editorType: 'animation', mode: 'animation' } })).resolves.toMatchObject({
            success: true,
        });
        expect(animationCommand.calls).toEqual(['undo:animation-command']);
        expect(sceneCommand.calls).toEqual(['undo:scene-property-command']);

        await expect(manager.redo({ scope: { editorType: 'animation', mode: 'animation' } })).resolves.toMatchObject({
            success: true,
        });
        expect(sceneCommand.calls).toEqual(['undo:scene-property-command', 'redo:scene-property-command']);
        expect(animationCommand.calls).toEqual(['undo:animation-command', 'redo:animation-command']);
    });

    it('merges consecutive consumed scene property commands into one animation undo scope', async () => {
        const manager = new SceneUndoManager();
        const firstSceneCommand = new ControlledCommand('scene-property-command-1', true, { editorType: 'scene', mode: 'general' }, 'node:set-property');
        const secondSceneCommand = new ControlledCommand('scene-property-command-2', true, { editorType: 'scene', mode: 'general' }, 'node:set-property');
        const animationCommand = new ControlledCommand('animation-command', true, { editorType: 'animation', mode: 'animation' }, 'animation:clip-snapshot');

        manager.push(firstSceneCommand);
        manager.push(secondSceneCommand);
        manager.pushWithPrevious(animationCommand, {
            label: 'Animation Property Commit',
            type: 'animation:property-commit',
            scope: { editorType: 'animation', mode: 'animation' },
            previousScope: { editorType: 'scene' },
            previousTypes: ['node:set-property', 'component:set-property'],
        });

        expect(manager.getHistoryForTesting()).toHaveLength(1);
        await expect(manager.undo({ scope: { editorType: 'animation', mode: 'animation' } })).resolves.toMatchObject({
            success: true,
        });
        expect(animationCommand.calls).toEqual(['undo:animation-command']);
        expect(secondSceneCommand.calls).toEqual(['undo:scene-property-command-2']);
        expect(firstSceneCommand.calls).toEqual(['undo:scene-property-command-1']);

        await expect(manager.redo({ scope: { editorType: 'animation', mode: 'animation' } })).resolves.toMatchObject({
            success: true,
        });
        expect(firstSceneCommand.calls).toEqual(['undo:scene-property-command-1', 'redo:scene-property-command-1']);
        expect(secondSceneCommand.calls).toEqual(['undo:scene-property-command-2', 'redo:scene-property-command-2']);
        expect(animationCommand.calls).toEqual(['undo:animation-command', 'redo:animation-command']);
    });

    it('does not absorb a previous command with the wrong type', async () => {
        const manager = new SceneUndoManager();
        const sceneCommand = new ControlledCommand('scene-create-command', true, { editorType: 'scene', mode: 'general' }, 'node:create');
        const animationCommand = new ControlledCommand('animation-command', true, { editorType: 'animation', mode: 'animation' }, 'animation:clip-snapshot');

        manager.push(sceneCommand);
        manager.pushWithPrevious(animationCommand, {
            type: 'animation:property-commit',
            scope: { editorType: 'animation', mode: 'animation' },
            previousScope: { editorType: 'scene' },
            previousTypes: ['node:set-property', 'component:set-property'],
        });

        expect(manager.getHistoryForTesting()).toHaveLength(2);
        await expect(manager.undo({ scope: { editorType: 'animation', mode: 'animation' } })).resolves.toMatchObject({
            success: true,
        });
        expect(animationCommand.calls).toEqual(['undo:animation-command']);
        expect(sceneCommand.calls).toEqual([]);
    });

    it('does not search past the stack top when absorbing previous commands', async () => {
        const manager = new SceneUndoManager();
        const sceneCommand = new ControlledCommand('scene-property-command', true, { editorType: 'scene', mode: 'general' }, 'node:set-property');
        const unrelatedCommand = new ControlledCommand('unrelated-command', true, { editorType: 'scene', mode: 'general' }, 'node:create');
        const animationCommand = new ControlledCommand('animation-command', true, { editorType: 'animation', mode: 'animation' }, 'animation:clip-snapshot');

        manager.push(sceneCommand);
        manager.push(unrelatedCommand);
        manager.pushWithPrevious(animationCommand, {
            type: 'animation:property-commit',
            scope: { editorType: 'animation', mode: 'animation' },
            previousScope: { editorType: 'scene' },
            previousTypes: ['node:set-property', 'component:set-property'],
        });

        expect(manager.getHistoryForTesting()).toHaveLength(3);
        await expect(manager.undo({ scope: { editorType: 'animation', mode: 'animation' } })).resolves.toMatchObject({
            success: true,
        });
        expect(animationCommand.calls).toEqual(['undo:animation-command']);
        expect(unrelatedCommand.calls).toEqual([]);
        expect(sceneCommand.calls).toEqual([]);
    });

    describe('onChange notifications', () => {
        it('notifies on every structural mutation and never on read/save-mark queries', async () => {
            let value = 0;
            const onChange = jest.fn();
            const manager = new SceneUndoManager({
                onChange,
                snapshotAdapter: {
                    capture: () => new Map([['n1', value]]),
                    apply: async (data: Map<string, number>) => {
                        value = data.get('n1') ?? value;
                        return { success: true };
                    },
                    equals: (a: Map<string, number>, b: Map<string, number>) => a.get('n1') === b.get('n1'),
                },
            });

            const expectNotifies = async (label: string, action: () => unknown | Promise<unknown>) => {
                onChange.mockClear();
                await action();
                // The label names the action in a failure diff.
                expect({ label, notified: onChange.mock.calls.length > 0 }).toEqual({ label, notified: true });
            };

            await expectNotifies('push', () => manager.push(new ControlledCommand('p1')));
            const groupId = (() => {
                onChange.mockClear();
                const id = manager.beginGroup({ label: 'G' });
                expect(onChange.mock.calls.length).toBeGreaterThanOrEqual(1);
                return id;
            })();
            await expectNotifies('push inside group', () => manager.push(new ControlledCommand('g1')));
            await expectNotifies('endGroup', () => manager.endGroup(groupId));

            const emptyGroupId = manager.beginGroup({ label: 'Empty' });
            await expectNotifies('endGroup empty', () => manager.endGroup(emptyGroupId));

            const canceledGroupId = manager.beginGroup({ label: 'Cancel' });
            await expectNotifies('cancelGroup', () => manager.cancelGroup(canceledGroupId));

            await expectNotifies('pushWithPrevious', () => manager.pushWithPrevious(
                new ControlledCommand('p2', true, { editorType: 'scene' }, 'node:set-property'),
                { type: 'merged', scope: { editorType: 'scene' }, previousScope: { editorType: 'scene' }, previousTypes: ['test'] },
            ));

            await expectNotifies('undo success', () => manager.undo());
            await expectNotifies('redo success', () => manager.redo());

            manager.push(new ControlledCommand('fail-cmd', false));
            await expectNotifies('undo failure', () => manager.undo());

            // Recording with changes
            const rec1 = (() => {
                onChange.mockClear();
                const id = manager.beginRecording('n1', { label: 'rec1' });
                expect(onChange.mock.calls.length).toBeGreaterThanOrEqual(1);
                return id;
            })();
            value = 42;
            await expectNotifies('endRecording with change', () => manager.endRecording(rec1));

            // Recording without changes
            const rec2 = manager.beginRecording('n1', { label: 'rec2' });
            await expectNotifies('endRecording without change', () => manager.endRecording(rec2));

            // Canceled recording
            const rec3 = manager.beginRecording('n1', { label: 'rec3' });
            await expectNotifies('cancelRecording', () => manager.cancelRecording(rec3));

            // discardScopedChangesAfterCheckpoint
            const cp = manager.createCheckpoint();
            manager.push(new ControlledCommand('scoped', true, { editorType: 'animation' }, 'anim'));
            await expectNotifies('discardScopedChangesAfterCheckpoint', () =>
                manager.discardScopedChangesAfterCheckpoint(cp, { editorType: 'animation' }),
            );

            await expectNotifies('reset', () => manager.reset());
            await expectNotifies('clearHistory', () => manager.clearHistory());

            // Queries & save-marking must NOT invoke onChange
            manager.push(new ControlledCommand('q1'));
            onChange.mockClear();
            manager.markSaved();
            const queryCp = manager.createCheckpoint();
            manager.isDirty();
            manager.canUndo();
            manager.canRedo();
            manager.isApplying();
            manager.isGroupActive();
            manager.hasActiveRecording();
            manager.hasScopedDifference(queryCp, {});
            manager.hasScopedDifferenceAfterCheckpoint(queryCp, {});
            manager.hasDifferenceOutsideScope(queryCp, {});
            expect(onChange).not.toHaveBeenCalled();
        });

        it('notifies before an async undo command settles', async () => {
            const onChange = jest.fn();
            const manager = new SceneUndoManager({ onChange });
            const delayed = new DelayedCommand('delayed-1');
            manager.push(delayed);
            onChange.mockClear();

            const pending = manager.undo();
            await delayed.waitForUndoStart();
            expect(onChange).toHaveBeenCalledTimes(1);

            delayed.resolveUndo();
            await expect(pending).resolves.toMatchObject({ success: true, commandId: 'delayed-1' });
            expect(onChange).toHaveBeenCalledTimes(2);
        });

        it('still notifies when undoing back to the original checkpoint cursor', async () => {
            const onChange = jest.fn();
            const manager = new SceneUndoManager({ onChange });
            const before = manager.createCheckpoint();
            onChange.mockClear();

            manager.push(new ControlledCommand('roundtrip'));
            await manager.undo();

            expect(manager.createCheckpoint()).toEqual(before);
            expect(onChange.mock.calls.length).toBeGreaterThan(0);
        });
    });
});

class ControlledCommand implements IUndoCommand {
    meta: IUndoCommandMeta;
    calls: string[] = [];

    constructor(id: string, private ok = true, scope: IUndoCommandMeta['scope'] = {}, type = 'test') {
        this.meta = { id, label: id, type, scope, timestamp: Date.now() };
    }

    async undo(): Promise<IUndoRedoResult> {
        this.calls.push(`undo:${this.meta.id}`);
        return this.ok ? { success: true, commandId: this.meta.id } : { success: false, reason: 'fail' };
    }

    async redo(): Promise<IUndoRedoResult> {
        this.calls.push(`redo:${this.meta.id}`);
        return this.ok ? { success: true, commandId: this.meta.id } : { success: false, reason: 'fail' };
    }
}

class DelayedCommand extends ControlledCommand {
    private undoResolver?: () => void;
    private undoStartedResolver?: () => void;
    private undoStarted = new Promise<void>(resolve => {
        this.undoStartedResolver = resolve;
    });

    async undo(): Promise<IUndoRedoResult> {
        this.calls.push(`undo:${this.meta.id}`);
        this.undoStartedResolver?.();
        await new Promise<void>(resolve => {
            this.undoResolver = resolve;
        });
        return { success: true, commandId: this.meta.id };
    }

    waitForUndoStart(): Promise<void> {
        return this.undoStarted;
    }

    resolveUndo(): void {
        this.undoResolver?.();
    }
}

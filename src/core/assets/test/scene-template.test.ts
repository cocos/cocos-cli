import {
    flushPendingSceneTemplateNotifications,
    notifySceneCreatedFromTemplate,
    onSceneCreatedFromTemplate,
    whenSceneTemplateNotificationsSettled,
} from '../scene-template';

describe('scene template notification', () => {
    it('queues when no pack is listening and replays after a listener registers', async () => {
        const listener = jest.fn();
        await notifySceneCreatedFromTemplate('uuid', '2d');
        expect(listener).not.toHaveBeenCalled();
        const off = onSceneCreatedFromTemplate(listener);
        try {
            await whenSceneTemplateNotificationsSettled();
            expect(listener).toHaveBeenCalledWith('uuid', '2d');
        } finally {
            off();
        }
    });

    it('waits for every listener in registration order', async () => {
        const calls: string[] = [];
        const offSlow = onSceneCreatedFromTemplate(async (uuid, template) => {
            await new Promise(resolve => setTimeout(resolve, 10));
            calls.push(`slow:${uuid}:${template}`);
        });
        const offFast = onSceneCreatedFromTemplate((uuid, template) => { calls.push(`fast:${uuid}:${template}`); });
        try {
            await notifySceneCreatedFromTemplate('uuid', '3d');
            expect(calls).toEqual(['slow:uuid:3d', 'fast:uuid:3d']);
        } finally {
            offSlow();
            offFast();
        }
    });

    it('stops notifying a listener after it is removed', async () => {
        const listener = jest.fn();
        const off = onSceneCreatedFromTemplate(listener);
        off();
        await notifySceneCreatedFromTemplate('uuid', '2d');
        await flushPendingSceneTemplateNotifications();
        expect(listener).not.toHaveBeenCalled();
    });

    it('passes a listener failure on to the caller', async () => {
        const off = onSceneCreatedFromTemplate(() => { throw new Error('config is read-only'); });
        try {
            await expect(notifySceneCreatedFromTemplate('uuid', '2d')).rejects.toThrow('config is read-only');
        } finally {
            off();
        }
    });
});

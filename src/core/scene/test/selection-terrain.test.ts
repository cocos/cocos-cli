import { Terrain } from 'cc';
import { Service, ServiceEvents } from '../scene-process/service/core';
import { messageManager } from '../scene-process/service/message';
import { serviceManager } from '../scene-process/service/service-manager';
import '../scene-process/service/selection';
import '../scene-process/service/terrain';

jest.mock('cc', () => ({ Terrain: class Terrain {} }));
jest.mock('../scene-process/service/node/node-create', () => ({ loadAny: jest.fn() }));
jest.mock('../scene-process/scene-asset-binary-client', () => ({ sceneAssetBinaryClient: {} }));

it('finishes forwarding the first selection before a message listener replaces it', async () => {
    const terrain = new Terrain();
    const nodes = new Map([
        ['A', { uuid: 'a', components: [terrain] }],
        ['B', { uuid: 'b', components: [] }],
    ]);
    (globalThis as any).EditorExtends = {
        Node: {
            getNodeByPath: (path: string) => nodes.get(path),
            getNodeUuidByPath: (path: string) => nodes.get(path)?.uuid,
            getNode: (uuid: string) => nodes.get(uuid.toUpperCase()),
            getNodePath: (node: { uuid: string }) => node.uuid.toUpperCase(),
        },
    };
    serviceManager.initialize('http://test');
    try {
        await serviceManager.initAllServices({ strict: true });
        const events: string[] = [];
        messageManager.once('selection:select', () => {
            expect(Service.Terrain.selectedComponents).toEqual([terrain]);
            Service.Selection.replace(['B']);
        });
        messageManager.on('selection:select', path => events.push('+' + path));
        messageManager.on('selection:unselect', path => events.push('-' + path));

        Service.Selection.select('A');

        expect(events).toEqual(['+A', '-A', '+B']);
        expect(Service.Selection.query()).toEqual(['B']);
        expect(Service.Terrain.selectedComponents).toEqual([]);
    } finally {
        serviceManager.dispose();
        messageManager.clear();
        ServiceEvents.clear();
        delete (globalThis as any).EditorExtends;
    }
});

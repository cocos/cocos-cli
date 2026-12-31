import { Service, ServiceEvents } from '../scene-process/service/core';
import { serviceManager } from '../scene-process/service/service-manager';
import { NodeEventType } from '../common';
import '../scene-process/service/engine';
import '../scene-process/service/particle';
import '../scene-process/service/selection';

jest.mock('cc', () => ({
    Component: class {},
    Node: class {},
    GeometryRenderer: class {},
    ParticleSystem2D: class {},
    director: {},
}));

class Emitter {
    readonly isValid = true;
    enabled = true;
    isPlaying = false;

    constructor(readonly node: { uuid: string }) {}

    play() {
        this.isPlaying = true;
    }
    pause() {
        this.isPlaying = false;
    }
    stop() {
        this.isPlaying = false;
    }
}

class SceneNode {
    readonly components: Emitter[] = [];
    readonly children: SceneNode[] = [];
    constructor(
        readonly uuid: string,
        readonly parent?: SceneNode,
    ) {
        parent?.children.push(this);
    }
}

function createScene() {
    const parent = new SceneNode('A');
    const child = new SceneNode('B', parent);
    const other = new SceneNode('C');
    const separate = new SceneNode('D');
    const emitters = [parent, child, separate].map((node) => {
        const emitter = new Emitter(node);
        node.components.push(emitter);
        return emitter;
    });
    const nodes = new Map([parent, child, other, separate].map((node) => [node.uuid, node]));
    (globalThis as any).cc = {
        js: { getClassName: () => 'cc.ParticleSystem' },
        EditorExtends: {
            Node: {
                getNodeByPath: (path: string) => nodes.get(path),
                getNode: (id: string) => nodes.get(id),
                getNodeUuidByPath: (path: string) => nodes.get(path)?.uuid,
                getNodePath: (node: { uuid: string }) => node.uuid,
            },
        },
    };
    serviceManager.initialize('http://test');
    return { child, playing: () => emitters.map((emitter) => emitter.isPlaying) };
}

const previousCc = (globalThis as any).cc;

afterEach(() => {
    Service.Selection.clear();
    serviceManager.dispose();
    ServiceEvents.clear();
    (globalThis as any).cc = previousCc;
});

it.each(['replace', 'unselect'])('keeps the entire 3D group playing after %s removes an unrelated node', (method) => {
    const { playing } = createScene();
    Service.Selection.replace(['A', 'C']);
    expect(playing()).toEqual([true, true, false]);

    if (method === 'replace') Service.Selection.replace(['A']);
    else Service.Selection.unselect('C');

    expect(playing()).toEqual([true, true, false]);
    Service.Selection.unselect('A');
    expect(playing()).toEqual([false, false, false]);
});

it.each(['pause', 'stop'] as const)('respects a manual %s on the retained group when a new group starts', (action) => {
    const { playing } = createScene();
    Service.Selection.replace(['A', 'C']);
    Service.Particle[action]();
    expect(playing()).toEqual([false, false, false]);

    Service.Selection.replace(['A', 'D']);
    expect(playing()).toEqual([false, false, true]);
});

it('starts an emitter enabled between two selections of the same group', () => {
    const { child, playing } = createScene();
    child.components[0].enabled = false;
    Service.Selection.select('B');
    expect(playing()).toEqual([true, false, false]);

    child.components[0].enabled = true;
    ServiceEvents.emit('node:change', child, { type: NodeEventType.SET_PROPERTY, propPath: 'enabled' });
    Service.Selection.replace(['A']);
    expect(playing()).toEqual([true, true, false]);
});

it('stops a newly enabled emitter started by the preview controls when selection clears', () => {
    const { child, playing } = createScene();
    child.components[0].enabled = false;
    Service.Selection.select('A');
    child.components[0].enabled = true;
    Service.Particle.play();
    expect(playing()).toEqual([true, true, false]);

    Service.Selection.clear();
    expect(playing()).toEqual([false, false, false]);
});

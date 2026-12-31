'use strict';

import type { Component, Node, ParticleSystem } from 'cc';
import { BaseService, register } from './core';
import { INodeEvents, IParticleService, NodeEventType } from '../../common';
import { getEditorNodeByUuid } from './utils/editor-node';

function getNodeByPath(path: string): Node | null {
    const EditorExtends = (cc as any).EditorExtends || (globalThis as any).EditorExtends;
    return EditorExtends?.Node?.getNodeByPath?.(path) ?? null;
}

function isParticleSystem3D(component: Component): component is ParticleSystem {
    return cc.js.getClassName(component) === 'cc.ParticleSystem';
}

// A 3D emitter selects the subtree of its highest consecutive emitter ancestor.
function getSelectedParticleSystems(uuids: readonly string[]): Set<ParticleSystem> {
    const roots = new Set<Node>();
    for (const uuid of uuids) {
        let root = getEditorNodeByUuid(uuid);
        if (!root?.components?.some(isParticleSystem3D)) continue;
        while (root.parent?.components?.some(isParticleSystem3D)) {
            root = root.parent;
        }
        roots.add(root);
    }

    const systems = new Set<ParticleSystem>();
    function collect(node: Node): void {
        for (const component of node.components ?? []) {
            if (isParticleSystem3D(component) && component.enabled) systems.add(component);
        }
        for (const child of node.children ?? []) collect(child);
    }
    for (const root of roots) collect(root);
    return systems;
}

// 与 cocos-editor ParticleManager 一致：管理粒子系统在编辑模式下的播放
@register('Particle')
export class ParticleService extends BaseService<Pick<INodeEvents, 'node:change'>> implements IParticleService {
    private _selectedUUIDs: string[] = [];
    private _previews = new Set<ParticleSystem>();

    private _getSelectedParticleSystemComponents(): ParticleSystem[] {
        return [...getSelectedParticleSystems(this._selectedUUIDs)];
    }

    /** A selected particle system is playing in the editor. */
    public get isPlaying(): boolean {
        return this._getSelectedParticleSystemComponents().some(system => system.isPlaying);
    }

    onSelectionSelect(path: string, paths: string[]) {
        this._updateParticleSelection(paths);
    }

    onSelectionUnselect(path: string, paths: string[]) {
        this._updateParticleSelection(paths);
    }

    private _updateParticleSelection(paths: string[]): void {
        const uuids = paths.map(p => getNodeByPath(p)?.uuid).filter(Boolean) as string[];
        // The hierarchy and enabled flags may have changed since the last selection.
        // Keep the actual previous emitters so retained previews keep their playback state.
        const previous = this._previews;
        this._selectedUUIDs = uuids;
        this._previews = getSelectedParticleSystems(uuids);
        for (const system of previous) {
            if (!this._previews.has(system) && system.isValid && system.isPlaying) system.pause();
        }
        for (const system of this._previews) {
            if (!previous.has(system) && !system.isPlaying) system.play();
        }
    }

    onSelectionClear() {
        for (const system of this._previews) {
            if (system.isValid && system.isPlaying) system.stop();
        }
        this._previews.clear();
        this._selectedUUIDs = [];
    }

    onComponentAdded(comp: Component) {
        if (isParticleSystem3D(comp) && this._getSelectedParticleSystemComponents().includes(comp)) {
            this._previews.add(comp);
            if (!comp.isPlaying) comp.play();
        }
    }

    onComponentRemoved(comp: Component) {
        if (isParticleSystem3D(comp)) this._previews.delete(comp);
    }

    onEditorOpened() {
        // Reload can replace the component index without removal events, or leave the old scene live.
        for (const system of this._previews) {
            if (!system.isValid) this._previews.delete(system);
        }
    }

    onEditorDisposed() {
        this._previews.clear();
        this._selectedUUIDs = [];
    }

    /**
     * 请求粒子系统运行时的数据，与 cocos-editor ParticleManager.queryPlayInfo 一致。
     * @param uuid 粒子组件的 uuid
     */
    public queryPlayInfo(uuid: string) {
        const comp = this._findComponentByUuid(uuid);
        if (!comp) {
            return null;
        }
        const ps: any = comp;
        return {
            speed: ps.simulationSpeed,
            time: Number(ps.time?.toFixed?.(2) ?? 0),
            particle: ps.getParticleCount?.() ?? 0,
            isPlaying: !!ps.isPlaying,
        };
    }

    /**
     * 设置粒子的运行速度，与 cocos-editor ParticleManager.setPlaySpeed 一致。
     * @param uuid 组件的 uuid
     * @param speed 粒子组件的运行速度
     */
    public setPlaySpeed(uuid: string, speed: number) {
        const comp = this._findComponentByUuid(uuid);
        if (!comp) {
            return;
        }
        const ps: any = comp;
        const node = ps.node;
        const index = node['_components']?.indexOf(ps);
        if (index === -1 || index === undefined) {
            return;
        }
        ps.simulationSpeed = speed;

        // Notify the exact property so hosts can refresh it; callers own undo recording.
        this.emit('node:change', node, {
            type: NodeEventType.SET_PROPERTY,
            propPath: `__comps__.${index}.simulationSpeed`,
            record: false,
        });
    }

    // A control can reach newly enabled or reparented emitters before the next
    // selection event. Include them in the next playback comparison.
    private _controlSelected(action: (system: ParticleSystem) => void): void {
        for (const system of this._getSelectedParticleSystemComponents()) {
            this._previews.add(system);
            action(system);
        }
    }

    /** Play the selected particle groups. */
    public play() {
        this._controlSelected(comp => {
            if (!comp.isPlaying) {
                comp.play();
            }
        });
    }

    /**
     * 这个停止的行为会将递归找当前选中节点父节点，直到找到非包含粒子组件的节点为止，将找到的父节点一起停止。
     * 与 cocos-editor ParticleManager.stop 一致。
     */
    public stop() {
        this._controlSelected(comp => {
            if (!comp.isStopped) {
                comp.stop();
            }
        });
    }

    /**
     * 这个暂停的行为会将递归找当前选中的节点的父节点，直到找到非包含粒子组件的节点为止，将找到的父节点一起暂停。
     * 与 cocos-editor ParticleManager.pause 一致。
     */
    public pause() {
        this._controlSelected(comp => {
            if (!comp.isPaused) {
                comp.pause();
            }
        });
    }

    /**
     * 重新开始播放选中的粒子，与 cocos-editor ParticleManager.restart 一致。
     */
    public restart() {
        this._controlSelected(comp => {
            if (!comp.isStopped) {
                comp.stop();
            }
            if (!comp.isPlaying) {
                comp.play();
            }
        });
    }

    /**
     * 通过组件 uuid 查找粒子组件实例。
     *
     * 与真实 EditorExtends.Component 接口对齐：组件管理器的查询方法是
     * getComponent(uuid)，而非 query。组件在编辑器中注册后即可通过其 uuid
     * 直接查到，无需依赖当前选中集合。
     */
    private _findComponentByUuid(uuid: string): Component | null {
        const EditorExtends = (cc as any).EditorExtends || (globalThis as any).EditorExtends;
        const ComponentManager = EditorExtends?.Component;
        if (ComponentManager?.getComponent) {
            const comp = ComponentManager.getComponent(uuid);
            if (comp && isParticleSystem3D(comp)) {
                return comp;
            }
        }
        // 退而求其次：从选中的粒子组件集合里查找
        for (const comp of this._getSelectedParticleSystemComponents()) {
            if ((comp as any).uuid === uuid) {
                return comp;
            }
        }
        return null;
    }
}

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MetadataView } from '../../metadata';
import { DiagnosticCode } from '../codes';
import { JsonObject, SceneDocument, SceneTree, TreeNode } from '../document';
import { designResolution } from '../template';
import { Reporter } from './diagnostic';

export const DEFAULT_LAYER = 1073741824;
const DEFAULT_CAMERA_VISIBILITY = -325058561;

const LAYER_NAMES: Readonly<Record<number, string>> = {
    0: 'NONE',
    1048576: 'IGNORE_RAYCAST',
    2097152: 'GIZMOS',
    4194304: 'EDITOR',
    8388608: 'UI_3D',
    16777216: 'SCENE_GIZMO',
    33554432: 'UI_2D',
    268435456: 'PROFILER',
    1073741824: 'DEFAULT',
};

const UI_2D_COMPONENTS = new Set([
    'cc.Label', 'cc.Sprite', 'cc.RichText', 'cc.Button', 'cc.EditBox', 'cc.Layout',
    'cc.ScrollView', 'cc.PageView', 'cc.ProgressBar', 'cc.Slider', 'cc.Toggle',
    'cc.Widget', 'cc.Graphics', 'cc.Mask', 'cc.UIOpacity',
]);

const NEEDS_UITRANSFORM = new Set([
    'cc.Label', 'cc.Sprite', 'cc.RichText', 'cc.Button', 'cc.EditBox', 'cc.Layout',
    'cc.ScrollView', 'cc.PageView', 'cc.ProgressBar', 'cc.Slider', 'cc.Toggle',
    'cc.Widget', 'cc.Graphics', 'cc.Mask',
]);

const RENDERABLE_COMPONENTS = new Set([
    'cc.Sprite', 'cc.Label', 'cc.RichText', 'cc.Graphics', 'cc.Mask',
    'cc.MeshRenderer', 'cc.SkinnedMeshRenderer', 'cc.ParticleSystem',
    'cc.ParticleSystem2D', 'cc.TiledMap', 'sp.Skeleton', 'dragonBones.ArmatureDisplay',
]);

const SCENE_3D_COMPONENTS = new Set([
    'cc.DirectionalLight', 'cc.SphereLight', 'cc.SpotLight', 'cc.RangedDirectionalLight',
    'cc.MeshRenderer', 'cc.SkinnedMeshRenderer', 'cc.SkinnedMeshBatchRenderer', 'cc.Terrain',
]);

function hasProjectSettings(projectPath?: string): boolean {
    if (!projectPath) return false;
    return existsSync(join(projectPath, 'settings/cocos.config.json'))
        || existsSync(join(projectPath, 'settings/v2/packages/project.json'));
}

function readProjectType(projectPath: string): '2d' | '3d' | undefined {
    try {
        const pkg = JSON.parse(readFileSync(join(projectPath, 'package.json'), 'utf8'));
        const t = pkg?.type ?? pkg?.creator?.type;
        if (t === '2d' || t === '3d') return t;
    } catch {
        return undefined;
    }
    return undefined;
}

function readConfiguredLaunchScene(projectPath: string): string | undefined {
    const candidates = [
        join(projectPath, 'settings/cocos.config.json'),
        join(projectPath, 'settings/v2/packages/project.json'),
        join(projectPath, 'settings/project.json'),
    ];
    for (const file of candidates) {
        try {
            if (!existsSync(file)) continue;
            const json = JSON.parse(readFileSync(file, 'utf8'));
            const launch = json?.engine?.launchScene ?? json?.general?.launchScene ?? json?.launch?.launchScene ?? json?.['start-scene'];
            if (typeof launch === 'string' && launch.trim()) return launch.trim().replace(/\\/g, '/');
        } catch {
            continue;
        }
    }
    return undefined;
}

function listProjectSceneDisplayPaths(projectPath: string): string[] {
    const assetsDir = join(projectPath, 'assets');
    if (!existsSync(assetsDir)) return [];
    const out: string[] = [];
    const walk = (dir: string, relPrefix: string) => {
        let entries;
        try {
            entries = readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            const rel = `${relPrefix}/${entry.name}`;
            const full = join(dir, entry.name);
            if (entry.isDirectory()) walk(full, rel);
            else if (entry.isFile() && /\.(tscene|scene|fire)$/i.test(entry.name)) out.push(rel);
        }
    };
    walk(assetsDir, 'assets');
    return out.sort();
}

function isActiveChain(document: SceneDocument, node: TreeNode): boolean {
    let cur: TreeNode | null = node;
    while (cur && cur.parent !== null) {
        if (document.objects[cur.index]?._active === false) return false;
        cur = cur.parent;
    }
    return true;
}

function isEnabledComponent(document: SceneDocument, compIndex: number): boolean {
    return document.objects[compIndex]?._enabled !== false;
}

function isInsidePrefabInstance(node: TreeNode): boolean {
    let cur: TreeNode | null = node;
    while (cur) {
        if (cur.prefabInstance !== null) return true;
        cur = cur.parent;
    }
    return false;
}

function isCustomScriptCid(cid: string): boolean {
    return !cid.startsWith('cc.') && cid !== 'sp.Skeleton' && cid !== 'dragonBones.ArmatureDisplay';
}

function formatLayer(layer: number): string {
    return LAYER_NAMES[layer] ?? `0x${(layer >>> 0).toString(16)}`;
}

function isDefaultEmptyScaffold(tree: SceneTree, hasCustomScript: boolean, hasPrefabInstance: boolean): boolean {
    if (hasCustomScript || hasPrefabInstance) return false;
    if (tree.root.components.length > 0) return false;
    const top = tree.root.children;
    if (top.length === 0) return true;
    if (top.length === 1 && top[0].name === 'Canvas') {
        const canvas = top[0];
        const allowedCanvasCids = new Set(['cc.UITransform', 'cc.Canvas', 'cc.Widget']);
        if (canvas.components.some(c => !allowedCanvasCids.has(c.cid))) return false;
        if (canvas.children.length === 0) return true;
        if (canvas.children.length === 1 && canvas.children[0].name === 'Camera') {
            const cam = canvas.children[0];
            return cam.children.length === 0 && cam.components.every(c => c.cid === 'cc.Camera');
        }
        return false;
    }
    if (top.length === 2) {
        const byName = new Map(top.map(n => [n.name, n]));
        const light = byName.get('Main Light');
        const cam = byName.get('Main Camera');
        if (light && cam && light.children.length === 0 && cam.children.length === 0) {
            return light.components.every(c => c.cid === 'cc.DirectionalLight')
                && cam.components.every(c => c.cid === 'cc.Camera');
        }
    }
    return false;
}

function isEffectiveStartScene(projectPath: string, displayFile: string, allScenes: readonly string[]): boolean {
    const stripExt = (s: string) => s.replace(/\.(tscene|scene|fire)$/i, '');
    const fileUrl = `db://${displayFile.replace(/\\/g, '/')}`;
    const configured = readConfiguredLaunchScene(projectPath);
    if (configured) {
        if (configured === fileUrl || stripExt(configured) === stripExt(fileUrl) || configured === displayFile) return true;
        const configuredExists = allScenes.some(s => {
            const u = `db://${s}`;
            return configured === u || stripExt(configured) === stripExt(u);
        });
        if (configuredExists) return false;
    }
    return allScenes[0] === displayFile;
}

export function checkSceneSemantics(
    reporter: Reporter,
    tree: SceneTree,
    projectPath?: string,
    displayFile?: string,
): void {
    const { document } = reporter;
    if (document.kind !== 'scene' || !projectPath || !hasProjectSettings(projectPath)) return;

    const allNodes = [...tree.nodes.values()];
    const hasPrefabInstance = allNodes.some(n => n.prefabInstance !== null);
    const hasCustomScript = allNodes.some(n => n.components.some(c => isCustomScriptCid(c.cid)));

    const enabledCameras: { node: TreeNode; compIndex: number; obj: JsonObject }[] = [];
    const activeCanvasNodes: { node: TreeNode; compIndex: number; obj: JsonObject }[] = [];
    let has3DIndicators = false;
    let firstOrphan2DUi: { nodeAddress: string; compIndex: number; cid: string } | undefined;

    for (const node of allNodes) {
        if (node.index === document.rootIndex) continue;
        const active = isActiveChain(document, node);
        const inPrefab = isInsidePrefabInstance(node);
        for (const comp of node.components) {
            const obj = document.objects[comp.index];
            const enabled = isEnabledComponent(document, comp.index);
            if (SCENE_3D_COMPONENTS.has(comp.cid)) has3DIndicators = true;
            if (comp.cid === 'cc.Camera' && active && enabled) {
                enabledCameras.push({ node, compIndex: comp.index, obj });
                if (obj._projection === 1 || obj._projection === undefined) has3DIndicators = true;
            }
            if (comp.cid === 'cc.Canvas' && active && enabled) {
                activeCanvasNodes.push({ node, compIndex: comp.index, obj });
            }
        }
        if (active && !inPrefab) {
            let hasCanvasAncestor = false;
            let cur: TreeNode | null = node;
            while (cur) {
                if (cur.components.some(c => c.cid === 'cc.Canvas' && isEnabledComponent(document, c.index))) {
                    hasCanvasAncestor = true;
                    break;
                }
                cur = cur.parent;
            }
            if (!hasCanvasAncestor && !firstOrphan2DUi) {
                const uiComp = node.components.find(c => UI_2D_COMPONENTS.has(c.cid) && isEnabledComponent(document, c.index));
                if (uiComp) {
                    firstOrphan2DUi = {
                        nodeAddress: node.address ?? node.name ?? `node#${node.index}`,
                        compIndex: uiComp.index,
                        cid: uiComp.cid,
                    };
                }
            }
        }
    }

    if (enabledCameras.length === 0) {
        const severity = hasCustomScript || hasPrefabInstance ? 'warning' : 'error';
        const message = severity === 'warning'
            ? 'Scene has no enabled cc.Camera in saved nodes (ensure a script or prefab creates one at runtime).'
            : 'Scene has no enabled cc.Camera and no script components; nothing will render at runtime.';
        reporter.report(DiagnosticCode.SCENE_NO_CAMERA, message, [document.rootIndex], 'value', { severity });
    }

    if (activeCanvasNodes.length === 0) {
        if (firstOrphan2DUi) {
            reporter.report(
                DiagnosticCode.SCENE_2D_NO_CANVAS,
                `2D UI component ${firstOrphan2DUi.cid} on "${firstOrphan2DUi.nodeAddress}" has no enabled cc.Canvas in the scene.`,
                [firstOrphan2DUi.compIndex],
                'value',
                { severity: 'error' },
            );
        } else if (!has3DIndicators && readProjectType(projectPath) === '2d') {
            reporter.report(
                DiagnosticCode.SCENE_2D_NO_CANVAS,
                '2D project scene has no enabled cc.Canvas.',
                [document.rootIndex],
                'value',
                { severity: 'warning' },
            );
        }
    }

    if (activeCanvasNodes.length > 0) {
        const canvasNodeSet = new Set(activeCanvasNodes.map(c => c.node));
        for (const node of allNodes) {
            if (node.index === document.rootIndex || canvasNodeSet.has(node) || isInsidePrefabInstance(node) || !isActiveChain(document, node)) {
                continue;
            }
            let underCanvas = false;
            for (let p = node.parent; p; p = p.parent) {
                if (canvasNodeSet.has(p)) {
                    underCanvas = true;
                    break;
                }
            }
            if (!underCanvas) continue;
            if (node.components.some(c => c.cid === 'cc.UITransform')) continue;
            const uiComp = node.components.find(c => NEEDS_UITRANSFORM.has(c.cid) && isEnabledComponent(document, c.index));
            if (uiComp) {
                reporter.report(
                    DiagnosticCode.UI_NODE_MISSING_UITRANSFORM,
                    `UI node "${node.address ?? node.name ?? ''}" under Canvas has ${uiComp.cid} without cc.UITransform.`,
                    [uiComp.index],
                );
            }
        }
    }

    if (enabledCameras.length > 0) {
        let combinedVisibility = 0;
        for (const cam of enabledCameras) {
            const vis = typeof cam.obj._visibility === 'number' ? cam.obj._visibility : DEFAULT_CAMERA_VISIBILITY;
            combinedVisibility |= vis;
        }
        for (const node of allNodes) {
            if (node.index === document.rootIndex || isInsidePrefabInstance(node) || !isActiveChain(document, node)) continue;
            const renderComp = node.components.find(c => RENDERABLE_COMPONENTS.has(c.cid) && isEnabledComponent(document, c.index));
            if (!renderComp) continue;
            const nodeObj = document.objects[node.index];
            const layer = typeof nodeObj._layer === 'number' ? nodeObj._layer : DEFAULT_LAYER;
            if ((combinedVisibility & layer) === 0) {
                const reportPath = document.written(node.index, '_layer') ? [node.index, '_layer'] : [renderComp.index];
                reporter.report(
                    DiagnosticCode.CAMERA_LAYER_MISMATCH,
                    `Node "${node.address ?? node.name ?? ''}" has layer ${formatLayer(layer)}, which is excluded from all enabled Camera visibility masks.`,
                    reportPath,
                );
            }
        }
    }

    if (displayFile) {
        const normalizedDisplay = displayFile.replace(/\\/g, '/');
        const allScenes = listProjectSceneDisplayPaths(projectPath);
        if (allScenes.length >= 2 && isEffectiveStartScene(projectPath, normalizedDisplay, allScenes)) {
            if (isDefaultEmptyScaffold(tree, hasCustomScript, hasPrefabInstance)) {
                const others = allScenes.filter(s => s !== normalizedDisplay);
                reporter.report(
                    DiagnosticCode.START_SCENE_EMPTY_SCAFFOLD,
                    `Configured start scene "${normalizedDisplay}" is still an unmodified template scaffold while other scene(s) exist (${others.slice(0, 3).join(', ')}).`,
                    [document.rootIndex],
                );
            }
        }
    }

    const dr = designResolution(projectPath);
    if (dr.source !== 'default') {
        for (const { node, compIndex, obj: canvasObj } of activeCanvasNodes) {
            const alignWithScreen = canvasObj._alignCanvasWithScreen !== false;
            const widgetComp = node.components.find(c => c.cid === 'cc.Widget' && isEnabledComponent(document, c.index));
            const alignFlags = widgetComp && typeof document.objects[widgetComp.index]._alignFlags === 'number'
                ? (document.objects[widgetComp.index]._alignFlags as number)
                : 0;
            const fullScreenWidget = ((alignFlags & 40) === 40) || ((alignFlags & 5) === 5);
            if (!alignWithScreen && !fullScreenWidget) continue;

            const uiTransform = node.components.find(c => c.cid === 'cc.UITransform');
            if (!uiTransform) continue;
            const cs = document.objects[uiTransform.index]?._contentSize as Record<string, unknown> | undefined;
            const cw = typeof cs?.width === 'number' ? cs.width : undefined;
            const ch = typeof cs?.height === 'number' ? cs.height : undefined;
            if (cw === undefined || ch === undefined || !Number.isFinite(cw) || !Number.isFinite(ch) || cw <= 0 || ch <= 0) continue;

            if (Math.round(cw) !== Math.round(dr.width) || Math.round(ch) !== Math.round(dr.height)) {
                const reportPath = document.written(uiTransform.index, '_contentSize') ? [uiTransform.index, '_contentSize'] : [compIndex];
                const label = node.address ?? node.name ?? 'Canvas';
                reporter.report(
                    DiagnosticCode.CANVAS_DESIGN_RESOLUTION_MISMATCH,
                    `Canvas "${label}" UITransform.contentSize [${cw}, ${ch}] != project designResolution [${dr.width}, ${dr.height}] (${dr.source}).`,
                    reportPath,
                );
            }
        }
    }
}

const KNOWN_COMPONENT_ALIASES: Readonly<Record<string, readonly string[]>> = {
    'cc.Camera': ['cc.Camera', 'Camera'],
    Camera: ['cc.Camera', 'Camera'],
};

function collectMetadataRequireComponents(
    cid: string,
    metadata?: MetadataView,
): string[] {
    const out: string[] = [];
    const seenClass = new Set<string>();
    const queue = [cid];
    while (queue.length > 0) {
        const cur = queue.shift()!;
        if (seenClass.has(cur)) continue;
        seenClass.add(cur);

        if (!metadata) continue;
        const found = metadata.getClass({ cid: cur });
        if (found.status !== 'ok') continue;
        const cls = found.value;
        const reqs = cls.editor?.requireComponent;
        if (Array.isArray(reqs)) {
            for (const req of reqs) {
                if (typeof req === 'string' && req.trim()) out.push(req.trim());
            }
        }
        if (typeof cls.base === 'string' && cls.base && !seenClass.has(cls.base)) {
            queue.push(cls.base);
        }
    }
    return out;
}

function requirementCid(required: string, metadata: MetadataView): string {
    const found = metadata.getClass({ cid: required });
    if (found.status === 'ok') return found.value.cid;
    const byName = metadata.typeCid(required);
    if (byName.status === 'ok') return byName.cid;
    return KNOWN_COMPONENT_ALIASES[required]?.[0] ?? required;
}

function expandTransitiveRequirements(
    initial: readonly string[],
    metadata: MetadataView,
): string[] {
    const ordered: string[] = [];
    const seen = new Set<string>();
    const queue = [...initial];
    while (queue.length > 0) {
        const req = requirementCid(queue.shift()!, metadata);
        if (seen.has(req)) continue;
        seen.add(req);
        ordered.push(req);
        for (const next of collectMetadataRequireComponents(req, metadata)) {
            if (!seen.has(next)) queue.push(next);
        }
    }
    return ordered;
}

function componentMatchesRequirement(
    compCid: string,
    required: string,
    metadata?: MetadataView,
): boolean {
    const candidates = new Set<string>([required]);
    if (KNOWN_COMPONENT_ALIASES[required]) {
        for (const alias of KNOWN_COMPONENT_ALIASES[required]) candidates.add(alias);
    }
    if (!required.includes('.')) candidates.add(`cc.${required}`);
    if (metadata) {
        const resolvedCid = metadata.typeCid(required);
        if (resolvedCid.status === 'ok') candidates.add(resolvedCid.cid);
        const resolvedName = metadata.typeName(required);
        if (resolvedName.status === 'ok') candidates.add(resolvedName.name);
    }

    const visited = new Set<string>();
    const queue = [compCid];
    while (queue.length > 0) {
        const cur = queue.shift()!;
        if (visited.has(cur)) continue;
        visited.add(cur);
        if (candidates.has(cur)) return true;
        if (cur.startsWith('cc.') && candidates.has(cur.slice(3))) return true;
        if (metadata) {
            const typeName = metadata.typeName(cur);
            if (typeName.status === 'ok' && candidates.has(typeName.name)) return true;
            const cls = metadata.getClass({ cid: cur });
            if (cls.status === 'ok') {
                if (cls.value.name && candidates.has(cls.value.name)) return true;
                if (cls.value.cid && candidates.has(cls.value.cid)) return true;
                if (cls.value.base && !visited.has(cls.value.base)) {
                    queue.push(cls.value.base);
                }
            }
        }
    }
    return false;
}

function hasUnresolvedBaseChain(compCid: string, metadata: MetadataView): boolean {
    const visited = new Set<string>();
    let cur: string | null | undefined = compCid;
    while (cur) {
        if (visited.has(cur)) return false;
        visited.add(cur);
        if (cur === 'cc.Component' || cur === 'cc.Object' || cur === 'CCObject') return false;
        let cls = metadata.getClass({ cid: cur });
        if (cls.status !== 'ok') {
            cls = metadata.getClass({ name: cur });
        }
        if (cls.status !== 'ok') return true;
        cur = cls.value.base;
    }
    return false;
}

/**
 * Validates `@requireComponent` declarations (from script/engine metadata) on every authored node.
 * Skips unexpanded prefab instances and nodes with incomplete metadata or unresolved sibling class chains. Emits `error` by default (including `cocos validate`), while the
 * build gate passes `{ severity: 'warning' }` for legacy JSON scenes.
 */
export function checkComponentRequirements(
    reporter: Reporter,
    tree: SceneTree,
    metadata?: MetadataView,
    _projectPath?: string,
    options?: { severity?: 'error' | 'warning' },
): void {
    if (!metadata || metadata.info.tier0Status !== 'ok') return;
    const { document } = reporter;
    const severity = options?.severity ?? 'error';

    for (const node of tree.nodes.values()) {
        if (node.index === document.rootIndex) continue;
        if (isInsidePrefabInstance(node)) continue;
        const nodeLabel = node.address ?? node.name ?? `node#${node.index}`;

        for (const comp of node.components) {
            const direct = collectMetadataRequireComponents(comp.cid, metadata);
            if (direct.length === 0) continue;
            const requiredList = expandTransitiveRequirements(direct, metadata);
            const typeName = metadata.typeName(comp.cid);
            const compName = typeName.status === 'ok' ? typeName.name : comp.cid;

            for (const req of requiredList) {
                const satisfied = node.components.some(other => componentMatchesRequirement(other.cid, req, metadata));
                if (satisfied) continue;
                const hasUnresolvedSibling = node.components.some(
                    other => other !== comp && hasUnresolvedBaseChain(other.cid, metadata),
                );
                if (hasUnresolvedSibling) continue;
                const found = metadata.getClass({ cid: req });
                const label = (found.status === 'ok' && found.value.name) || req;
                reporter.report(
                    DiagnosticCode.COMPONENT_REQUIREMENT_MISSING,
                    `Component ${compName} on node "${nodeLabel}" requires sibling component ${label} on the same node.`,
                    [comp.index],
                    'value',
                    { severity },
                );
            }
        }
    }
}

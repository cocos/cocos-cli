import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import * as assetDbManagerModule from '@cocos/asset-db/dist/libs/manager';
import assetConfig from '../../assets/asset-config';
import {
    compileTsceneSource,
    invalidateCompiledPrefabCache,
    invalidateLiveMetadata,
    tsceneTextToSave,
} from '../../assets/asset-handler/assets/scene/tscene';
import {
    dropLiveAliasIndex,
    invalidateMetaAliasCache,
} from '../../assets/asset-handler/utils/resolve-asset-references';
import { MetadataProvider, MetadataView } from '../../metadata';
import { AssetIndex, buildAssetIndex } from '../asset-index';
import { DiagnosticCode } from '../codes';
import { JsonObject } from '../common';
import { convertAssets } from '../convert';
import { sceneJsonToTscene } from '../encode';
import { semanticDifferences } from '../equivalence';
import { PrefabLoader } from '../prefab-tree';
import { validate } from '../validation';
import { parseYamlSubset } from '../yaml-subset';

const CLI_ROOT = resolve(__dirname, '../../../..');
const ENGINE_PATH = resolve(CLI_ROOT, 'packages/engine');

const UUID_GEM = '11111111-1111-4111-8111-111111111101';
const UUID_SWORD = '11111111-1111-4111-8111-111111111102';
const UUID_C = '11111111-1111-4111-8111-111111111103';
const UUID_B = '11111111-1111-4111-8111-111111111104';
const UUID_A = '11111111-1111-4111-8111-111111111105';
const UUID_SCENE = '11111111-1111-4111-8111-111111111106';
const UUID_SCRIPT = '11111111-1111-4111-8111-111111111107';

const PREFAB_ALIASES: Record<string, { uuid: string; url: string; alias: string }> = {
    Gem: { uuid: UUID_GEM, url: 'db://assets/Gem.tprefab', alias: 'prefab_gem' },
    Sword: { uuid: UUID_SWORD, url: 'db://assets/Sword.tprefab', alias: 'prefab_sword' },
    C: { uuid: UUID_C, url: 'db://assets/C.tprefab', alias: 'prefab_c' },
    B: { uuid: UUID_B, url: 'db://assets/B.tprefab', alias: 'prefab_b' },
    A: { uuid: UUID_A, url: 'db://assets/A.tprefab', alias: 'prefab_a' },
};

// Deterministic Mulberry32 PRNG
function makeRng(seed: number) {
    let a = seed >>> 0;
    const next = (): number => {
        a |= 0;
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    return {
        float: next,
        bool: (p = 0.5) => next() < p,
        int: (min: number, max: number) => min + Math.floor(next() * (max - min + 1)),
        pick: <T,>(arr: readonly T[]): T => arr[Math.floor(next() * arr.length)],
        shuffle: <T,>(arr: readonly T[]): T[] => {
            const out = [...arr];
            for (let i = out.length - 1; i > 0; i--) {
                const j = Math.floor(next() * (i + 1));
                [out[i], out[j]] = [out[j], out[i]];
            }
            return out;
        },
    };
}

type Rng = ReturnType<typeof makeRng>;
type FormatMode = 'anchored' | 'compact' | 'crlf' | 'compact-crlf' | 'zero-id';

interface CompSpec {
    key: string; // e.g. 'Label', 'Label~debug', 'BoxCollider', 'BoxCollider~2', 'Widget', 'AudioSource~sfx'
    id: string;
    props: Record<string, string>;
    empty?: boolean;
}

interface NodeSpec {
    path: string; // relative to prefab root, e.g. 'Mid', 'Mid/Leaf', 'Keep'
    id: string;
    props?: Record<string, string>;
    comps: CompSpec[];
    instance?: string; // prefab ref for nested instance node
}

interface InnerPrefabModel {
    name: string;
    nodes: NodeSpec[];
}

interface ProjectConfig {
    seed: number;
    layers: 2 | 3 | 4;
    formatMode: FormatMode;
    useAliasRef: boolean;
    hasSiblingInst: boolean;
    hasWrapper: boolean;
    hasDoubleWrapper: boolean;
    hasDupColliders: boolean;
    hasTaggedComp: boolean;
    hasWidgetOnMid: boolean;
    hasIntermNodeOverride: boolean;
    hasIntermCompOverride: boolean;
    hasIntermRemoveComp: boolean;
    hasIntermSameLayerReplace: boolean;
    hasIntermMount: boolean;
    hasIntermMountedComp: boolean;
    hasSceneNodeOverride: boolean;
    hasSceneMidOverride: boolean;
    hasSceneKeepOverride: boolean;
    hasSceneSiblingOverride: boolean;
    hasSceneCompOverride: boolean;
    hasSceneDupColliderOverride: boolean;
    hasSceneRemoveComp: boolean;
    sceneRemoveMapForm: boolean;
    hasSceneSameLayerReplace: boolean;
    hasSceneMountedCompOnMid: boolean;
    hasSceneMountedCompOnLeaf: boolean;
    hasSceneMountedSubtree: boolean;
    hasSceneMountedPrefab: boolean;
    hasSceneMountedContainerPrefab: boolean;
    hasSceneIntermMountOverride: boolean;
    hasHolderNodeRef: boolean;
    hasHolderCompRef: boolean;
    hasHolderColliderRef: boolean;
    hasHolderMountRef: boolean;
    hasHolderSwordRef: boolean;
    hasHolderRootRef: boolean;
    hasOverrideCrossRef: boolean;
    holderBeforeInst: boolean;
    mountBeforeOverride: boolean;
    zeroIdInnerPrefab: boolean;
    compactA: boolean;
}

type MutationName =
    | 'M1_DELETE_LEAF'
    | 'M2_DELETE_MID'
    | 'M3_UNWRAP_MID'
    | 'M4_RENAME_LEAF'
    | 'M4B_DOUBLE_RENAME_LEAF'
    | 'M5_RENAME_MID'
    | 'M6_RENAME_INST'
    | 'M7_MOVE_AND_CONFLICT_LEAF'
    | 'M7B_MOVE_AND_CONFLICT_MID'
    | 'M8_REPLACE_LABEL_FRESH_ID'
    | 'M8B_REPLACE_TAGGED_FRESH_ID'
    | 'M9_SWAP_DUPLICATE_COLLIDERS'
    | 'M10_DRAG_INTERMEDIATE_MOUNT'
    | 'M11_SAME_LAYER_REPLACE_IN_A'
    | 'M12_MUTATE_SWORD_RENAME_BLADE'
    | 'M12B_MUTATE_GEM_DELETE_FACET'
    | 'M13_UNRELATED_EDIT'
    | 'M14_RENAME_KEEP'
    | 'M15_DELETE_ADDED_IN_A'
    | 'M16_RETAG_LABEL_DEBUG';

interface FuzzFailure {
    seed: number;
    invariant: string;
    layers: number;
    formatMode: FormatMode;
    mutations: MutationName[];
    message: string;
    details?: string;
}

function renderPrefab(model: InnerPrefabModel, includeIds: boolean): string {
    const lines: string[] = ['format: tprefab', '', '.:', `  name: ${model.name}`];
    for (const node of model.nodes) {
        lines.push('');
        const hasBody =
            (includeIds && Boolean(node.id))
            || Boolean(node.instance)
            || Boolean(node.props && Object.keys(node.props).length > 0)
            || node.comps.length > 0;
        if (!hasBody) {
            lines.push(`${node.path}: {}`);
            continue;
        }
        lines.push(`${node.path}:`);
        if (node.instance) lines.push(`  instance: ${node.instance}`);
        if (includeIds && node.id) lines.push(`  id: ${node.id}`);
        if (node.props) {
            for (const [k, v] of Object.entries(node.props)) {
                lines.push(`  ${k}: ${v}`);
            }
        }
        for (const comp of node.comps) {
            const propEntries = Object.entries(comp.props);
            if (comp.empty && propEntries.length === 0) {
                if (includeIds && comp.id) lines.push(`  ${comp.key}: {id: ${comp.id}}`);
                else lines.push(`  ${comp.key}: {}`);
            } else {
                lines.push(`  ${comp.key}:`);
                if (includeIds && comp.id) lines.push(`    id: ${comp.id}`);
                for (const [pk, pv] of propEntries) {
                    lines.push(`    ${pk}: ${pv}`);
                }
            }
        }
    }
    lines.push('');
    return lines.join('\n');
}

function stripBlankLines(text: string): string {
    return `${text.split(/\r?\n/).filter(line => line.trim() !== '').join('\n')}\n`;
}

function applyFormatTransform(text: string, mode: FormatMode): string {
    let out = text;
    if (mode === 'compact' || mode === 'compact-crlf') {
        out = stripBlankLines(out);
    }
    if (mode === 'crlf' || mode === 'compact-crlf') {
        out = out.replace(/\r?\n/g, '\r\n');
    }
    return out;
}

function genConfig(seed: number, torture: boolean): { cfg: ProjectConfig; rng: Rng } {
    const rng = makeRng(seed * 2654435761 ^ 0x9e3779b9);
    const layers: 2 | 3 | 4 = torture
        ? (rng.bool(0.55) ? 4 : 3)
        : rng.pick([2, 3, 3, 4]);
    const formatMode: FormatMode = torture
        ? rng.pick(['compact', 'compact-crlf', 'crlf', 'anchored', 'zero-id'])
        : (rng.bool(0.55) ? 'anchored' : rng.pick(['compact', 'compact', 'crlf', 'compact-crlf', 'zero-id']));

    const hasWrapper = rng.bool(0.88);
    const hasDoubleWrapper = hasWrapper && rng.bool(0.28);
    const hasDupColliders = rng.bool(0.75);
    const hasTaggedComp = rng.bool(0.75);
    const hasInterm = layers >= 3;
    const hasIntermSameLayerReplace = hasInterm && rng.bool(0.22);
    const hasIntermRemoveComp = hasInterm && hasTaggedComp && rng.bool(0.25);
    const hasIntermMount = hasInterm && rng.bool(0.55);
    const hasSceneSameLayerReplace = !hasIntermSameLayerReplace && rng.bool(0.22);
    const hasSceneMountedSubtree = rng.bool(0.65);
    const hasSceneMountedPrefab = rng.bool(0.55);
    const hasSceneMountedContainerPrefab = rng.bool(0.35);

    const cfg: ProjectConfig = {
        seed,
        layers,
        formatMode,
        useAliasRef: rng.bool(0.5),
        hasSiblingInst: layers >= 3 && rng.bool(0.55),
        hasWrapper,
        hasDoubleWrapper,
        hasDupColliders,
        hasTaggedComp,
        hasWidgetOnMid: hasWrapper && rng.bool(0.6),
        hasIntermNodeOverride: hasInterm && rng.bool(0.5),
        hasIntermCompOverride: hasInterm && !hasIntermSameLayerReplace && rng.bool(0.45),
        hasIntermRemoveComp,
        hasIntermSameLayerReplace,
        hasIntermMount,
        hasIntermMountedComp: hasInterm && rng.bool(0.35),
        hasSceneNodeOverride: rng.bool(0.85),
        hasSceneMidOverride: hasWrapper && rng.bool(0.5),
        hasSceneKeepOverride: rng.bool(0.75),
        hasSceneSiblingOverride: layers >= 3 && rng.bool(0.4),
        hasSceneCompOverride: !hasSceneSameLayerReplace && !hasIntermSameLayerReplace && rng.bool(0.8),
        hasSceneDupColliderOverride: hasDupColliders && rng.bool(0.75),
        hasSceneRemoveComp: hasTaggedComp && !hasIntermRemoveComp && rng.bool(0.6),
        sceneRemoveMapForm: rng.bool(0.4),
        hasSceneSameLayerReplace,
        hasSceneMountedCompOnMid: hasWrapper && rng.bool(0.45),
        hasSceneMountedCompOnLeaf: rng.bool(0.45),
        hasSceneMountedSubtree,
        hasSceneMountedPrefab,
        hasSceneMountedContainerPrefab,
        hasSceneIntermMountOverride: hasIntermMount && rng.bool(0.6),
        hasHolderNodeRef: rng.bool(0.75),
        hasHolderCompRef: !hasSceneSameLayerReplace && !hasIntermSameLayerReplace && rng.bool(0.65),
        hasHolderColliderRef: hasDupColliders && rng.bool(0.55),
        hasHolderMountRef: hasSceneMountedSubtree && rng.bool(0.55),
        hasHolderSwordRef: hasSceneMountedPrefab && rng.bool(0.55),
        hasHolderRootRef: rng.bool(0.4),
        hasOverrideCrossRef: rng.bool(0.45),
        holderBeforeInst: rng.bool(0.35),
        mountBeforeOverride: rng.bool(0.35),
        zeroIdInnerPrefab: rng.bool(0.15),
        compactA: hasInterm && rng.bool(0.3),
    };
    return { cfg, rng };
}

function prefabRef(name: keyof typeof PREFAB_ALIASES, useAlias: boolean): string {
    const info = PREFAB_ALIASES[name];
    return useAlias ? `asset://${info.alias}` : info.url;
}

function buildGemModel(): InnerPrefabModel {
    return {
        name: 'Gem',
        nodes: [
            {
                path: 'Facet',
                id: 'f_facet_01',
                comps: [
                    { key: 'Label', id: 'f_facet_lbl', props: { string: '"gem"' } },
                ],
            },
        ],
    };
}

function buildSwordModel(useAlias: boolean): InnerPrefabModel {
    return {
        name: 'Sword',
        nodes: [
            {
                path: 'Blade',
                id: 'f_blade_01',
                comps: [
                    { key: 'Label', id: 'f_blade_lbl', props: { string: '"steel"' } },
                    { key: 'Widget', id: 'f_blade_wgt', props: {}, empty: true },
                ],
            },
            {
                path: 'GemInst',
                id: 'f_gem_inst',
                instance: prefabRef('Gem', useAlias),
                comps: [],
            },
        ],
    };
}

function buildInnerModel(cfg: ProjectConfig, name: string): InnerPrefabModel {
    const nodes: NodeSpec[] = [];
    nodes.push({
        path: 'Keep',
        id: 'f_keep_01',
        comps: [
            { key: 'Label', id: 'f_keep_lbl', props: { string: '"keepInit"' } },
            ...(cfg.hasOverrideCrossRef ? [{ key: 'RefBinder', id: 'f_keep_ref', props: {}, empty: true }] : []),
        ],
    });

    const midPrefix = cfg.hasWrapper
        ? (cfg.hasDoubleWrapper ? 'Wrap/Mid' : 'Mid')
        : '';

    if (cfg.hasDoubleWrapper) {
        nodes.push({
            path: 'Wrap',
            id: 'f_wrap_01',
            comps: [],
        });
    }
    if (cfg.hasWrapper) {
        nodes.push({
            path: midPrefix,
            id: 'f_mid_01',
            comps: cfg.hasWidgetOnMid ? [{ key: 'Widget', id: 'f_mid_wgt', props: {}, empty: true }] : [],
        });
    }

    const leafPath = midPrefix ? `${midPrefix}/Leaf` : 'Leaf';
    const leafComps: CompSpec[] = [
        { key: 'Label', id: 'f_leaf_lbl', props: { string: '"fromInner"', fontSize: '20' } },
    ];
    if (cfg.hasTaggedComp) {
        leafComps.push({ key: 'Label~debug', id: 'f_leaf_dbg', props: { string: '"dbg"' } });
        leafComps.push({ key: 'AudioSource~sfx', id: 'f_leaf_sfx', props: { volume: '0.5' } });
    }
    if (cfg.hasDupColliders) {
        leafComps.push({ key: 'BoxCollider', id: 'f_box_a', props: { size: '[1, 1, 1]' } });
        leafComps.push({ key: 'BoxCollider~2', id: 'f_box_b', props: { size: '[2, 2, 2]' } });
    }
    nodes.push({
        path: leafPath,
        id: 'f_leaf_01',
        comps: leafComps,
    });
    return { name, nodes };
}

interface MidPrefabTextSpec {
    text: string;
    addedInAPath?: string;
}

function buildFourLayerB(cfg: ProjectConfig): string {
    const cRef = prefabRef('C', cfg.useAliasRef);
    const lines: string[] = [
        'format: tprefab',
        '',
        '.:',
        '  name: PrefabB',
        '',
        'InstC:',
        `  instance: ${cRef}`,
        '  id: f_inst_c1',
    ];
    if (cfg.hasSiblingInst) {
        lines.push('', 'InstC2:', `  instance: ${cRef}`, '  id: f_inst_c2');
    }
    lines.push('');
    return lines.join('\n');
}

function buildPrefabA(cfg: ProjectConfig, midRel: string, leafRel: string): MidPrefabTextSpec {
    const childRef = prefabRef('B', cfg.useAliasRef);
    const instPrefix = cfg.layers === 4 ? 'InstB/InstC' : 'InstB';
    const fullMid = midRel ? `${instPrefix}/${midRel}` : instPrefix;
    const fullLeaf = `${instPrefix}/${leafRel}`;
    const lines: string[] = [
        'format: tprefab',
        '',
        '.:',
        '  name: PrefabA',
        '',
        'InstB:',
        `  instance: ${childRef}`,
        '  id: f_inst_b1',
    ];
    if (cfg.hasSiblingInst) {
        lines.push('', 'InstB2:', `  instance: ${childRef}`, '  id: f_inst_b2');
    }

    const leafOverrideLines: string[] = [];
    if (cfg.hasIntermNodeOverride) {
        leafOverrideLines.push('  position: [3, 4, 5]');
    }
    if (cfg.hasIntermSameLayerReplace) {
        const remList = cfg.hasTaggedComp ? '[Label, Label~debug]' : '[Label]';
        leafOverrideLines.push(`  -Components: ${remList}`);
        leafOverrideLines.push('  +Label:');
        leafOverrideLines.push('    string: "fromAReplaced"');
    } else {
        if (cfg.hasIntermRemoveComp) {
            leafOverrideLines.push('  -Components: [Label~debug]');
        }
        if (cfg.hasIntermCompOverride) {
            leafOverrideLines.push('  Label:');
            leafOverrideLines.push('    string: "fromA"');
        }
    }
    if (cfg.hasIntermMountedComp) {
        leafOverrideLines.push('  +AudioSource~fromA:');
        leafOverrideLines.push('    volume: 0.4');
    }
    if (leafOverrideLines.length > 0) {
        lines.push('', `${fullLeaf}:`, ...leafOverrideLines);
    }

    let addedInAPath: string | undefined;
    if (cfg.hasIntermMount) {
        const mountParent = cfg.hasWrapper ? fullMid : instPrefix;
        addedInAPath = `${mountParent}/AddedInA`;
        lines.push(
            '',
            `+${addedInAPath}:`,
            '  id: f_added_a1',
            '  position: [7, 8, 0]',
            '',
            `${addedInAPath}/AddedChild:`,
            '  id: f_added_a1_child',
            '  position: [1, 0, 0]',
        );
    }
    lines.push('');
    return { text: lines.join('\n'), addedInAPath };
}

interface SceneExpectedMarkers {
    mountedNodeNames: string[]; // node basenames/segments that must survive save & --fix
    mountedCompKeys: string[]; // mounted +Comp keys that must survive save & --fix
    leafRel: string;
    midRel: string;
    topInst: string;
    innerInstPrefix: string; // e.g. 'InstB' (2L), 'InstA/InstB' (3L), 'InstA/InstB/InstC' (4L)
    siblingInnerPrefix?: string;
    addedInAScenePath?: string;
}

function buildSceneSugar(cfg: ProjectConfig, midRel: string, leafRel: string, addedInAPath?: string): { text: string; markers: SceneExpectedMarkers } {
    const topInst = cfg.layers === 2 ? 'InstB' : 'InstA';
    const topPrefab = cfg.layers === 2 ? prefabRef('B', cfg.useAliasRef) : prefabRef('A', cfg.useAliasRef);
    const swordRef = prefabRef('Sword', cfg.useAliasRef);

    const innerInstPrefix =
        cfg.layers === 2 ? 'InstB'
            : cfg.layers === 3 ? 'InstA/InstB'
                : 'InstA/InstB/InstC';
    const siblingInnerPrefix =
        !cfg.hasSiblingInst ? undefined
            : cfg.layers === 3 ? 'InstA/InstB2'
                : 'InstA/InstB2/InstC';

    const leafPath = `${innerInstPrefix}/${leafRel}`;
    const midPath = midRel ? `${innerInstPrefix}/${midRel}` : innerInstPrefix;
    const keepPath = `${innerInstPrefix}/Keep`;
    const mountHost = cfg.hasWrapper ? midPath : innerInstPrefix;
    const addedInAScenePath = addedInAPath ? `InstA/${addedInAPath}` : undefined;

    const mountedNodeNames: string[] = [];
    const mountedCompKeys: string[] = [];

    const blocks: string[] = [];

    // Canvas (always present for Invariant 2 save test)
    blocks.push(['Canvas:', '  position: [0, 0, 0]'].join('\n'));

    // Holder block (may be placed before or after Inst)
    const holderLines: string[] = [];
    const refBinderProps: string[] = [];
    if (cfg.hasHolderNodeRef) {
        refBinderProps.push(`    nodeRef: {$ref: {node: ${leafPath}}}`);
    }
    if (cfg.hasHolderRootRef) {
        refBinderProps.push(`    nodeRef2: {$ref: {node: ${topInst}}}`);
    }
    if (cfg.hasHolderCompRef) {
        refBinderProps.push(`    labelRef: {$ref: {node: ${leafPath}, component: Label}}`);
    }
    if (cfg.hasHolderColliderRef) {
        refBinderProps.push(`    boxRef: {$ref: {node: ${leafPath}, component: BoxCollider, occurrence: 2}}`);
    }
    if (refBinderProps.length > 0) {
        holderLines.push('  RefBinder:', ...refBinderProps);
    }
    if (cfg.hasHolderMountRef) {
        holderLines.push('  Widget:', `    target: {$ref: {node: ${mountHost}/Extra/Sub}}`);
    }
    if (cfg.hasHolderSwordRef) {
        holderLines.push('  Button:', `    target: {$ref: {node: ${mountHost}/SwordInst/Blade}}`);
        holderLines.push('  EditBox:', `    textLabel: {$ref: {node: ${mountHost}/SwordInst/GemInst/Facet, component: Label}}`);
    }
    const holderBlock = holderLines.length > 0 ? ['Holder:', ...holderLines].join('\n') : '';

    if (cfg.holderBeforeInst && holderBlock) {
        blocks.push(holderBlock);
    }

    // Top prefab instance
    blocks.push([`${topInst}:`, `  instance: ${topPrefab}`].join('\n'));

    // Build mount blocks
    const mountBlocks: string[] = [];
    if (cfg.hasSceneMountedSubtree) {
        mountedNodeNames.push('Extra', 'Extra/Sub', 'Extra/Sub/Deep');
        mountBlocks.push(
            [`+${mountHost}/Extra:`, '  position: [0, 5, 0]'].join('\n'),
            [`${mountHost}/Extra/Sub:`, '  position: [1, 2, 0]'].join('\n'),
            `${mountHost}/Extra/Sub/Deep: {}`,
        );
    }
    if (cfg.hasSceneMountedPrefab) {
        mountedNodeNames.push('SwordInst');
        mountBlocks.push(
            [`+${mountHost}/SwordInst:`, `  instance: ${swordRef}`].join('\n'),
            [
                `${mountHost}/SwordInst/Blade:`,
                '  Label:',
                '    string: "flame"',
                '  -Components: [Widget]',
            ].join('\n'),
            [
                `${mountHost}/SwordInst/GemInst/Facet:`,
                '  Label:',
                '    string: "ruby"',
            ].join('\n'),
        );
    }
    if (cfg.hasSceneMountedContainerPrefab) {
        mountedNodeNames.push('Box', 'Box/SubSword');
        mountBlocks.push(
            `+${mountHost}/Box: {}`,
            [`${mountHost}/Box/SubSword:`, `  instance: ${swordRef}`].join('\n'),
            [
                `${mountHost}/Box/SubSword/Blade:`,
                '  Label:',
                '    string: "ice"',
            ].join('\n'),
        );
    }

    // Build override blocks
    const overrideBlocks: string[] = [];

    if (cfg.hasSceneKeepOverride || cfg.hasOverrideCrossRef) {
        const keepLines = [`${keepPath}:`];
        if (cfg.hasSceneKeepOverride) {
            keepLines.push('  Label:', '    string: "keepFromScene"');
        }
        if (cfg.hasOverrideCrossRef) {
            const targetRef = siblingInnerPrefix ? `${siblingInnerPrefix}/${leafRel}` : leafPath;
            keepLines.push('  RefBinder:', `    nodeRef: {$ref: {node: ${targetRef}}}`);
        }
        overrideBlocks.push(keepLines.join('\n'));
    }

    if (cfg.hasWrapper && (cfg.hasSceneMidOverride || cfg.hasSceneMountedCompOnMid)) {
        const midLines = [`${midPath}:`];
        if (cfg.hasSceneMidOverride) {
            midLines.push('  position: [2, 3, 4]');
        }
        if (cfg.hasSceneMountedCompOnMid) {
            mountedCompKeys.push('+AudioSource');
            midLines.push('  +AudioSource:', '    volume: 0.75');
        }
        overrideBlocks.push(midLines.join('\n'));
    }

    const leafLines: string[] = [];
    if (cfg.hasSceneNodeOverride) {
        leafLines.push('  active: false');
    }
    if (cfg.hasSceneSameLayerReplace) {
        mountedCompKeys.push('+Label');
        const needRemoveDebug = cfg.hasTaggedComp && !cfg.hasIntermRemoveComp;
        leafLines.push(needRemoveDebug ? '  -Components: [Label, Label~debug]' : '  -Components: [Label]');
        leafLines.push('  +Label:', '    string: "sceneLocal"');
    } else {
        if (cfg.hasSceneRemoveComp) {
            leafLines.push('  -Components: [Label~debug]');
        }
        if (cfg.hasSceneCompOverride) {
            leafLines.push('  Label:', '    string: "fromScene"', '    fontSize: 32');
        }
    }
    if (cfg.hasSceneDupColliderOverride) {
        leafLines.push(
            '  BoxCollider:',
            '    size: [10, 10, 10]',
            '    center: [1, 0, 0]',
            '  BoxCollider~2:',
            '    size: [20, 20, 20]',
        );
    }
    if (cfg.hasSceneMountedCompOnLeaf) {
        mountedCompKeys.push('+AudioSource~scene');
        leafLines.push('  +AudioSource~scene:', '    volume: 0.25');
    }
    if (leafLines.length > 0) {
        overrideBlocks.push([`${leafPath}:`, ...leafLines].join('\n'));
    }

    if (siblingInnerPrefix && cfg.hasSceneSiblingOverride) {
        overrideBlocks.push([
            `${siblingInnerPrefix}/${leafRel}:`,
            '  active: false',
            '  Label:',
            '    string: "siblingScene"',
        ].join('\n'));
    }

    if (addedInAScenePath && cfg.hasSceneIntermMountOverride) {
        overrideBlocks.push([
            `${addedInAScenePath}:`,
            '  active: false',
        ].join('\n'));
    }

    if (cfg.mountBeforeOverride) {
        blocks.push(...mountBlocks, ...overrideBlocks);
    } else {
        blocks.push(...overrideBlocks, ...mountBlocks);
    }

    if (!cfg.holderBeforeInst && holderBlock) {
        blocks.push(holderBlock);
    }

    const text = ['format: tscene', '', '.:', '  name: Main', '', ...blocks.flatMap(b => [b, ''])].join('\n');
    return {
        text,
        markers: {
            mountedNodeNames,
            mountedCompKeys,
            leafRel,
            midRel,
            topInst,
            innerInstPrefix,
            siblingInnerPrefix,
            addedInAScenePath,
        },
    };
}

interface MutatedState {
    gem: InnerPrefabModel;
    sword: InnerPrefabModel;
    inner: InnerPrefabModel;
    bFourLayerText?: string;
    aText?: string;
    mutatedFiles: Set<'Gem' | 'Sword' | 'C' | 'B' | 'A'>;
    appliedMutations: MutationName[];
    expectSceneBrokenOrConflict: boolean;
    expectAnyPathChange: boolean;
    innerRenamedOrMoved: boolean;
}

function chooseAndApplyMutations(
    cfg: ProjectConfig,
    rng: Rng,
    gemBase: InnerPrefabModel,
    swordBase: InnerPrefabModel,
    innerBase: InnerPrefabModel,
    bFourLayerBase: string | undefined,
    aBase: string | undefined,
    markers: SceneExpectedMarkers,
): MutatedState {
    const gem: InnerPrefabModel = JSON.parse(JSON.stringify(gemBase));
    const sword: InnerPrefabModel = JSON.parse(JSON.stringify(swordBase));
    const inner: InnerPrefabModel = JSON.parse(JSON.stringify(innerBase));
    let bFourLayerText = bFourLayerBase;
    let aText = aBase;
    const mutatedFiles = new Set<'Gem' | 'Sword' | 'C' | 'B' | 'A'>();
    const innerKey: 'B' | 'C' = cfg.layers === 4 ? 'C' : 'B';

    const candidates: MutationName[] = [
        'M1_DELETE_LEAF',
        'M4_RENAME_LEAF',
        'M4B_DOUBLE_RENAME_LEAF',
        'M7_MOVE_AND_CONFLICT_LEAF',
        'M8_REPLACE_LABEL_FRESH_ID',
        'M13_UNRELATED_EDIT',
        'M14_RENAME_KEEP',
    ];
    if (cfg.hasWrapper) {
        candidates.push('M2_DELETE_MID', 'M3_UNWRAP_MID', 'M5_RENAME_MID', 'M7B_MOVE_AND_CONFLICT_MID');
    }
    if (cfg.layers >= 3) {
        candidates.push('M6_RENAME_INST', 'M11_SAME_LAYER_REPLACE_IN_A');
    }
    if (cfg.hasTaggedComp) {
        candidates.push('M8B_REPLACE_TAGGED_FRESH_ID', 'M16_RETAG_LABEL_DEBUG');
    }
    if (cfg.hasDupColliders) {
        candidates.push('M9_SWAP_DUPLICATE_COLLIDERS');
    }
    if (cfg.hasIntermMount) {
        candidates.push('M10_DRAG_INTERMEDIATE_MOUNT', 'M15_DELETE_ADDED_IN_A');
    }
    if (cfg.hasSceneMountedPrefab || cfg.hasSceneMountedContainerPrefab) {
        candidates.push('M12_MUTATE_SWORD_RENAME_BLADE', 'M12B_MUTATE_GEM_DELETE_FACET');
    }

    const count = rng.int(1, 3);
    const chosen: MutationName[] = [];
    const shuffled = rng.shuffle(candidates);

    const midGroup = new Set<MutationName>(['M2_DELETE_MID', 'M3_UNWRAP_MID', 'M5_RENAME_MID', 'M7B_MOVE_AND_CONFLICT_MID']);
    const leafGroup = new Set<MutationName>(['M1_DELETE_LEAF', 'M4_RENAME_LEAF', 'M4B_DOUBLE_RENAME_LEAF', 'M7_MOVE_AND_CONFLICT_LEAF']);
    const addedGroup = new Set<MutationName>(['M10_DRAG_INTERMEDIATE_MOUNT', 'M15_DELETE_ADDED_IN_A']);

    for (const m of shuffled) {
        if (chosen.length >= count) break;
        if (midGroup.has(m) && chosen.some(c => midGroup.has(c))) continue;
        if (leafGroup.has(m) && chosen.some(c => leafGroup.has(c))) continue;
        if (addedGroup.has(m) && chosen.some(c => addedGroup.has(c))) continue;
        // Don't combine M2_DELETE_MID with leaf/comp mutations on the deleted subtree
        if (m === 'M2_DELETE_MID' && chosen.some(c => leafGroup.has(c) || c.startsWith('M8') || c === 'M9_SWAP_DUPLICATE_COLLIDERS' || c === 'M16_RETAG_LABEL_DEBUG')) continue;
        if (chosen.includes('M2_DELETE_MID') && (leafGroup.has(m) || m.startsWith('M8') || m === 'M9_SWAP_DUPLICATE_COLLIDERS' || m === 'M16_RETAG_LABEL_DEBUG')) continue;
        if (m === 'M1_DELETE_LEAF' && chosen.some(c => c.startsWith('M8') || c === 'M9_SWAP_DUPLICATE_COLLIDERS' || c === 'M16_RETAG_LABEL_DEBUG')) continue;
        if (chosen.includes('M1_DELETE_LEAF') && (m.startsWith('M8') || m === 'M9_SWAP_DUPLICATE_COLLIDERS' || m === 'M16_RETAG_LABEL_DEBUG')) continue;
        chosen.push(m);
    }

    let expectSceneBrokenOrConflict = false;
    let expectAnyPathChange = false;
    let innerRenamedOrMoved = false;

    // Helpers to locate current Mid and Leaf in `inner`
    const findMid = () => inner.nodes.find(n => n.id === 'f_mid_01');
    const findLeaf = () => inner.nodes.find(n => n.id === 'f_leaf_01');
    const findKeep = () => inner.nodes.find(n => n.id === 'f_keep_01');

    const hasHolder = cfg.hasHolderNodeRef || cfg.hasHolderCompRef || cfg.hasHolderColliderRef;
    const isZeroId = cfg.formatMode === 'zero-id';
    const instRenamed = chosen.includes('M6_RENAME_INST');
    const midRenamed = chosen.includes('M5_RENAME_MID');
    const sceneTouchesLeaf =
        cfg.hasSceneNodeOverride || cfg.hasSceneCompOverride || (cfg.hasDupColliders && cfg.hasSceneDupColliderOverride)
        || (cfg.hasTaggedComp && cfg.hasSceneRemoveComp) || (cfg.hasTaggedComp && cfg.hasSceneSameLayerReplace)
        || cfg.hasSceneMountedCompOnLeaf
        || (cfg.hasSiblingInst && cfg.hasSceneSiblingOverride)
        || (hasHolder && (cfg.hasHolderNodeRef || cfg.hasHolderCompRef || (cfg.hasDupColliders && cfg.hasHolderColliderRef)))
        || (cfg.hasSiblingInst && cfg.hasOverrideCrossRef);
    const sceneTouchesMid =
        cfg.hasWrapper && (
            cfg.hasSceneMidOverride || cfg.hasSceneMountedCompOnMid || cfg.hasSceneMountedSubtree
            || cfg.hasSceneMountedPrefab || cfg.hasSceneMountedContainerPrefab
        );

    for (const mut of chosen) {
        switch (mut) {
            case 'M1_DELETE_LEAF': {
                const leaf = findLeaf();
                if (leaf) {
                    inner.nodes = inner.nodes.filter(n => n !== leaf);
                    mutatedFiles.add(innerKey);
                    if (sceneTouchesLeaf) expectSceneBrokenOrConflict = true;
                }
                break;
            }
            case 'M2_DELETE_MID': {
                const mid = findMid();
                if (mid) {
                    const prefix = `${mid.path}/`;
                    inner.nodes = inner.nodes.filter(n => n.path !== mid.path && !n.path.startsWith(prefix));
                    mutatedFiles.add(innerKey);
                    if (sceneTouchesMid || sceneTouchesLeaf) expectSceneBrokenOrConflict = true;
                }
                break;
            }
            case 'M3_UNWRAP_MID': {
                const mid = findMid();
                if (mid) {
                    const parentPrefix = mid.path.includes('/') ? mid.path.slice(0, mid.path.lastIndexOf('/')) : '';
                    const oldPrefix = `${mid.path}/`;
                    inner.nodes = inner.nodes
                        .filter(n => n.id !== 'f_mid_01')
                        .map(n => n.path.startsWith(oldPrefix)
                            ? { ...n, path: parentPrefix ? `${parentPrefix}/${n.path.slice(oldPrefix.length)}` : n.path.slice(oldPrefix.length) }
                            : n);
                    mutatedFiles.add(innerKey);
                    expectAnyPathChange = true;
                    innerRenamedOrMoved = true;
                    if (sceneTouchesMid) expectSceneBrokenOrConflict = true;
                }
                break;
            }
            case 'M4_RENAME_LEAF': {
                const leaf = findLeaf();
                if (leaf) {
                    leaf.path = leaf.path.replace(/\/Leaf$/, '/LeafV2').replace(/^Leaf$/, 'LeafV2');
                    mutatedFiles.add(innerKey);
                    expectAnyPathChange = true;
                    innerRenamedOrMoved = true;
                }
                break;
            }
            case 'M4B_DOUBLE_RENAME_LEAF': {
                const leaf = findLeaf();
                if (leaf) {
                    leaf.path = leaf.path.replace(/\/Leaf$/, '/LeafRenamedFinal').replace(/^Leaf$/, 'LeafRenamedFinal');
                    mutatedFiles.add(innerKey);
                    expectAnyPathChange = true;
                    innerRenamedOrMoved = true;
                }
                break;
            }
            case 'M5_RENAME_MID': {
                const mid = findMid();
                if (mid) {
                    const oldPath = mid.path;
                    const newPath = oldPath.replace(/Mid$/, 'MidV2');
                    for (const n of inner.nodes) {
                        if (n.path === oldPath) n.path = newPath;
                        else if (n.path.startsWith(`${oldPath}/`)) n.path = `${newPath}${n.path.slice(oldPath.length)}`;
                    }
                    mutatedFiles.add(innerKey);
                    expectAnyPathChange = true;
                    innerRenamedOrMoved = true;
                }
                break;
            }
            case 'M6_RENAME_INST': {
                if (cfg.layers === 4 && bFourLayerText && rng.bool(0.5)) {
                    bFourLayerText = bFourLayerText.replace(/^InstC:/m, 'InstCV2:');
                    mutatedFiles.add('B');
                } else if (aText) {
                    aText = aText
                        .replace(/^InstB:/m, 'InstBV2:')
                        .replace(/^(\+?)InstB\//gm, '$1InstBV2/');
                    mutatedFiles.add('A');
                }
                expectAnyPathChange = true;
                innerRenamedOrMoved = true;
                break;
            }
            case 'M7_MOVE_AND_CONFLICT_LEAF': {
                const leaf = findLeaf();
                if (leaf) {
                    const oldPath = leaf.path;
                    // Add Top container + move old Leaf to Top/MovedLeaf keeping its fileIds
                    if (!inner.nodes.some(n => n.path === 'Top')) {
                        inner.nodes.push({ path: 'Top', id: 'f_top_01', comps: [] });
                    }
                    leaf.path = 'Top/MovedLeaf';
                    // Create brand-new impostor at oldPath with brand-new IDs
                    inner.nodes.push({
                        path: oldPath,
                        id: 'f_impostor_leaf_999',
                        comps: [
                            { key: 'Label', id: 'f_impostor_lbl_999', props: { string: '"impostor"' } },
                            ...(cfg.hasTaggedComp ? [{ key: 'Label~debug', id: 'f_impostor_dbg_999', props: { string: '"impDbg"' } }] : []),
                            ...(cfg.hasDupColliders ? [
                                { key: 'BoxCollider', id: 'f_impostor_box_a', props: { size: '[5, 5, 5]' } },
                                { key: 'BoxCollider~2', id: 'f_impostor_box_b', props: { size: '[6, 6, 6]' } },
                            ] : []),
                        ],
                    });
                    mutatedFiles.add(innerKey);
                    innerRenamedOrMoved = true;
                    // v1 Item 1.2: unique same-kind id match after move + same-name recreate downgrades to OVERRIDE_PATH_STALE warning in strict & tolerant modes.
                }
                break;
            }
            case 'M7B_MOVE_AND_CONFLICT_MID': {
                const mid = findMid();
                if (mid) {
                    const oldMidPath = mid.path;
                    const oldPrefix = `${oldMidPath}/`;
                    if (!inner.nodes.some(n => n.path === 'Top')) {
                        inner.nodes.push({ path: 'Top', id: 'f_top_01', comps: [] });
                    }
                    const newMidPath = 'Top/MovedMid';
                    for (const n of inner.nodes) {
                        if (n.path === oldMidPath) n.path = newMidPath;
                        else if (n.path.startsWith(oldPrefix)) n.path = `${newMidPath}/${n.path.slice(oldPrefix.length)}`;
                    }
                    inner.nodes.push({
                        path: oldMidPath,
                        id: 'f_impostor_mid_999',
                        comps: cfg.hasWidgetOnMid ? [{ key: 'Widget', id: 'f_impostor_mid_wgt', props: {}, empty: true }] : [],
                    });
                    mutatedFiles.add(innerKey);
                    innerRenamedOrMoved = true;
                    // v1 Item 1.2: unique same-kind id match after move + same-name recreate downgrades to OVERRIDE_PATH_STALE warning in strict & tolerant modes.
                }
                break;
            }
            case 'M8_REPLACE_LABEL_FRESH_ID': {
                const leaf = findLeaf();
                const lbl = leaf?.comps.find(c => c.key === 'Label');
                if (lbl) {
                    lbl.id = 'f_brand_new_lbl_999';
                    lbl.props.string = '"freshLabel"';
                    mutatedFiles.add(innerKey);
                    innerRenamedOrMoved = true;
                    if (!isZeroId && (cfg.hasSceneCompOverride || (cfg.hasTaggedComp && cfg.hasSceneSameLayerReplace) || (cfg.hasSiblingInst && cfg.hasSceneSiblingOverride) || cfg.hasHolderCompRef)) {
                        expectSceneBrokenOrConflict = true;
                    }
                }
                break;
            }
            case 'M8B_REPLACE_TAGGED_FRESH_ID': {
                const leaf = findLeaf();
                const dbg = leaf?.comps.find(c => c.key === 'Label~debug');
                if (dbg) {
                    dbg.id = 'f_brand_new_dbg_999';
                    dbg.props.string = '"freshDbg"';
                    mutatedFiles.add(innerKey);
                    innerRenamedOrMoved = true;
                    if (!isZeroId && cfg.hasTaggedComp && !cfg.hasIntermRemoveComp && !cfg.hasIntermSameLayerReplace && (cfg.hasSceneRemoveComp || cfg.hasSceneSameLayerReplace)) expectSceneBrokenOrConflict = true;
                }
                break;
            }
            case 'M9_SWAP_DUPLICATE_COLLIDERS': {
                const leaf = findLeaf();
                if (leaf) {
                    const idxA = leaf.comps.findIndex(c => c.key === 'BoxCollider');
                    const idxB = leaf.comps.findIndex(c => c.key === 'BoxCollider~2');
                    if (idxA !== -1 && idxB !== -1) {
                        const compA = leaf.comps[idxA];
                        const compB = leaf.comps[idxB];
                        compA.key = 'BoxCollider~2';
                        compB.key = 'BoxCollider';
                        leaf.comps[idxA] = compB;
                        leaf.comps[idxB] = compA;
                        mutatedFiles.add(innerKey);
                        expectAnyPathChange = true;
                        innerRenamedOrMoved = true;
                    }
                }
                break;
            }
            case 'M10_DRAG_INTERMEDIATE_MOUNT': {
                if (aText && markers.addedInAScenePath) {
                    const oldAddedRel = markers.addedInAScenePath.replace(/^InstA\//, '');
                    // Remove `+.../AddedInA:` and its parentId, move to root `AddedInA:` keeping its id!
                    aText = aText
                        .replace(new RegExp(`^\\+${escapeRegExp(oldAddedRel)}:\\r?\\n(?:  parentId:[^\\r\\n]*\\r?\\n)?`, 'm'), 'AddedInA:\n')
                        .replace(new RegExp(`^${escapeRegExp(oldAddedRel)}/AddedChild:`, 'm'), 'AddedInA/AddedChild:');
                    mutatedFiles.add('A');
                    expectAnyPathChange = true;
                    innerRenamedOrMoved = true;
                }
                break;
            }
            case 'M11_SAME_LAYER_REPLACE_IN_A': {
                if (
                    aText
                    && !cfg.hasIntermSameLayerReplace
                    && !cfg.hasIntermNodeOverride
                    && !cfg.hasIntermCompOverride
                    && !cfg.hasIntermRemoveComp
                    && !cfg.hasIntermMountedComp
                ) {
                    const instBName = /^InstBV2:/m.test(aText) ? 'InstBV2' : 'InstB';
                    const instCName = bFourLayerText && /^InstCV2:/m.test(bFourLayerText) ? 'InstCV2' : 'InstC';
                    const instPrefix = cfg.layers === 4 ? `${instBName}/${instCName}` : instBName;
                    const curLeaf = findLeaf();
                    const fullLeaf = `${instPrefix}/${curLeaf ? curLeaf.path : markers.leafRel}`;
                    const blockRe = new RegExp(`^${escapeRegExp(fullLeaf)}:\\r?\\n`, 'm');
                    if (curLeaf && !blockRe.test(aText)) {
                        const rem = cfg.hasTaggedComp ? '[Label, Label~debug]' : '[Label]';
                        aText = `${aText.trimEnd()}\n\n${fullLeaf}:\n  -Components: ${rem}\n  +Label:\n    string: "replacedInA"\n`;
                        mutatedFiles.add('A');
                        innerRenamedOrMoved = true;
                        if (cfg.hasSceneCompOverride || cfg.hasSceneSameLayerReplace || cfg.hasHolderCompRef || cfg.hasSceneRemoveComp) {
                            expectSceneBrokenOrConflict = true;
                        }
                    }
                }
                break;
            }
            case 'M12_MUTATE_SWORD_RENAME_BLADE': {
                const blade = sword.nodes.find(n => n.id === 'f_blade_01');
                if (blade) {
                    blade.path = 'BladeV2';
                    mutatedFiles.add('Sword');
                    expectAnyPathChange = true;
                    innerRenamedOrMoved = true;
                }
                break;
            }
            case 'M12B_MUTATE_GEM_DELETE_FACET': {
                gem.nodes = gem.nodes.filter(n => n.id !== 'f_facet_01');
                mutatedFiles.add('Gem');
                if (cfg.hasSceneMountedPrefab) expectSceneBrokenOrConflict = true;
                break;
            }
            case 'M13_UNRELATED_EDIT': {
                inner.nodes.push({
                    path: 'UnrelatedSibling',
                    id: 'f_unrel_01',
                    props: { position: '[9, 9, 9]' },
                    comps: [],
                });
                mutatedFiles.add(innerKey);
                break;
            }
            case 'M14_RENAME_KEEP': {
                const keep = findKeep();
                if (keep) {
                    keep.path = 'KeepV2';
                    mutatedFiles.add(innerKey);
                    expectAnyPathChange = true;
                    innerRenamedOrMoved = true;
                }
                break;
            }
            case 'M15_DELETE_ADDED_IN_A': {
                if (aText && markers.addedInAScenePath) {
                    const oldAddedRel = markers.addedInAScenePath.replace(/^InstA\//, '');
                    const renamedAddedRel = oldAddedRel.replace(/^InstB\//, 'InstBV2/');
                    const dropHeaders = new Set([
                        `+${oldAddedRel}:`, `${oldAddedRel}/AddedChild:`,
                        `+${renamedAddedRel}:`, `${renamedAddedRel}/AddedChild:`,
                    ]);
                    const lines = aText.split(/\r?\n/);
                    const kept: string[] = [];
                    let skipping = false;
                    for (const line of lines) {
                        if (line.length > 0 && !line.startsWith(' ') && !line.startsWith('\t')) {
                            const header = line.trim().replace(/\s+\{\}$/, '');
                            skipping = dropHeaders.has(header);
                        }
                        if (!skipping) kept.push(line);
                    }
                    aText = `${kept.join('\n').trimEnd()}\n`;
                    mutatedFiles.add('A');
                    if (cfg.hasSceneIntermMountOverride) expectSceneBrokenOrConflict = true;
                }
                break;
            }
            case 'M16_RETAG_LABEL_DEBUG': {
                const leaf = findLeaf();
                const dbg = leaf?.comps.find(c => c.key === 'Label~debug');
                if (dbg) {
                    dbg.key = 'Label~info';
                    mutatedFiles.add(innerKey);
                    expectAnyPathChange = true;
                    innerRenamedOrMoved = true;
                }
                break;
            }
        }
    }

    return {
        gem,
        sword,
        inner,
        bFourLayerText,
        aText,
        mutatedFiles,
        appliedMutations: chosen,
        expectSceneBrokenOrConflict,
        expectAnyPathChange,
        innerRenamedOrMoved,
    };
}

function escapeRegExp(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function makeMockAsset(uuid: string, url: string, source: string, meta: Record<string, any>) {
    return {
        uuid,
        url,
        basename: url.split('/').pop()!.replace(/\.[^.]+$/, ''),
        source,
        meta,
        depends: new Set<string>(),
        depend(depUuid: string) { this.depends.add(depUuid); },
        getData() { return undefined; },
    };
}

function makeStoreLoader(store: Record<string, JsonObject[]>): PrefabLoader {
    const mapByKey: Record<string, string> = {};
    for (const info of Object.values(PREFAB_ALIASES)) {
        mapByKey[info.url] = info.uuid;
        mapByKey[`asset://${info.alias}`] = info.uuid;
        mapByKey[info.uuid] = info.uuid;
    }
    const loader = ((key: string) => store[mapByKey[key] ?? key]) as PrefabLoader;
    loader.identify = (key: string) => mapByKey[key] ?? (store[key] ? key : undefined);
    return loader;
}

describe('Nested Prefab Override Full-Pipeline Property / Fuzz Suite (300 seeds)', () => {
    let projectPath = '';
    let prevAssetsDb: any;
    let prevConfigInit: any;
    let prevConfigData: any;
    let mockDb: any;
    let metadata: MetadataView;
    let assets: AssetIndex;
    let warnSpy: jest.SpyInstance;

    const files = {
        Gem: '',
        Sword: '',
        C: '',
        B: '',
        A: '',
        Main: '',
        RefBinder: '',
        OutScene: '',
    };
    const mockAssets: Record<string, any> = {};

    beforeAll(() => {
        projectPath = mkdtempSync(join(tmpdir(), 'cocos-tscene-fuzz-'));
        mkdirSync(join(projectPath, 'assets'), { recursive: true });
        mkdirSync(join(projectPath, 'settings'), { recursive: true });
        mkdirSync(join(projectPath, 'out'), { recursive: true });
        writeFileSync(
            join(projectPath, 'settings', 'cocos.config.json'),
            JSON.stringify({ sceneFormat: 'text' }, null, 2),
            'utf8',
        );

        files.Gem = join(projectPath, 'assets/Gem.tprefab');
        files.Sword = join(projectPath, 'assets/Sword.tprefab');
        files.C = join(projectPath, 'assets/C.tprefab');
        files.B = join(projectPath, 'assets/B.tprefab');
        files.A = join(projectPath, 'assets/A.tprefab');
        files.Main = join(projectPath, 'assets/Main.tscene');
        files.RefBinder = join(projectPath, 'assets/RefBinder.ts');
        files.OutScene = join(projectPath, 'out/Main.scene');

        // Custom script component with typed Node / Label / BoxCollider / Component refs
        writeFileSync(
            files.RefBinder,
            [
                "import { _decorator, Component, Node, Label, BoxCollider } from 'cc';",
                'const { ccclass, property } = _decorator;',
                "@ccclass('RefBinder')",
                'export class RefBinder extends Component {',
                '  @property(Node)',
                '  nodeRef: Node | null = null;',
                '  @property(Node)',
                '  nodeRef2: Node | null = null;',
                '  @property(Label)',
                '  labelRef: Label | null = null;',
                '  @property(BoxCollider)',
                '  boxRef: BoxCollider | null = null;',
                '  @property(Component)',
                '  compRef: Component | null = null;',
                '}',
                '',
            ].join('\n'),
            'utf8',
        );
        writeFileSync(
            `${files.RefBinder}.meta`,
            JSON.stringify({ ver: '4.0.0', importer: 'typescript', uuid: UUID_SCRIPT, userData: {} }),
            'utf8',
        );

        // Placeholder files & constant .meta files for all prefabs + Main.tscene
        const emptyPrefab = 'format: tprefab\n\n.:\n  name: Empty\n';
        for (const [k, info] of Object.entries(PREFAB_ALIASES)) {
            const p = files[k as 'Gem' | 'Sword' | 'C' | 'B' | 'A'];
            writeFileSync(p, emptyPrefab, 'utf8');
            writeFileSync(
                `${p}.meta`,
                JSON.stringify({ ver: '1.0.0', uuid: info.uuid, importer: 'prefab', userData: { alias: info.alias } }),
                'utf8',
            );
            mockAssets[k] = makeMockAsset(info.uuid, info.url, p, { userData: { alias: info.alias } });
        }
        writeFileSync(files.Main, 'format: tscene\n\n.:\n  name: Main\n', 'utf8');
        writeFileSync(
            `${files.Main}.meta`,
            JSON.stringify({ ver: '1.0.0', uuid: UUID_SCENE, importer: 'scene', userData: {} }),
            'utf8',
        );
        mockAssets.Main = makeMockAsset(UUID_SCENE, 'db://assets/Main.tscene', files.Main, { userData: {} });
        mockAssets.RefBinder = makeMockAsset(UUID_SCRIPT, 'db://assets/RefBinder.ts', files.RefBinder, { userData: {} });

        const dbMap = (assetDbManagerModule as any).map as Record<string, any>;
        prevAssetsDb = dbMap.assets;
        prevConfigInit = (assetConfig as any)._init;
        prevConfigData = (assetConfig as any)._assetConfig;

        const path2asset = new Map<string, any>();
        const uuid2asset = new Map<string, any>();
        for (const a of Object.values(mockAssets)) {
            path2asset.set(a.source, a);
            uuid2asset.set(a.uuid, a);
        }
        mockDb = {
            options: { name: 'assets', target: join(projectPath, 'assets') },
            path2asset,
            uuid2asset,
            getAsset(key: string) { return this.uuid2asset.get(key) ?? this.path2asset.get(key) ?? null; },
        };
        dbMap.assets = mockDb;
        (assetConfig as any)._init = true;
        (assetConfig as any)._assetConfig = {
            root: projectPath,
            assetDBList: [
                { name: 'assets', target: join(projectPath, 'assets') },
                { name: 'internal', target: join(ENGINE_PATH, 'editor/assets') },
            ],
        };

        invalidateLiveMetadata();
        invalidateCompiledPrefabCache();
        metadata = MetadataProvider.open({ projectPath, enginePath: ENGINE_PATH });
        assets = buildAssetIndex({ projectPath, enginePath: ENGINE_PATH });
        warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterAll(() => {
        warnSpy?.mockRestore();
        invalidateCompiledPrefabCache();
        invalidateLiveMetadata();
        if (mockDb) dropLiveAliasIndex(mockDb);
        const dbMap = (assetDbManagerModule as any).map as Record<string, any>;
        if (prevAssetsDb === undefined) delete dbMap.assets;
        else dbMap.assets = prevAssetsDb;
        (assetConfig as any)._init = prevConfigInit;
        (assetConfig as any)._assetConfig = prevConfigData;
        MetadataProvider.clearCaches();
        invalidateMetaAliasCache();
        if (projectPath && existsSync(projectPath)) {
            rmSync(projectPath, { recursive: true, force: true });
        }
    });

    function runSeed(seed: number, torture: boolean): FuzzFailure[] {
        const seedFailures: FuzzFailure[] = [];
        const { cfg, rng } = genConfig(seed, torture);
        const record = (invariant: string, mutations: MutationName[], message: string, details?: string) => {
            seedFailures.push({
                seed,
                invariant,
                layers: cfg.layers,
                formatMode: cfg.formatMode,
                mutations,
                message,
                details,
            });
        };

        // 1. Build baseline models & texts
        const gemBase = buildGemModel();
        const swordBase = buildSwordModel(cfg.useAliasRef);
        const innerBase = buildInnerModel(cfg, cfg.layers === 4 ? 'PrefabC' : 'PrefabB');
        const midRel = cfg.hasWrapper ? (cfg.hasDoubleWrapper ? 'Wrap/Mid' : 'Mid') : '';
        const leafRel = midRel ? `${midRel}/Leaf` : 'Leaf';

        const bFourBase = cfg.layers === 4 ? buildFourLayerB(cfg) : undefined;
        const aSpec = cfg.layers >= 3 ? buildPrefabA(cfg, midRel, leafRel) : undefined;
        const sceneSpec = buildSceneSugar(cfg, midRel, leafRel, aSpec?.addedInAPath);

        // Write baseline prefabs + scene
        writeFileSync(files.Gem, renderPrefab(gemBase, true), 'utf8');
        writeFileSync(files.Sword, renderPrefab(swordBase, true), 'utf8');
        if (cfg.layers === 4) {
            writeFileSync(files.C, renderPrefab(innerBase, !cfg.zeroIdInnerPrefab), 'utf8');
            writeFileSync(files.B, bFourBase!, 'utf8');
            writeFileSync(files.A, aSpec!.text, 'utf8');
        } else if (cfg.layers === 3) {
            writeFileSync(files.C, 'format: tprefab\n\n.:\n  name: UnusedC\n', 'utf8');
            writeFileSync(files.B, renderPrefab(innerBase, !cfg.zeroIdInnerPrefab), 'utf8');
            writeFileSync(files.A, aSpec!.text, 'utf8');
        } else {
            writeFileSync(files.C, 'format: tprefab\n\n.:\n  name: UnusedC\n', 'utf8');
            writeFileSync(files.B, renderPrefab(innerBase, !cfg.zeroIdInnerPrefab), 'utf8');
            writeFileSync(files.A, 'format: tprefab\n\n.:\n  name: UnusedA\n', 'utf8');
        }
        writeFileSync(files.Main, sceneSpec.text, 'utf8');
        invalidateCompiledPrefabCache();

        // Compile baseline native JSON
        const baselineStore: Record<string, JsonObject[]> = {};
        let baselineSceneJson: JsonObject[];
        let anchoredAText: string | undefined;
        let anchoredB4Text: string | undefined;
        try {
            baselineStore[UUID_GEM] = compileTsceneSource(mockAssets.Gem, 'prefab').objects;
            baselineStore[UUID_SWORD] = compileTsceneSource(mockAssets.Sword, 'prefab').objects;
            if (cfg.layers === 4) {
                baselineStore[UUID_C] = compileTsceneSource(mockAssets.C, 'prefab').objects;
                baselineStore[UUID_B] = compileTsceneSource(mockAssets.B, 'prefab').objects;
                baselineStore[UUID_A] = compileTsceneSource(mockAssets.A, 'prefab').objects;
            } else if (cfg.layers === 3) {
                baselineStore[UUID_B] = compileTsceneSource(mockAssets.B, 'prefab').objects;
                baselineStore[UUID_A] = compileTsceneSource(mockAssets.A, 'prefab').objects;
            } else {
                baselineStore[UUID_B] = compileTsceneSource(mockAssets.B, 'prefab').objects;
            }
            baselineSceneJson = compileTsceneSource(mockAssets.Main, 'scene').objects;
        } catch (err) {
            record('BASELINE_COMPILE', [], `Baseline compile threw: ${err instanceof Error ? err.message : String(err)}`, sceneSpec.text);
            return seedFailures;
        }

        // Encode baseline to anchored .tprefab (for A / B4) and .tscene (unless zero-id mode)
        const baseLoader = makeStoreLoader(baselineStore);
        const typeName = (cid: string) => {
            const r = metadata.typeName(cid);
            return r.status === 'ok' ? r.name : undefined;
        };
        const assetUrl = (uuid: string) => {
            const entry = Object.values(PREFAB_ALIASES).find(p => p.uuid === uuid);
            if (!entry) return undefined;
            return cfg.useAliasRef ? `asset://${entry.alias}` : entry.url;
        };
        const encodeOpts = (kind: 'scene' | 'prefab', uuid: string) => ({
            kind,
            sceneUuid: uuid,
            prefabLoader: baseLoader,
            typeName,
            assetUrl,
            layers: metadata.layers.symbols,
        });

        // Anchor intermediate A.tprefab (and B.tprefab in 4-layer) so intermediate overrides also have inline IDs
        if (cfg.layers >= 3) {
            try {
                anchoredAText = sceneJsonToTscene(baselineStore[UUID_A], encodeOpts('prefab', UUID_A)).text;
                if (cfg.compactA) anchoredAText = stripBlankLines(anchoredAText);
                writeFileSync(files.A, anchoredAText, 'utf8');
            } catch (err) {
                record('BASELINE_ENCODE_A', [], `Encoding A.tprefab threw: ${err instanceof Error ? err.message : String(err)}`);
                return seedFailures;
            }
        }
        if (cfg.layers === 4) {
            anchoredB4Text = sceneJsonToTscene(baselineStore[UUID_B], encodeOpts('prefab', UUID_B)).text;
            writeFileSync(files.B, anchoredB4Text, 'utf8');
        }
        // Also anchor inner prefab when zeroIdInnerPrefab was true so mutations preserve the compiled fileIds
        if (cfg.zeroIdInnerPrefab) {
            const innerUuid = cfg.layers === 4 ? UUID_C : UUID_B;
            const innerFile = cfg.layers === 4 ? files.C : files.B;
            const encInner = sceneJsonToTscene(baselineStore[innerUuid], encodeOpts('prefab', innerUuid)).text;
            writeFileSync(innerFile, encInner, 'utf8');
            // For zeroIdInnerPrefab, sync actual fileIds into innerBase nodes/comps
            const liveObjs = baselineStore[innerUuid];
            const idByName = new Map<string, { nodeId: string; compIds: string[] }>();
            for (const o of liveObjs) {
                if (o?.__type__ === 'cc.Node' && typeof o._name === 'string') {
                    const pInfo = o._prefab && typeof (o._prefab as any).__id__ === 'number' ? liveObjs[(o._prefab as any).__id__] : undefined;
                    const comps = Array.isArray(o._components) ? o._components : [];
                    const compIds = comps.map((cRef: any) => {
                        const cObj = liveObjs[cRef.__id__] as any;
                        const cp = cObj?.__prefab && typeof cObj.__prefab.__id__ === 'number' ? (liveObjs[cObj.__prefab.__id__] as any) : undefined;
                        return typeof cp?.fileId === 'string' ? cp.fileId : '';
                    });
                    if (typeof pInfo?.fileId === 'string') {
                        idByName.set(o._name, { nodeId: pInfo.fileId, compIds });
                    }
                }
            }
            for (const n of innerBase.nodes) {
                const seg = n.path.split('/').pop()!;
                const found = idByName.get(seg);
                if (found) {
                    n.id = found.nodeId;
                    n.comps.forEach((c, idx) => {
                        if (found.compIds[idx]) c.id = found.compIds[idx];
                    });
                }
            }
        }

        let sceneTextBeforeMutation: string;
        if (cfg.formatMode === 'zero-id') {
            sceneTextBeforeMutation = sceneSpec.text;
        } else {
            try {
                const encScene = sceneJsonToTscene(baselineSceneJson, encodeOpts('scene', UUID_SCENE));
                sceneTextBeforeMutation = applyFormatTransform(encScene.text, cfg.formatMode);
            } catch (err) {
                record('BASELINE_ENCODE_SCENE', [], `Encoding Main.tscene threw: ${err instanceof Error ? err.message : String(err)}`);
                return seedFailures;
            }
        }
        writeFileSync(files.Main, sceneTextBeforeMutation, 'utf8');
        invalidateCompiledPrefabCache();

        // Sanity-check baseline round-trip parity
        try {
            const baseOpened = compileTsceneSource(mockAssets.Main, 'scene');
            const baseDiffs = semanticDifferences(baselineSceneJson, baseOpened.objects, { prefabLoader: baseLoader });
            if (baseDiffs.length > 0) {
                record('BASELINE_ROUNDTRIP', [], `Baseline roundtrip semantic diffs: ${baseDiffs.slice(0, 5).join('; ')}`, sceneTextBeforeMutation);
                return seedFailures;
            }
        } catch (err) {
            record('BASELINE_ROUNDTRIP', [], `Baseline re-open threw: ${err instanceof Error ? err.message : String(err)}`, sceneTextBeforeMutation);
            return seedFailures;
        }

        // 2. Apply 1-3 randomized mutations
        const mutated = chooseAndApplyMutations(
            cfg,
            rng,
            gemBase,
            swordBase,
            innerBase,
            anchoredB4Text ?? bFourBase,
            anchoredAText ?? aSpec?.text,
            sceneSpec.markers,
        );

        // Write mutated prefabs to disk
        if (mutated.mutatedFiles.has('Gem')) writeFileSync(files.Gem, renderPrefab(mutated.gem, true), 'utf8');
        if (mutated.mutatedFiles.has('Sword')) writeFileSync(files.Sword, renderPrefab(mutated.sword, true), 'utf8');
        if (cfg.layers === 4) {
            if (mutated.mutatedFiles.has('C')) writeFileSync(files.C, renderPrefab(mutated.inner, true), 'utf8');
            if (mutated.mutatedFiles.has('B') && mutated.bFourLayerText) writeFileSync(files.B, mutated.bFourLayerText, 'utf8');
            if (mutated.mutatedFiles.has('A') && mutated.aText) writeFileSync(files.A, mutated.aText, 'utf8');
        } else if (cfg.layers === 3) {
            if (mutated.mutatedFiles.has('B')) writeFileSync(files.B, renderPrefab(mutated.inner, true), 'utf8');
            if (mutated.mutatedFiles.has('A') && mutated.aText) writeFileSync(files.A, mutated.aText, 'utf8');
        } else {
            if (mutated.mutatedFiles.has('B')) writeFileSync(files.B, renderPrefab(mutated.inner, true), 'utf8');
        }
        invalidateCompiledPrefabCache();

        // Build liveMutatedStore (all prefabs compiled live) & nativeMutatedStore (untouched prefabs retain baseline JSON)
        const liveStore: Record<string, JsonObject[]> = {};
        const nativeStore: Record<string, JsonObject[]> = { ...baselineStore };
        try {
            liveStore[UUID_GEM] = compileTsceneSource(mockAssets.Gem, 'prefab').objects;
            if (mutated.mutatedFiles.has('Gem')) nativeStore[UUID_GEM] = liveStore[UUID_GEM];

            liveStore[UUID_SWORD] = compileTsceneSource(mockAssets.Sword, 'prefab').objects;
            if (mutated.mutatedFiles.has('Sword')) nativeStore[UUID_SWORD] = liveStore[UUID_SWORD];

            if (cfg.layers === 4) {
                liveStore[UUID_C] = compileTsceneSource(mockAssets.C, 'prefab').objects;
                if (mutated.mutatedFiles.has('C')) nativeStore[UUID_C] = liveStore[UUID_C];
                liveStore[UUID_B] = compileTsceneSource(mockAssets.B, 'prefab').objects;
                if (mutated.mutatedFiles.has('B')) nativeStore[UUID_B] = liveStore[UUID_B];
                liveStore[UUID_A] = compileTsceneSource(mockAssets.A, 'prefab').objects;
                if (mutated.mutatedFiles.has('A')) nativeStore[UUID_A] = liveStore[UUID_A];
            } else if (cfg.layers === 3) {
                liveStore[UUID_B] = compileTsceneSource(mockAssets.B, 'prefab').objects;
                if (mutated.mutatedFiles.has('B')) nativeStore[UUID_B] = liveStore[UUID_B];
                liveStore[UUID_A] = compileTsceneSource(mockAssets.A, 'prefab').objects;
                if (mutated.mutatedFiles.has('A')) nativeStore[UUID_A] = liveStore[UUID_A];
            } else {
                liveStore[UUID_B] = compileTsceneSource(mockAssets.B, 'prefab').objects;
                if (mutated.mutatedFiles.has('B')) nativeStore[UUID_B] = liveStore[UUID_B];
            }
        } catch (err) {
            record('PREFAB_MUTATED_COMPILE', mutated.appliedMutations, `Mutated prefab compile threw: ${err instanceof Error ? err.message : String(err)}`);
            return seedFailures;
        }

        const liveLoader = makeStoreLoader(liveStore);
        const nativeLoader = makeStoreLoader(nativeStore);

        // ============================================================
        // INVARIANT 1: Open / Import Native Parity (compileTsceneSource)
        // ============================================================
        let opened: ReturnType<typeof compileTsceneSource>;
        try {
            opened = compileTsceneSource(mockAssets.Main, 'scene');
        } catch (err) {
            record('INV1_OPEN_THROW', mutated.appliedMutations, `compileTsceneSource threw: ${err instanceof Error ? err.message : String(err)}`, sceneTextBeforeMutation);
            return seedFailures;
        }

        // For anchored scenes, opened.objects MUST match native baselineSceneJson with 0 semantic diffs!
        // For zero-id hand-authored scenes where paths renamed/moved/swapped, no fileId anchor existed in text.
        const useNativeOracle = cfg.formatMode !== 'zero-id' || !mutated.innerRenamedOrMoved;
        const oracleJson = useNativeOracle ? baselineSceneJson : opened.objects;
        const oracleLoader = useNativeOracle ? nativeLoader : liveLoader;

        if (useNativeOracle) {
            const inv1Diffs = semanticDifferences(oracleJson, opened.objects, { prefabLoader: [oracleLoader, liveLoader] });
            if (inv1Diffs.length > 0) {
                record(
                    'INV1_OPEN_PARITY',
                    mutated.appliedMutations,
                    `Open semantic diffs (${inv1Diffs.length}): ${inv1Diffs.slice(0, 4).join('; ')}`,
                    `--- Main.tscene ---\n${sceneTextBeforeMutation}`,
                );
            }
        }

        // ============================================================
        // INVARIANT 2: Save After Open (tsceneTextToSave)
        // ============================================================
        try {
            const editX = 10 + (seed % 90);
            const editedOpened: JsonObject[] = JSON.parse(JSON.stringify(opened.objects));
            const canvasOpened = editedOpened.find((o: any) => o?._name === 'Canvas') as any;
            canvasOpened._lpos = { __type__: 'cc.Vec3', x: editX, y: 20, z: 0 };

            const editedOracle: JsonObject[] = JSON.parse(JSON.stringify(oracleJson));
            const canvasOracle = editedOracle.find((o: any) => o?._name === 'Canvas') as any;
            canvasOracle._lpos = { __type__: 'cc.Vec3', x: editX, y: 20, z: 0 };

            const savedText = tsceneTextToSave(mockAssets.Main, 'scene', JSON.stringify(editedOpened), () => null);
            if (!savedText.includes(`position: [${editX}, 20, 0]`)) {
                record('INV2_SAVE_MISSING_EDIT', mutated.appliedMutations, `Saved text missing Canvas edit [${editX}, 20, 0]`, savedText);
            }
            const parsedSaved = parseYamlSubset(savedText);
            if (!parsedSaved.ok) {
                record('INV2_SAVE_INVALID_YAML', mutated.appliedMutations, `Saved text failed YAML parse: ${parsedSaved.errors.map(e => e.message).join('; ')}`, savedText);
            }
            // Check mounted nodes & mounted comps were NOT silently deleted
            for (const mNode of sceneSpec.markers.mountedNodeNames) {
                if (!savedText.includes(`/${mNode}:`)) {
                    record('INV2_SAVE_DROPPED_MOUNT_NODE', mutated.appliedMutations, `Saved text dropped mounted node "${mNode}"`, savedText);
                }
            }
            for (const mComp of sceneSpec.markers.mountedCompKeys) {
                const compRe = new RegExp(`^  ${escapeRegExp(mComp)}(?:~[^:\\s]+)?:`, 'm');
                if (!compRe.test(savedText)) {
                    record('INV2_SAVE_DROPPED_MOUNT_COMP', mutated.appliedMutations, `Saved text dropped mounted component "${mComp}"`, savedText);
                }
            }

            // Re-open saved text via compileTsceneSource and verify 0 semantic diffs vs edited oracle
            writeFileSync(files.Main, savedText, 'utf8');
            invalidateCompiledPrefabCache(UUID_SCENE);
            try {
                const reopenedSaved = compileTsceneSource(mockAssets.Main, 'scene');
                const saveDiffs = semanticDifferences(editedOracle, reopenedSaved.objects, { prefabLoader: [oracleLoader, liveLoader] });
                if (saveDiffs.length > 0) {
                    record(
                        'INV2_SAVE_ROUNDTRIP_PARITY',
                        mutated.appliedMutations,
                        `Re-opened saved text semantic diffs (${saveDiffs.length}): ${saveDiffs.slice(0, 4).join('; ')}`,
                        savedText,
                    );
                }
            } finally {
                writeFileSync(files.Main, sceneTextBeforeMutation, 'utf8');
                invalidateCompiledPrefabCache(UUID_SCENE);
            }
        } catch (err) {
            writeFileSync(files.Main, sceneTextBeforeMutation, 'utf8');
            invalidateCompiledPrefabCache(UUID_SCENE);
            record('INV2_SAVE_THROW', mutated.appliedMutations, `tsceneTextToSave threw: ${err instanceof Error ? err.message : String(err)}`, sceneTextBeforeMutation);
        }

        // ============================================================
        // INVARIANT 3: Strict Validation (validate)
        // ============================================================
        try {
            const val = validate({ projectPath, enginePath: ENGINE_PATH, files: ['assets/Main.tscene'], metadata, assets });
            if (val.status === 'error') {
                record('INV3_VALIDATE_ERROR', mutated.appliedMutations, `validate returned error: ${val.message}`);
            } else {
                const rep = val.files[0];
                if (!rep.coverage.checked.includes('fields') || !rep.coverage.checked.includes('prefab-overrides')) {
                    record(
                        'INV3_VALIDATE_COVERAGE',
                        mutated.appliedMutations,
                        `Missing coverage rules: checked=${JSON.stringify(rep.coverage.checked)} unchecked=${JSON.stringify(rep.coverage.unchecked)}`,
                    );
                }
                if (mutated.expectSceneBrokenOrConflict) {
                    const hasExpectedErr = rep.diagnostics.some(
                        d => d.severity === 'error'
                            && (d.code === DiagnosticCode.OVERRIDE_TARGET_MISSING
                                || d.code === DiagnosticCode.REF_BROKEN
                                || d.code === DiagnosticCode.OVERRIDE_TARGET_CONFLICT
                                || d.code === DiagnosticCode.MOUNT_CONFLICT),
                    );
                    if (val.status !== 'invalid' || !hasExpectedErr) {
                        record(
                            'INV3_VALIDATE_MISSED_BREAK',
                            mutated.appliedMutations,
                            `Expected invalid with OVERRIDE_TARGET_MISSING/REF_BROKEN/OVERRIDE_TARGET_CONFLICT, got status=${val.status}, diags=${JSON.stringify(rep.diagnostics.map(d => `${d.severity}:${d.code}:${d.message}`))}`,
                            sceneTextBeforeMutation,
                        );
                    }
                }
            }
        } catch (err) {
            record('INV3_VALIDATE_THROW', mutated.appliedMutations, `validate threw: ${err instanceof Error ? err.message : String(err)}`);
        }

        // ============================================================
        // INVARIANT 4: Auto-Fix Safety & Idempotency (validate --fix)
        // ============================================================
        try {
            const fixRes1 = validate({ projectPath, enginePath: ENGINE_PATH, files: ['assets/Main.tscene'], fix: true, metadata, assets });
            if (fixRes1.status === 'error') {
                record('INV4_FIX_ERROR', mutated.appliedMutations, `validate --fix returned error: ${fixRes1.message}`);
            } else {
                const afterFix1 = readFileSync(files.Main, 'utf8');
                const parsedFix = parseYamlSubset(afterFix1);
                if (!parsedFix.ok) {
                    record(
                        'INV4_FIX_INVALID_YAML',
                        mutated.appliedMutations,
                        `afterFix1 invalid YAML: ${parsedFix.errors.map(e => e.message).join('; ')}`,
                        `--- BEFORE ---\n${sceneTextBeforeMutation}\n--- AFTER FIX 1 ---\n${afterFix1}`,
                    );
                } else {
                    if (!afterFix1.includes('Canvas:') || !afterFix1.includes(`${sceneSpec.markers.topInst}:`)) {
                        record('INV4_FIX_CORRUPTED_NEIGHBORS', mutated.appliedMutations, 'afterFix1 lost Canvas or top instance block', afterFix1);
                    }
                    for (const mNode of sceneSpec.markers.mountedNodeNames) {
                        if (!afterFix1.includes(`/${mNode}:`)) {
                            record(
                                'INV4_FIX_DELETED_MOUNT_NODE',
                                mutated.appliedMutations,
                                `afterFix1 deleted mounted node "${mNode}"`,
                                `--- BEFORE ---\n${sceneTextBeforeMutation}\n--- AFTER FIX 1 ---\n${afterFix1}`,
                            );
                        }
                    }
                    for (const mComp of sceneSpec.markers.mountedCompKeys) {
                        const compRe = new RegExp(`^  ${escapeRegExp(mComp)}(?:~[^:\\s]+)?:`, 'm');
                        if (!compRe.test(afterFix1)) {
                            record(
                                'INV4_FIX_DELETED_MOUNT_COMP',
                                mutated.appliedMutations,
                                `afterFix1 deleted mounted component "${mComp}"`,
                                `--- BEFORE ---\n${sceneTextBeforeMutation}\n--- AFTER FIX 1 ---\n${afterFix1}`,
                            );
                        }
                    }

                    // Strict idempotency: run validate --fix a SECOND time
                    validate({ projectPath, enginePath: ENGINE_PATH, files: ['assets/Main.tscene'], fix: true, metadata, assets });
                    const afterFix2 = readFileSync(files.Main, 'utf8');
                    if (afterFix2 !== afterFix1) {
                        record(
                            'INV4_FIX_NOT_IDEMPOTENT',
                            mutated.appliedMutations,
                            'Second validate --fix produced text diff (not idempotent)',
                            `--- AFTER FIX 1 ---\n${afterFix1}\n--- AFTER FIX 2 ---\n${afterFix2}`,
                        );
                    }

                    // Re-open afterFix1 via compileTsceneSource -> 0 semantic diffs vs oracle
                    invalidateCompiledPrefabCache(UUID_SCENE);
                    const reopenedFix = compileTsceneSource(mockAssets.Main, 'scene');
                    const fixDiffs = semanticDifferences(oracleJson, reopenedFix.objects, { prefabLoader: [oracleLoader, liveLoader] });
                    if (fixDiffs.length > 0) {
                        record(
                            'INV4_FIX_SEMANTIC_DRIFT',
                            mutated.appliedMutations,
                            `afterFix1 re-open semantic diffs (${fixDiffs.length}): ${fixDiffs.slice(0, 4).join('; ')}`,
                            `--- BEFORE ---\n${sceneTextBeforeMutation}\n--- AFTER FIX 1 ---\n${afterFix1}`,
                        );
                    }
                }
            }
        } catch (err) {
            record('INV4_FIX_THROW', mutated.appliedMutations, `validate --fix threw: ${err instanceof Error ? err.message : String(err)}`);
        } finally {
            writeFileSync(files.Main, sceneTextBeforeMutation, 'utf8');
            invalidateCompiledPrefabCache(UUID_SCENE);
        }

        // ============================================================
        // INVARIANT 5: Conversion (convertAssets .tscene -> .scene)
        // ============================================================
        try {
            if (existsSync(files.OutScene)) rmSync(files.OutScene, { force: true });
            const conv = convertAssets(
                { projectPath, enginePath: ENGINE_PATH },
                { target: 'assets/Main.tscene', to: 'json', out: files.OutScene },
            );
            if (conv.status === 'error') {
                record(
                    'INV5_CONVERT_ERROR',
                    mutated.appliedMutations,
                    `convertAssets returned error: ${conv.message ?? JSON.stringify(conv.diagnostics.slice(0, 3))}`,
                );
            } else {
                const convertedJson = JSON.parse(readFileSync(files.OutScene, 'utf8')) as JsonObject[];
                const convDiffs = semanticDifferences(oracleJson, convertedJson, { prefabLoader: [oracleLoader, liveLoader] });
                if (convDiffs.length > 0) {
                    record(
                        'INV5_CONVERT_PARITY',
                        mutated.appliedMutations,
                        `Converted .scene semantic diffs (${convDiffs.length}): ${convDiffs.slice(0, 4).join('; ')}`,
                    );
                }
            }
        } catch (err) {
            record('INV5_CONVERT_THROW', mutated.appliedMutations, `convertAssets threw: ${err instanceof Error ? err.message : String(err)}`);
        }

        return seedFailures;
    }

    test('runs randomized + torture seeds across all 5 outer CLI pipeline invariants', () => {
        const TOTAL_MAIN = Number(process.env.FUZZ_MAIN_SEEDS ?? 60);
        const TOTAL_TORTURE = Number(process.env.FUZZ_TORTURE_SEEDS ?? 20);
        const allFailures: FuzzFailure[] = [];
        let passedSeeds = 0;

        const onlySeedsEnv = process.env.FUZZ_SEEDS;
        const showInvEnv = process.env.FUZZ_SHOW_INV;
        const seedsToRun = onlySeedsEnv !== undefined
            ? onlySeedsEnv.split(',').map(s => Number(s.trim())).filter(n => Number.isFinite(n) && n > 0)
            : Array.from({ length: TOTAL_MAIN + TOTAL_TORTURE }, (_, i) => i + 1);
        if (seedsToRun.length === 0) {
            throw new Error(`FUZZ_SEEDS="${onlySeedsEnv}" resolved to zero valid seeds`);
        }

        for (const seed of seedsToRun) {
            const torture = seed > TOTAL_MAIN;
            const fails = runSeed(seed, torture);
            if (fails.length === 0) {
                passedSeeds++;
            } else {
                allFailures.push(...fails);
                for (const f of fails) {
                    if (onlySeedsEnv || (showInvEnv && showInvEnv.split(',').includes(f.invariant))) {
                        // eslint-disable-next-line no-console
                        console.error(`\n=== SEED ${f.seed} | ${f.invariant} | layers=${f.layers} fmt=${f.formatMode} muts=${f.mutations.join(',')} ===\nMSG: ${f.message}\n${onlySeedsEnv ? (f.details ?? '') : ''}`);
                    }
                }
            }
        }

        if (allFailures.length > 0) {
            const byInv = new Map<string, FuzzFailure[]>();
            for (const f of allFailures) {
                const key = `${f.invariant} :: ${f.message.slice(0, 90)}`;
                const list = byInv.get(key) ?? [];
                list.push(f);
                byInv.set(key, list);
            }
            const lines: string[] = [
                `FUZZ SUMMARY: ${passedSeeds}/${TOTAL_MAIN + TOTAL_TORTURE} seeds passed, ${TOTAL_MAIN + TOTAL_TORTURE - passedSeeds} failed, ${allFailures.length} total invariant violations across ${byInv.size} signatures:`,
            ];
            for (const [sig, items] of [...byInv.entries()].sort((a, b) => b[1].length - a[1].length)) {
                const sample = items[0];
                lines.push(
                    `  [x${items.length}] ${sig}`,
                    `      sample seed=${sample.seed} layers=${sample.layers} fmt=${sample.formatMode} muts=${sample.mutations.join(',')}`,
                    `      full message: ${sample.message}`,
                );
            }
            // eslint-disable-next-line no-console
            console.error(lines.join('\n'));
        }

        expect(allFailures.map(f => `[seed=${f.seed}] ${f.invariant} (${f.mutations.join(',')}): ${f.message}`).slice(0, 30)).toEqual([]);
    }, 180_000);
});

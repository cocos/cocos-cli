import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
    ClassInfo, FieldType, MetadataProvider, MetadataView, metadataRulesPath, readMetadataRules,
} from '../../metadata';
import { extractPureRuntimeMetadata } from '../../metadata/runtime/extract';
import { isObject, isReference, Json, JsonObject } from '../common';
import { fieldDefaultValue, loadFormatDefaults } from '../defaults';
import { buildSceneTree, loadJsonSceneDocument } from '../document';
import { loadTsceneDocument, openTsceneProject, TsceneProject } from '../document-loader';
import { sceneJsonToTscene } from '../encode';
import { semanticDifferences } from '../equivalence';
import { patchTextDocument } from '../text-patch';
import { FieldChecker } from '../validation/checks';
import { Reporter } from '../validation/diagnostic';

const enginePath = resolve(__dirname, '../../../../packages/engine');
const projectPath = mkdtempSync(join(tmpdir(), 'tscene-parity-'));
let project: TsceneProject;
let metadata: MetadataView;

beforeAll(async () => {
    mkdirSync(join(projectPath, 'assets'));
    await MetadataProvider.prepare({ enginePath });
    project = openTsceneProject({ enginePath, projectPath });
    metadata = project.lookups.metadata;
    expect(metadata.info.tier0Status).toBe('ok');
    expect(metadata.info.semanticsMatched).toBe(true);
    expect(metadata.info.builtinClassCount).toBeGreaterThan(350);
    expect(metadata.allUserClassNames()).toEqual(expect.arrayContaining(['BuiltinPipelineSettings', 'BuiltinDepthOfFieldPass']));
});

afterAll(() => rmSync(projectPath, { recursive: true, force: true }));

function decode(text: string) {
    const result = loadTsceneDocument('Main.tscene', text, project);
    if (!result.ok) throw Error(result.errors.map(e => e.message).join(', '));
    return result.document;
}

function encode(objects: readonly JsonObject[]) {
    const { typeName, userFieldInfo, layers } = project.lookups;
    return sceneJsonToTscene([...objects], { kind: 'scene', typeName, userField: userFieldInfo, layers }).text;
}

const asset = 'uuid://db2bb3b0-a26f-4eed-9fae-e0cd0d97d9d2';

function sample(type: FieldType, fallback: Json | undefined, targets: Set<string>): Json {
    switch (type.kind) {
        case 'primitive':
            if (type.name === 'boolean') return !fallback;
            if (type.name === 'string') return 'non-default';
            return fallback === 7 ? 8 : 7;
        case 'enum':
        case 'bitmask':
            return Object.values(type.symbols).find(value => value !== fallback) ?? 7;
        case 'array': return [sample(type.element, undefined, targets)];
        case 'object': {
            const [name, child] = Object.entries(type.fields)[0];
            return { [name]: sample(child, isObject(fallback) ? fallback[name] : undefined, targets) };
        }
        case 'class': {
            const keys = loadFormatDefaults().valueTypes[type.cid];
            if (keys) return keys.map((_, i) => i + 1);
            const cls = metadata.classes[type.cid];
            if (cls.kind === 'asset') return asset;
            if (cls.kind === 'node') return { $ref: { node: 'Target' } };
            if (cls.kind === 'component') {
                targets.add(cls.short);
                return { $ref: { node: 'Target', component: cls.short } };
            }
            // Change a member so a codec that drops the whole object cannot pass.
            const fields = Object.entries(cls.fields);
            const [key, field] = fields.find(([, f]) => f.type.kind === 'primitive' || f.type.kind === 'enum')
                ?? fields.find(([, f]) => f.type.kind === 'class' && metadata.classes[f.type.cid].kind === 'asset')!;
            const inner = field.default.kind === 'static' ? field.default.value : undefined;
            return { $type: cls.cid, [key]: sample(field.type, inner, targets) };
        }
        default: throw Error('No non-default sample for ' + JSON.stringify(type));
    }
}

function pipelineFields(cls: ClassInfo) {
    const type = cls.fields._settings?.type;
    return cls.name === 'BuiltinPipelineSettings' && type?.kind === 'object' ? type.fields : {};
}

// Most inspector controls use their backing type. A few expose a different
// shape (e.g. a checkbox for a single bit in a mask), or no field at all.
function accessorSample(cls: ClassInfo, name: string, targets: Set<string>): Json {
    if (/^is(Align|Stretch)|ForInspector$|^(enableCSM|premultiplyAlpha|limitEnabled|motorEnabled)$/.test(name)) return true;
    if (/^(grid|luminousFlux|upperLimit|lowerLimit|motorVelocity|motorForceLimit|blur|width)$/.test(name)) return 7;
    if (/^vertex\d/.test(name)) return [1, 2, 3];
    if (name === 'color') return [1, 2, 3, 4];
    if (name === 'offset') return [1, 2];
    if (name === 'sharedMaterials') return [asset];
    if (name === 'lineMaterial') return asset;
    if (name === 'placeholder') return 'Enter text';
    if (name === 'info') return { tileSize: 3 };
    if (name === 'attachedBody' || name === 'attachedRigidBody') {
        return sample({ kind: 'class', cid: 'cc.RigidBody' }, undefined, targets);
    }
    const target = cls.editorAccessors?.[name]?.target;
    if (!target) throw Error('no sample for accessor');
    const [group, member] = target.split('.');
    const setting = pipelineFields(cls)[group];
    if (setting) return sample(setting.kind === 'object' ? setting.fields[member] : setting, undefined, targets);
    const key = loadFormatDefaults().classes.get(cls.cid)?.byPublic.get(target)?.name ?? target;
    const field = cls.fields[key];
    return sample(field.type, field.default.kind === 'static' ? field.default.value : undefined, targets);
}

// Enumerate the real authoring surface, including inspector accessors with no serializable entry.
// A component's node is its structural owner. Check that generated link on each probe.
function checkProperty(cls: ClassInfo, name: string, view = metadata) {
    const tables = loadFormatDefaults().classes;
    const own = tables.get(cls.cid);
    const table = own?.custom ? tables.get('cc.Component') : own;
    const format = table?.byPublic.get(name);
    const setting = pipelineFields(cls)[name];
    const stored = setting ? '_settings' : format?.name ?? Object.keys(cls.fields).find(key => cls.fields[key].public === name);
    const field = stored ? cls.fields[stored] : undefined;
    const fallback = format ? fieldDefaultValue(format) : field?.default.kind === 'static' ? field.default.value : undefined;
    const targets = new Set<string>();
    const hint = cls.editorAccessors?.[name];
    const type = setting ?? field?.type;
    const value = setting?.kind === 'primitive' && setting.name === 'number' ? 0.75
        : type ? sample(type, setting && isObject(fallback) ? fallback[name] : fallback, targets)
            : accessorSample(cls, name, targets);
    const scene = (props: JsonObject) => 'format: tscene\n.: {name: Main}\nProbe:\n  ' + cls.short + ': ' + JSON.stringify(props)
        + '\nTarget: ' + JSON.stringify(Object.fromEntries([...targets].map(t => [t, {}]))) + '\n';
    const doc = decode(scene({ [name]: value }));
    const tree = buildSceneTree(doc);
    const index = doc.objects.findIndex(obj => obj.__type__ === cls.cid);
    const owner = doc.objects[index]?.node;
    if (!isReference(owner) || tree.nodes.get(owner.__id__)?.name !== 'Probe') throw Error('missing owner');
    const reporter = new Reporter(doc.file, doc, tree);
    new FieldChecker(reporter, view, project.lookups.assets).checkAll();
    const errors = reporter.diagnostics.filter(d => d.severity === 'error');
    if (!field) {
        const guidance = errors.find(d => d.field === name && d.code === 'FIELD_UNKNOWN');
        const target = hint?.target;
        const expected = target && (own?.byName.get(target)?.public ?? cls.fields[target]?.public ?? target);
        if (!guidance || !/accessor/i.test(guidance.message) || !guidance.message.includes('writable fields')
            || (!hint?.target && !hint?.hint)
            || (expected && !guidance.message.includes('Use "' + expected + '"'))
            || (hint.hint && !guidance.message.includes(hint.hint))) {
            throw Error('missing actionable hint: ' + errors.map(d => d.message).join(', '));
        }
        return;
    }
    if (errors.length) throw Error(errors.map(d => d.message).join(', '));
    const raw = doc.objects[index]?.[stored!];
    const saved = setting && isObject(raw) ? raw[name] : raw;
    if (!doc.written(index, stored!) || saved === undefined || saved === fallback) throw Error('write dropped or defaulted');
    if (typeof value !== 'object' && value !== asset && saved !== value) throw Error('serialized value changed');
    if (!semanticDifferences([...doc.objects], [...decode(scene({})).objects]).length) throw Error('no difference from default');
    const back = decode(encode(doc.objects));
    const diffs = semanticDifferences([...doc.objects], [...back.objects]);
    if (diffs.length) throw Error(diffs.join(', '));
}

function checkProperties(cls: ClassInfo, names: Iterable<string>, view = metadata): string[] {
    const failed: string[] = [];
    for (const name of names) {
        try {
            checkProperty(cls, name, view);
        } catch (error) {
            failed.push(cls.name + '.' + name + ': ' + (error as Error).message);
        }
    }
    return failed;
}

function writableNames(cls: ClassInfo) {
    return [
        ...Object.values(cls.fields).map(field => field.public),
        ...Object.keys(pipelineFields(cls)),
        ...(cls.instance?.fields.map(field => field.public) ?? []),
    ];
}

test('every public component property survives a non-default write or explains how to serialize it', () => {
    const failures: string[] = [];
    let probes = 0;
    for (const cls of Object.values(metadata.classes)) {
        if (cls.kind !== 'component') continue;
        const names = new Set([
            ...writableNames(cls),
            ...Object.keys(cls.editorAccessors ?? {}),
        ].filter(name => !name.startsWith('_') && name !== 'node'));
        probes += names.size;
        failures.push(...checkProperties(cls, names));
    }
    // beta.3 exposes 1,303 public names, only 1,156 without inspector-only
    // properties. Fail closed if extraction silently loses that whole surface.
    expect(probes).toBeGreaterThan(1200);
    expect(failures).toEqual([]);
});

test('editor accessors exclude writable fields, flattened settings and internal getters', () => {
    const overlaps: string[] = [];
    for (const cls of Object.values(metadata.classes)) {
        if (!cls.editorAccessors) continue;
        const writable = new Set(writableNames(cls));
        for (const name of Object.keys(cls.editorAccessors)) {
            if (writable.has(name) || name === '__scriptAsset') overlaps.push(`${cls.name}.${name}`);
        }
    }
    expect(overlaps).toEqual([]);
    const widget = metadata.classes['cc.Widget'];
    expect(widget.editorAccessors?.isAlignTop.target).toBe('alignFlags');
    const pipeline = Object.values(metadata.classes).find(cls => cls.name === 'BuiltinPipelineSettings')!;
    expect(pipeline.editorAccessors).not.toHaveProperty('editorPreview');
    expect(pipeline.editorAccessors).not.toHaveProperty('shadingScale');
    expect(pipeline.editorAccessors?.bloomEnable.target).toBe('bloom.enabled');
});

test('an accessor hint names the public field even when the rule names its serialized backing field', () => {
    const widget = metadata.classes['cc.Widget'];
    const editorAccessors = { ...widget.editorAccessors, isAlignTop: { target: '_alignFlags' } };
    const view = MetadataProvider.open({ enginePath, projectPath, runtimeOverlay: {
        [widget.cid]: { ...widget, editorAccessors },
    } });
    const doc = decode('format: tscene\n.: {name: Main}\nProbe:\n  Widget: {isAlignTop: true}\n');
    const reporter = new Reporter(doc.file, doc, buildSceneTree(doc));
    new FieldChecker(reporter, view, project.lookups.assets).checkAll();
    const message = reporter.diagnostics.find(d => d.field === 'isAlignTop' && d.code === 'FIELD_UNKNOWN')?.message;
    expect(message).toMatch(/Use "alignFlags".*writable fields: .*\balignFlags\b/);
    expect(message).not.toContain('_alignFlags');
});

test('removing a hint fails the same public coverage check and identifies the property', () => {
    const widget = metadata.classes['cc.Widget'];
    const editorAccessors = { ...widget.editorAccessors };
    expect(editorAccessors.isAlignTop?.target).toBe('alignFlags');
    // Leave the getter discoverable, remove only its semantic guidance.
    editorAccessors.isAlignTop = {};
    const broken = MetadataProvider.open({ enginePath, projectPath, runtimeOverlay: {
        [widget.cid]: { ...widget, editorAccessors },
    } });
    expect(checkProperties(widget, ['isAlignTop'], broken)).toEqual([expect.stringContaining('cc.Widget.isAlignTop: missing actionable hint')]);
});

// Exact paths at their declaring class. A new sibling, an extra array level, or a
// formerly known field becoming unknown must not inherit any of these exemptions.
const allowedUnknown = new Set([
    // Editor payloads are arbitrary maps. These component roots have unregistered
    // intermediate bases, so their generated ownership links also lack type attrs.
    'cc.Object.__editorExtras__', 'cc.RealKeyframeValue.__editorExtras__',
    ...['Animation', 'CharacterController', 'Collider', 'Collider2D', 'Constraint'].flatMap(cls =>
        ['__editorExtras__', '__prefab', 'node'].map(field => 'cc.' + cls + '.' + field)),
    // Prefab bookkeeping stores paths and polymorphic override data, or opaque
    // serialized payloads for components whose script is no longer installed.
    'cc.MissingScript._$erialized', 'cc.PrefabInfo.nestedPrefabInstanceRoots',
    'cc.TargetInfo.localID[]', 'cc.TargetOverrideInfo.propertyPath[]',
    'CCPropertyOverrideInfo.propertyPath[]', 'CCPropertyOverrideInfo.value',
    // Empty engine arrays / null defaults without element or constructor metadata.
    'FrameBufferDesc.colorTextures[]', 'RenderQueueDesc.stages[]', 'cc.TerrainInfo.blockCount[]',
    'cc.Tetrahedron.neighbours[]', 'cc.TrailModule._particleSystem',
    'cc.Gradient.alphaKeys[]', 'cc.Gradient.colorKeys[]', 'cc.KeyframeCurve._times[]',
    'cc.KeyframeCurve._values[]', 'cc.AnimationCurve._curve', 'cc.AnimationClipAdditiveSettings.refClip',
    ...[
        // Animation tracks and compressed curves rely on specialized storage,
        // including typed arrays, optional clip references and generic channels.
        'Channel._curve', 'ClipOverrideEntry.original', 'ClipOverrideEntry.substitution', 'ClipOverrideMap._entries[]',
        'ColorTrack._channels', 'EmbeddedAnimationClipPlayable.clip', 'EmbeddedPlayer.playable',
        'ExoticAnimation._nodeAnimations[]', 'ExoticNodeAnimation._position', 'ExoticNodeAnimation._rotation',
        'ExoticNodeAnimation._scale', 'ExoticTrack.times', 'ExoticTrack.values', 'ExoticVectorLikeTrackValues._values',
        'QuantizedFloatArray.extent', 'QuantizedFloatArray.min', 'QuantizedFloatArray.originalPrecision',
        'QuantizedFloatArray.values', 'RealArrayTrack._channels[]', 'SingleChannelTrack._channel',
        'SizeTrack._channels', 'TrackBinding.proxy', 'TrackPath._paths[]', 'UniformProxyFactory.channelIndex',
        'UntypedTrack._channels[]', 'VectorTrack._channels',
        // Animation graph links and collections are late-bound to other graph objects.
        'AnimationBlend1D._items[]', 'AnimationBlend2D._items[]', 'AnimationBlendDirect._items[]',
        'AnimationBlendItem.motion', 'InteractiveState._components[]', 'Layer._stashes', 'Layer._stateMachine',
        'Layer.mask', 'Motion.motion', 'PoseGraph._nodes[]', 'PoseGraph._shellMap', 'PoseGraph._shells[]',
        'PoseGraphNodeInputBinding._inputPath', 'PoseGraphNodeInputBinding._producer',
        'PoseGraphNodeShell._bindings[]', 'PoseGraphOutputNode.pose', 'PoseNodeAdditivelyBlend.additivePose',
        'PoseNodeAdditivelyBlend.basePose', 'PoseNodeBlendInProportion.poses[]', 'PoseNodeBlendInProportion.proportions[]',
        'PoseNodeBlendTwoPoseBase.pose0', 'PoseNodeBlendTwoPoseBase.pose1', 'PoseNodeChoosePoseBase._fadeInDurations[]',
        'PoseNodeChoosePoseBase._poses[]', 'PoseNodeModifyPoseBase.pose', 'StateMachine._anyState',
        'StateMachine._entryState', 'StateMachine._exitState', 'StateMachine._states[]', 'StateMachine._transitions[]',
        'SubStateMachine._stateMachine', 'Transition.conditions[]', 'Transition.from', 'Transition.to',
    ].map(name => 'cc.animation.' + name),
]);

function unknownTypes(classes: Readonly<Record<string, ClassInfo>>) {
    const paths = new Set<string>();
    function visit(type: FieldType, path: string) {
        if (type.kind === 'unknown') paths.add(path);
        if (type.kind === 'array') visit(type.element, path + '[]');
        if (type.kind === 'object') {
            for (const [key, nested] of Object.entries(type.fields)) visit(nested, path + '.' + key);
        }
    }
    for (const cls of Object.values(classes)) {
        for (const [key, field] of Object.entries(cls.fields)) {
            const base = cls.base && classes[cls.base];
            // The same declaration is present on every derived class in the engine.
            if (base && JSON.stringify(base.fields[key]?.type) === JSON.stringify(field.type)) continue;
            visit(field.type, cls.name + '.' + key);
        }
    }
    return paths;
}

test('the built-in and internal field census has neither new unknown types nor stale exemptions', () => {
    expect(unknownTypes(metadata.classes)).toEqual(allowedUnknown);
});

test('removing the ModelBakeSettings texture rule exposes its unknown type', () => {
    // The engine declares @serializable texture: Texture2D | null = null, so its
    // runtime attribute bag only contains a null default. Exercise real rule application.
    const cid = 'cc.ModelBakeSettings';
    class ModelBakeSettings { static __values__ = ['texture']; }
    const cc = {
        js: { _idToClass: { [cid]: ModelBakeSettings }, _getClassId: () => cid, getClassName: () => cid, getSuper: () => null },
        CCClass: { Attr: { getClassAttrs: () => ({ 'texture$_$default': null }) } },
    };
    const rules = readMetadataRules(metadataRulesPath());
    const census = () => unknownTypes(extractPureRuntimeMetadata(cc, rules, new Map()));
    expect(census()).toEqual(new Set());
    delete rules.classes[cid].fields.texture;
    expect(census()).toEqual(new Set(['cc.ModelBakeSettings.texture']));
});

test('the same camera and post-processing edits round-trip through both JSON and text', () => {
    const source = `format: tscene
.: {name: Main}
Rig:
  position: [1, 2, 3]
  Camera: {fov: 50} # preserve this note
  BuiltinPipelineSettings:
    bloom: {threshold: 0.8}
UI:
  Canvas:
    cameraComponent: {$ref: {node: Rig, component: Camera}}
`;
    const text = decode(source);
    const readJson = (objects: readonly JsonObject[]) => {
        const result = loadJsonSceneDocument('Main.scene', JSON.stringify(objects));
        if (!result.ok) throw Error(JSON.stringify(result.errors));
        return [...result.document.objects];
    };
    const json = readJson(text.objects);
    const before = encode(json);
    expect(semanticDifferences(json, [...decode(before).objects])).toEqual([]);

    const camera = json.find(o => o.__type__ === 'cc.Camera')!;
    expect(camera._fov).toBe(50);
    camera._fov = 65;
    const settings = json.find(o => isObject(o._settings))?._settings;
    if (!isObject(settings) || !isObject(settings.bloom)) throw Error('Missing serialized bloom settings');
    expect(settings.bloom.threshold).toBe(0.8);
    settings.bloom.threshold = 0.9;
    const edited = patchTextDocument(source, before, encode(json));
    expect(edited).toBe(source.replace('fov: 50', 'fov: 65').replace('threshold: 0.8', 'threshold: 0.9'));
    const reopened = decode(edited);
    expect(semanticDifferences(readJson(json), [...reopened.objects])).toEqual([]);
    expect(semanticDifferences(json, [...decode(encode(reopened.objects)).objects])).toEqual([]);
});

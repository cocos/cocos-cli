import { DiagnosticCode } from '../codes';
import { isTextSceneFile, SceneKind, sceneKindOfAny } from '../format-registry';
import { JsonObject, JsonValue, jsonPointer, MemberRange, parseJson, Range, SourceText } from './json';

export { JsonDocument, jsonPointer, parseJson, SourceText } from './json';
export type { JsonError, JsonObject, JsonValue, MemberRange, ParseResult, Range } from './json';
export { buildSceneTree, describeReference, resolveTreeAddress } from './tree';
export type { ComponentEntry, PrefabInstanceInfo, ReferenceDescriptor, ResolveResult, SceneTree, TreeNode, UnresolvedReason } from './tree';
export type { SceneKind } from '../format-registry';

export interface DocumentError {
    code: DiagnosticCode;
    message: string;
    offset: number | null;
    pointer: string | null;
}

export interface SourceMap {
    readonly source: SourceText;
    readonly value: JsonValue;
    rangeOf(container: JsonObject | JsonValue[]): Range | undefined;
    memberRange(object: JsonObject, key: string): MemberRange | undefined;
    itemRange(array: JsonValue[], index: number): Range | undefined;
}

export interface TextSceneDiagnostic {
    code: DiagnosticCode;
    severity: 'error' | 'warning';
    message: string;
    offset: number | null;
    candidates?: string[];
    fix?: { start: number; end: number; text: string }[];
    prefabInternal?: true;
}

export interface TextSceneSource {
    readonly blocks: readonly {
        key: string;
        address: string;
        kind: 'node' | 'instance' | 'override' | 'mounted' | 'kept';
        keyRange: Range;
        range: Range;
        objectIndex?: number;
    }[];
    readonly diagnostics: readonly TextSceneDiagnostic[];
    readonly unresolvedTypes: readonly string[];
    readonly unknownFields: readonly { cid: string; field: string; reason: string }[];
    readonly raw: readonly Range[];
}

export interface SceneDocument {
    readonly file: string;
    readonly kind: SceneKind;
    readonly format: 'json' | 'tscene';
    readonly json: SourceMap;
    readonly objects: readonly JsonObject[];
    readonly rootIndex: number;
    pointer(path: readonly (string | number)[]): string;
    sourcePointer(path: readonly (string | number)[]): string | null;
    written(objectIndex: number, key: string): boolean;
    readonly tscene?: TextSceneSource;
}

export type LoadResult =
    | { ok: true; document: SceneDocument }
    | { ok: false; source: SourceText; errors: DocumentError[] };

const JSON_FORMATS: Record<SceneKind, { head: string; field: string; root: string }> = {
    scene: { head: 'cc.SceneAsset', field: 'scene', root: 'cc.Scene' },
    prefab: { head: 'cc.Prefab', field: 'data', root: 'cc.Node' },
};

export const sceneKindOf = sceneKindOfAny;
export const isTsceneFile = isTextSceneFile;

const isObject = (value: JsonValue | undefined): value is JsonObject =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

export function loadJsonSceneDocument(file: string, text: string): LoadResult {
    const kind = sceneKindOfAny(file);
    if (!kind || isTextSceneFile(file)) {
        return {
            ok: false,
            source: new SourceText(text),
            errors: [{
                code: DiagnosticCode.UNSUPPORTED_FORMAT,
                message: 'Expected a JSON .scene, .fire, or .prefab file',
                offset: null,
                pointer: null,
            }],
        };
    }
    const parsed = parseJson(text);
    if (!parsed.ok) return parsed;
    const json = parsed.document;
    const errors: DocumentError[] = [];
    const structure = (message: string, offset: number | undefined, pointer: string) =>
        errors.push({ code: DiagnosticCode.STRUCTURE, message, offset: offset ?? null, pointer });
    const data = json.value;
    if (!Array.isArray(data)) {
        structure('The file must be a JSON array of objects', 0, '');
        return { ok: false, source: json.source, errors };
    }
    data.forEach((item, index) => {
        if (!isObject(item) || typeof item.__type__ !== 'string') {
            structure(
                'Every element must be an object with a string __type__',
                json.itemRange(data, index)?.start,
                jsonPointer([index]),
            );
        }
    });
    if (errors.length) return { ok: false, source: json.source, errors };
    const objects = data as JsonObject[];
    const format = JSON_FORMATS[kind];
    const head = objects[0];
    if (!head || head.__type__ !== format.head) {
        structure(
            `The first object must be ${format.head}`,
            head ? json.memberRange(head, '__type__')?.value.start : json.rangeOf(data)?.start,
            head ? jsonPointer([0, '__type__']) : '',
        );
        return { ok: false, source: json.source, errors };
    }
    const reference = head[format.field];
    const rootIndex = isObject(reference) ? reference.__id__ : undefined;
    if (typeof rootIndex !== 'number' || !Number.isSafeInteger(rootIndex) || rootIndex <= 0 || rootIndex >= objects.length) {
        structure(
            `${format.head}.${format.field} must reference an object by __id__`,
            json.memberRange(head, format.field)?.value.start ?? json.rangeOf(head)?.start,
            jsonPointer([0, format.field]),
        );
        return { ok: false, source: json.source, errors };
    }
    const root = objects[rootIndex];
    if (root.__type__ !== format.root) {
        structure(
            `The ${kind} root must be ${format.root}`,
            json.memberRange(root, '__type__')?.value.start,
            jsonPointer([rootIndex, '__type__']),
        );
        return { ok: false, source: json.source, errors };
    }
    const has = (object: JsonObject, key: string) => Object.prototype.hasOwnProperty.call(object, key);
    return {
        ok: true,
        document: {
            file,
            kind,
            format: 'json',
            json,
            objects,
            rootIndex,
            pointer: path => jsonPointer(path as (string | number)[]),
            sourcePointer: path => jsonPointer(path as (string | number)[]),
            written: (index, key) => has(objects[index], key),
        },
    };
}

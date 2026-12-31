import type { CoverageReason } from '../../metadata';
import { assetOccurrences } from '../asset-paths';
import { DiagnosticCode, DIAGNOSTICS } from '../codes';
import { loadFormatDefaults } from '../defaults';
import { JsonObject, JsonValue, SceneDocument, SceneTree, SourceMap, SourceText } from '../document';
import { parseYamlSubset, YValue, yamlPointerAt } from '../yaml-subset';

export interface Diagnostic {
    code: DiagnosticCode;
    severity: 'error' | 'warning';
    message: string;
    file: string;
    line: number | null;
    column: number | null;
    offset: number | null;
    pointer: string | null;
    nodePath?: string | null;
    componentCid?: string;
    objectIndex?: number | null;
    field?: string;
    detail?: string;
    candidates?: string[];
    related?: { file: string; line?: number };
    fixable?: boolean;
    coverageReason?: CoverageReason;
    byteAffecting?: boolean;
    prefabInternal?: true;
}

export type Path = (string | number)[];

export function diagnostic(
    code: DiagnosticCode,
    message: string,
    file: string,
    source: SourceText | null,
    offset: number | null,
    pointer: string | null,
    extra: Partial<Diagnostic> = {},
): Diagnostic {
    const position = source && offset !== null ? source.position(offset) : null;
    return {
        code,
        severity: DIAGNOSTICS[code].severity,
        message,
        file,
        line: position?.line ?? null,
        column: position?.column ?? null,
        offset,
        pointer,
        ...extra,
    };
}

export function locateInJson(json: SourceMap, path: readonly (string | number)[], target: 'key' | 'value' = 'value'): number | null {
    let container: JsonValue = json.value;
    let offset = typeof container === 'object' && container !== null ? (json.rangeOf(container)?.start ?? null) : null;
    for (let i = 0; i < path.length; i++) {
        const segment = path[i];
        if (Array.isArray(container)) {
            const range = json.itemRange(container, segment as number);
            if (!range) return offset;
            offset = range.start;
            container = container[segment as number];
        } else if (container !== null && typeof container === 'object') {
            const member = json.memberRange(container, String(segment));
            if (!member) return offset;
            offset = i === path.length - 1 && target === 'key' ? member.key.start : member.value.start;
            container = container[String(segment)];
        } else {
            return offset;
        }
    }
    return offset;
}

function referencesWithPath(objects: readonly JsonObject[], path: string): JsonObject[] {
    const out: JsonObject[] = [];
    const visit = (value: unknown) => {
        if (Array.isArray(value)) {
            value.forEach(visit);
            return;
        }
        if (!value || typeof value !== 'object') return;
        const object = value as JsonObject;
        if (object.__path__ === path && !('__id__' in object)) {
            out.push(object);
            return;
        }
        for (const key of Object.keys(object)) visit(object[key]);
    };
    objects.forEach(visit);
    return out;
}

export class Reporter {
    readonly diagnostics: Diagnostic[] = [];
    private readonly owners = new Map<number, { nodePath: string | null; componentCid?: string }>();
    private textOccurrences: ReturnType<typeof assetOccurrences> | null | undefined;
    private textYamlRoot: YValue | null | undefined;

    constructor(readonly file: string, readonly document: SceneDocument, tree: SceneTree) {
        for (const node of tree.nodes.values()) {
            this.owners.set(node.index, { nodePath: node.address });
            for (const component of node.components) {
                this.owners.set(component.index, { nodePath: node.address, componentCid: component.cid });
            }
        }
    }

    locate(path: Path, target: 'key' | 'value'): number | null {
        return locateInJson(this.document.json, path, target);
    }

    private locateTextAssetPath(path: Path): { offset: number | null; pointer: string | null } | undefined {
        if (this.document.format !== 'tscene') return undefined;
        let current: JsonValue | undefined = this.document.objects as unknown as JsonValue;
        for (const seg of path) {
            if (Array.isArray(current) && typeof seg === 'number') current = current[seg];
            else if (current !== null && typeof current === 'object' && !Array.isArray(current) && typeof seg === 'string') {
                current = (current as JsonObject)[seg];
            } else {
                current = undefined;
                break;
            }
        }
        if (!current || typeof current !== 'object' || Array.isArray(current) || typeof (current as JsonObject).__path__ !== 'string') {
            return undefined;
        }
        const reference = current as JsonObject;
        const rawPath = reference.__path__ as string;
        if (this.textOccurrences === undefined) this.textOccurrences = assetOccurrences(this.document.json.source.text) ?? null;
        const occurrences = this.textOccurrences?.filter(occ => occ.path === rawPath) ?? [];
        const references = referencesWithPath(this.document.objects, rawPath);
        const found = occurrences.length === references.length ? occurrences[references.indexOf(reference)] : undefined;
        if (!found) return undefined;
        if (this.textYamlRoot === undefined) {
            const parsed = parseYamlSubset(this.document.json.source.text);
            this.textYamlRoot = parsed.ok ? parsed.value : null;
        }
        const offset = found.range.start;
        const pointer = this.textYamlRoot ? yamlPointerAt(this.textYamlRoot, offset) : null;
        return { offset, pointer };
    }

    report(
        code: DiagnosticCode,
        message: string,
        path: Path,
        target: 'key' | 'value' = 'value',
        extra: Partial<Diagnostic> = {},
    ) {
        const objectIndex = path[0] as number;
        const owner = this.owners.get(objectIndex);
        const rawField = path.length > 1 ? String(path[1]) : undefined;
        let field = rawField;
        if (this.document.format === 'tscene' && rawField !== undefined) {
            const cid = this.document.objects[objectIndex]?.__type__;
            const table = typeof cid === 'string' ? loadFormatDefaults().classes.get(cid) : undefined;
            field = table?.byName.get(rawField)?.public ?? rawField;
        }
        let offset = this.locate(path, target);
        let pointer = this.document.sourcePointer(path);
        if (offset === null || pointer === null) {
            const fallback = this.locateTextAssetPath(path);
            if (fallback) {
                offset ??= fallback.offset;
                pointer ??= fallback.pointer;
            }
        }
        if (this.document.format === 'tscene' && offset !== null && pointer === null) {
            if (this.textYamlRoot === undefined) {
                const parsed = parseYamlSubset(this.document.json.source.text);
                this.textYamlRoot = parsed.ok ? parsed.value : null;
            }
            pointer = this.textYamlRoot ? yamlPointerAt(this.textYamlRoot, offset) : null;
        }
        this.diagnostics.push(
            diagnostic(code, message, this.file, this.document.json.source, offset, pointer, {
                ...(owner ? { nodePath: owner.nodePath } : {}),
                ...(owner?.componentCid ? { componentCid: owner.componentCid } : {}),
                objectIndex: this.document.format === 'tscene' ? null : objectIndex,
                ...(field !== undefined ? { field } : {}),
                ...extra,
            }),
        );
    }
}

export function sortDiagnostics(diagnostics: Diagnostic[]): Diagnostic[] {
    const position = (item: Diagnostic) => item.offset ?? Number.MAX_SAFE_INTEGER;
    return [...diagnostics].sort(
        (a, b) =>
            (a.file < b.file ? -1 : a.file > b.file ? 1 : 0)
            || position(a) - position(b)
            || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0),
    );
}

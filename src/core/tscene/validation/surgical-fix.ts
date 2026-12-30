import { isDeepStrictEqual } from 'node:util';
import type { MetadataView } from '../../metadata';
import { decodeAddress, encodeAddress, parseOperationAddress } from '../address';
import {
    editTextYamlAssetScalars,
    spliceText,
    textYamlAssetOccurrences,
} from '../asset-paths';
import { DiagnosticCode } from '../codes';
import { looksLikeCid, parseComponentKey, splitAssetFragment } from '../common';
import { loadFormatDefaults } from '../defaults';
import { jsonPointer } from '../document';
import { loadTsceneDocument, metaUuidOf, TsceneProject } from '../document-loader';
import { derivedChainedInstanceFileId, derivedChainedNodeFileId, derivedFileId } from '../encode';
import { semanticDifferences } from '../equivalence';
import { textSceneKindOf } from '../format-registry';
import {
    keyText,
    parseYamlSubset,
    Range,
    scalarText,
    WMap,
    WValue,
    writeYamlSubset,
    YEntry,
    YMap,
    YValue,
} from '../yaml-subset';
import type { AppliedFix } from './index';

export interface SurgicalFixOptions {
    /**
     * When true, any fallback from surgical text splicing to full AST serialization throws an Error
     * rather than silently falling back. Used in tests to guarantee 0 fallbacks.
     */
    strictSurgical?: boolean;
}

let surgicalFallbackCount = 0;

export function __getSurgicalFallbackCountForTest(): number {
    return surgicalFallbackCount;
}

export function __resetSurgicalFallbackCountForTest(): void {
    surgicalFallbackCount = 0;
}

export function recordSurgicalFallback(reason: string, options?: SurgicalFixOptions): void {
    surgicalFallbackCount++;
    if (options?.strictSurgical) {
        throw new Error(`Surgical validate --fix fallback triggered: ${reason}`);
    }
}

const RESERVED_ANCHOR_BLOCK_KEYS = new Set([
    'id', '_id', 'parentId', 'name', 'rotation', 'instance', '$fields', '$editorExtras', '$objFlags', '$instance', '$asset', '-Components',
]);

export interface StaleTypeCidEntry {
    name: string;
    oldCid: string;
    newCid: string;
    entry: YEntry;
}

export function findStaleTsceneTypes(
    rootMap: YMap,
    metadata: MetadataView,
    defaults = loadFormatDefaults(),
): StaleTypeCidEntry[] {
    if (metadata.info.rosterOpen) return [];
    const typesEntry = rootMap.entries.find(e => e.key === '$types');
    if (!typesEntry || typesEntry.value.kind !== 'map') return [];
    const stale: StaleTypeCidEntry[] = [];
    for (const item of typesEntry.value.entries) {
        if (item.value.kind !== 'scalar' || typeof item.value.value !== 'string') continue;
        const oldCid = item.value.value;
        if (defaults.classes.has(oldCid)) continue;
        const byCid = metadata.getClass({ cid: oldCid });
        if (byCid.status !== 'not-found') continue;
        const byName = metadata.typeCid(item.key);
        if (byName.status === 'ok' && byName.cid && byName.cid !== oldCid && !defaults.classes.has(byName.cid)) {
            stale.push({ name: item.key, oldCid, newCid: byName.cid, entry: item });
        }
    }
    return stale;
}

export function yToWValue(node: YValue): WValue {
    if (node.kind === 'scalar') return node.value;
    if (node.kind === 'seq') return node.items.map(yToWValue);
    return new WMap(node.entries.map(e => [e.key, yToWValue(e.value)]));
}

export function detectEol(text: string): '\r\n' | '\n' {
    let crlf = 0;
    let lf = 0;
    for (let i = 0; i < text.length; i++) {
        if (text[i] === '\n') {
            if (i > 0 && text[i - 1] === '\r') crlf++;
            else lf++;
        }
    }
    return crlf > lf ? '\r\n' : '\n';
}

export function lineStartOf(text: string, pos: number): number {
    let i = pos;
    while (i > 0 && text[i - 1] !== '\n') i--;
    return i;
}

function skipForwardWsAndComments(text: string, from: number, boundEnd: number): number {
    let i = from;
    while (i < boundEnd) {
        const ch = text[i];
        if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
            i++;
            continue;
        }
        if (ch === '#') {
            while (i < boundEnd && text[i] !== '\n') i++;
            continue;
        }
        break;
    }
    return i;
}

export function afterEntryValueEnd(text: string, entry: YEntry, boundEnd = text.length): number {
    if (entry.value.range.end > entry.keyRange.end) {
        return entry.value.range.end;
    }
    // Null value (`key:`, `? key\n:`, or flow `{key}` / `{? key}` without `:`):
    // `yaml-subset` sets value.range to [keyRange.end, keyRange.end] (or right at `:` for `? key\n:`).
    const probe = skipForwardWsAndComments(text, Math.max(entry.keyRange.end, entry.value.range.end), boundEnd);
    if (probe < boundEnd && text[probe] === ':') {
        const next = text[probe + 1];
        if (next === undefined || next === ' ' || next === '\t' || next === '\r' || next === '\n' || next === ',' || next === '}' || next === ']') {
            return probe + 1;
        }
    }
    return Math.max(entry.keyRange.end, entry.value.range.end);
}

export function insertAfterFlowEntry(text: string, mapEnd: number, boundEnd: number, entry: YEntry, joinedPairs: string): { pos: number; text: string } {
    const pos = afterEntryValueEnd(text, entry, boundEnd);
    const i = skipForwardWsAndComments(text, pos, mapEnd - 1);
    if (i < mapEnd - 1 && text[i] === ',') {
        return { pos: i + 1, text: ` ${joinedPairs},` };
    }
    return { pos, text: `, ${joinedPairs}` };
}

export function entryNextLineOffset(text: string, entry: YEntry, boundEnd = text.length): { offset: number; needsLeadingEol: boolean } {
    const valEnd = afterEntryValueEnd(text, entry, boundEnd);
    if (valEnd > entry.keyRange.end && text[valEnd - 1] === '\n') {
        return { offset: valEnd, needsLeadingEol: false };
    }
    const nl = text.indexOf('\n', valEnd);
    if (nl >= 0) {
        return { offset: nl + 1, needsLeadingEol: false };
    }
    return { offset: text.length, needsLeadingEol: true };
}

/**
 * Finds the start offset of the first prefix token (`?` explicit key indicator or `&anchor` on the key)
 * belonging to `entry`, scanning backward from `entry.keyRange.start` down to `boundStart` across
 * whitespace and `# comment` lines. Any comment BEFORE that prefix token stays untouched before the splice!
 */
function scanEntryKeyPrefixStart(text: string, boundStart: number, keyStart: number): number {
    let earliestTokenStart = keyStart;
    let cursor = keyStart;

    while (cursor > boundStart) {
        const ls = Math.max(boundStart, lineStartOf(text, cursor));
        const rawSeg = text.slice(ls, cursor);
        // Strip any trailing `# comment` on this line segment (none can appear inside a quoted scalar because
        // `[boundStart, keyStart)` lies strictly outside all parsed key/value scalar ranges).
        const hashIdx = rawSeg.indexOf('#');
        const codeSeg = (hashIdx >= 0 ? rawSeg.slice(0, hashIdx) : rawSeg).replace(/[ \t\r]+$/, '');

        let pos = codeSeg.length;
        let matchedOnLine = true;
        while (pos > 0) {
            while (pos > 0 && (codeSeg[pos - 1] === ' ' || codeSeg[pos - 1] === '\t')) pos--;
            if (pos === 0) break;

            let tokStart = pos;
            while (tokStart > 0 && !/[ \t,[\]{}:]/.test(codeSeg[tokStart - 1])) {
                tokStart--;
            }
            const tok = codeSeg.slice(tokStart, pos);
            if (tok === '?' || (tok.startsWith('&') && tok.length > 1)) {
                earliestTokenStart = ls + tokStart;
                pos = tokStart;
                continue;
            }
            matchedOnLine = false;
            break;
        }

        if (!matchedOnLine || ls <= boundStart) break;
        cursor = ls - 1;
    }
    return earliestTokenStart;
}

export function blockEntryBoundStart(text: string, parentMap: YMap, entries: readonly YEntry[], index: number): number {
    if (index > 0) {
        const nextEntryStart = entries[index].keyRange.start;
        return entryNextLineOffset(text, entries[index - 1], nextEntryStart).offset;
    }
    return lineStartOf(text, parentMap.range.start);
}

export function blockEntryLineStart(
    text: string,
    entry: YEntry,
    boundStart: number,
): number {
    const tokenStart = scanEntryKeyPrefixStart(text, boundStart, entry.keyRange.start);
    return lineStartOf(text, tokenStart);
}

function blockEntryIndent(
    text: string,
    entry: YEntry,
    boundStart: number,
): string {
    const tokenStart = scanEntryKeyPrefixStart(text, boundStart, entry.keyRange.start);
    const ls = lineStartOf(text, tokenStart);
    return /^[ ]*/.exec(text.slice(ls, tokenStart))?.[0] ?? '';
}

export function flowEntryBoundStart(text: string, mapStart: number, entries: readonly YEntry[], index: number): number {
    if (index === 0) return mapStart + 1;
    const prevEnd = afterEntryValueEnd(text, entries[index - 1], entries[index].keyRange.start);
    const afterWs = skipForwardWsAndComments(text, prevEnd, entries[index].keyRange.start);
    return afterWs < entries[index].keyRange.start && text[afterWs] === ',' ? afterWs + 1 : prevEnd;
}

export function flowEntryStart(text: string, boundStart: number, entry: YEntry): number {
    return scanEntryKeyPrefixStart(text, boundStart, entry.keyRange.start);
}

export function anyFlowYaml(value: WValue): string {
    if (value === null || typeof value !== 'object') {
        return scalarText(value, true);
    }
    if (Array.isArray(value)) {
        return `[${value.map(anyFlowYaml).join(', ')}]`;
    }
    return `{${value.entries.map(([k, v]) => `${keyText(k, true)}: ${anyFlowYaml(v)}`).join(', ')}}`;
}

export interface OrderedSplice {
    start: number;
    end: number;
    text: string;
    order: number;
}

export function applyOrderedSplices(text: string, splices: readonly OrderedSplice[]): string | undefined {
    if (splices.length === 0) return text;
    const sorted = [...splices].sort((a, b) => a.start - b.start || a.end - b.end || a.order - b.order);
    for (let i = 1; i < sorted.length; i++) {
        if (sorted[i].start < sorted[i - 1].end) {
            return undefined;
        }
    }
    return spliceText(text, sorted);
}

function yValuesStrictlyEqual(a: YValue, b: YValue): boolean {
    if (a.kind !== b.kind) return false;
    if (a.kind === 'scalar' && b.kind === 'scalar') {
        return Object.is(a.value, b.value);
    }
    if (a.kind === 'seq' && b.kind === 'seq') {
        if (a.items.length !== b.items.length) return false;
        for (let i = 0; i < a.items.length; i++) {
            if (!yValuesStrictlyEqual(a.items[i], b.items[i])) return false;
        }
        return true;
    }
    if (a.kind === 'map' && b.kind === 'map') {
        if (a.entries.length !== b.entries.length) return false;
        for (let i = 0; i < a.entries.length; i++) {
            if (a.entries[i].key !== b.entries[i].key) return false;
            if (!yValuesStrictlyEqual(a.entries[i].value, b.entries[i].value)) return false;
        }
        return true;
    }
    return false;
}

function typesMapsEqual(a: YValue | undefined, b: YValue | undefined): boolean {
    if (!a && !b) return true;
    if (!a || !b || a.kind !== 'map' || b.kind !== 'map') return false;
    if (a.entries.length !== b.entries.length) return false;
    const mapA = new Map(a.entries.map(e => [e.key, e.value]));
    if (mapA.size !== a.entries.length) return false;
    for (const entryB of b.entries) {
        const valA = mapA.get(entryB.key);
        if (!valA || !yValuesStrictlyEqual(valA, entryB.value)) return false;
    }
    return true;
}

function rootMapsEquivalentForBackfill(surgicalRoot: YMap, astRoot: YMap): boolean {
    if (surgicalRoot.entries.length !== astRoot.entries.length) return false;
    for (let i = 0; i < astRoot.entries.length; i++) {
        const sEntry = surgicalRoot.entries[i];
        const aEntry = astRoot.entries[i];
        if (sEntry.key !== aEntry.key) return false;
        if (aEntry.key === '$types') {
            if (!typesMapsEqual(sEntry.value, aEntry.value)) return false;
        } else if (!yValuesStrictlyEqual(sEntry.value, aEntry.value)) {
            return false;
        }
    }
    return true;
}

function collectUntouchedAliasUsages(
    text: string,
    rootMap: YMap,
    mutatedBlockKeys: ReadonlySet<string>,
    anchorNames: ReadonlySet<string>,
): { range: Range; value: YValue }[] {
    const out: { range: Range; value: YValue }[] = [];
    const checkAlias = (val: YValue): boolean => {
        if (text[val.range.start] === '*') {
            const name = text.slice(val.range.start + 1, val.range.end).trim();
            if (anchorNames.has(name)) {
                out.push({ range: val.range, value: val });
            }
            return true;
        }
        return false;
    };
    const visit = (val: YValue) => {
        if (checkAlias(val)) return;
        if (val.kind === 'seq') {
            val.items.forEach(visit);
        } else if (val.kind === 'map') {
            for (const entry of val.entries) visit(entry.value);
        }
    };
    for (const entry of rootMap.entries) {
        if (mutatedBlockKeys.has(entry.key) && text[entry.value.range.start] === '*') {
            // Mutated alias blocks are already detached in the main loop.
            continue;
        }
        visit(entry.value);
    }
    return out;
}

export interface BackfillAnchorsResult {
    text: string;
    astReferenceText: string;
    fixes: AppliedFix[];
    fellBack?: boolean;
}

/**
 * Surgically backfills missing `$types:` entries (kept strictly at the file tail: before `$objects`
 * if present, else at EOF; or in-place if `$types:` already exists) and missing explicit `id:` lines
 * on `.tprefab` non-root nodes / nested prefab instances, preserving all untouched lines, comments,
 * flow `{...}` maps, blank lines, line endings, and YAML `&`/`*` anchors.
 *
 * Includes a mandatory AST equivalence safety guard against the reference `WMap` computation.
 */
export function backfillTsceneAnchors(
    file: string,
    text: string,
    displayFile: string,
    metadata?: MetadataView,
    options?: SurgicalFixOptions,
): BackfillAnchorsResult {
    const parsed = parseYamlSubset(text);
    if (!parsed.ok || parsed.value.kind !== 'map') {
        return { text, astReferenceText: text, fixes: [] };
    }
    const rootMap = parsed.value;
    const kind = textSceneKindOf(file);
    const prefabUuid = kind === 'prefab' ? metaUuidOf(file) : undefined;
    const defaults = loadFormatDefaults();
    const nodeTable = defaults.classes.get('cc.Node')!;
    const sceneTable = defaults.classes.get('cc.Scene')!;

    // 1. Collect missing `$types` entries resolved via Layer S.
    const existingTypeKeys = new Set<string>();
    const existingTypeWValues = new Map<string, WValue>();
    const typesEntryIndex = rootMap.entries.findIndex(e => e.key === '$types');
    const typesEntry = typesEntryIndex >= 0 ? rootMap.entries[typesEntryIndex] : undefined;
    if (typesEntry && typesEntry.value.kind === 'map') {
        for (const item of typesEntry.value.entries) {
            existingTypeKeys.add(item.key);
            existingTypeWValues.set(item.key, yToWValue(item.value));
        }
    }
    const candidateTypeNames = new Set<string>();
    const addTypeName = (raw: string) => {
        const cleaned = raw.replace(/^\+/, '');
        const parsedComp = parseComponentKey(cleaned);
        const name = parsedComp ? parsedComp.type : cleaned.replace(/~[^/]+$/, '');
        if (!name || name.startsWith('$') || name.startsWith('-')) return;
        candidateTypeNames.add(name);
    };
    const scanRemovedComponents = (val: YValue) => {
        if (val.kind === 'seq') {
            for (const elem of val.items) {
                if (elem.kind === 'scalar' && typeof elem.value === 'string') addTypeName(elem.value);
            }
        } else if (val.kind === 'map') {
            for (const item of val.entries) addTypeName(item.key);
        }
    };
    const scanNestedTypes = (val: YValue) => {
        if (val.kind === 'seq') {
            val.items.forEach(scanNestedTypes);
            return;
        }
        if (val.kind !== 'map') return;
        for (const item of val.entries) {
            if (
                (item.key === '$type' || item.key === '$inline' || item.key === 'component')
                && item.value.kind === 'scalar'
                && typeof item.value.value === 'string'
            ) {
                addTypeName(item.value.value);
            }
            if (item.key === '-Components') scanRemovedComponents(item.value);
            scanNestedTypes(item.value);
        }
    };
    for (const entry of rootMap.entries) {
        if (entry.key === 'format' || entry.key === 'version' || entry.key === '$types') continue;
        if (entry.key === '$objects') {
            scanNestedTypes(entry.value);
            continue;
        }
        if (entry.value.kind !== 'map') continue;
        const isRoot = entry.key === '.';
        for (const child of entry.value.entries) {
            if (child.key === '-Components') scanRemovedComponents(child.value);
            else scanNestedTypes(child.value);
            if (RESERVED_ANCHOR_BLOCK_KEYS.has(child.key)) continue;
            if (nodeTable.byPublic.has(child.key) || nodeTable.byName.has(child.key)) continue;
            if (isRoot && kind === 'scene' && sceneTable.byPublic.has(child.key)) continue;
            const dotHead = child.key.split(/[.[]/, 1)[0];
            if (dotHead !== child.key && (nodeTable.byPublic.has(dotHead) || nodeTable.byName.has(dotHead))) continue;
            if (isRoot && kind === 'scene' && dotHead !== child.key && sceneTable.byPublic.has(dotHead)) continue;
            addTypeName(child.key);
        }
    }

    const missingTypes = new Map<string, string>();
    const staleTypes = new Map<string, { oldCid: string; newCid: string }>();
    if (metadata) {
        for (const name of candidateTypeNames) {
            if (existingTypeKeys.has(name) || defaults.byShort.has(name) || defaults.classes.has(name) || looksLikeCid(name)) continue;
            const res = metadata.typeCid(name);
            if (res.status === 'ok' && res.cid && res.cid !== name) {
                missingTypes.set(name, res.cid);
            }
        }
        for (const stale of findStaleTsceneTypes(rootMap, metadata, defaults)) {
            staleTypes.set(stale.name, { oldCid: stale.oldCid, newCid: stale.newCid });
        }
    }

    // 2. For `.tprefab` with a known `.meta` UUID, collect missing explicit `id:` on non-root saved nodes & nested instances.
    const missingBlockIds = new Map<string, string>();
    if (kind === 'prefab' && prefabUuid) {
        const blocksByAddr = new Map<string, { key: string; op: string | null; map: YMap }>();
        const instanceRoots = new Set<string>();
        const explicitIds = new Set<string>();
        for (const entry of rootMap.entries) {
            if (entry.key === 'format' || entry.key === 'version' || entry.key === '$types' || entry.key === '$objects') continue;
            if (entry.value.kind !== 'map') continue;
            let op: string | null = null;
            let addr = entry.key;
            try {
                const p = parseOperationAddress(entry.key);
                op = p.operation;
                addr = p.address;
            } catch {
                continue;
            }
            blocksByAddr.set(addr, { key: entry.key, op, map: entry.value });
            if (entry.value.entries.some(e => e.key === 'instance')) {
                instanceRoots.add(addr);
            }
            const idField = entry.value.entries.find(e => e.key === 'id');
            if (idField && idField.value.kind === 'scalar' && typeof idField.value.value === 'string') {
                explicitIds.add(idField.value.value);
            }
        }

        const mountedPlainRoots = new Set<string>();
        for (const [addr, info] of blocksByAddr.entries()) {
            if (info.op === '+' && !instanceRoots.has(addr)) mountedPlainRoots.add(addr);
        }
        const isOverrideInsideInstance = (addr: string, op: string | null): boolean => {
            if (op === '+') return false;
            let bestInstLen = -1;
            for (const inst of instanceRoots) {
                if (addr !== inst && addr.startsWith(`${inst}/`) && inst.length > bestInstLen) bestInstLen = inst.length;
            }
            if (bestInstLen < 0) return false;
            for (const mounted of mountedPlainRoots) {
                if (addr !== mounted && addr.startsWith(`${mounted}/`) && mounted.length > bestInstLen) return false;
            }
            return true;
        };

        const effIds = new Map<string, string>();
        const usedIds = new Set<string>();
        const rootDerived = derivedChainedNodeFileId(prefabUuid, '.');
        const rootIdEntry = blocksByAddr.get('.')?.map.entries.find(e => e.key === 'id');
        const rootEff = rootIdEntry && rootIdEntry.value.kind === 'scalar' && typeof rootIdEntry.value.value === 'string'
            ? rootIdEntry.value.value
            : rootDerived;
        effIds.set('.', rootEff);
        usedIds.add(rootEff);

        const nonRootAddrs = [...blocksByAddr.keys()]
            .filter(a => a !== '.')
            .sort((a, b) => decodeAddress(a).length - decodeAddress(b).length);

        for (const addr of nonRootAddrs) {
            const info = blocksByAddr.get(addr)!;
            if (isOverrideInsideInstance(addr, info.op)) continue;
            const segs = decodeAddress(addr);
            const parentAddr = segs.length === 1 ? '.' : encodeAddress(segs.slice(0, -1));
            const parentEff = effIds.get(parentAddr) ?? derivedFileId(prefabUuid, parentAddr);
            const localSeg = encodeAddress([segs[segs.length - 1]]);
            const isInst = info.map.entries.some(e => e.key === 'instance');
            const derived = isInst
                ? derivedChainedInstanceFileId(parentEff, localSeg)
                : derivedChainedNodeFileId(parentEff, localSeg);
            const idEntry = info.map.entries.find(e => e.key === 'id');
            if (idEntry && idEntry.value.kind === 'scalar' && typeof idEntry.value.value === 'string') {
                effIds.set(addr, idEntry.value.value);
                usedIds.add(idEntry.value.value);
            } else {
                let candidate = derived;
                let salt = 1;
                while (usedIds.has(candidate) || explicitIds.has(candidate)) {
                    candidate = derivedChainedNodeFileId(derived, `#${salt++}`);
                }
                effIds.set(addr, candidate);
                usedIds.add(candidate);
                missingBlockIds.set(info.key, candidate);
            }
        }
    }

    if (missingTypes.size === 0 && staleTypes.size === 0 && missingBlockIds.size === 0) {
        return { text, astReferenceText: text, fixes: [] };
    }

    // 3. Pure AST reference computation (`outRoot` + `AppliedFix[]`).
    const fixes: AppliedFix[] = [];
    const outRoot = new WMap();
    let wroteTypes = false;
    const mergedTypes = new Map<string, WValue>([...existingTypeWValues, ...missingTypes]);
    for (const [name, stale] of staleTypes) {
        mergedTypes.set(name, stale.newCid);
    }
    const buildTypesMap = () => new WMap([...mergedTypes.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)));

    for (const entry of rootMap.entries) {
        if (entry.key === '$types') {
            outRoot.set('$types', (missingTypes.size > 0 || staleTypes.size > 0) ? buildTypesMap() : yToWValue(entry.value));
            wroteTypes = true;
            continue;
        }
        if (entry.key === '$objects' && !wroteTypes && missingTypes.size > 0) {
            outRoot.set('$types', buildTypesMap());
            wroteTypes = true;
        }
        const val = yToWValue(entry.value);
        const backfillId = missingBlockIds.get(entry.key);
        if (backfillId && val instanceof WMap) {
            const instIdx = val.entries.findIndex(([k]) => k === 'instance');
            if (instIdx >= 0) val.entries.splice(instIdx + 1, 0, ['id', backfillId]);
            else val.entries.unshift(['id', backfillId]);
            fixes.push({
                file: displayFile,
                pointer: `/${entry.key}/id`,
                code: DiagnosticCode.OVERRIDE_ID_STALE,
                kind: 'backfill-id',
                before: {},
                after: { text: `id: ${backfillId}` },
            });
        }
        outRoot.set(entry.key, val);
    }
    if (!wroteTypes && missingTypes.size > 0) {
        outRoot.set('$types', buildTypesMap());
    }
    for (const [name, cid] of missingTypes) {
        fixes.push({
            file: displayFile,
            pointer: `/$types/${name}`,
            code: DiagnosticCode.TYPE_UNKNOWN,
            kind: 'backfill-types',
            before: {},
            after: { text: `${name}: ${cid}` },
        });
    }
    for (const [name, stale] of staleTypes) {
        fixes.push({
            file: displayFile,
            pointer: `/$types/${name}`,
            code: DiagnosticCode.TYPE_UNKNOWN,
            kind: 'backfill-types',
            before: { text: `${name}: ${stale.oldCid}` },
            after: { text: `${name}: ${stale.newCid}` },
        });
    }
    const astReferenceText = writeYamlSubset(outRoot);

    // 4. Build surgical text splices directly on `text`.
    const eol = detectEol(text);
    const splices: OrderedSplice[] = [];
    let nextOrder = 0;
    const pushSplice = (start: number, end: number, replacement: string) => {
        splices.push({ start, end, text: replacement, order: nextOrder++ });
    };

    // If any mutated block or `$types` carries a map-level `&anchor`, detach untouched `*alias`
    // consumers so mutating the anchored map in-place never leaks `id:` or `$types` entries elsewhere.
    const mutatedMapAnchors = new Set<string>();
    const mutatedKeys = new Set<string>(missingBlockIds.keys());
    if ((missingTypes.size > 0 || staleTypes.size > 0) && typesEntry) mutatedKeys.add('$types');
    for (const entry of rootMap.entries) {
        if (!mutatedKeys.has(entry.key)) continue;
        if (entry.value.range.start <= entry.keyRange.end || text[entry.value.range.start] === '*') continue;
        const gapEnd = text[entry.value.range.start] === '{' || text[entry.value.range.start] === '['
            ? entry.value.range.start
            : lineStartOf(text, entry.value.range.start);
        if (gapEnd <= entry.keyRange.end) continue;
        const headerGap = text.slice(entry.keyRange.end, gapEnd).replace(/#[^\r\n]*/g, '');
        const anchorMatch = /&([^\s,[\]{}:]+)/.exec(headerGap);
        if (anchorMatch) mutatedMapAnchors.add(anchorMatch[1]);
    }
    if (mutatedMapAnchors.size > 0) {
        for (const usage of collectUntouchedAliasUsages(text, rootMap, mutatedKeys, mutatedMapAnchors)) {
            pushSplice(usage.range.start, usage.range.end, anyFlowYaml(yToWValue(usage.value)));
        }
    }

    // 4a. Surgical `.tprefab` missing `id:` splices.
    for (let entryIdx = 0; entryIdx < rootMap.entries.length; entryIdx++) {
        const entry = rootMap.entries[entryIdx];
        const backfillId = missingBlockIds.get(entry.key);
        if (!backfillId || entry.value.kind !== 'map') continue;
        const blockMap = entry.value;
        const firstChar = text[blockMap.range.start];

        if (firstChar === '*') {
            const wmap = yToWValue(blockMap) as WMap;
            const instIdx = wmap.entries.findIndex(([k]) => k === 'instance');
            if (instIdx >= 0) wmap.entries.splice(instIdx + 1, 0, ['id', backfillId]);
            else wmap.entries.unshift(['id', backfillId]);
            pushSplice(blockMap.range.start, blockMap.range.end, anyFlowYaml(wmap));
        } else if (firstChar === '{') {
            const formattedId = scalarText(backfillId, true);
            if (blockMap.entries.length === 0) {
                const inner = text.slice(blockMap.range.start + 1, blockMap.range.end - 1);
                if (!inner.includes('#')) {
                    pushSplice(blockMap.range.start + 1, blockMap.range.end - 1, `id: ${formattedId}`);
                } else {
                    const entryBoundStart = blockEntryBoundStart(text, rootMap, rootMap.entries, entryIdx);
                    const indent = blockEntryIndent(text, entry, entryBoundStart);
                    pushSplice(
                        blockMap.range.end - 1,
                        blockMap.range.end - 1,
                        `${eol}${indent}  id: ${formattedId}${eol}${indent}`,
                    );
                }
            } else {
                const instIdx = blockMap.entries.findIndex(e => e.key === 'instance');
                if (instIdx >= 0) {
                    const instEntry = blockMap.entries[instIdx];
                    const nextFlowBound = instIdx + 1 < blockMap.entries.length
                        ? flowEntryStart(text, instEntry.keyRange.end, blockMap.entries[instIdx + 1])
                        : blockMap.range.end - 1;
                    const ins = insertAfterFlowEntry(text, blockMap.range.end, nextFlowBound, instEntry, `id: ${formattedId}`);
                    pushSplice(ins.pos, ins.pos, ins.text);
                } else {
                    const pos = flowEntryStart(text, flowEntryBoundStart(text, blockMap.range.start, blockMap.entries, 0), blockMap.entries[0]);
                    pushSplice(pos, pos, `id: ${formattedId}, `);
                }
            }
        } else {
            const formattedId = scalarText(backfillId, false);
            const instIdx = blockMap.entries.findIndex(e => e.key === 'instance');
            if (instIdx >= 0) {
                const instEntry = blockMap.entries[instIdx];
                const instBoundStart = blockEntryBoundStart(text, blockMap, blockMap.entries, instIdx);
                const instBoundEnd = instIdx + 1 < blockMap.entries.length
                    ? blockEntryLineStart(
                        text,
                        blockMap.entries[instIdx + 1],
                        afterEntryValueEnd(text, instEntry, blockMap.entries[instIdx + 1].keyRange.start),
                    )
                    : text.length;
                const childIndent = blockEntryIndent(text, instEntry, instBoundStart);
                const { offset, needsLeadingEol } = entryNextLineOffset(text, instEntry, instBoundEnd);
                if (needsLeadingEol) {
                    pushSplice(offset, offset, `${eol}${childIndent}id: ${formattedId}`);
                } else {
                    pushSplice(offset, offset, `${childIndent}id: ${formattedId}${eol}`);
                }
            } else {
                const firstChild = blockMap.entries[0];
                const firstBoundStart = blockEntryBoundStart(text, blockMap, blockMap.entries, 0);
                const firstLineStart = blockEntryLineStart(text, firstChild, firstBoundStart);
                const childIndent = blockEntryIndent(text, firstChild, firstBoundStart);
                pushSplice(firstLineStart, firstLineStart, `${childIndent}id: ${formattedId}${eol}`);
            }
        }
    }

    // 4b. Surgical `$types:` splices (strictly kept at tail when missing, or updated in-place when existing).
    if (missingTypes.size > 0 || staleTypes.size > 0) {
        const sortedMissing = [...missingTypes.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
        const objectsEntryIndex = rootMap.entries.findIndex(e => e.key === '$objects');
        const objectsEntry = objectsEntryIndex >= 0 ? rootMap.entries[objectsEntryIndex] : undefined;
        const rootIsFlow = text[rootMap.range.start] === '{';

        if (typesEntry) {
            const tVal = typesEntry.value;
            const tFirstChar = text[tVal.range.start];
            const typesNextTopBound = typesEntryIndex + 1 < rootMap.entries.length
                ? blockEntryLineStart(
                    text,
                    rootMap.entries[typesEntryIndex + 1],
                    afterEntryValueEnd(text, typesEntry, rootMap.entries[typesEntryIndex + 1].keyRange.start),
                )
                : text.length;
            if (tVal.kind === 'map' && tFirstChar !== '*' && staleTypes.size) {
                for (const item of tVal.entries) {
                    const stale = staleTypes.get(item.key);
                    if (!stale) continue;
                    const { start, end } = item.value.range;
                    const quote = text[start];
                    if ((quote === "'" || quote === '"') && looksLikeCid(stale.newCid)) {
                        // Compressed IDs contain no escape characters. Leave both quotes in place.
                        pushSplice(start + 1, end - 1, stale.newCid);
                    } else {
                        pushSplice(start, end, scalarText(stale.newCid, tFirstChar === '{'));
                    }
                }
            }
            if (tFirstChar === '*') {
                pushSplice(tVal.range.start, tVal.range.end, anyFlowYaml(buildTypesMap()));
            } else if (tVal.kind === 'scalar' && tVal.value === null) {
                if (rootIsFlow) {
                    const pos = afterEntryValueEnd(text, typesEntry, rootMap.range.end - 1);
                    const flowTypes = `{${sortedMissing.map(([k, v]) => `${keyText(k, true)}: ${scalarText(v, true)}`).join(', ')}}`;
                    pushSplice(pos, pos, ` ${flowTypes}`);
                } else {
                    const typesBoundStart = blockEntryBoundStart(text, rootMap, rootMap.entries, typesEntryIndex);
                    const typesIndent = blockEntryIndent(text, typesEntry, typesBoundStart);
                    const entryLines = sortedMissing
                        .map(([k, v]) => `${typesIndent}  ${keyText(k, false)}: ${scalarText(v, false)}`)
                        .join(eol);
                    const { offset, needsLeadingEol } = entryNextLineOffset(text, typesEntry, typesNextTopBound);
                    pushSplice(offset, offset, needsLeadingEol ? `${eol}${entryLines}` : `${entryLines}${eol}`);
                }
            } else if (tVal.kind === 'map' && tFirstChar === '{') {
                const tEntries = tVal.entries;
                if (sortedMissing.length === 0) {
                    // Stale entries already updated in-place.
                } else if (tEntries.length === 0) {
                    const inner = text.slice(tVal.range.start + 1, tVal.range.end - 1);
                    const joined = sortedMissing.map(([k, v]) => `${keyText(k, true)}: ${scalarText(v, true)}`).join(', ');
                    if (!inner.includes('#')) {
                        pushSplice(tVal.range.start + 1, tVal.range.end - 1, joined);
                    } else {
                        const typesBoundStart = blockEntryBoundStart(text, rootMap, rootMap.entries, typesEntryIndex);
                        const indent = blockEntryIndent(text, typesEntry, typesBoundStart);
                        pushSplice(tVal.range.end - 1, tVal.range.end - 1, `${eol}${indent}  ${joined}${eol}${indent}`);
                    }
                } else {
                    const buckets: Array<Array<[string, string]>> = Array.from({ length: tEntries.length + 1 }, () => []);
                    for (const pair of sortedMissing) {
                        const idx = tEntries.findIndex(e => pair[0] < e.key);
                        if (idx === -1) buckets[tEntries.length].push(pair);
                        else buckets[idx].push(pair);
                    }
                    if (buckets[0].length > 0) {
                        const pos = flowEntryStart(text, flowEntryBoundStart(text, tVal.range.start, tEntries, 0), tEntries[0]);
                        const joined = buckets[0].map(([k, v]) => `${keyText(k, true)}: ${scalarText(v, true)}`).join(', ');
                        pushSplice(pos, pos, `${joined}, `);
                    }
                    for (let i = 0; i < tEntries.length; i++) {
                        if (buckets[i + 1].length > 0) {
                            const joined = buckets[i + 1].map(([k, v]) => `${keyText(k, true)}: ${scalarText(v, true)}`).join(', ');
                            const nextFlowBound = i + 1 < tEntries.length
                                ? flowEntryStart(text, tEntries[i].keyRange.end, tEntries[i + 1])
                                : tVal.range.end - 1;
                            const ins = insertAfterFlowEntry(text, tVal.range.end, nextFlowBound, tEntries[i], joined);
                            pushSplice(ins.pos, ins.pos, ins.text);
                        }
                    }
                }
            } else if (tVal.kind === 'map') {
                const tEntries = tVal.entries;
                if (sortedMissing.length > 0) {
                const firstBoundStart = blockEntryBoundStart(text, tVal, tEntries, 0);
                const entryIndent = blockEntryIndent(text, tEntries[0], firstBoundStart);
                const buckets: Array<Array<[string, string]>> = Array.from({ length: tEntries.length + 1 }, () => []);
                for (const pair of sortedMissing) {
                    const idx = tEntries.findIndex(e => pair[0] < e.key);
                    if (idx === -1) buckets[tEntries.length].push(pair);
                    else buckets[idx].push(pair);
                }
                if (buckets[0].length > 0) {
                    const pos = blockEntryLineStart(text, tEntries[0], firstBoundStart);
                    const lines = buckets[0].map(([k, v]) => `${entryIndent}${keyText(k, false)}: ${scalarText(v, false)}`).join(eol);
                    pushSplice(pos, pos, `${lines}${eol}`);
                }
                for (let i = 0; i < tEntries.length; i++) {
                    if (buckets[i + 1].length > 0) {
                        const itemBoundEnd = i + 1 < tEntries.length
                            ? blockEntryLineStart(
                                text,
                                tEntries[i + 1],
                                afterEntryValueEnd(text, tEntries[i], tEntries[i + 1].keyRange.start),
                            )
                            : typesNextTopBound;
                        const { offset, needsLeadingEol } = entryNextLineOffset(text, tEntries[i], itemBoundEnd);
                        const lines = buckets[i + 1]
                            .map(([k, v]) => `${entryIndent}${keyText(k, false)}: ${scalarText(v, false)}`)
                            .join(eol);
                        pushSplice(offset, offset, needsLeadingEol ? `${eol}${lines}` : `${lines}${eol}`);
                    }
                }
                }
            }
        } else if (rootIsFlow) {
            const flowTypesObj = `{${sortedMissing.map(([k, v]) => `${keyText(k, true)}: ${scalarText(v, true)}`).join(', ')}}`;
            if (objectsEntry) {
                const pos = flowEntryStart(
                    text,
                    flowEntryBoundStart(text, rootMap.range.start, rootMap.entries, objectsEntryIndex),
                    objectsEntry,
                );
                pushSplice(pos, pos, `$types: ${flowTypesObj}, `);
            } else if (rootMap.entries.length > 0) {
                const lastEntry = rootMap.entries[rootMap.entries.length - 1];
                const ins = insertAfterFlowEntry(text, rootMap.range.end, rootMap.range.end - 1, lastEntry, `$types: ${flowTypesObj}`);
                pushSplice(ins.pos, ins.pos, ins.text);
            } else {
                pushSplice(rootMap.range.start + 1, rootMap.range.end - 1, `$types: ${flowTypesObj}`);
            }
        } else {
            const topIndent = rootMap.entries.length > 0
                ? blockEntryIndent(text, rootMap.entries[0], blockEntryBoundStart(text, rootMap, rootMap.entries, 0))
                : '';
            const typesBlock = [
                `${topIndent}$types:`,
                ...sortedMissing.map(([k, v]) => `${topIndent}  ${keyText(k, false)}: ${scalarText(v, false)}`),
            ].join(eol);

            let hasTopBlankLines = false;
            for (let i = 1; i < rootMap.entries.length; i++) {
                const prevNext = entryNextLineOffset(text, rootMap.entries[i - 1], rootMap.entries[i].keyRange.start).offset;
                const currLine = blockEntryLineStart(text, rootMap.entries[i], prevNext);
                if (currLine > prevNext && /(?:^|\n)[ \t]*\r?\n/.test(text.slice(prevNext, currLine))) {
                    hasTopBlankLines = true;
                    break;
                }
            }

            if (objectsEntry) {
                const objectsBoundStart = blockEntryBoundStart(text, rootMap, rootMap.entries, objectsEntryIndex);
                let insertPos = blockEntryLineStart(text, objectsEntry, objectsBoundStart);
                // Keep any header `# comment` lines immediately preceding `$objects:` attached to `$objects:`
                // when they sit below a blank line.
                let probe = insertPos;
                let commentBlockStart = insertPos;
                while (probe > 0) {
                    const prevLineEnd = probe - (probe >= 2 && text[probe - 2] === '\r' && text[probe - 1] === '\n' ? 2 : 1);
                    const prevLineStart = lineStartOf(text, prevLineEnd);
                    const prevLine = text.slice(prevLineStart, prevLineEnd);
                    if (/^[ \t]*#/.test(prevLine)) {
                        commentBlockStart = prevLineStart;
                        probe = prevLineStart;
                        continue;
                    }
                    if (commentBlockStart < insertPos && /^[ \t]*$/.test(prevLine)) {
                        insertPos = commentBlockStart;
                    }
                    break;
                }

                let precededByBlankLine = false;
                if (insertPos > 0) {
                    const prevEnd = insertPos - (insertPos >= 2 && text[insertPos - 2] === '\r' && text[insertPos - 1] === '\n' ? 2 : 1);
                    const prevStart = lineStartOf(text, prevEnd);
                    precededByBlankLine = /^[ \t]*$/.test(text.slice(prevStart, prevEnd));
                }
                const prefix = !precededByBlankLine && hasTopBlankLines && insertPos > 0 ? eol : '';
                const suffix = precededByBlankLine || hasTopBlankLines ? `${eol}${eol}` : eol;
                pushSplice(insertPos, insertPos, `${prefix}${typesBlock}${suffix}`);
            } else {
                const hadEofInsertWithoutTrailingNl = splices.some(s => s.start === text.length && !s.text.endsWith('\n'));
                if (hadEofInsertWithoutTrailingNl) {
                    const blank = hasTopBlankLines ? eol : '';
                    pushSplice(text.length, text.length, `${eol}${blank}${typesBlock}${eol}`);
                } else if (!text.endsWith('\n')) {
                    const lead = text.endsWith('\r') ? '\n' : eol;
                    const blank = hasTopBlankLines ? eol : '';
                    pushSplice(text.length, text.length, `${lead}${blank}${typesBlock}${eol}`);
                } else {
                    const beforeLastNl = text.length - (text.endsWith('\r\n') ? 2 : 1);
                    const lastLineStart = lineStartOf(text, beforeLastNl);
                    const alreadyEndsWithBlankLine = beforeLastNl > 0 && /^[ \t]*$/.test(text.slice(lastLineStart, beforeLastNl));
                    const blank = hasTopBlankLines && !alreadyEndsWithBlankLine ? eol : '';
                    pushSplice(text.length, text.length, `${blank}${typesBlock}${eol}`);
                }
            }
        }
    }

    // 5. Mandatory YAML AST equivalence guard on `surgicalText` vs `astReferenceText`.
    const surgicalText = applyOrderedSplices(text, splices);
    if (surgicalText === undefined) {
        recordSurgicalFallback('overlapping surgical backfill splice ranges', options);
        return { text: astReferenceText, astReferenceText, fixes, fellBack: true };
    }
    const parsedSurgical = parseYamlSubset(surgicalText);
    const parsedAst = parseYamlSubset(astReferenceText);
    if (
        !parsedSurgical.ok
        || parsedSurgical.value.kind !== 'map'
        || !parsedAst.ok
        || parsedAst.value.kind !== 'map'
        || !rootMapsEquivalentForBackfill(parsedSurgical.value, parsedAst.value)
    ) {
        recordSurgicalFallback('YAML AST mismatch between surgical backfill and WMap reference', options);
        return { text: astReferenceText, astReferenceText, fixes, fellBack: true };
    }

    return { text: surgicalText, astReferenceText, fixes };
}

/**
 * Projects asset reference scalar changes (`db://`, `asset://`, `uuid://`) computed between two
 * anchor-expanded texts (`expandedBefore` -> `expandedAfter`) onto `anchoredSource`, preserving
 * all shared YAML `&anchor` / `*alias` occurrences and detaching an individual `*alias` scalar
 * only if its resolved value diverged from `&anchor`.
 */
export function projectAnchoredAssetScalarEdits(
    anchoredSource: string,
    expandedBefore: string,
    expandedAfter: string,
): string | undefined {
    const valuesByPath = (source: string) => {
        const occs = textYamlAssetOccurrences(source);
        return occs ? new Map(occs.map(item => [jsonPointer(item.yamlPath), item.value])) : undefined;
    };
    const origSourceMap = valuesByPath(anchoredSource);
    const before = valuesByPath(expandedBefore);
    const after = valuesByPath(expandedAfter);
    if (!origSourceMap || !before || !after) return undefined;

    // Pass 1: edit non-alias scalar occurrences whose expanded pointer changed value.
    const pass1 = editTextYamlAssetScalars(anchoredSource, item => {
        if (anchoredSource[item.range.start] === '*') return undefined;
        const pointer = jsonPointer(item.yamlPath);
        const nextVal = after.get(pointer);
        return nextVal !== undefined && nextVal !== before.get(pointer) ? nextVal : undefined;
    });
    if (!pass1) return undefined;

    const sameAssetRef = (actual: string, expected: string): boolean => {
        if (actual === expected) return true;
        if (actual.startsWith('db://') && expected.startsWith('db://')) {
            const a = splitAssetFragment(actual);
            const e = splitAssetFragment(expected);
            if (a.path === e.path && (e.fragment === undefined || a.fragment === e.fragment)) return true;
        }
        return false;
    };

    // Pass 2: verify scalar `*alias` occurrences still evaluate to their intended post-fix values;
    // detach only an `*alias` whose `&anchor` diverged from it.
    const pass2 = editTextYamlAssetScalars(pass1.text, item => {
        if (pass1.text[item.range.start] !== '*') return undefined;
        const pointer = jsonPointer(item.yamlPath);
        const beforeRef = before.get(pointer);
        const afterRef = after.get(pointer);
        const origVal = origSourceMap.get(pointer);
        if (afterRef !== undefined && afterRef !== beforeRef) {
            return !sameAssetRef(item.value, afterRef) ? afterRef : undefined;
        }
        if (afterRef === beforeRef && origVal !== undefined && !sameAssetRef(item.value, afterRef ?? origVal)) {
            return origVal;
        }
        return undefined;
    });
    return pass2?.text;
}

/**
 * Verifies that `surgicalText` parses cleanly as `.tscene`/`.tprefab` YAML and decodes via
 * `loadTsceneDocument` to an object graph semantically & structurally identical to `referenceText`.
 */
export function verifySurgicalSemanticEquivalence(
    file: string,
    surgicalText: string,
    referenceText: string,
    project: TsceneProject,
): { ok: true } | { ok: false; reason: string } {
    const parsed = parseYamlSubset(surgicalText);
    if (!parsed.ok || parsed.value.kind !== 'map') {
        return { ok: false, reason: 'surgical output failed parseYamlSubset' };
    }

    const sceneUuid = metaUuidOf(file);
    const refStrict = loadTsceneDocument(file, referenceText, project, { sceneUuid });
    if (refStrict.ok) {
        const surgStrict = loadTsceneDocument(file, surgicalText, project, { sceneUuid });
        if (!surgStrict.ok) {
            return { ok: false, reason: 'surgical output failed strict loadTsceneDocument while reference succeeded' };
        }
        if (!isDeepStrictEqual(surgStrict.document.objects, refStrict.document.objects)) {
            return { ok: false, reason: 'strict loadTsceneDocument objects differed from reference AST rewrite' };
        }
        const diffs = semanticDifferences([...surgStrict.document.objects], [...refStrict.document.objects], {
            prefabLoader: project.prefabLoader,
            assetUuid: project.lookups.assetUuid,
        });
        if (diffs.length > 0) {
            return { ok: false, reason: `semanticDifferences reported: ${diffs[0]}` };
        }
        return { ok: true };
    }

    const refTolerant = loadTsceneDocument(file, referenceText, project, { sceneUuid, tolerantOverrides: true });
    if (!refTolerant.ok) {
        return { ok: false, reason: 'reference output failed tolerant loadTsceneDocument' };
    }
    const surgTolerant = loadTsceneDocument(file, surgicalText, project, { sceneUuid, tolerantOverrides: true });
    if (!surgTolerant.ok) {
        return { ok: false, reason: 'surgical output failed tolerant loadTsceneDocument' };
    }
    if (!isDeepStrictEqual(surgTolerant.document.objects, refTolerant.document.objects)) {
        // Note: if an anchored file had a repeated `db://...#fragment` inside an uncompiled `tscene.unresolved`
        // dead override block, `normalizeTsceneText` strips the duplicate `#fragment` in `referenceText` while
        // `surgicalText` preserves it verbatim. Check `semanticDifferences` before declaring a mismatch;
        // if even non-unresolved objects differ, reject.
        const diffs = semanticDifferences([...surgTolerant.document.objects], [...refTolerant.document.objects], {
            prefabLoader: project.prefabLoader,
            assetUuid: project.lookups.assetUuid,
        });
        if (diffs.length > 0) {
            return { ok: false, reason: `tolerant semanticDifferences reported: ${diffs[0]}` };
        }
        return { ok: false, reason: 'tolerant loadTsceneDocument objects differed from reference AST rewrite' };
    }
    return { ok: true };
}

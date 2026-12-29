import fs, { copySync, ensureDirSync, writeJsonSync } from 'fs-extra';
import cp from 'child_process';
import os from 'os';
import path from 'path';
import { Worker } from 'worker_threads';
import { isPerfSwitchEnabled } from '../../../../base/perf-switches';

export const MIN_PARALLEL_FBX_BYTES = 4 * 1024 * 1024;
export const DEFAULT_PARALLEL_FBX_GROUPS = 8;
let cachedLogicalCpuCount: number | null = null;

export function getCachedLogicalCpuCount(): number {
    if (cachedLogicalCpuCount === null) {
        cachedLogicalCpuCount = Math.max(1, os.cpus().length || 1);
    }
    return cachedLogicalCpuCount;
}

export function __resetLogicalCpuCountCacheForTest(): void {
    cachedLogicalCpuCount = null;
}
const DEFAULT_GROUP_TIMEOUT_MS = 60_000;
const FBX_MAGIC = 'Kaydara FBX Binary  ';

export function isFbxParallelStacksActive(): boolean {
    return isPerfSwitchEnabled('fbxParallelAnimStacks');
}

type FbxProp = number | string | boolean | null;

export interface FbxNodeRec {
    name: string;
    props: FbxProp[];
    children: FbxNodeRec[];
    start: number;
    end: number;
    plen: number;
    nprops: number;
    propsStart: number;
    propEnd: number;
}

export interface FbxParsedBinary {
    data: Buffer;
    is64: boolean;
    fixedSize: number;
    nullSize: number;
    topNodes: FbxNodeRec[];
    topNullEnd: number;
    footerBytes: Buffer;
}

function parseFbxBinaryTree(data: Buffer): FbxParsedBinary {
    if (data.length < 64 || data.toString('latin1', 0, 20) !== FBX_MAGIC) {
        throw new Error('not a Kaydara binary FBX (ASCII FBX or non-FBX)');
    }
    const version = data.readUInt32LE(23);
    const is64 = version >= 7500;
    const fixedSize = is64 ? 25 : 13;
    const nullSize = is64 ? 25 : 13;

    const readEnd = (pos: number): number => {
        if (pos + 8 > data.length) throw new Error(`unexpected EOF reading node header at ${pos}`);
        return is64 ? Number(data.readBigUInt64LE(pos)) : data.readUInt32LE(pos);
    };

    const parseNode = (pos: number): { node: FbxNodeRec | null; next: number } => {
        const end = readEnd(pos);
        if (end === 0) return { node: null, next: pos + nullSize };
        const nprops = is64 ? Number(data.readBigUInt64LE(pos + 8)) : data.readUInt32LE(pos + 4);
        const plen = is64 ? Number(data.readBigUInt64LE(pos + 16)) : data.readUInt32LE(pos + 8);
        const nlen = data[pos + fixedSize - 1];
        const nameStart = pos + fixedSize;
        if (nameStart + nlen > data.length) throw new Error(`bad node name bounds at ${pos}`);
        const name = data.toString('ascii', nameStart, nameStart + nlen);
        const propsStart = nameStart + nlen;
        const pend = propsStart + plen;
        if (pend > end || end > data.length) throw new Error(`node ${name} bounds exceed parent: pend=${pend} end=${end} len=${data.length}`);
        let p = propsStart;
        const props: FbxProp[] = [];
        while (p < pend) {
            const t = String.fromCharCode(data[p]);
            p++;
            if (t === 'Y') { props.push(data.readInt16LE(p)); p += 2; }
            else if (t === 'C') { props.push(data[p] !== 0); p += 1; }
            else if (t === 'I') { props.push(data.readInt32LE(p)); p += 4; }
            else if (t === 'F') { props.push(data.readFloatLE(p)); p += 4; }
            else if (t === 'D') { props.push(data.readDoubleLE(p)); p += 8; }
            else if (t === 'L') { props.push(Number(data.readBigInt64LE(p))); p += 8; }
            else if (t === 'R' || t === 'S') {
                const ln = data.readUInt32LE(p);
                p += 4;
                props.push(t === 'S' ? data.toString('utf8', p, p + ln) : null);
                p += ln;
            } else if ('fdlib'.includes(t)) {
                const clen = data.readUInt32LE(p + 8);
                p += 12 + clen;
                props.push(null);
            } else {
                throw new Error(`unknown FBX property type ${JSON.stringify(t)} at ${p - 1} in node ${name}`);
            }
        }
        if (p !== pend) throw new Error(`property byte length mismatch in ${name}: p=${p} pend=${pend}`);
        const children: FbxNodeRec[] = [];
        while (p < end) {
            const childEnd = readEnd(p);
            if (childEnd === 0) {
                p += nullSize;
                break;
            }
            const r = parseNode(p);
            if (r.node) children.push(r.node);
            p = r.next;
        }
        if (p !== end) throw new Error(`node EndOffset mismatch for ${name}: consumed=${p} end=${end}`);
        return { node: { name, props, children, start: pos, end, plen, nprops, propsStart, propEnd: pend }, next: end };
    };

    const topNodes: FbxNodeRec[] = [];
    let pos = 27;
    while (pos < data.length) {
        if (readEnd(pos) === 0) break;
        const r = parseNode(pos);
        if (r.node) topNodes.push(r.node);
        pos = r.next;
    }
    if (pos + nullSize > data.length || readEnd(pos) !== 0) {
        throw new Error(`top-level null record missing at ${pos}`);
    }
    return {
        data,
        is64,
        fixedSize,
        nullSize,
        topNodes,
        topNullEnd: pos,
        footerBytes: Buffer.from(data.subarray(pos + nullSize)),
    };
}

function makeNodeHeader(end: number, nprops: number, plen: number, name: string, is64: boolean, fixedSize: number): Buffer {
    const nameBuf = Buffer.from(name, 'ascii');
    const h = Buffer.alloc(fixedSize);
    if (is64) {
        h.writeBigUInt64LE(BigInt(end), 0);
        h.writeBigUInt64LE(BigInt(nprops), 8);
        h.writeBigUInt64LE(BigInt(plen), 16);
    } else {
        h.writeUInt32LE(end, 0);
        h.writeUInt32LE(nprops, 4);
        h.writeUInt32LE(plen, 8);
    }
    h[fixedSize - 1] = nameBuf.length;
    return Buffer.concat([h, nameBuf]);
}

function serializeFbxNodeAt(parsed: FbxParsedBinary, orig: FbxNodeRec, absStart: number, overrideChildren?: FbxNodeRec[]): Buffer {
    const { data, is64, fixedSize, nullSize } = parsed;
    const nameBuf = Buffer.from(orig.name, 'ascii');
    const propBytes = data.subarray(orig.propsStart, orig.propEnd);
    const origLastChildEnd = orig.children.length ? orig.children[orig.children.length - 1].end : (orig.propsStart + orig.plen);
    const hadNull = (orig.end - origLastChildEnd) === nullSize;
    if (!overrideChildren && orig.children.length === 0) {
        const buf = Buffer.from(data.subarray(orig.start, orig.end));
        const nodeEnd = absStart + buf.length;
        if (is64) buf.writeBigUInt64LE(BigInt(nodeEnd), 0);
        else buf.writeUInt32LE(nodeEnd, 0);
        return buf;
    }
    const kids = overrideChildren || orig.children;
    let cur = absStart + fixedSize + nameBuf.length + orig.plen;
    const kidBufs: Buffer[] = [];
    for (const k of kids) {
        const kb = serializeFbxNodeAt(parsed, k, cur, undefined);
        kidBufs.push(kb);
        cur += kb.length;
    }
    const outNullLen = (kids.length > 0 || hadNull) ? nullSize : 0;
    return Buffer.concat([
        makeNodeHeader(cur + outNullLen, orig.nprops, orig.plen, orig.name, is64, fixedSize),
        propBytes,
        ...kidBufs,
        ...(outNullLen ? [Buffer.alloc(nullSize)] : []),
    ]);
}

interface FbxConnInfo {
    ctype: string;
    cid: number;
    pid: number;
    node: FbxNodeRec;
}

export interface FbxAnimSplitPlan {
    parsed: FbxParsedBinary;
    objsNode: FbxNodeRec;
    connsNode: FbxNodeRec;
    takesNode?: FbxNodeRec;
    stacks: FbxNodeRec[];
    stackWeights: number[];
    allAnimIds: Set<number>;
    idClass: Map<number, string>;
    layerToStacks: Map<number, Set<number>>;
    cnToStacks: Map<number, Set<number>>;
    curveToStacks: Map<number, Set<number>>;
    conns: FbxConnInfo[];
}

function setAddMulti(map: Map<number, Set<number>>, key: number, value: number): void {
    let s = map.get(key);
    if (!s) {
        s = new Set<number>();
        map.set(key, s);
    }
    s.add(value);
}

function setHasAny(map: Map<number, Set<number>>, key: number, sel: Set<number>): boolean {
    const ss = map.get(key);
    if (!ss) return false;
    for (const s of ss) if (sel.has(s)) return true;
    return false;
}

export function buildFbxAnimSplitPlan(data: Buffer): FbxAnimSplitPlan {
    const parsed = parseFbxBinaryTree(data);
    const objsNode = parsed.topNodes.find(n => n.name === 'Objects');
    const connsNode = parsed.topNodes.find(n => n.name === 'Connections');
    const takesNode = parsed.topNodes.find(n => n.name === 'Takes');
    if (!objsNode || !connsNode) throw new Error('FBX missing Objects or Connections section');

    const idClass = new Map<number, string>();
    const stacks: FbxNodeRec[] = [];
    const layerIds = new Set<number>();
    const cnIds = new Set<number>();
    const curveIds = new Set<number>();
    const curveSizeMap = new Map<number, number>();
    for (const o of objsNode.children) {
        const id = Number(o.props[0]);
        if (!Number.isFinite(id)) throw new Error(`object without numeric id in ${o.name}`);
        if (idClass.has(id)) throw new Error(`duplicate object id ${id}`);
        idClass.set(id, o.name);
        if (o.name === 'AnimationStack') stacks.push(o);
        else if (o.name === 'AnimationLayer') layerIds.add(id);
        else if (o.name === 'AnimationCurveNode') cnIds.add(id);
        else if (o.name === 'AnimationCurve') {
            curveIds.add(id);
            curveSizeMap.set(id, o.end - o.start);
        }
    }
    const stackIdSet = new Set<number>(stacks.map(s => Number(s.props[0])));
    const allAnimIds = new Set<number>([...stackIdSet, ...layerIds, ...cnIds, ...curveIds]);

    const conns: FbxConnInfo[] = [];
    for (const c of connsNode.children) {
        if (c.name !== 'C') continue;
        conns.push({ ctype: String(c.props[0]), cid: Number(c.props[1]), pid: Number(c.props[2]), node: c });
    }

    const layerToStacks = new Map<number, Set<number>>();
    const cnToStacks = new Map<number, Set<number>>();
    const curveToCns = new Map<number, Set<number>>();
    // Pass 1: layers -> stacks (avoid any dependence on Connections file order)
    for (const { cid, pid } of conns) {
        if (idClass.get(cid) === 'AnimationLayer' && idClass.get(pid) === 'AnimationStack') {
            setAddMulti(layerToStacks, cid, pid);
        }
    }
    // Pass 2: curveNodes -> layers -> stacks, curves -> curveNodes
    for (const { cid, pid } of conns) {
        const cCls = idClass.get(cid);
        const pCls = idClass.get(pid);
        if (cCls === 'AnimationCurveNode' && pCls === 'AnimationLayer') {
            const lStacks = layerToStacks.get(pid);
            if (lStacks) for (const st of lStacks) setAddMulti(cnToStacks, cid, st);
        } else if (cCls === 'AnimationCurve' && pCls === 'AnimationCurveNode') {
            setAddMulti(curveToCns, cid, pid);
        }
    }
    const curveToStacks = new Map<number, Set<number>>();
    for (const [cid, cnSet] of curveToCns) {
        for (const cn of cnSet) {
            const cnStacks = cnToStacks.get(cn);
            if (cnStacks) for (const st of cnStacks) setAddMulti(curveToStacks, cid, st);
        }
    }

    const curveEntries = [...curveToStacks.entries()];
    const stackWeights = stacks.map(s => {
        const sid = Number(s.props[0]);
        let w = 0;
        for (const [cid, ss] of curveEntries) {
            if (ss.has(sid)) w += (curveSizeMap.get(cid) || 0) / ss.size;
        }
        return w;
    });

    return {
        parsed,
        objsNode,
        connsNode,
        takesNode,
        stacks,
        stackWeights,
        allAnimIds,
        idClass,
        layerToStacks,
        cnToStacks,
        curveToStacks,
        conns,
    };
}

/**
 * 按权重把原顺序的 stackIds 切成连续 K 组（保持原顺序、覆盖全集、每组非空）。
 */
export function partitionStacksBalanced(stackIds: number[], weights: number[], groupCount: number): number[][] {
    if (stackIds.length !== weights.length) throw new Error(`stackIds length ${stackIds.length} != weights length ${weights.length}`);
    if (stackIds.length === 0) return [];
    const K = Math.max(1, Math.min(Math.floor(groupCount) || 1, stackIds.length));
    const suffixW = new Array<number>(stackIds.length + 1).fill(0);
    for (let i = stackIds.length - 1; i >= 0; i--) {
        suffixW[i] = suffixW[i + 1] + Math.max(0, weights[i] || 0);
    }
    const groups: number[][] = [];
    let idx = 0;
    for (let g = 0; g < K; g++) {
        const remainingGroups = K - g;
        const remainingItems = stackIds.length - idx;
        if (remainingGroups === 1) {
            groups.push(stackIds.slice(idx));
            break;
        }
        const maxTake = remainingItems - (remainingGroups - 1);
        const targetW = suffixW[idx] / remainingGroups;
        let sumW = 0;
        let taken = 0;
        while (taken < maxTake) {
            const w = Math.max(0, weights[idx + taken] || 0);
            if (taken >= 1 && sumW >= targetW && targetW > 0) break;
            if (taken >= 1 && targetW === 0) break;
            sumW += w;
            taken++;
        }
        if (taken === 0) taken = 1;
        groups.push(stackIds.slice(idx, idx + taken));
        idx += taken;
    }
    return groups;
}

function baseStackName(raw: FbxProp): string {
    const s = String(raw || '');
    const idx = s.indexOf('\x00');
    return idx >= 0 ? s.slice(0, idx) : s;
}

export function buildSubFbxBufferFromPlan(plan: FbxAnimSplitPlan, selectedStackIds: number[]): Buffer {
    const { parsed, objsNode, connsNode, takesNode, allAnimIds, idClass, layerToStacks, cnToStacks, curveToStacks, conns } = plan;
    const sel = new Set(selectedStackIds);

    const keepObjId = (id: number): boolean => {
        if (!allAnimIds.has(id)) return true;
        const cls = idClass.get(id);
        if (cls === 'AnimationStack') return sel.has(id);
        if (cls === 'AnimationLayer') return setHasAny(layerToStacks, id, sel);
        if (cls === 'AnimationCurveNode') return setHasAny(cnToStacks, id, sel);
        if (cls === 'AnimationCurve') return setHasAny(curveToStacks, id, sel);
        return false;
    };

    const keptObjs = objsNode.children.filter(o => keepObjId(Number(o.props[0])));
    const keptObjIds = new Set<number>(keptObjs.map(o => Number(o.props[0])));
    const keptConns: FbxNodeRec[] = [];
    for (const c of conns) {
        if ((c.cid === 0 || keptObjIds.has(c.cid)) && (c.pid === 0 || keptObjIds.has(c.pid))) {
            keptConns.push(c.node);
        }
    }
    const otherConnNodes = connsNode.children.filter(c => c.name !== 'C');
    const selNames = new Set<string>();
    for (const s of plan.stacks) {
        if (sel.has(Number(s.props[0]))) selNames.add(baseStackName(s.props[1]));
    }
    const keptTakes = takesNode ? takesNode.children.filter(t => t.name !== 'Take' || selNames.has(String(t.props[0]))) : [];

    const outParts: Buffer[] = [Buffer.from(parsed.data.subarray(0, 27))];
    let absCur = 27;
    for (const tn of parsed.topNodes) {
        let tb: Buffer;
        if (tn.name === 'Objects') tb = serializeFbxNodeAt(parsed, tn, absCur, keptObjs);
        else if (tn.name === 'Connections') tb = serializeFbxNodeAt(parsed, tn, absCur, [...keptConns, ...otherConnNodes]);
        else if (tn.name === 'Takes' && takesNode) tb = serializeFbxNodeAt(parsed, tn, absCur, keptTakes);
        else tb = serializeFbxNodeAt(parsed, tn, absCur, undefined);
        outParts.push(tb);
        absCur += tb.length;
    }
    outParts.push(Buffer.alloc(parsed.nullSize), parsed.footerBytes);
    return Buffer.concat(outParts);
}

// ---------------- Raw JSON text splicing (never re-serializes float tokens) ----------------

function trimSpan(text: string, s: number, e: number): [number, number] {
    while (s < e && /\s/.test(text[s])) s++;
    while (e > s && /\s/.test(text[e - 1])) e--;
    return [s, e];
}

export function splitTopLevelItems(text: string, openIdx: number): { spans: Array<[number, number]>; end: number } {
    const closeCh = text[openIdx] === '[' ? ']' : '}';
    const spans: Array<[number, number]> = [];
    let i = openIdx + 1;
    let start = i;
    let depth = 0;
    let inStr = false;
    while (i < text.length) {
        const c = text[i];
        if (inStr) {
            if (c === '\\') i += 2;
            else {
                if (c === '"') inStr = false;
                i++;
            }
            continue;
        }
        if (c === '"') { inStr = true; i++; continue; }
        if (c === '[' || c === '{') depth++;
        else if (c === ']' || c === '}') {
            if (depth === 0) {
                if (c !== closeCh) throw new Error(`mismatched close bracket ${c} expected ${closeCh}`);
                const ts = trimSpan(text, start, i);
                if (ts[1] > ts[0]) spans.push(ts);
                return { spans, end: i + 1 };
            }
            depth--;
        } else if (c === ',' && depth === 0) {
            const ts = trimSpan(text, start, i);
            if (ts[1] > ts[0]) spans.push(ts);
            start = i + 1;
        }
        i++;
    }
    throw new Error('unterminated JSON structure');
}

interface RawArrayParts {
    prefix: string;
    sep: string;
    suffix: string;
    elems: string[];
}

export function getArrayRawParts(arrValueRaw: string): RawArrayParts {
    const oi = arrValueRaw.indexOf('[');
    if (oi < 0) throw new Error('array raw value missing [');
    const { spans } = splitTopLevelItems(arrValueRaw, oi);
    const elems = spans.map(([s, e]) => arrValueRaw.slice(s, e));
    if (!spans.length) return { prefix: arrValueRaw.slice(0, arrValueRaw.lastIndexOf(']')), sep: ',', suffix: ']', elems };
    return {
        prefix: arrValueRaw.slice(0, spans[0][0]),
        sep: spans.length > 1 ? arrValueRaw.slice(spans[0][1], spans[1][0]) : ',',
        suffix: arrValueRaw.slice(spans[spans.length - 1][1]),
        elems,
    };
}

interface RawObjItem {
    key: string;
    full: string;
    rawValue: string;
}

export function getObjRawParts(objValueRaw: string): { prefix: string; sep: string; suffix: string; items: RawObjItem[] } {
    const oi = objValueRaw.indexOf('{');
    if (oi < 0) throw new Error('object raw value missing {');
    const { spans } = splitTopLevelItems(objValueRaw, oi);
    const items = spans.map(([s, e]) => {
        const seg = objValueRaw.slice(s, e);
        let p = seg.indexOf('"');
        let q = p + 1;
        while (true) {
            if (seg[q] === '\\') q += 2;
            else if (seg[q] === '"') break;
            else q++;
        }
        const key = JSON.parse(seg.slice(p, q + 1)) as string;
        let colon = q + 1;
        while (colon < seg.length && seg[colon] !== ':') colon++;
        let vs = s + colon + 1;
        while (vs < e && /\s/.test(objValueRaw[vs])) vs++;
        return { key, full: objValueRaw.slice(s, e), rawValue: objValueRaw.slice(vs, e) };
    });
    if (!spans.length) return { prefix: '{}', sep: ',', suffix: '', items };
    return {
        prefix: objValueRaw.slice(0, spans[0][0]),
        sep: spans.length > 1 ? objValueRaw.slice(spans[0][1], spans[1][0]) : ',',
        suffix: objValueRaw.slice(spans[spans.length - 1][1]),
        items,
    };
}

export function replaceMemberInt(objRaw: string, key: string, newVal: number): string {
    const re = new RegExp(`("${key}"\\s*:\\s*)(-?\\d+)`);
    if (re.test(objRaw)) return objRaw.replace(re, (_m, p1) => `${p1}${newVal}`);
    const oi = objRaw.indexOf('{');
    return `${objRaw.slice(0, oi + 1)}"${key}": ${newVal}, ${objRaw.slice(oi + 1).replace(/^\s*/, '')}`;
}

interface GltfSamplerLite {
    input: number;
    output: number;
}
interface GltfAnimLite {
    samplers: GltfSamplerLite[];
}
interface GltfAccessorLite {
    bufferView?: number;
}
interface GltfDocLite {
    animations?: GltfAnimLite[];
    accessors: GltfAccessorLite[];
    bufferViews: unknown[];
}

export interface MergedParallelFbxOutput {
    gltfText: string;
    bin: Buffer;
    logs: unknown[];
}

export function mergeParallelFbxOutputs(outDirs: string[]): MergedParallelFbxOutput {
    if (outDirs.length < 2) throw new Error(`expected >=2 group output dirs, got ${outDirs.length}`);
    const raws = outDirs.map(d => fs.readFileSync(path.join(d, 'out.gltf'), 'utf8'));
    const docs = raws.map(r => JSON.parse(r) as GltfDocLite);
    const objParts = raws.map(r => getObjRawParts(r));

    const accParts = objParts.map(op => {
        const item = op.items.find(x => x.key === 'accessors');
        if (!item) throw new Error('group out.gltf missing accessors');
        return getArrayRawParts(item.rawValue);
    });
    const bvParts = objParts.map(op => {
        const item = op.items.find(x => x.key === 'bufferViews');
        if (!item) throw new Error('group out.gltf missing bufferViews');
        return getArrayRawParts(item.rawValue);
    });

    const firstAnimAccs = docs.map(doc => {
        let m = Infinity;
        for (const a of doc.animations || []) {
            for (const s of a.samplers) {
                if (s.input < m) m = s.input;
                if (s.output < m) m = s.output;
            }
        }
        return m === Infinity ? doc.accessors.length : m;
    });
    const firstAnimBvs = docs.map((doc, g) => {
        let m = Infinity;
        for (let ai = firstAnimAccs[g]; ai < doc.accessors.length; ai++) {
            const bv = doc.accessors[ai].bufferView;
            if (bv !== undefined && bv < m) m = bv;
        }
        return m === Infinity ? doc.bufferViews.length : m;
    });
    const N0 = firstAnimAccs[0];
    const NBV0 = firstAnimBvs[0];
    for (const n of firstAnimAccs) {
        if (n !== N0) throw new Error(`non-anim accessor count mismatch across groups: ${firstAnimAccs.join(',')}`);
    }
    for (const n of firstAnimBvs) {
        if (n !== NBV0) throw new Error(`non-anim bufferView count mismatch across groups: ${firstAnimBvs.join(',')}`);
    }
    // Non-animation accessor and bufferView raw JSON must match byte-for-byte across all groups.
    for (let g = 1; g < outDirs.length; g++) {
        for (let i = 0; i < N0; i++) {
            if (accParts[g].elems[i] !== accParts[0].elems[i]) {
                throw new Error(`non-anim accessor #${i} raw text differs in group ${g}`);
            }
        }
        for (let i = 0; i < NBV0; i++) {
            if (bvParts[g].elems[i] !== bvParts[0].elems[i]) {
                throw new Error(`non-anim bufferView #${i} raw text differs in group ${g}`);
            }
        }
    }

    const bvGlobalIndexMapPerGroup: Array<Map<number, number>> = [];
    const binParts: Buffer[] = [fs.readFileSync(path.join(outDirs[0], 'out.bin'))];
    let binLen = binParts[0].length;
    const globalBvRawElems: string[] = bvParts[0].elems.slice(0, NBV0);

    for (let g = 0; g < outDirs.length; g++) {
        const doc = docs[g];
        const bin = g === 0 ? binParts[0] : fs.readFileSync(path.join(outDirs[g], 'out.bin'));
        const localToGlobal = new Map<number, number>();
        for (let i = 0; i < NBV0; i++) localToGlobal.set(i, i);
        if (g === 0) {
            for (let oldBvIdx = NBV0; oldBvIdx < doc.bufferViews.length; oldBvIdx++) {
                localToGlobal.set(oldBvIdx, globalBvRawElems.length);
                globalBvRawElems.push(bvParts[0].elems[oldBvIdx]);
            }
        } else {
            const seen = new Set<number>();
            for (let ai = firstAnimAccs[g]; ai < doc.accessors.length; ai++) {
                const acc = doc.accessors[ai];
                if (acc.bufferView === undefined || seen.has(acc.bufferView)) continue;
                seen.add(acc.bufferView);
                const oldBvIdx = acc.bufferView;
                const oldBv = (doc.bufferViews[oldBvIdx] as { byteOffset?: number; byteLength: number });
                if (!oldBv) throw new Error(`missing bufferView ${oldBvIdx} in group ${g}`);
                const pad = (4 - (binLen % 4)) % 4;
                if (pad) {
                    binParts.push(Buffer.alloc(pad));
                    binLen += pad;
                }
                const srcOff = oldBv.byteOffset || 0;
                binParts.push(Buffer.from(bin.subarray(srcOff, srcOff + oldBv.byteLength)));
                const globalBvIdx = globalBvRawElems.length;
                const newOff = binLen;
                binLen += oldBv.byteLength;
                localToGlobal.set(oldBvIdx, globalBvIdx);
                globalBvRawElems.push(replaceMemberInt(bvParts[g].elems[oldBvIdx], 'byteOffset', newOff));
            }
        }
        bvGlobalIndexMapPerGroup.push(localToGlobal);
    }

    const globalAccRawElems: string[] = [];
    const accLocalToGlobalPerGroup: number[][] = [];
    for (let g = 0; g < outDirs.length; g++) {
        const start = g === 0 ? 0 : firstAnimAccs[g];
        const elems = accParts[g].elems;
        const localMap = new Array<number>(elems.length);
        for (let ai = 0; ai < elems.length; ai++) localMap[ai] = ai;
        for (let ai = start; ai < elems.length; ai++) {
            let raw = elems[ai];
            const globalIdx = globalAccRawElems.length;
            localMap[ai] = globalIdx;
            if (g > 0) {
                const accObj = docs[g].accessors[ai];
                if (accObj && accObj.bufferView !== undefined) {
                    const newBv = bvGlobalIndexMapPerGroup[g].get(accObj.bufferView);
                    if (newBv === undefined) throw new Error(`unmapped bufferView ${accObj.bufferView} in group ${g}`);
                    raw = replaceMemberInt(raw, 'bufferView', newBv);
                }
            }
            globalAccRawElems.push(raw);
        }
        accLocalToGlobalPerGroup.push(localMap);
    }

    const mergedAccRaw = accParts[0].prefix + globalAccRawElems.join(accParts[0].sep) + accParts[0].suffix;
    const mergedBvRaw = bvParts[0].prefix + globalBvRawElems.join(bvParts[0].sep) + bvParts[0].suffix;

    const animParts = objParts.map(op => {
        const f = op.items.find(x => x.key === 'animations');
        return f ? getArrayRawParts(f.rawValue) : { prefix: '[', sep: ',', suffix: ']', elems: [] as string[] };
    });
    const allAnimElems: string[] = [];
    for (let g = 0; g < animParts.length; g++) {
        const lmap = accLocalToGlobalPerGroup[g];
        for (const rawAnim of animParts[g].elems) {
            if (g === 0) {
                allAnimElems.push(rawAnim);
                continue;
            }
            allAnimElems.push(rawAnim.replace(/("(?:input|output)"\s*:\s*)(\d+)/g, (_m, p1: string, p2: string) => {
                const mapped = lmap[Number(p2)];
                if (mapped === undefined) throw new Error(`unmapped accessor index in animation: ${p2}`);
                return `${p1}${mapped}`;
            }));
        }
    }
    const mergedAnimRaw = animParts[0].prefix + allAnimElems.join(animParts[0].sep) + animParts[0].suffix;

    const mergedBin = Buffer.concat(binParts);
    const p0 = objParts[0];
    const outItems = p0.items.map(it => {
        if (it.key === 'accessors') return it.full.slice(0, it.full.indexOf('[')) + mergedAccRaw;
        if (it.key === 'animations') return it.full.slice(0, it.full.indexOf('[')) + mergedAnimRaw;
        if (it.key === 'bufferViews') return it.full.slice(0, it.full.indexOf('[')) + mergedBvRaw;
        return it.full;
    });
    let mergedGltfText = p0.prefix + outItems.join(p0.sep) + p0.suffix;

    const bItem = p0.items.find(x => x.key === 'buffers');
    if (bItem) {
        const bArr = getArrayRawParts(bItem.rawValue);
        const b0Raw = replaceMemberInt(bArr.elems[0], 'byteLength', mergedBin.length);
        const bNewVal = bArr.prefix + [b0Raw, ...bArr.elems.slice(1)].join(bArr.sep) + bArr.suffix;
        mergedGltfText = mergedGltfText.replace(bItem.full, bItem.full.slice(0, bItem.full.indexOf('[')) + bNewVal);
    }

    // Validate final merged JSON parses and has consistent arrays before writing anywhere.
    const parsedMerged = JSON.parse(mergedGltfText) as { accessors: unknown[]; animations?: unknown[]; bufferViews: unknown[] };
    const expectedAccCount = N0 + (globalAccRawElems.length - N0);
    if (parsedMerged.accessors.length !== expectedAccCount || parsedMerged.bufferViews.length !== globalBvRawElems.length) {
        throw new Error('merged glTF accessor/bufferView count validation failed');
    }

    const mergedLogs: unknown[] = [];
    for (const d of outDirs) {
        const lp = path.join(d, 'log.json');
        if (fs.existsSync(lp)) {
            try {
                const arr = JSON.parse(fs.readFileSync(lp, 'utf8'));
                if (Array.isArray(arr)) mergedLogs.push(...arr);
            } catch (err) {
                console.warn(`[fbx-parallel-stacks] parse group log.json failed at ${lp}, skip its log entries: ${(err as Error)?.message || String(err)}`);
            }
        }
    }

    return { gltfText: mergedGltfText, bin: mergedBin, logs: mergedLogs };
}

export interface ParallelFbxConvertParams {
    tool: string;
    commonArgs: string[];
    source: string;
    outputDir: string;
    groupCount?: number;
    minBytes?: number;
    groupTimeoutMs?: number;
}

export interface ParallelFbxConvertResult {
    ok: boolean;
    reason?: string;
    groups?: number;
    stackCount?: number;
    splitMs?: number;
    convMs?: number;
    mergeMs?: number;
    totalMs?: number;
}

export function applyGroupExeHighPriority(pid: number | undefined): void {
    if (!isPerfSwitchEnabled('fbxGroupExeHighPriority')) return;
    if (typeof pid !== 'number') {
        console.warn('[fbx-group-exe-high-priority] child.pid undefined on group EXE spawn, cannot apply priority');
        return;
    }
    try {
        os.setPriority(pid, os.constants.priority.PRIORITY_HIGH);
        console.log(`[fbx-group-exe-high-priority] applied pid=${pid}`);
    } catch (prioErr) {
        console.warn(`[fbx-group-exe-high-priority] setPriority HIGH failed on pid ${pid}, continuing at current priority: ${(prioErr as Error)?.message || String(prioErr)}`);
    }
}

function runGroupProcess(tool: string, args: string[], cwd: string, timeoutMs: number): Promise<{ code: number | null; ms: number; errorMsg?: string }> {
    return new Promise(resolve => {
        const t0 = Date.now();
        let child: cp.ChildProcess;
        let settled = false;
        let timer: NodeJS.Timeout | undefined;
        try {
            child = cp.spawn(tool, args, { cwd, shell: false });
            applyGroupExeHighPriority(child.pid);
        } catch (err) {
            resolve({ code: -1, ms: Date.now() - t0, errorMsg: `spawn threw: ${(err as Error)?.message || String(err)}` });
            return;
        }
        let errText = '';
        if (child.stderr) {
            child.stderr.on('data', d => {
                if (errText.length < 8192) errText += d.toString();
            });
        }
        if (child.stdout) {
            child.stdout.on('data', () => { /* drain stdout so child pipe never blocks */ });
        }
        timer = setTimeout(() => {
            if (settled) return;
            try {
                child.kill();
            } catch (err) {
                console.warn(`[fbx-parallel-stacks] failed to kill timed-out child process: ${(err as Error)?.message || String(err)}`);
            }
        }, timeoutMs);
        child.on('error', err => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            resolve({ code: -1, ms: Date.now() - t0, errorMsg: `child error: ${err.message}` });
        });
        child.on('close', code => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            const suffix = errText.trim() ? ` stderr=${errText.trim().slice(0, 400)}` : '';
            resolve({ code, ms: Date.now() - t0, errorMsg: code === 0 ? undefined : `exit code ${code}${suffix}` });
        });
    });
}


// ---- Wave 87 fast byte-identical helpers (fbxFastPreconvertSplitMerge) ----

function setAddMultiFast(map: Map<number, Set<number>>, key: number, value: number): void {
    let s = map.get(key);
    if (!s) {
        s = new Set<number>();
        map.set(key, s);
    }
    s.add(value);
}

export function parseFbxBinaryTreeFast(data: Buffer): FbxParsedBinary {
    if (data.length < 64 || data.toString('latin1', 0, 20) !== 'Kaydara FBX Binary  ') {
        throw new Error('not a Kaydara binary FBX (ASCII FBX or non-FBX)');
    }
    const version = data.readUInt32LE(23);
    const is64 = version >= 7500;
    const fixedSize = is64 ? 25 : 13;
    const nullSize = is64 ? 25 : 13;
    const dataLen = data.length;

    function parseNode(pos: number): FbxNodeRec | null {
        const end = is64 ? Number(data.readBigUInt64LE(pos)) : data.readUInt32LE(pos);
        if (end === 0) return null;
        const nprops = is64 ? Number(data.readBigUInt64LE(pos + 8)) : data.readUInt32LE(pos + 4);
        const plen = is64 ? Number(data.readBigUInt64LE(pos + 16)) : data.readUInt32LE(pos + 8);
        const nlen = data[pos + fixedSize - 1];
        const nameStart = pos + fixedSize;
        if (nameStart + nlen > dataLen) throw new Error(`bad node name bounds at ${pos}`);
        const name = data.toString('ascii', nameStart, nameStart + nlen);
        const propsStart = nameStart + nlen;
        const pend = propsStart + plen;
        if (pend > end || end > dataLen) throw new Error(`node ${name} bounds exceed parent`);
        let p = propsStart;
        const props: FbxProp[] = [];
        while (p < pend) {
            const t = data[p++];
            if (t === 0x59) { props.push(data.readInt16LE(p)); p += 2; }
            else if (t === 0x43) { props.push(data[p] !== 0); p += 1; }
            else if (t === 0x49) { props.push(data.readInt32LE(p)); p += 4; }
            else if (t === 0x46) { props.push(data.readFloatLE(p)); p += 4; }
            else if (t === 0x44) { props.push(data.readDoubleLE(p)); p += 8; }
            else if (t === 0x4c) { props.push(Number(data.readBigInt64LE(p))); p += 8; }
            else if (t === 0x52 || t === 0x53) {
                const ln = data.readUInt32LE(p);
                p += 4;
                props.push(t === 0x53 ? data.toString('utf8', p, p + ln) : null);
                p += ln;
            } else if (t === 0x66 || t === 0x64 || t === 0x6c || t === 0x69 || t === 0x62) {
                const clen = data.readUInt32LE(p + 8);
                p += 12 + clen;
                props.push(null);
            } else {
                throw new Error(`unknown FBX property type ${t} at ${p - 1} in node ${name}`);
            }
        }
        if (p !== pend) throw new Error(`property byte length mismatch in ${name}: p=${p} pend=${pend}`);
        const children: FbxNodeRec[] = [];
        while (p < end) {
            const childEnd = is64 ? Number(data.readBigUInt64LE(p)) : data.readUInt32LE(p);
            if (childEnd === 0) {
                p += nullSize;
                break;
            }
            const c = parseNode(p);
            if (c) children.push(c);
            p = childEnd;
        }
        if (p !== end) throw new Error(`node EndOffset mismatch for ${name}: consumed=${p} end=${end}`);
        return { name, props, children, start: pos, end, plen, nprops, propsStart, propEnd: pend };
    }

    const topNodes: FbxNodeRec[] = [];
    let pos = 27;
    while (pos < dataLen) {
        const e0 = is64 ? Number(data.readBigUInt64LE(pos)) : data.readUInt32LE(pos);
        if (e0 === 0) break;
        const n = parseNode(pos);
        if (n) topNodes.push(n);
        pos = e0;
    }
    if (pos + nullSize > dataLen || (is64 ? Number(data.readBigUInt64LE(pos)) : data.readUInt32LE(pos)) !== 0) {
        throw new Error(`top-level null record missing at ${pos}`);
    }
    return {
        data,
        is64,
        fixedSize,
        nullSize,
        topNodes,
        topNullEnd: pos,
        footerBytes: Buffer.from(data.subarray(pos + nullSize)),
    };
}

export function buildFbxAnimSplitPlanFast(data: Buffer): FbxAnimSplitPlan {
    const parsed = parseFbxBinaryTreeFast(data);
    const objsNode = parsed.topNodes.find(n => n.name === 'Objects');
    const connsNode = parsed.topNodes.find(n => n.name === 'Connections');
    const takesNode = parsed.topNodes.find(n => n.name === 'Takes');
    if (!objsNode || !connsNode) throw new Error('FBX missing Objects or Connections section');

    const idClass = new Map<number, string>();
    const stacks: FbxNodeRec[] = [];
    const layerIds = new Set<number>();
    const cnIds = new Set<number>();
    const curveIds = new Set<number>();
    const curveSizeMap = new Map<number, number>();
    for (const o of objsNode.children) {
        const id = Number(o.props[0]);
        if (!Number.isFinite(id)) throw new Error(`object without numeric id in ${o.name}`);
        if (idClass.has(id)) throw new Error(`duplicate object id ${id}`);
        idClass.set(id, o.name);
        if (o.name === 'AnimationStack') stacks.push(o);
        else if (o.name === 'AnimationLayer') layerIds.add(id);
        else if (o.name === 'AnimationCurveNode') cnIds.add(id);
        else if (o.name === 'AnimationCurve') {
            curveIds.add(id);
            curveSizeMap.set(id, o.end - o.start);
        }
    }
    const stackIdSet = new Set<number>(stacks.map(s => Number(s.props[0])));
    const allAnimIds = new Set<number>(stackIdSet);
    for (const id of layerIds) allAnimIds.add(id);
    for (const id of cnIds) allAnimIds.add(id);
    for (const id of curveIds) allAnimIds.add(id);

    const conns: FbxConnInfo[] = [];
    for (const c of connsNode.children) {
        if (c.name !== 'C') continue;
        conns.push({ ctype: String(c.props[0]), cid: Number(c.props[1]), pid: Number(c.props[2]), node: c });
    }

    const layerToStacks = new Map<number, Set<number>>();
    const cnToStacks = new Map<number, Set<number>>();
    const curveToCns = new Map<number, Set<number>>();
    for (const { cid, pid } of conns) {
        if (idClass.get(cid) === 'AnimationLayer' && idClass.get(pid) === 'AnimationStack') {
            setAddMultiFast(layerToStacks, cid, pid);
        }
    }
    for (const { cid, pid } of conns) {
        const cCls = idClass.get(cid);
        const pCls = idClass.get(pid);
        if (cCls === 'AnimationCurveNode' && pCls === 'AnimationLayer') {
            const lStacks = layerToStacks.get(pid);
            if (lStacks) for (const st of lStacks) setAddMultiFast(cnToStacks, cid, st);
        } else if (cCls === 'AnimationCurve' && pCls === 'AnimationCurveNode') {
            setAddMultiFast(curveToCns, cid, pid);
        }
    }
    const curveToStacks = new Map<number, Set<number>>();
    for (const [cid, cnSet] of curveToCns) {
        for (const cn of cnSet) {
            const cnStacks = cnToStacks.get(cn);
            if (cnStacks) for (const st of cnStacks) setAddMultiFast(curveToStacks, cid, st);
        }
    }

    const stackWeightAcc = new Map<number, number>();
    for (const [cid, ss] of curveToStacks) {
        const csize = curveSizeMap.get(cid) || 0;
        for (const sid of ss) {
            stackWeightAcc.set(sid, (stackWeightAcc.get(sid) || 0) + csize / ss.size);
        }
    }
    const stackWeights = stacks.map(s => stackWeightAcc.get(Number(s.props[0])) || 0);

    return {
        parsed,
        objsNode,
        connsNode,
        takesNode,
        stacks,
        stackWeights,
        allAnimIds,
        idClass,
        layerToStacks,
        cnToStacks,
        curveToStacks,
        conns,
    };
}

function setHasAnyFast(map: Map<number, Set<number>>, key: number, sel: Set<number>): boolean {
    const ss = map.get(key);
    if (!ss) return false;
    for (const s of ss) if (sel.has(s)) return true;
    return false;
}

export function buildSubFbxBufferFast(plan: FbxAnimSplitPlan, selectedStackIds: number[]): Buffer {
    const { parsed, objsNode, connsNode, takesNode, allAnimIds, idClass, layerToStacks, cnToStacks, curveToStacks, conns } = plan;
    const fixedSize = parsed.fixedSize;
    const nullSize = parsed.nullSize;
    const is64 = parsed.is64;

    const sel = new Set<number>(selectedStackIds);
    const keepObjId = (id: number): boolean => {
        if (!allAnimIds.has(id)) return true;
        const cls = idClass.get(id);
        if (cls === 'AnimationStack') return sel.has(id);
        if (cls === 'AnimationLayer') return setHasAnyFast(layerToStacks, id, sel);
        if (cls === 'AnimationCurveNode') return setHasAnyFast(cnToStacks, id, sel);
        if (cls === 'AnimationCurve') return setHasAnyFast(curveToStacks, id, sel);
        return false;
    };

    const keptObjs = objsNode.children.filter(o => keepObjId(Number(o.props[0])));
    const keptObjIds = new Set<number>(keptObjs.map(o => Number(o.props[0])));
    const keptConns: FbxNodeRec[] = [];
    for (let i = 0; i < conns.length; i++) {
        const c = conns[i];
        if ((c.cid === 0 || keptObjIds.has(c.cid)) && (c.pid === 0 || keptObjIds.has(c.pid))) {
            keptConns.push(c.node);
        }
    }
    const otherConnNodes: FbxNodeRec[] = [];
    for (const c of connsNode.children) {
        if (c.name !== 'C') otherConnNodes.push(c);
    }
    const selNames = new Set<string>();
    for (const s of plan.stacks) {
        if (sel.has(Number(s.props[0]))) {
            const sname = String(s.props[1] || '');
            const idx = sname.indexOf('\x00');
            selNames.add(idx >= 0 ? sname.slice(0, idx) : sname);
        }
    }
    const keptTakes = takesNode ? takesNode.children.filter(t => t.name !== 'Take' || selNames.has(String(t.props[0]))) : [];

    function measure(n: FbxNodeRec, kids: FbxNodeRec[] | undefined, overrideProvided: boolean): number {
        if (!overrideProvided && n.children.length === 0) {
            return n.end - n.start;
        }
        const klist = overrideProvided ? kids! : n.children;
        const origLastChildEnd = n.children.length ? n.children[n.children.length - 1].end : (n.propsStart + n.plen);
        const hadNull = (n.end - origLastChildEnd) === nullSize;
        let len = fixedSize + Buffer.byteLength(n.name, 'ascii') + n.plen;
        for (let i = 0; i < klist.length; i++) {
            len += measure(klist[i], undefined, false);
        }
        if (klist.length > 0 || hadNull) len += nullSize;
        return len;
    }

    const topEntries: Array<{ tn: FbxNodeRec; kids: FbxNodeRec[] | undefined; overrideProvided: boolean; len: number }> = [];
    let totalLen = 27 + nullSize + parsed.footerBytes.length;
    for (const tn of parsed.topNodes) {
        let kids: FbxNodeRec[] | undefined = undefined;
        let overrideProvided = false;
        if (tn.name === 'Objects') { kids = keptObjs; overrideProvided = true; }
        else if (tn.name === 'Connections') { kids = keptConns.concat(otherConnNodes); overrideProvided = true; }
        else if (tn.name === 'Takes' && takesNode) { kids = keptTakes; overrideProvided = true; }
        const len = measure(tn, kids, overrideProvided);
        topEntries.push({ tn, kids, overrideProvided, len });
        totalLen += len;
    }

    const out = Buffer.allocUnsafe(totalLen);
    parsed.data.copy(out, 0, 0, 27);
    let pos = 27;

    function writeNode(n: FbxNodeRec, startPos: number, kids: FbxNodeRec[] | undefined, overrideProvided: boolean): number {
        if (!overrideProvided && n.children.length === 0) {
            const len = n.end - n.start;
            parsed.data.copy(out, startPos, n.start, n.end);
            if (is64) out.writeBigUInt64LE(BigInt(startPos + len), startPos);
            else out.writeUInt32LE(startPos + len, startPos);
            return len;
        }
        const klist = overrideProvided ? kids! : n.children;
        const origLastChildEnd = n.children.length ? n.children[n.children.length - 1].end : (n.propsStart + n.plen);
        const hadNull = (n.end - origLastChildEnd) === nullSize;
        const nameLen = Buffer.byteLength(n.name, 'ascii');
        let cur = startPos + fixedSize + nameLen + n.plen;
        for (let i = 0; i < klist.length; i++) {
            cur += writeNode(klist[i], cur, undefined, false);
        }
        const outNullLen = (klist.length > 0 || hadNull) ? nullSize : 0;
        const nodeEnd = cur + outNullLen;
        if (is64) {
            out.writeBigUInt64LE(BigInt(nodeEnd), startPos);
            out.writeBigUInt64LE(BigInt(n.nprops), startPos + 8);
            out.writeBigUInt64LE(BigInt(n.plen), startPos + 16);
        } else {
            out.writeUInt32LE(nodeEnd, startPos);
            out.writeUInt32LE(n.nprops, startPos + 4);
            out.writeUInt32LE(n.plen, startPos + 8);
        }
        out[startPos + fixedSize - 1] = nameLen;
        out.write(n.name, startPos + fixedSize, nameLen, 'ascii');
        parsed.data.copy(out, startPos + fixedSize + nameLen, n.propsStart, n.propsStart + n.plen);
        if (outNullLen) out.fill(0, cur, nodeEnd);
        return nodeEnd - startPos;
    }

    for (const e of topEntries) {
        writeNode(e.tn, pos, e.kids, e.overrideProvided);
        pos += e.len;
    }
    out.fill(0, pos, pos + nullSize);
    pos += nullSize;
    parsed.footerBytes.copy(out, pos);
    return out;
}

interface SubFbxPartWorkerMsg {
    ok?: boolean;
    threadIndex?: number;
    items?: Array<[number, Uint8Array]>;
    error?: string;
}

function buildSplitWorkerEvalSource(): string {
    return `
const { parentPort, workerData } = require('worker_threads');
const parseFbxBinaryTreeFast = (${parseFbxBinaryTreeFast.toString()});
const setAddMultiFast = (${setAddMultiFast.toString()});
const buildFbxAnimSplitPlanFast = (${buildFbxAnimSplitPlanFast.toString()});
const setHasAnyFast = (${setHasAnyFast.toString()});
const buildSubFbxBufferFast = (${buildSubFbxBufferFast.toString()});
try {
    const buf = Buffer.from(workerData.sab, 0, workerData.byteLength);
    const plan = buildFbxAnimSplitPlanFast(buf);
    const items = [];
    for (const gi of workerData.groupIndices) {
        const b = buildSubFbxBufferFast(plan, workerData.groups[gi]);
        items.push([gi, b]);
    }
    parentPort.postMessage({ ok: true, threadIndex: workerData.threadIndex, items });
} catch (err) {
    parentPort.postMessage({ ok: false, threadIndex: workerData.threadIndex, error: String(err && err.stack ? err.stack : err) });
}
`;
}

export async function buildSubFbxPartsParallel(data: Buffer, groups: number[][]): Promise<Buffer[] | null> {
    const groupCount = groups.length;
    const threadCount = Math.min(4, groupCount);
    if (threadCount < 2) return null;

    const sab = new SharedArrayBuffer(data.byteLength);
    new Uint8Array(sab).set(data);
    const evalSource = buildSplitWorkerEvalSource();
    const groupIndicesPerThread: number[][] = Array.from({ length: threadCount }, () => []);
    for (let i = 0; i < groupCount; i++) groupIndicesPerThread[i % threadCount].push(i);

    return new Promise<Buffer[] | null>((resolve) => {
        const workers: Worker[] = [];
        const out: Array<Buffer | undefined> = new Array(groupCount);
        let settled = false;
        let finishedThreads = 0;
        let timer: NodeJS.Timeout | undefined;

        const finish = (result: Buffer[] | null) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            for (const w of workers) {
                void w.terminate().catch(err => {
                    console.warn(`[fbx-parallel-stacks] terminate split worker failed: ${(err as Error)?.message || String(err)}`);
                });
            }
            resolve(result);
        };

        timer = setTimeout(() => {
            console.warn('[fbx-parallel-stacks] parallel sub-fbx split timed out after 20s, fallback to serial split');
            finish(null);
        }, 20_000);

        try {
            for (let t = 0; t < threadCount; t++) {
                const w = new Worker(evalSource, {
                    eval: true,
                    workerData: {
                        sab,
                        byteLength: data.byteLength,
                        groups,
                        threadIndex: t,
                        groupIndices: groupIndicesPerThread[t],
                    },
                });
                workers.push(w);
                w.on('message', (raw: unknown) => {
                    if (settled) return;
                    const msg = raw as SubFbxPartWorkerMsg;
                    if (!msg || typeof msg !== 'object' || msg.ok !== true || !Array.isArray(msg.items)) {
                        console.warn(`[fbx-parallel-stacks] split worker ${t} reported failure: ${msg?.error || 'invalid worker response'}, fallback to serial split`);
                        finish(null);
                        return;
                    }
                    for (const item of msg.items) {
                        if (!Array.isArray(item) || !Number.isInteger(item[0]) || item[0] < 0 || item[0] >= groupCount || !item[1]) {
                            console.warn(`[fbx-parallel-stacks] split worker ${t} returned invalid item, fallback to serial split`);
                            finish(null);
                            return;
                        }
                        const buf = Buffer.isBuffer(item[1]) ? item[1] : Buffer.from(item[1]);
                        if (!out[item[0]]) {
                            out[item[0]] = buf;
                        }
                    }
                    finishedThreads++;
                    if (finishedThreads === threadCount) {
                        for (let i = 0; i < groupCount; i++) {
                            if (!out[i]) {
                                console.warn(`[fbx-parallel-stacks] parallel split missing group ${i} buffer, fallback to serial split`);
                                finish(null);
                                return;
                            }
                        }
                        console.log(`[fbx-fast-split-merge] parallel split workers=${threadCount} groups=${groupCount} completed`);
                        finish(out as Buffer[]);
                    }
                });
                w.on('error', (err: Error) => {
                    console.warn(`[fbx-parallel-stacks] split worker ${t} error, fallback to serial split: ${err?.message || String(err)}`);
                    finish(null);
                });
                w.on('exit', (code: number) => {
                    if (!settled && code !== 0) {
                        console.warn(`[fbx-parallel-stacks] split worker ${t} exited early with code ${code}, fallback to serial split`);
                        finish(null);
                    }
                });
            }
        } catch (err) {
            console.warn(`[fbx-parallel-stacks] failed to spawn parallel split workers, fallback to serial split: ${(err as Error)?.message || String(err)}`);
            finish(null);
        }
    });
}

function trimSpanFast(text: string, s: number, e: number): [number, number] {
    while (s < e) {
        const c = text.charCodeAt(s);
        if (c === 32 || c === 9 || c === 10 || c === 13 || c === 11 || c === 12) s++;
        else if (c > 127 && /\s/.test(text[s])) s++;
        else break;
    }
    while (e > s) {
        const c = text.charCodeAt(e - 1);
        if (c === 32 || c === 9 || c === 10 || c === 13 || c === 11 || c === 12) e--;
        else if (c > 127 && /\s/.test(text[e - 1])) e--;
        else break;
    }
    return [s, e];
}

function splitTopLevelItemsFast(text: string, openIdx: number): { spans: Array<[number, number]>; end: number } {
    const closeCode = text.charCodeAt(openIdx) === 91 ? 93 : 125;
    const spans: Array<[number, number]> = [];
    let i = openIdx + 1;
    let start = i;
    let depth = 0;
    let inStr = false;
    const len = text.length;
    while (i < len) {
        const c = text.charCodeAt(i);
        if (inStr) {
            if (c === 92) i += 2;
            else {
                if (c === 34) inStr = false;
                i++;
            }
            continue;
        }
        if (c === 34) { inStr = true; i++; continue; }
        if (c === 91 || c === 123) depth++;
        else if (c === 93 || c === 125) {
            if (depth === 0) {
                if (c !== closeCode) throw new Error(`mismatched close bracket ${c} expected ${closeCode}`);
                const ts = trimSpanFast(text, start, i);
                if (ts[1] > ts[0]) spans.push(ts);
                return { spans, end: i + 1 };
            }
            depth--;
        } else if (c === 44 && depth === 0) {
            const ts = trimSpanFast(text, start, i);
            if (ts[1] > ts[0]) spans.push(ts);
            start = i + 1;
        }
        i++;
    }
    throw new Error('unterminated JSON structure');
}

function getArrayRawPartsFast(arrValueRaw: string): RawArrayParts {
    const oi = arrValueRaw.indexOf('[');
    if (oi < 0) throw new Error('array raw value missing [');
    const { spans } = splitTopLevelItemsFast(arrValueRaw, oi);
    const elems: string[] = new Array(spans.length);
    for (let i = 0; i < spans.length; i++) elems[i] = arrValueRaw.slice(spans[i][0], spans[i][1]);
    if (!spans.length) return { prefix: arrValueRaw.slice(0, arrValueRaw.lastIndexOf(']')), sep: ',', suffix: ']', elems };
    return {
        prefix: arrValueRaw.slice(0, spans[0][0]),
        sep: spans.length > 1 ? arrValueRaw.slice(spans[0][1], spans[1][0]) : ',',
        suffix: arrValueRaw.slice(spans[spans.length - 1][1]),
        elems,
    };
}

function getObjRawPartsFast(objValueRaw: string): { prefix: string; sep: string; suffix: string; items: RawObjItem[] } {
    const oi = objValueRaw.indexOf('{');
    if (oi < 0) throw new Error('object raw value missing {');
    const { spans } = splitTopLevelItemsFast(objValueRaw, oi);
    const items: RawObjItem[] = new Array(spans.length);
    for (let i = 0; i < spans.length; i++) {
        const s = spans[i][0];
        const e = spans[i][1];
        const seg = objValueRaw.slice(s, e);
        const p = seg.indexOf('"');
        let q = p + 1;
        while (true) {
            if (seg[q] === '\\') q += 2;
            else if (seg[q] === '"') break;
            else q++;
        }
        const key = JSON.parse(seg.slice(p, q + 1)) as string;
        let colon = q + 1;
        while (colon < seg.length && seg[colon] !== ':') colon++;
        let vs = s + colon + 1;
        while (vs < e) {
            const cc = objValueRaw.charCodeAt(vs);
            if (cc === 32 || cc === 9 || cc === 10 || cc === 13 || cc === 11 || cc === 12) vs++;
            else if (cc > 127 && /\s/.test(objValueRaw[vs])) vs++;
            else break;
        }
        items[i] = { key, full: objValueRaw.slice(s, e), rawValue: objValueRaw.slice(vs, e) };
    }
    if (!spans.length) return { prefix: '{}', sep: ',', suffix: '', items };
    return {
        prefix: objValueRaw.slice(0, spans[0][0]),
        sep: spans.length > 1 ? objValueRaw.slice(spans[0][1], spans[1][0]) : ',',
        suffix: objValueRaw.slice(spans[spans.length - 1][1]),
        items,
    };
}

const replaceMemberIntRegexCache = new Map<string, RegExp>();

function replaceMemberIntFast(objRaw: string, key: string, newVal: number): string {
    let re = replaceMemberIntRegexCache.get(key);
    if (!re) {
        re = new RegExp(`("${key}"\\s*:\\s*)(-?\\d+)`);
        replaceMemberIntRegexCache.set(key, re);
    }
    if (re.test(objRaw)) return objRaw.replace(re, (_m, p1) => `${p1}${newVal}`);
    const oi = objRaw.indexOf('{');
    return `${objRaw.slice(0, oi + 1)}"${key}": ${newVal}, ${objRaw.slice(oi + 1).replace(/^\s*/, '')}`;
}

export function mergeParallelFbxOutputsFast(outDirs: string[]): MergedParallelFbxOutput {
    if (outDirs.length < 2) throw new Error(`expected >=2 group output dirs, got ${outDirs.length}`);
    const raws = outDirs.map(d => fs.readFileSync(path.join(d, 'out.gltf'), 'utf8'));
    const docs = raws.map(r => JSON.parse(r) as GltfDocLite);
    const objParts = raws.map(r => getObjRawPartsFast(r));

    const accParts = objParts.map(op => {
        const item = op.items.find(x => x.key === 'accessors');
        if (!item) throw new Error('group out.gltf missing accessors');
        return getArrayRawPartsFast(item.rawValue);
    });
    const bvParts = objParts.map(op => {
        const item = op.items.find(x => x.key === 'bufferViews');
        if (!item) throw new Error('group out.gltf missing bufferViews');
        return getArrayRawPartsFast(item.rawValue);
    });

    const firstAnimAccs = docs.map(doc => {
        let m = Infinity;
        for (const a of doc.animations || []) {
            for (const s of a.samplers) {
                if (s.input < m) m = s.input;
                if (s.output < m) m = s.output;
            }
        }
        return m === Infinity ? doc.accessors.length : m;
    });
    const firstAnimBvs = docs.map((doc, g) => {
        let m = Infinity;
        for (let ai = firstAnimAccs[g]; ai < doc.accessors.length; ai++) {
            const bv = doc.accessors[ai].bufferView;
            if (bv !== undefined && bv < m) m = bv;
        }
        return m === Infinity ? doc.bufferViews.length : m;
    });
    const N0 = firstAnimAccs[0];
    const NBV0 = firstAnimBvs[0];
    for (const n of firstAnimAccs) {
        if (n !== N0) throw new Error(`non-anim accessor count mismatch across groups: ${firstAnimAccs.join(',')}`);
    }
    for (const n of firstAnimBvs) {
        if (n !== NBV0) throw new Error(`non-anim bufferView count mismatch across groups: ${firstAnimBvs.join(',')}`);
    }
    for (let g = 1; g < outDirs.length; g++) {
        for (let i = 0; i < N0; i++) {
            if (accParts[g].elems[i] !== accParts[0].elems[i]) {
                throw new Error(`non-anim accessor #${i} raw text differs in group ${g}`);
            }
        }
        for (let i = 0; i < NBV0; i++) {
            if (bvParts[g].elems[i] !== bvParts[0].elems[i]) {
                throw new Error(`non-anim bufferView #${i} raw text differs in group ${g}`);
            }
        }
    }

    const bvGlobalIndexMapPerGroup: Array<Map<number, number>> = [];
    const binParts: Buffer[] = [fs.readFileSync(path.join(outDirs[0], 'out.bin'))];
    let binLen = binParts[0].length;
    const globalBvRawElems: string[] = bvParts[0].elems.slice(0, NBV0);

    for (let g = 0; g < outDirs.length; g++) {
        const doc = docs[g];
        const bin = g === 0 ? binParts[0] : fs.readFileSync(path.join(outDirs[g], 'out.bin'));
        const localToGlobal = new Map<number, number>();
        for (let i = 0; i < NBV0; i++) localToGlobal.set(i, i);
        if (g === 0) {
            for (let oldBvIdx = NBV0; oldBvIdx < doc.bufferViews.length; oldBvIdx++) {
                localToGlobal.set(oldBvIdx, globalBvRawElems.length);
                globalBvRawElems.push(bvParts[0].elems[oldBvIdx]);
            }
        } else {
            const seen = new Set<number>();
            for (let ai = firstAnimAccs[g]; ai < doc.accessors.length; ai++) {
                const acc = doc.accessors[ai];
                if (acc.bufferView === undefined || seen.has(acc.bufferView)) continue;
                seen.add(acc.bufferView);
                const oldBvIdx = acc.bufferView;
                const oldBv = doc.bufferViews[oldBvIdx] as { byteOffset?: number; byteLength: number };
                if (!oldBv) throw new Error(`missing bufferView ${oldBvIdx} in group ${g}`);
                const pad = (4 - (binLen % 4)) % 4;
                if (pad) {
                    binParts.push(Buffer.alloc(pad));
                    binLen += pad;
                }
                const srcOff = oldBv.byteOffset || 0;
                binParts.push(Buffer.from(bin.subarray(srcOff, srcOff + oldBv.byteLength)));
                const globalBvIdx = globalBvRawElems.length;
                const newOff = binLen;
                binLen += oldBv.byteLength;
                localToGlobal.set(oldBvIdx, globalBvIdx);
                globalBvRawElems.push(replaceMemberIntFast(bvParts[g].elems[oldBvIdx], 'byteOffset', newOff));
            }
        }
        bvGlobalIndexMapPerGroup.push(localToGlobal);
    }

    const globalAccRawElems: string[] = [];
    const accLocalToGlobalPerGroup: number[][] = [];
    for (let g = 0; g < outDirs.length; g++) {
        const start = g === 0 ? 0 : firstAnimAccs[g];
        const elems = accParts[g].elems;
        const localMap = new Array<number>(elems.length);
        for (let ai = 0; ai < elems.length; ai++) localMap[ai] = ai;
        for (let ai = start; ai < elems.length; ai++) {
            let raw = elems[ai];
            const globalIdx = globalAccRawElems.length;
            localMap[ai] = globalIdx;
            if (g > 0) {
                const accObj = docs[g].accessors[ai];
                if (accObj && accObj.bufferView !== undefined) {
                    const newBv = bvGlobalIndexMapPerGroup[g].get(accObj.bufferView);
                    if (newBv === undefined) throw new Error(`unmapped bufferView ${accObj.bufferView} in group ${g}`);
                    raw = replaceMemberIntFast(raw, 'bufferView', newBv);
                }
            }
            globalAccRawElems.push(raw);
        }
        accLocalToGlobalPerGroup.push(localMap);
    }

    const mergedAccRaw = accParts[0].prefix + globalAccRawElems.join(accParts[0].sep) + accParts[0].suffix;
    const mergedBvRaw = bvParts[0].prefix + globalBvRawElems.join(bvParts[0].sep) + bvParts[0].suffix;

    const animParts = objParts.map(op => {
        const f = op.items.find(x => x.key === 'animations');
        return f ? getArrayRawPartsFast(f.rawValue) : { prefix: '[', sep: ',', suffix: ']', elems: [] as string[] };
    });
    const allAnimElems: string[] = [];
    for (let g = 0; g < animParts.length; g++) {
        const lmap = accLocalToGlobalPerGroup[g];
        for (const rawAnim of animParts[g].elems) {
            if (g === 0) {
                allAnimElems.push(rawAnim);
                continue;
            }
            allAnimElems.push(rawAnim.replace(/("(?:input|output)"\s*:\s*)(\d+)/g, (_m, p1: string, p2: string) => {
                const mapped = lmap[Number(p2)];
                if (mapped === undefined) throw new Error(`unmapped accessor index in animation: ${p2}`);
                return `${p1}${mapped}`;
            }));
        }
    }
    const mergedAnimRaw = animParts[0].prefix + allAnimElems.join(animParts[0].sep) + animParts[0].suffix;

    const mergedBin = Buffer.concat(binParts);
    const p0 = objParts[0];
    const outItems = p0.items.map(it => {
        if (it.key === 'accessors') return it.full.slice(0, it.full.indexOf('[')) + mergedAccRaw;
        if (it.key === 'animations') return it.full.slice(0, it.full.indexOf('[')) + mergedAnimRaw;
        if (it.key === 'bufferViews') return it.full.slice(0, it.full.indexOf('[')) + mergedBvRaw;
        return it.full;
    });
    let mergedGltfText = p0.prefix + outItems.join(p0.sep) + p0.suffix;

    const bItem = p0.items.find(x => x.key === 'buffers');
    if (bItem) {
        const bArr = getArrayRawPartsFast(bItem.rawValue);
        const b0Raw = replaceMemberIntFast(bArr.elems[0], 'byteLength', mergedBin.length);
        const bNewVal = bArr.prefix + [b0Raw, ...bArr.elems.slice(1)].join(bArr.sep) + bArr.suffix;
        mergedGltfText = mergedGltfText.replace(bItem.full, bItem.full.slice(0, bItem.full.indexOf('[')) + bNewVal);
    }

    const parsedMerged = JSON.parse(mergedGltfText) as { accessors: unknown[]; animations?: unknown[]; bufferViews: unknown[] };
    const expectedAccCount = N0 + (globalAccRawElems.length - N0);
    if (parsedMerged.accessors.length !== expectedAccCount || parsedMerged.bufferViews.length !== globalBvRawElems.length) {
        throw new Error('merged glTF accessor/bufferView count validation failed');
    }

    const mergedLogs: unknown[] = [];
    for (const d of outDirs) {
        const lp = path.join(d, 'log.json');
        if (fs.existsSync(lp)) {
            try {
                const arr = JSON.parse(fs.readFileSync(lp, 'utf8'));
                if (Array.isArray(arr)) mergedLogs.push(...arr);
            } catch (err) {
                console.warn(`[fbx-parallel-stacks] parse group log.json failed at ${lp}, skip its log entries: ${(err as Error)?.message || String(err)}`);
            }
        }
    }

    return { gltfText: mergedGltfText, bin: mergedBin, logs: mergedLogs };
}

export async function convertFbxWithParallelAnimStacks(params: ParallelFbxConvertParams): Promise<ParallelFbxConvertResult> {
    const tAll0 = Date.now();
    const minBytes = params.minBytes ?? MIN_PARALLEL_FBX_BYTES;
    const groupTimeoutMs = params.groupTimeoutMs ?? DEFAULT_GROUP_TIMEOUT_MS;
    const reqGroups = params.groupCount ?? DEFAULT_PARALLEL_FBX_GROUPS;
    const fastSplitMerge = isPerfSwitchEnabled('fbxFastPreconvertSplitMerge');

    try {
        const st = fs.statSync(params.source);
        if (st.size < minBytes) {
            return { ok: false, reason: `source size ${st.size} < minBytes ${minBytes}` };
        }
        const data = fs.readFileSync(params.source);
        const plan = fastSplitMerge ? buildFbxAnimSplitPlanFast(data) : buildFbxAnimSplitPlan(data);
        if (plan.stacks.length < 2) {
            return { ok: false, reason: `stack count ${plan.stacks.length} < 2` };
        }
        const cpus = getCachedLogicalCpuCount();
        const k = Math.max(2, Math.min(Math.floor(reqGroups) || 2, cpus, plan.stacks.length));
        const groups = partitionStacksBalanced(plan.stacks.map(s => Number(s.props[0])), plan.stackWeights, k)
            .filter(g => g.length > 0);
        if (groups.length < 2) {
            return { ok: false, reason: `balanced groups count ${groups.length} < 2` };
        }

        // Native FBX-glTF-conv fails writing to 8.3 short paths (e.g. C:\Users\ADMINI~1\... from os.tmpdir()),
        // so keep group temp dirs on the same clean project-temp volume as outputDir and remove them before returning.
        const parentTempDir = path.dirname(params.outputDir);
        ensureDirSync(parentTempDir);
        const tmpRoot = fs.mkdtempSync(path.join(parentTempDir, '.fbx-par-'));
        try {
            const tSplit0 = Date.now();
            const partPaths: string[] = [];
            const groupOutDirs: string[] = [];
            for (let i = 0; i < groups.length; i++) {
                partPaths.push(path.join(tmpRoot, `part${i}.fbx`));
                const gOut = path.join(tmpRoot, `g${i}`);
                ensureDirSync(path.join(gOut, '.fbm'));
                groupOutDirs.push(gOut);
            }
            if (fastSplitMerge) {
                const parallelParts = await buildSubFbxPartsParallel(data, groups);
                const partFastBufs: Buffer[] = new Array(groups.length);
                for (let i = 0; i < groups.length; i++) {
                    partFastBufs[i] = parallelParts ? parallelParts[i] : buildSubFbxBufferFromPlan(plan, groups[i]);
                }
                await Promise.all(partPaths.map((p, i) => fs.promises.writeFile(p, partFastBufs[i])));
            } else {
                for (let i = 0; i < groups.length; i++) {
                    const subBuf = buildSubFbxBufferFromPlan(plan, groups[i]);
                    fs.writeFileSync(partPaths[i], subBuf);
                }
            }
            const splitMs = Date.now() - tSplit0;

            const tConv0 = Date.now();
            const runs = await Promise.all(partPaths.map((p, i) => {
                const outFile = path.join(groupOutDirs[i], 'out.gltf');
                const fbmDir = path.join(groupOutDirs[i], '.fbm');
                const logFile = path.join(groupOutDirs[i], 'log.json');
                const args = [p, ...params.commonArgs, '--out', outFile, '--fbm-dir', fbmDir, '--log-file', logFile];
                return runGroupProcess(params.tool, args, groupOutDirs[i], groupTimeoutMs);
            }));
            const convMs = Date.now() - tConv0;

            for (let i = 0; i < runs.length; i++) {
                const r = runs[i];
                if (r.code !== 0 || r.errorMsg) {
                    return { ok: false, reason: `group ${i} conversion failed: ${r.errorMsg || 'unknown'}`, groups: groups.length, stackCount: plan.stacks.length };
                }
                if (!fs.existsSync(path.join(groupOutDirs[i], 'out.gltf')) || !fs.existsSync(path.join(groupOutDirs[i], 'out.bin'))) {
                    return { ok: false, reason: `group ${i} missing out.gltf or out.bin`, groups: groups.length, stackCount: plan.stacks.length };
                }
            }

            const tMerge0 = Date.now();
            const merged = fastSplitMerge ? mergeParallelFbxOutputsFast(groupOutDirs) : mergeParallelFbxOutputs(groupOutDirs);

            // Commit to real outputDir only after full merge & validation succeeded.
            ensureDirSync(params.outputDir);
            const skipNames = new Set(['out.gltf', 'out.bin', 'log.json']);
            for (const entry of fs.readdirSync(groupOutDirs[0])) {
                if (skipNames.has(entry)) continue;
                copySync(path.join(groupOutDirs[0], entry), path.join(params.outputDir, entry));
            }
            if (fastSplitMerge) {
                await Promise.all([
                    fs.promises.writeFile(path.join(params.outputDir, 'out.bin'), merged.bin),
                    fs.promises.writeFile(path.join(params.outputDir, 'out.gltf'), Buffer.from(merged.gltfText, 'utf8')),
                    fs.writeJson(path.join(params.outputDir, 'log.json'), merged.logs, { spaces: 2 }),
                ]);
            } else {
                fs.writeFileSync(path.join(params.outputDir, 'out.bin'), merged.bin);
                fs.writeFileSync(path.join(params.outputDir, 'out.gltf'), Buffer.from(merged.gltfText, 'utf8'));
                writeJsonSync(path.join(params.outputDir, 'log.json'), merged.logs, { spaces: 2 });
            }
            const mergeMs = Date.now() - tMerge0;
            if (fastSplitMerge) {
                console.log(`[fbx-fast-split-merge] commit done splitMs=${splitMs} mergeMs=${mergeMs}`);
            }

            return {
                ok: true,
                groups: groups.length,
                stackCount: plan.stacks.length,
                splitMs,
                convMs,
                mergeMs,
                totalMs: Date.now() - tAll0,
            };
        } finally {
            if (fastSplitMerge) {
                void fs.promises.rm(tmpRoot, { recursive: true, force: true }).catch(cleanErr => {
                    console.warn(`[fbx-parallel-stacks] async cleanup temp dir failed ${tmpRoot}: ${(cleanErr as Error)?.message || String(cleanErr)}`);
                });
            } else {
                try {
                    fs.rmSync(tmpRoot, { recursive: true, force: true });
                } catch (cleanErr) {
                    console.warn(`[fbx-parallel-stacks] cleanup temp dir failed ${tmpRoot}: ${(cleanErr as Error)?.message || String(cleanErr)}`);
                }
            }
        }
    } catch (err) {
        return { ok: false, reason: `exception: ${(err as Error)?.message || String(err)}` };
    }
}

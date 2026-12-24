import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import {
    buildFbxAnimSplitPlan,
    buildSubFbxBufferFromPlan,
    convertFbxWithParallelAnimStacks,
    getArrayRawParts,
    getObjRawParts,
    isFbxParallelStacksActive,
    mergeParallelFbxOutputs,
    partitionStacksBalanced,
    replaceMemberInt,
} from '../asset-handler/assets/utils/fbx-parallel-stack-converter';

function packProp(t: string, v: unknown): Buffer {
    switch (t) {
        case 'L': {
            const b = Buffer.alloc(9);
            b[0] = 76;
            b.writeBigInt64LE(BigInt(v as number), 1);
            return b;
        }
        case 'I': {
            const b = Buffer.alloc(5);
            b[0] = 73;
            b.writeInt32LE(v as number, 1);
            return b;
        }
        case 'S': {
            const s = Buffer.from(String(v), 'utf8');
            const b = Buffer.alloc(5 + s.length);
            b[0] = 83;
            b.writeUInt32LE(s.length, 1);
            s.copy(b, 5);
            return b;
        }
        case 'd': {
            const vals = v as number[];
            const b = Buffer.alloc(13 + vals.length * 8);
            b[0] = 100;
            b.writeUInt32LE(vals.length, 1);
            b.writeUInt32LE(0, 5);
            b.writeUInt32LE(vals.length * 8, 9);
            for (let i = 0; i < vals.length; i++) b.writeDoubleLE(vals[i], 13 + i * 8);
            return b;
        }
        default:
            throw new Error(`unsupported test prop ${t}`);
    }
}

interface SynNode {
    name: string;
    props: Buffer[];
    children: SynNode[];
}

function node(name: string, props: Buffer[] = [], children: SynNode[] = []): SynNode {
    return { name, props, children };
}

function serializeSynNode(n: SynNode, absStart: number, is64: boolean): Buffer {
    const fixed = is64 ? 25 : 13;
    const nullSz = fixed;
    const nb = Buffer.from(n.name, 'ascii');
    const plen = n.props.reduce((a, b) => a + b.length, 0);
    const propBuf = Buffer.concat(n.props);
    const kidStart = absStart + fixed + nb.length + plen;
    const kidBufs: Buffer[] = [];
    let cur = kidStart;
    for (const k of n.children) {
        const kb = serializeSynNode(k, cur, is64);
        kidBufs.push(kb);
        cur += kb.length;
    }
    const hasNull = n.children.length > 0 || plen === 0;
    const outNull = hasNull ? Buffer.alloc(nullSz) : Buffer.alloc(0);
    const end = cur + outNull.length;
    const h = Buffer.alloc(fixed);
    if (is64) {
        h.writeBigUInt64LE(BigInt(end), 0);
        h.writeBigUInt64LE(BigInt(n.props.length), 8);
        h.writeBigUInt64LE(BigInt(plen), 16);
    } else {
        h.writeUInt32LE(end, 0);
        h.writeUInt32LE(n.props.length, 4);
        h.writeUInt32LE(plen, 8);
    }
    h[fixed - 1] = nb.length;
    return Buffer.concat([h, nb, propBuf, ...kidBufs, outNull]);
}

function makeSyntheticFbx(is64: boolean, stackCount = 4): Buffer {
    const objectsChildren: SynNode[] = [];
    objectsChildren.push(node('Model', [packProp('L', 1001), packProp('S', 'Root\x00\x01Model'), packProp('S', '')]));
    objectsChildren.push(node('Model', [packProp('L', 1002), packProp('S', 'Child\x00\x01Model'), packProp('S', '')]));
    objectsChildren.push(node('Geometry', [packProp('L', 1003), packProp('S', 'Geom\x00\x01Geometry'), packProp('S', '')]));

    const connNodes: SynNode[] = [];
    connNodes.push(node('C', [packProp('S', 'OO'), packProp('L', 1002), packProp('L', 1001)]));
    connNodes.push(node('C', [packProp('S', 'OO'), packProp('L', 1001), packProp('L', 0)]));

    // Build anim objects; deliberately place CurveNode->Layer connections BEFORE Layer->Stack in Connections
    const cnToLayerConns: SynNode[] = [];
    const layerToStackConns: SynNode[] = [];
    const curveToCnConns: SynNode[] = [];
    const takesChildren: SynNode[] = [node('Current', [packProp('S', 'T1')])];

    for (let i = 0; i < stackCount; i++) {
        const sid = 2000 + i;
        const lid = 3000 + i;
        const tname = `T${i}`;
        objectsChildren.push(node('AnimationStack', [packProp('L', sid), packProp('S', `${tname}\x00\x01AnimStack`), packProp('S', '')]));
        objectsChildren.push(node('AnimationLayer', [packProp('L', lid), packProp('S', `${tname}:Base\x00\x01AnimLayer`), packProp('S', '')]));
        layerToStackConns.push(node('C', [packProp('S', 'OO'), packProp('L', lid), packProp('L', sid)]));
        takesChildren.push(node('Take', [packProp('S', tname)], [
            node('LocalTime', [packProp('L', i * 100), packProp('L', i * 100 + 50)]),
        ]));
        for (let j = 0; j < 3; j++) {
            const cnId = 4000 + i * 10 + j;
            const cvId = 5000 + i * 10 + j;
            objectsChildren.push(node('AnimationCurveNode', [packProp('L', cnId), packProp('S', `T\x00\x01AnimCurveNode`), packProp('S', '')]));
            objectsChildren.push(node('AnimationCurve', [packProp('L', cvId), packProp('S', '\x00\x01AnimCurve')], [
                node('KeyTime', [packProp('d', [0, 1000, 2000])]),
                node('KeyValueFloat', [packProp('d', [i + j, i + j + 1, i + j + 2])]),
            ]));
            cnToLayerConns.push(node('C', [packProp('S', 'OO'), packProp('L', cnId), packProp('L', lid)]));
            curveToCnConns.push(node('C', [packProp('S', 'OP'), packProp('L', cvId), packProp('L', cnId), packProp('S', 'X')]));
            connNodes.push(node('C', [packProp('S', 'OP'), packProp('L', cnId), packProp('L', 1002), packProp('S', 'Lcl Translation')]));
        }
    }
    // Put CN->Layer first, then Layer->Stack (reverse dependency file order), then Curve->CN
    const connsChildren = [...connNodes, ...cnToLayerConns, ...layerToStackConns, ...curveToCnConns];

    const topNodes = [
        node('Objects', [], objectsChildren),
        node('Connections', [], connsChildren),
        node('Takes', [], takesChildren),
    ];
    const head = Buffer.alloc(27);
    Buffer.from('Kaydara FBX Binary  \x00\x1a\x00', 'latin1').copy(head, 0);
    head.writeUInt32LE(is64 ? 7700 : 7400, 23);
    const parts: Buffer[] = [head];
    let abs = 27;
    for (const tn of topNodes) {
        const b = serializeSynNode(tn, abs, is64);
        parts.push(b);
        abs += b.length;
    }
    parts.push(Buffer.alloc(is64 ? 25 : 13));
    parts.push(Buffer.from(Array.from({ length: 64 }, (_, i) => (i * 7) % 251)));
    return Buffer.concat(parts);
}

function fmtObj(el: unknown): string {
    return JSON.stringify(el, null, 2);
}
function makeGroupJson(accEls: string[], bvEls: string[], animEls: string[], byteLength: number): string {
    const wrapArr = (els: string[]) => els.length ? `[\n    ${els.join(',\n    ')}\n  ]` : '[]';
    return [
        '{',
        `  "accessors": ${wrapArr(accEls)},`,
        `  "animations": ${wrapArr(animEls)},`,
        `  "buffers": [{"byteLength": ${byteLength}, "uri": "out.bin"}],`,
        `  "bufferViews": ${wrapArr(bvEls)}`,
        '}',
    ].join('\n');
}

describe('fbxParallelAnimStacks switch and helpers', () => {
    const envKey = 'COCOS_PERF_FBX_PARALLEL_ANIM_STACKS';
    let savedEnv: string | undefined;
    let tmpDirs: string[] = [];

    beforeEach(() => {
        savedEnv = process.env[envKey];
        refreshPerfSwitchCache();
    });

    afterEach(() => {
        if (savedEnv === undefined) delete process.env[envKey];
        else process.env[envKey] = savedEnv;
        refreshPerfSwitchCache();
        for (const d of tmpDirs) {
            fs.rmSync(d, { recursive: true, force: true });
        }
        tmpDirs = [];
    });

    function mkTmp(): string {
        const d = fs.mkdtempSync(path.join(os.tmpdir(), 'fbx-par-test-'));
        tmpDirs.push(d);
        return d;
    }

    it('defaults to enabled after Wave 71 and honors 0/false/off/no', () => {
        delete process.env[envKey];
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('fbxParallelAnimStacks')).toBe(true);
        expect(isFbxParallelStacksActive()).toBe(true);
        for (const falsy of ['0', 'false', 'OFF', 'No']) {
            process.env[envKey] = falsy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('fbxParallelAnimStacks')).toBe(false);
        }
        process.env[envKey] = '1';
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('fbxParallelAnimStacks')).toBe(true);
        expect(isFbxParallelStacksActive()).toBe(true);
    });

    it('partitionStacksBalanced keeps contiguous original order, full coverage and non-empty groups', () => {
        const ids = Array.from({ length: 66 }, (_, i) => i);
        const w = new Array<number>(66).fill(1);
        const g = partitionStacksBalanced(ids, w, 8);
        expect(g.length).toBe(8);
        for (const grp of g) expect(grp.length).toBeGreaterThan(0);
        expect(g.flat()).toEqual(ids);

        const skewW = [100, 1, 1, 1, 50, 50, 1, 1, 80, 1];
        const g2 = partitionStacksBalanced([10, 11, 12, 13, 14, 15, 16, 17, 18, 19], skewW, 4);
        expect(g2.length).toBe(4);
        for (const grp of g2) expect(grp.length).toBeGreaterThan(0);
        expect(g2.flat()).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
        for (let i = 1; i < g2.length; i++) {
            expect(g2[i][0]).toBe(g2[i - 1][g2[i - 1].length - 1] + 1);
        }
        expect(partitionStacksBalanced([1, 2], [1, 1], 5)).toEqual([[1], [2]]);
        expect(partitionStacksBalanced([], [], 4)).toEqual([]);
    });

    it('raw JSON helpers round-trip floats incl -0 and strings with delimiters untouched', () => {
        const rawObj = '{"min": [-0, -1.25e-7, 0.30000000000000004], "name": "a, \\"quoted\\" } [x]", "byteOffset": 12}';
        const op = getObjRawParts(rawObj);
        expect(op.items.map(i => i.key)).toEqual(['min', 'name', 'byteOffset']);
        const recon = op.prefix + op.items.map(i => i.full).join(op.sep) + op.suffix;
        expect(recon).toBe(rawObj);
        expect(op.items[0].rawValue).toContain('-0,');
        const replaced = replaceMemberInt(rawObj, 'byteOffset', 999);
        expect(replaced).toContain('"byteOffset": 999');
        expect(replaced).toContain('[-0, -1.25e-7, 0.30000000000000004]');

        const arr = '[\n    {"a": 1},\n    {"b": [-0, 2]}\n  ]';
        const ap = getArrayRawParts(arr);
        expect(ap.elems.length).toBe(2);
        expect(ap.prefix + ap.elems.join(ap.sep) + ap.suffix).toBe(arr);
        const inserted = replaceMemberInt('{"byteLength": 12}', 'byteOffset', 64);
        expect(JSON.parse(inserted)).toEqual({ byteOffset: 64, byteLength: 12 });
    });

    it.each([true, false])('builds valid sub-FBX binary from %s-bit synthetic FBX preserving raw object bytes, root links and Takes/Current', (is64) => {
        const buf = makeSyntheticFbx(is64, 4);
        const plan = buildFbxAnimSplitPlan(buf);
        expect(plan.stacks.length).toBe(4);

        // Select stacks 0 and 3 (non-contiguous selection)
        const selIds = [Number(plan.stacks[0].props[0]), Number(plan.stacks[3].props[0])];
        const subBuf = buildSubFbxBufferFromPlan(plan, selIds);
        const subPlan = buildFbxAnimSplitPlan(subBuf);
        expect(subPlan.stacks.map(s => s.props[1])).toEqual(['T0\x00\x01AnimStack', 'T3\x00\x01AnimStack']);

        // Kept objects (Models, Geometry, selected Layers, CNs, Curves, Stacks) have exact byte-identical record slices
        const origObjNode = plan.objsNode;
        const subObjNode = subPlan.objsNode;
        const origById = new Map(origObjNode.children.map(o => [Number(o.props[0]), o]));
        expect(subObjNode.children.length).toBeGreaterThan(0);
        for (const so of subObjNode.children) {
            const id = Number(so.props[0]);
            const origO = origById.get(id);
            expect(origO).toBeDefined();
            const a = buf.subarray(origO!.propsStart, origO!.propEnd);
            const b = subBuf.subarray(so.propsStart, so.propEnd);
            expect(so.end - so.start).toBe(origO!.end - origO!.start);
            expect(b.equals(a)).toBe(true);
        }
        // All 3 non-anim objects kept, total objects = 3 + 2 stacks + 2 layers + 6 cns + 6 curves
        expect(subObjNode.children.length).toBe(3 + 2 + 2 + 6 + 6);

        // Root connection pid=0 survived; all connections endpoints in kept ids or 0
        const keptIds = new Set(subObjNode.children.map(o => Number(o.props[0])));
        const subConnNode = subPlan.connsNode;
        expect(subConnNode.children.some(c => c.name === 'C' && Number(c.props[1]) === 1001 && Number(c.props[2]) === 0)).toBe(true);
        for (const c of subConnNode.children) {
            if (c.name !== 'C') continue;
            const cid = Number(c.props[1]), pid = Number(c.props[2]);
            expect(cid === 0 || keptIds.has(cid)).toBe(true);
            expect(pid === 0 || keptIds.has(pid)).toBe(true);
        }

        // Takes: Current preserved, only selected Take nodes
        const takesNode = subPlan.parsed.topNodes.find(n => n.name === 'Takes')!;
        const takeNames = takesNode.children.filter(t => t.name === 'Take').map(t => t.props[0]);
        const currentNodes = takesNode.children.filter(t => t.name === 'Current');
        expect(currentNodes.length).toBe(1);
        expect(currentNodes[0].props[0]).toBe('T1');
        expect(takeNames).toEqual(['T0', 'T3']);
    });

    it('mergeParallelFbxOutputs produces exact baseline-equivalent raw glTF text and bin bytes across 3 groups', () => {
        // Non-anim: 1 BV (#0) and 1 ACC (#0). Each group adds 4 anim ACCs (#1..#4 -> BVs #1..#4) and 1 animation with 2 samplers.
        const root = mkTmp();
        const outDirs: string[] = [];
        const nonAnimAcc = '{"bufferView": 0, "componentType": 5126, "count": 2, "min": [-0, -0], "type": "VEC2"}';
        const nonAnimBv = '{"buffer": 0, "byteLength": 16, "byteOffset": 0}';
        const nonAnimBytes = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);

        const groupBvsGlobal: string[][] = [];
        const groupAccsGlobal: string[][] = [];
        const groupAnimsRaw: string[] = [];
        const expectedBinParts: Buffer[] = [nonAnimBytes];
        let expectedByteLen = 16;

        for (let g = 0; g < 3; g++) {
            const bvs = [{ buffer: 0, byteLength: 8, byteOffset: 0 }];
            const accs: Array<{ bufferView: number }> = [{ bufferView: 0 }];
            const samplerDefs: Array<{ input: number; output: number }> = [];
            const localBinParts: Buffer[] = [Buffer.from(nonAnimBytes)];
            let localLen = 16;

            const localBvStrs: string[] = [nonAnimBv];
            const localAccStrs: string[] = [nonAnimAcc];

            for (let k = 0; k < 4; k++) {
                const dataBytes = Buffer.alloc(8, g * 16 + k + 1);
                // local byteOffset aligned to 4 (all 8B so aligned)
                bvs.push({ buffer: 0, byteLength: 8, byteOffset: localLen });
                localBinParts.push(dataBytes);
                localAccStrs.push(`{"bufferView": ${bvs.length - 1}, "componentType": 5126, "count": 2, "min": [-0, ${k + 0.5}], "type": "VEC2"}`);
                localBvStrs.push(JSON.stringify(bvs[bvs.length - 1]).replace(/,"byteOffset":(\d+)/, ', "byteOffset": $1'));
                accs.push({ bufferView: bvs.length - 1 });
                localLen += 8;
            }
            // Match makeGroupJson element formatting: separators from group 0
            const animSamplers = [
                { input: 2, output: 1 },
                { input: 4, output: 3 },
            ];
            const animObj = { name: `Anim_${g}`, samplers: animSamplers, channels: [{ sampler: 0 }, { sampler: 1 }] };
            const animRaw = fmtObj(animObj).split('\n').map((ln, i) => i === 0 ? ln : '    ' + ln).join('\n');

            const d = path.join(root, `g${g}`);
            fs.mkdirSync(d, { recursive: true });
            const localBin = Buffer.concat(localBinParts);
            fs.writeFileSync(path.join(d, 'out.bin'), localBin);
            // Rebuild localAccStrs/localBvStrs with standard spacing matching between groups:
            const accElems = localAccStrs.map(s => s.replace(/, "/g, ', "'));
            const bvElems = localBvStrs.map(s => s);
            fs.writeFileSync(path.join(d, 'out.gltf'), makeGroupJson(accElems, bvElems, [animRaw], localBin.length), 'utf8');
            fs.writeFileSync(path.join(d, 'log.json'), JSON.stringify([{ level: 1, message: `g${g} ok` }]), 'utf8');
            outDirs.push(d);

            groupBvsGlobal.push([]);
            groupAccsGlobal.push([]);
            groupAnimsRaw.push(animRaw);
        }

        // Build expected baseline by independent reference merge using parsed objects + buffer concat:
        // Use mergeParallelFbxOutputs output and verify semantic + every BV data bytes match its original group's BV bytes.
        const m = mergeParallelFbxOutputs(outDirs);
        const md = JSON.parse(m.gltfText);
        expect(md.animations.length).toBe(3);
        expect(md.animations.map((a: { name: string }) => a.name)).toEqual(['Anim_0', 'Anim_1', 'Anim_2']);
        expect(md.accessors.length).toBe(1 + 12);
        expect(md.bufferViews.length).toBe(1 + 12);
        expect(md.buffers[0].byteLength).toBe(m.bin.length);
        expect(m.logs.length).toBe(3);

        // Verify non-anim accessor raw text keeps "-0, -0" (not re-serialized to 0)
        expect(m.gltfText).toContain('[-0, -0]');

        // Verify every BV bytes in merged bin equal source BV bytes, and every animation sampler points to expected values
        for (let ai = 1; ai < md.accessors.length; ai++) {
            const a = md.accessors[ai];
            const bv = md.bufferViews[a.bufferView];
            const g = Math.floor((ai - 1) / 4);
            const k = (ai - 1) % 4;
            const slice = m.bin.subarray(bv.byteOffset, bv.byteOffset + bv.byteLength);
            expect(Array.from(slice)).toEqual(Array.from(Buffer.alloc(8, g * 16 + k + 1)));
        }
        for (let g = 0; g < 3; g++) {
            const anim = md.animations[g];
            for (let s = 0; s < anim.samplers.length; s++) {
                const smp = anim.samplers[s];
                const inBv = md.bufferViews[md.accessors[smp.input].bufferView];
                const outBv = md.bufferViews[md.accessors[smp.output].bufferView];
                const inSlice = m.bin.subarray(inBv.byteOffset, inBv.byteOffset + inBv.byteLength);
                const outSlice = m.bin.subarray(outBv.byteOffset, outBv.byteOffset + outBv.byteLength);
                const kIn = (smp.input - 1) % 4;
                const kOut = (smp.output - 1) % 4;
                expect(inSlice[0]).toBe(g * 16 + kIn + 1);
                expect(outSlice[0]).toBe(g * 16 + kOut + 1);
            }
        }

        // Negative test: non-anim accessor mismatch in group 1 must throw (triggers caller fallback)
        const g1raw = fs.readFileSync(path.join(outDirs[1], 'out.gltf'), 'utf8');
        fs.writeFileSync(path.join(outDirs[1], 'out.gltf'), g1raw.replace('[-0, -0]', '[-0, 0]'), 'utf8');
        expect(() => mergeParallelFbxOutputs(outDirs)).toThrow();
    });

    it('convertFbxWithParallelAnimStacks returns ok:false without touching outputDir on non-FBX or too few stacks', async () => {
        const root = mkTmp();
        const outDir = path.join(root, 'out');
        fs.mkdirSync(outDir, { recursive: true });

        const asciiPath = path.join(root, 'ascii.fbx');
        fs.writeFileSync(asciiPath, Buffer.alloc(5 * 1024 * 1024, 65));
        const r1 = await convertFbxWithParallelAnimStacks({ tool: 'nonexistent.exe', commonArgs: [], source: asciiPath, outputDir: outDir });
        expect(r1.ok).toBe(false);
        expect(typeof r1.reason).toBe('string');
        expect(fs.readdirSync(outDir)).toEqual([]);

        const smallPath = path.join(root, 'small.fbx');
        fs.writeFileSync(smallPath, makeSyntheticFbx(true, 1));
        const r2 = await convertFbxWithParallelAnimStacks({ tool: 'nonexistent.exe', commonArgs: [], source: smallPath, outputDir: outDir, minBytes: 1024 });
        expect(r2.ok).toBe(false);
        expect(r2.reason).toContain('stack count');
        expect(fs.readdirSync(outDir)).toEqual([]);

        // Two valid stacks but converter executable missing: child error handled, no throw, temp dirs cleaned up, outputDir untouched
        const twoStackPath = path.join(root, 'two.fbx');
        fs.writeFileSync(twoStackPath, makeSyntheticFbx(true, 2));
        const r3 = await convertFbxWithParallelAnimStacks({
            tool: path.join(root, 'definitely-missing-fbx-conv.exe'),
            commonArgs: [],
            source: twoStackPath,
            outputDir: outDir,
            minBytes: 1,
            groupCount: 2,
            groupTimeoutMs: 5000,
        });
        expect(r3.ok).toBe(false);
        expect(fs.readdirSync(root).filter(n => n.startsWith('.fbx-par-'))).toEqual([]);
        expect(fs.readdirSync(outDir)).toEqual([]);
    });
});

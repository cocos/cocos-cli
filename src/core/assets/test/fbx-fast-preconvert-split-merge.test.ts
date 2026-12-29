import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import {
    buildFbxAnimSplitPlan,
    buildFbxAnimSplitPlanFast,
    buildSubFbxBufferFromPlan,
    buildSubFbxBufferFast,
    buildSubFbxPartsParallel,
    mergeParallelFbxOutputs,
    mergeParallelFbxOutputsFast,
    partitionStacksBalanced,
} from '../asset-handler/assets/utils/fbx-parallel-stack-converter';

describe('fbxFastPreconvertSplitMerge byte-identical fast split/merge helpers', () => {
    const envKey = 'COCOS_PERF_FBX_FAST_PRECONVERT_SPLIT_MERGE';
    let savedEnv: string | undefined;
    let tmpDirs: string[] = [];

    beforeEach(() => {
        savedEnv = process.env[envKey];
        delete process.env[envKey];
        refreshPerfSwitchCache();
    });

    afterEach(() => {
        if (savedEnv === undefined) delete process.env[envKey];
        else process.env[envKey] = savedEnv;
        refreshPerfSwitchCache();
        for (const d of tmpDirs) {
            try {
                fs.rmSync(d, { recursive: true, force: true });
            } catch (err) {
                console.warn(`cleanup tmp dir failed ${d}: ${(err as Error)?.message || String(err)}`);
            }
        }
        tmpDirs = [];
    });

    function mkTmp(): string {
        const d = fs.mkdtempSync(path.join(os.tmpdir(), 'w87-fast-merge-test-'));
        tmpDirs.push(d);
        return d;
    }

    it('switch defaults to false and honors 0/false/off/no and 1/true', () => {
        expect(isPerfSwitchEnabled('fbxFastPreconvertSplitMerge')).toBe(false);
        for (const falsy of ['0', 'false', 'off', 'no', 'OFF', 'No']) {
            process.env[envKey] = falsy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('fbxFastPreconvertSplitMerge')).toBe(false);
        }
        for (const truthy of ['1', 'true']) {
            process.env[envKey] = truthy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('fbxFastPreconvertSplitMerge')).toBe(true);
        }
    });

    it('real 42.9MB FBX produces float-identical weights, identical partition, byte-identical sub-FBX and parallel worker buffers', async () => {
        const src = path.resolve(__dirname, '../../../../../cocos-example-cyberpunk/assets/res/enemy_model/SM_CyborgEnemy01_baked.fbx');
        expect(fs.existsSync(src)).toBe(true);
        const data = fs.readFileSync(src);
        const planOrig = buildFbxAnimSplitPlan(data);
        const planFast = buildFbxAnimSplitPlanFast(data);
        expect(planFast.stackWeights).toEqual(planOrig.stackWeights);
        expect(planFast.stacks.map(s => s.props[0])).toEqual(planOrig.stacks.map(s => s.props[0]));

        const sids = planOrig.stacks.map(s => Number(s.props[0]));
        const groups = partitionStacksBalanced(sids, planOrig.stackWeights, 8);
        const groupsFast = partitionStacksBalanced(sids, planFast.stackWeights, 8);
        expect(groupsFast).toEqual(groups);
        expect(groups.length).toBeGreaterThanOrEqual(2);

        const serialSub = groups.map(g => buildSubFbxBufferFromPlan(planOrig, g));
        for (let i = 0; i < groups.length; i++) {
            const fastBuf = buildSubFbxBufferFast(planFast, groups[i]);
            expect(fastBuf.equals(serialSub[i])).toBe(true);
        }

        const parallelBufs = await buildSubFbxPartsParallel(data, groups);
        expect(parallelBufs).not.toBeNull();
        expect(parallelBufs!.length).toBe(groups.length);
        for (let i = 0; i < groups.length; i++) {
            expect(parallelBufs![i].equals(serialSub[i])).toBe(true);
        }
    }, 60000);

    it('mergeParallelFbxOutputsFast matches mergeParallelFbxOutputs byte-for-byte on spliced JSON with varied spacing and keys', () => {
        const root = mkTmp();
        const dirs: string[] = [];
        for (let g = 0; g < 3; g++) {
            const d = path.join(root, `g${g}`);
            fs.mkdirSync(d, { recursive: true });
            dirs.push(d);
            const nonAnimAcc = '{"bufferView": 0,"componentType": 5126, "count": 2, "type": "SCALAR"}';
            const nonAnimBv = '{"buffer":0, "byteLength": 8, "byteOffset":0}';
            const anims = g === 0
                ? '[ { "name": "a0", "samplers": [ {"input": 1, "output": 2} ] } ]'
                : '[ { "name": "g' + String(g) + '", "samplers": [ { "input": 1, "output": 2 } ] } ]';
            const doc = {
                asset: { version: '2.0' },
                buffers: [{ byteLength: 12, uri: 'out.bin' }],
                bufferViews: g === 0
                    ? [JSON.parse(nonAnimBv), { buffer: 0, byteOffset: 8, byteLength: 4 }]
                    : [JSON.parse(nonAnimBv), { buffer: 0, byteOffset: 0, byteLength: 4 }],
                accessors: g === 0
                    ? [JSON.parse(nonAnimAcc), { bufferView: 1, componentType: 5126, count: 2, type: 'SCALAR' }, { bufferView: 1, componentType: 5126, count: 1, type: 'SCALAR' }]
                    : [JSON.parse(nonAnimAcc), { bufferView: 1, componentType: 5126, count: 2, type: 'SCALAR' }, { bufferView: 1, componentType: 5126, count: 1, type: 'SCALAR' }],
                animations: JSON.parse(anims),
            };
            // Build raw text manually to include formatting whitespace and spacing
            const rawText = '{\n  "asset": { "version": "2.0" },\n  "buffers": [{"byteLength": 12, "uri": "out.bin"}],\n  "bufferViews": ['
                + nonAnimBv + ', {"buffer": 0, "byteOffset": ' + (g === 0 ? '8' : '0') + ', "byteLength": ' + (g === 0 ? '4' : '4') + '} ],\n  "accessors": ['
                + nonAnimAcc + (g === 0
                    ? ', {"bufferView":1, "componentType":5126, "count":2, "type":"SCALAR"}, {"bufferView":1,"componentType":5126,"count":1,"type":"SCALAR"}'
                    : `, {"bufferView":1, "componentType":5126, "count":2, "type":"SCALAR"}, {"bufferView":1,"componentType":5126,"count":1,"type":"SCALAR"}`)
                + '],\n  "animations": ' + anims + '\n}';
            void doc;
            fs.writeFileSync(path.join(d, 'out.gltf'), rawText, 'utf8');
            fs.writeFileSync(path.join(d, 'out.bin'), Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]));
            fs.writeFileSync(path.join(d, 'log.json'), JSON.stringify([{ group: g, msg: 'ok' }]), 'utf8');
        }
        const origM = mergeParallelFbxOutputs(dirs);
        const fastM = mergeParallelFbxOutputsFast(dirs);
        expect(fastM.gltfText).toBe(origM.gltfText);
        expect(fastM.bin.equals(origM.bin)).toBe(true);
        expect(fastM.logs).toEqual(origM.logs);
        const parsed = JSON.parse(fastM.gltfText);
        expect(Array.isArray(parsed.animations)).toBe(true);
    });
});

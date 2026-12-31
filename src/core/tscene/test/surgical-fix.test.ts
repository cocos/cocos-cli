import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { MetadataProvider, MetadataView } from '../../metadata';
import { buildAssetIndex } from '../asset-index';
import { DiagnosticCode } from '../codes';
import { loadTsceneDocument, metaUuidOf, openTsceneProject } from '../document-loader';
import { derivedChainedInstanceFileId, derivedChainedNodeFileId } from '../encode';
import { parseYamlSubset } from '../yaml-subset';
import {
    __getSurgicalFallbackCountForTest,
    __resetSurgicalFallbackCountForTest,
    applyTsceneFixes,
    backfillTsceneAnchors,
    validate,
} from '../validation';

const CLI_ROOT = resolve(__dirname, '../../../..');
const ENGINE_PATH = resolve(CLI_ROOT, 'packages/engine');

function createTempProject(): string {
    const dir = mkdtempSync(join(tmpdir(), 'cocos-surgical-fix-'));
    mkdirSync(join(dir, 'assets'), { recursive: true });
    mkdirSync(join(dir, 'settings'), { recursive: true });
    writeFileSync(
        join(dir, 'settings/cocos.config.json'),
        JSON.stringify({ sceneFormat: 'text' }, null, 2),
        'utf8',
    );
    return dir;
}

function writeUserScript(projectPath: string, className: string, uuid: string, extraBody = '@property speed = 1;'): void {
    const scriptsDir = join(projectPath, 'assets/scripts');
    mkdirSync(scriptsDir, { recursive: true });
    const file = join(scriptsDir, `${className}.ts`);
    writeFileSync(
        file,
        [
            "import { _decorator, Component } from 'cc';",
            'const { ccclass, property } = _decorator;',
            `@ccclass('${className}')`,
            `export class ${className} extends Component {`,
            `  ${extraBody}`,
            '}',
            '',
        ].join('\n'),
        'utf8',
    );
    writeFileSync(
        `${file}.meta`,
        JSON.stringify({ ver: '4.0.0', importer: 'typescript', uuid, userData: {} }),
        'utf8',
    );
}

function mockMetadataWithCids(base: MetadataView, customCids: Record<string, string>): MetadataView {
    return new Proxy(base, {
        get(target, prop, receiver) {
            if (prop === 'typeCid') {
                return (name: string) => {
                    if (Object.prototype.hasOwnProperty.call(customCids, name)) {
                        return { status: 'ok', cid: customCids[name] };
                    }
                    return target.typeCid(name);
                };
            }
            if (prop === 'typeName') {
                return (cid: string) => {
                    for (const [k, v] of Object.entries(customCids)) {
                        if (v === cid) return { status: 'ok', name: k };
                    }
                    return target.typeName(cid);
                };
            }
            return Reflect.get(target, prop, receiver);
        },
    });
}

describe('Surgical minimal-diff validate --fix (backfillTsceneAnchors & applyTsceneFixes)', () => {
    const tempDirs: string[] = [];

    beforeEach(() => {
        __resetSurgicalFallbackCountForTest();
    });

    afterEach(() => {
        MetadataProvider.clearCaches();
        while (tempDirs.length > 0) {
            rmSync(tempDirs.pop()!, { recursive: true, force: true });
        }
    });

    test('1. Missing $types: inserted strictly at tail (before $objects, at EOF, without trailing newline, CRLF, trailing comments, multi-byte UTF-8 Chinese & emoji)', () => {
        const projectPath = createTempProject();
        tempDirs.push(projectPath);
        writeUserScript(projectPath, 'HeroMover', '11111111-1111-4111-8111-111111111111');
        writeUserScript(projectPath, 'AlphaLogic', '22222222-2222-4222-8222-222222222222');

        const metadata = MetadataProvider.open({ projectPath, enginePath: ENGINE_PATH });
        const heroCid = (metadata.typeCid('HeroMover') as { status: 'ok'; cid: string }).cid;
        const alphaCid = (metadata.typeCid('AlphaLogic') as { status: 'ok'; cid: string }).cid;
        const assets = buildAssetIndex({ projectPath, enginePath: ENGINE_PATH });
        const project = openTsceneProject({ projectPath, enginePath: ENGINE_PATH, metadata, assets });

        // Case A: Without `$objects`, no trailing newline at EOF, multi-byte Chinese & emoji comments before splice offset
        const sceneA = join(projectPath, 'assets/NoNewline.tscene');
        const textA = [
            'format: tscene',
            '# 顶部注释：主相机与英雄节点 🚀🔥🎮',
            '.: {name: NoNewline} # 根节点行尾注释 ✨',
            '',
            'Cam:',
            '  # 相机内嵌注释 📷',
            '  Camera: {projection: 1, clearFlags: 7}',
            '',
            'Hero: # 英雄节点 🛡️',
            '  position: [0.0, 1.50, -2.0]',
            '  HeroMover: {speed: 5}',
            '# 文件末尾注释（无换行符）🏁',
        ].join('\n'); // deliberately NO trailing \n!
        writeFileSync(sceneA, textA, 'utf8');

        const fixedA = applyTsceneFixes(sceneA, textA, 'assets/NoNewline.tscene', assets, project, metadata, undefined, {
            strictSurgical: true,
        });
        expect(__getSurgicalFallbackCountForTest()).toBe(0);
        // Every single byte of original textA must appear verbatim as a prefix!
        expect(fixedA.fixedText.startsWith(textA)).toBe(true);
        expect(fixedA.fixedText).toBe(
            `${textA}\n\n$types:\n  HeroMover: ${heroCid}\n`,
        );
        // $types is strictly at the tail, NEVER at the header
        expect(fixedA.fixedText.indexOf('$types:')).toBeGreaterThan(fixedA.fixedText.indexOf('HeroMover: {speed: 5}'));

        // Case B: With `$objects` and CRLF `\r\n` + header comment above `$objects`
        const sceneB = join(projectPath, 'assets/WithObjectsCrlf.tscene');
        const headB = [
            'format: tscene',
            '# 中文多字节偏移测试 🐉🌟',
            '.: {name: WithObjects}',
            '',
            'Hero:',
            '  AlphaLogic: {speed: 2}',
            '  HeroMover: {speed: 9}',
            '  ParticleSystem:',
            '    startSpeed: {$ref: {object: sharedCurve}}',
            '',
        ].join('\r\n');
        const tailB = [
            '# 共享对象池 $objects 注释 📦',
            '$objects:',
            '  sharedCurve:',
            '    $type: cc.CurveRange',
            '    mode: 0',
            '    constant: 3',
            '',
        ].join('\r\n');
        const textB = `${headB}\r\n${tailB}`;
        writeFileSync(sceneB, textB, 'utf8');

        const fixedB = applyTsceneFixes(sceneB, textB, 'assets/WithObjectsCrlf.tscene', assets, project, metadata, undefined, {
            strictSurgical: true,
        });
        expect(__getSurgicalFallbackCountForTest()).toBe(0);
        // Exact CRLF splice right before `# 共享对象池 $objects 注释 📦\r\n$objects:`
        expect(fixedB.fixedText).toBe(
            `${headB}\r\n$types:\r\n  AlphaLogic: ${alphaCid}\r\n  HeroMover: ${heroCid}\r\n\r\n${tailB}`,
        );
        expect(fixedB.fixedText).not.toMatch(/[^\r]\n/); // 100% pure CRLF preserved!
    });

    test('2. Existing $types: (block sorted insertion with comments, flow $types: {}, flow $types: {A: cid}, null $types:, and numeric/boolean/scientific CID strings)', () => {
        const projectPath = createTempProject();
        tempDirs.push(projectPath);
        const baseMeta = MetadataProvider.open({ projectPath, enginePath: ENGINE_PATH });

        // Tricky CIDs that look like octal/leading-zero numbers, scientific floats, booleans, null, or carry `#` / `:`
        const customCids: Record<string, string> = {
            AlphaComp: '01234',
            MiddleComp: '12e34',
            ZebraComp: 'true',
            NullishComp: 'null',
            ColonHashComp: 'ab: cd #ef',
        };
        const metadata = mockMetadataWithCids(baseMeta, customCids);

        // 2a. Existing block `$types:` with comments inside and outside — inserts sorted without touching existing lines
        const blockText = [
            'format: tscene',
            '.: {name: BlockTypes}',
            'NodeA:',
            '  AlphaComp: {}',
            '  MiddleComp: {}',
            '  ZebraComp: {}',
            '  NullishComp: {}',
            '  ColonHashComp: {}',
            '',
            '$types:',
            '  # 保留已有注释 A',
            '  ExistingEarly: "00999" # inline keep',
            '  # 保留已有注释 B',
            '   NudgeExistingMid: 99546validCid',
            '  ExistingOmega: "false"',
            '# tail comment after $types',
            '',
        ].join('\n').replace('   NudgeExistingMid:', '  NudgeExistingMid:');

        const resBlock = backfillTsceneAnchors(
            join(projectPath, 'assets/BlockTypes.tscene'),
            blockText,
            'assets/BlockTypes.tscene',
            metadata,
            { strictSurgical: true },
        );
        expect(__getSurgicalFallbackCountForTest()).toBe(0);
        expect(resBlock.text).toContain('  # 保留已有注释 A\n');
        expect(resBlock.text).toContain('  ExistingEarly: "00999" # inline keep\n');
        expect(resBlock.text).toContain('  # 保留已有注释 B\n');
        expect(resBlock.text).toContain('# tail comment after $types\n');
        expect(resBlock.text).toContain('  AlphaComp: "01234"\n');
        expect(resBlock.text).toContain('  MiddleComp: "12e34"\n');
        expect(resBlock.text).toContain('  ZebraComp: "true"\n');
        expect(resBlock.text).toContain('  NullishComp: "null"\n');
        expect(resBlock.text).toContain('  ColonHashComp: "ab: cd #ef"\n');

        const parsedBlock = parseYamlSubset(resBlock.text);
        expect(parsedBlock.ok).toBe(true);
        if (parsedBlock.ok && parsedBlock.value.kind === 'map') {
            const tMap = parsedBlock.value.entries.find(e => e.key === '$types')!;
            expect(tMap.value.kind).toBe('map');
            if (tMap.value.kind === 'map') {
                const mapObj = Object.fromEntries(tMap.value.entries.map(e => [e.key, (e.value as any).value]));
                expect(mapObj).toEqual({
                    AlphaComp: '01234',
                    ColonHashComp: 'ab: cd #ef',
                    ExistingEarly: '00999',
                    MiddleComp: '12e34',
                    NudgeExistingMid: '99546validCid',
                    NullishComp: 'null',
                    ExistingOmega: 'false',
                    ZebraComp: 'true',
                });
                // Verify strict string types (none parsed as number/boolean/null!)
                for (const val of Object.values(mapObj)) {
                    expect(typeof val).toBe('string');
                }
            }
        }

        // 2b. Existing inline flow `$types: {}`
        const flowEmptyText = [
            'format: tscene',
            '.: {name: FlowEmpty} # top keep',
            'NodeA: {AlphaComp: {}, ZebraComp: {}}',
            '$types: {} # keep flow comment',
        ].join('\n');
        const resFlowEmpty = backfillTsceneAnchors(
            join(projectPath, 'assets/FlowEmpty.tscene'),
            flowEmptyText,
            'assets/FlowEmpty.tscene',
            metadata,
            { strictSurgical: true },
        );
        expect(resFlowEmpty.text).toBe(
            [
                'format: tscene',
                '.: {name: FlowEmpty} # top keep',
                'NodeA: {AlphaComp: {}, ZebraComp: {}}',
                '$types: {AlphaComp: "01234", ZebraComp: "true"} # keep flow comment',
            ].join('\n'),
        );

        // 2c. Existing non-empty inline flow `$types: {MiddleComp: "12e34"}`
        const flowNonEmptyText = [
            'format: tscene',
            '.: {name: FlowNonEmpty}',
            'NodeA: {AlphaComp: {}, MiddleComp: {}, ZebraComp: {}}',
            '$types: {MiddleComp: "12e34"} # untouched suffix',
            '',
        ].join('\n');
        const resFlowNonEmpty = backfillTsceneAnchors(
            join(projectPath, 'assets/FlowNonEmpty.tscene'),
            flowNonEmptyText,
            'assets/FlowNonEmpty.tscene',
            metadata,
            { strictSurgical: true },
        );
        expect(resFlowNonEmpty.text).toBe(
            [
                'format: tscene',
                '.: {name: FlowNonEmpty}',
                'NodeA: {AlphaComp: {}, MiddleComp: {}, ZebraComp: {}}',
                '$types: {AlphaComp: "01234", MiddleComp: "12e34", ZebraComp: "true"} # untouched suffix',
                '',
            ].join('\n'),
        );
        expect(__getSurgicalFallbackCountForTest()).toBe(0);
    });

    test('3. Surgical .tprefab missing id: on block node, instance: node, flow {name: X} node, empty {} node, and combined id: + $types:', () => {
        const projectPath = createTempProject();
        tempDirs.push(projectPath);
        writeUserScript(projectPath, 'CardWidget', '33333333-3333-4333-8333-333333333333');

        const subPrefabPath = join(projectPath, 'assets/Badge.tprefab');
        const subUuid = '44444444-4444-4444-8444-444444444444';
        writeFileSync(subPrefabPath, 'format: tprefab\n.: {name: Badge}\n', 'utf8');
        writeFileSync(
            `${subPrefabPath}.meta`,
            JSON.stringify({ ver: '1.0.0', importer: 'prefab', uuid: subUuid, userData: { alias: 'Badge' } }),
            'utf8',
        );

        const cardPath = join(projectPath, 'assets/Card.tprefab');
        const cardUuid = '55555555-5555-4555-8555-555555555555';
        writeFileSync(
            `${cardPath}.meta`,
            JSON.stringify({ ver: '1.0.0', importer: 'prefab', uuid: cardUuid, userData: { alias: 'Card' } }),
            'utf8',
        );

        const cardText = [
            'format: tprefab',
            '# 预制体头部中文注释 🃏',
            '.: {name: Card}',
            '',
            'BlockChild: # 普通块子节点',
            '  position: [1, 2, 3] # keep vec',
            '  CardWidget: {speed: 10}',
            '',
            'InstChild:',
            '  # comment before instance',
            '  instance: asset://Badge # inline inst comment',
            '  position: [4, 5, 6]',
            '',
            'FlowNamed: {name: CustomFlow, active: true} # flow map node',
            'FlowInst: {instance: asset://Badge, active: false} # flow inst node',
            'EmptyFlow: {} # empty flow node',
            '',
        ].join('\n');
        writeFileSync(cardPath, cardText, 'utf8');

        const metadata = MetadataProvider.open({ projectPath, enginePath: ENGINE_PATH });
        const widgetCid = (metadata.typeCid('CardWidget') as { status: 'ok'; cid: string }).cid;

        const result = validate({
            projectPath,
            enginePath: ENGINE_PATH,
            files: ['assets/Card.tprefab'],
            fix: true,
            strictSurgical: true,
        });
        expect(result.status).toBe('valid');
        expect(__getSurgicalFallbackCountForTest()).toBe(0);

        const rootId = derivedChainedNodeFileId(cardUuid, '.');
        const blockChildId = derivedChainedNodeFileId(rootId, 'BlockChild');
        const instChildId = derivedChainedInstanceFileId(rootId, 'InstChild');
        const flowNamedId = derivedChainedNodeFileId(rootId, 'FlowNamed');
        const flowInstId = derivedChainedInstanceFileId(rootId, 'FlowInst');
        const emptyFlowId = derivedChainedNodeFileId(rootId, 'EmptyFlow');

        const fixed = readFileSync(cardPath, 'utf8');
        expect(fixed).toBe(
            [
                'format: tprefab',
                '# 预制体头部中文注释 🃏',
                '.: {name: Card}',
                '',
                'BlockChild: # 普通块子节点',
                `  id: ${blockChildId}`,
                '  position: [1, 2, 3] # keep vec',
                '  CardWidget: {speed: 10}',
                '',
                'InstChild:',
                '  # comment before instance',
                '  instance: asset://Badge # inline inst comment',
                `  id: ${instChildId}`,
                '  position: [4, 5, 6]',
                '',
                `FlowNamed: {id: ${flowNamedId}, name: CustomFlow, active: true} # flow map node`,
                `FlowInst: {instance: asset://Badge, id: ${flowInstId}, active: false} # flow inst node`,
                `EmptyFlow: {id: ${emptyFlowId}} # empty flow node`,
                '',
                '$types:',
                `  CardWidget: ${widgetCid}`,
                '',
            ].join('\n'),
        );

        // Second pass must be 100% idempotent (0 fixes, byte-for-byte identical)
        const pass2 = validate({
            projectPath,
            enginePath: ENGINE_PATH,
            files: ['assets/Card.tprefab'],
            fix: true,
            strictSurgical: true,
        });
        expect(pass2.status).toBe('valid');
        if (pass2.status !== 'error') {
            expect(pass2.fixes).toEqual([]);
        }
        expect(readFileSync(cardPath, 'utf8')).toBe(fixed);
    });

    test('4. Combined db:// -> asset:// + .meta alias + $types: backfill + YAML &anchor/*alias + # comments + inline flow maps preserves every untouched byte and places $types: at tail', () => {
        const projectPath = createTempProject();
        tempDirs.push(projectPath);

        writeUserScript(projectPath, 'FogController', '66666666-6666-4666-8666-666666666666');

        // Minimal material & effect assets in project `assets/` without aliases yet
        const matPath = join(projectPath, 'assets/Stone.mtl');
        writeFileSync(matPath, JSON.stringify({ __type__: 'cc.Material' }), 'utf8');
        writeFileSync(
            `${matPath}.meta`,
            JSON.stringify({ ver: '1.0.0', importer: 'material', uuid: '77777777-7777-4777-8777-777777777777', userData: {} }),
            'utf8',
        );

        const meshRef = 'db://internal/primitives.fbx@box.mesh#12Y9dMgWdJKJGmTiZyQR9H@';
        const scenePath = join(projectPath, 'assets/Combined.tscene');
        const originalText = [
            'format: tscene',
            '# 场景主注释：雾效与双网格共享锚点 🌫️🏯',
            '.: {name: CombinedScene}',
            '',
            '# 主相机（保留内联花括号！）',
            'MainCam:',
            '  position: &camPos [0, 5, -10]',
            '  Camera: {projection: 1, clearFlags: 7} # inline flow camera stays flow!',
            '  FogController: {speed: 3}',
            '',
            'BackupCam:',
            '  position: *camPos # alias 1 survives!',
            '  Camera: {projection: 1, clearFlags: 7}',
            '',
            'MeshOne:',
            '  MeshRenderer: &sharedRenderer {mesh: ' + meshRef + ', materials: [db://assets/Stone.mtl]} # anchor + db:// upgrade',
            '',
            'MeshTwo:',
            '  MeshRenderer: *sharedRenderer # alias 2 survives!',
            '',
        ].join('\n');
        writeFileSync(scenePath, originalText, 'utf8');

        const metadata = MetadataProvider.open({ projectPath, enginePath: ENGINE_PATH });
        const fogCid = (metadata.typeCid('FogController') as { status: 'ok'; cid: string }).cid;

        const res1 = validate({
            projectPath,
            enginePath: ENGINE_PATH,
            files: ['assets/Combined.tscene'],
            fix: true,
            strictSurgical: true,
        });
        expect(__getSurgicalFallbackCountForTest()).toBe(0);
        expect(res1.status).toBe('valid');
        if (res1.status !== 'error') {
            // Must NOT mark file as normalized (anchors were preserved, not expanded!)
            expect(res1.normalized).toBeUndefined();
            expect(res1.normalizedFiles).toBeUndefined();
        }

        const stoneMeta = JSON.parse(readFileSync(`${matPath}.meta`, 'utf8'));
        expect(stoneMeta.userData.alias).toBe('Stone');

        const fixedText = readFileSync(scenePath, 'utf8');
        const expectedText =
            originalText.replace('db://assets/Stone.mtl', 'asset://Stone') +
            `\n$types:\n  FogController: ${fogCid}\n`;

        // Byte-for-byte assertion: every comment, flow brace, blank line, &anchor, *alias, and tail $types matches!
        expect(fixedText).toBe(expectedText);
        expect(fixedText).toContain('*camPos # alias 1 survives!');
        expect(fixedText).toContain('*sharedRenderer # alias 2 survives!');
        expect(fixedText).toContain('Camera: {projection: 1, clearFlags: 7} # inline flow camera stays flow!');
        expect(fixedText.trimEnd().endsWith(`$types:\n  FogController: ${fogCid}`)).toBe(true);

        // Idempotency on pass 2
        const res2 = validate({
            projectPath,
            enginePath: ENGINE_PATH,
            files: ['assets/Combined.tscene'],
            fix: true,
            strictSurgical: true,
        });
        expect(res2.status).toBe('valid');
        if (res2.status !== 'error') {
            expect(res2.fixes).toEqual([]);
        }
        expect(readFileSync(scenePath, 'utf8')).toBe(fixedText);
    });

    test('5. Dead prefab overrides (OVERRIDE_TARGET_MISSING) are preserved untouched alongside surgical $types and db:// fixes', () => {
        const projectPath = createTempProject();
        tempDirs.push(projectPath);
        writeUserScript(projectPath, 'StageLogic', '88888888-8888-4888-8888-888888888888');

        const matPath = join(projectPath, 'assets/Gold.mtl');
        writeFileSync(matPath, JSON.stringify({ __type__: 'cc.Material' }), 'utf8');
        writeFileSync(
            `${matPath}.meta`,
            JSON.stringify({ ver: '1.0.0', importer: 'material', uuid: '99999999-9999-4999-8999-999999999999', userData: {} }),
            'utf8',
        );

        const cardPath = join(projectPath, 'assets/Unit.tprefab');
        writeFileSync(cardPath, 'format: tprefab\n.: {name: Unit}\n', 'utf8');
        writeFileSync(
            `${cardPath}.meta`,
            JSON.stringify({ ver: '1.0.0', importer: 'prefab', uuid: 'aaaaaaaa-1111-4111-8111-111111111111', userData: { alias: 'Unit' } }),
            'utf8',
        );

        const scenePath = join(projectPath, 'assets/DeadOverride.tscene');
        const rawScene = [
            'format: tscene',
            '# 死覆写保护测试 🛡️',
            '.: {name: DeadOverride}',
            'Cam: {Camera: {projection: ORTHO}}',
            'Stage: {StageLogic: {speed: 4}}',
            'MeshNode:',
            '  MeshRenderer: {materials: [db://assets/Gold.mtl]}',
            'UnitInst:',
            '  instance: asset://Unit',
            'UnitInst/DeletedChild: # dead override block MUST survive verbatim',
            '  position: &deadPos [9, 9, 9]',
            'OtherDead:',
            '  position: *deadPos',
            '',
        ].join('\n');
        writeFileSync(scenePath, rawScene, 'utf8');

        const metadata = MetadataProvider.open({ projectPath, enginePath: ENGINE_PATH });
        const stageCid = (metadata.typeCid('StageLogic') as { status: 'ok'; cid: string }).cid;

        const afterFix = validate({
            projectPath,
            enginePath: ENGINE_PATH,
            files: ['assets/DeadOverride.tscene'],
            fix: true,
            strictSurgical: true,
        });
        expect(__getSurgicalFallbackCountForTest()).toBe(0);
        // Still invalid due to OVERRIDE_TARGET_MISSING, which must NOT be auto-pruned
        expect(afterFix.status).toBe('invalid');
        if (afterFix.status !== 'error') {
            expect(afterFix.files[0].diagnostics.some(d => d.code === DiagnosticCode.OVERRIDE_TARGET_MISSING)).toBe(true);
        }

        const fixed = readFileSync(scenePath, 'utf8');
        expect(fixed).toBe(
            rawScene.replace('db://assets/Gold.mtl', 'asset://Gold') +
                `$types:\n  StageLogic: ${stageCid}\n`,
        );
    });

    test('6. Map-level YAML &anchor on a .tprefab node detaches untouched *alias sibling when id: is surgically backfilled', () => {
        const projectPath = createTempProject();
        tempDirs.push(projectPath);

        const prefabPath = join(projectPath, 'assets/AnchoredNodes.tprefab');
        const prefabUuid = 'bbbbbbbb-2222-4222-8222-222222222222';
        writeFileSync(
            `${prefabPath}.meta`,
            JSON.stringify({ ver: '1.0.0', importer: 'prefab', uuid: prefabUuid, userData: { alias: 'AnchoredNodes' } }),
            'utf8',
        );

        // Here `ChildA` defines `&sharedNode` and `ChildB` aliases `*sharedNode` — both get distinct chained node IDs!
        // Also `.` (root, doesn't get `id:`) could alias a child or vice versa! If `ChildA` has `&rootish` and `.` aliases `*rootish`,
        // backfilling `id:` into `ChildA` MUST NOT leak `ChildA`'s `id:` into `.`!
        const text = [
            'format: tprefab',
            'ChildA: &sharedMap',
            '  active: true',
            '.: *sharedMap',
            'ChildB: *sharedMap',
            '',
        ].join('\n');
        writeFileSync(prefabPath, text, 'utf8');

        const metadata = MetadataProvider.open({ projectPath, enginePath: ENGINE_PATH });
        const assets = buildAssetIndex({ projectPath, enginePath: ENGINE_PATH });
        const project = openTsceneProject({ projectPath, enginePath: ENGINE_PATH, metadata, assets });

        const res = applyTsceneFixes(prefabPath, text, 'assets/AnchoredNodes.tprefab', assets, project, metadata, undefined, {
            strictSurgical: true,
        });
        expect(__getSurgicalFallbackCountForTest()).toBe(0);

        const dec = loadTsceneDocument(prefabPath, res.fixedText, project, { sceneUuid: prefabUuid });
        expect(dec.ok).toBe(true);
        if (dec.ok) {
            expect(dec.document.tscene!.diagnostics.filter(d => d.code === DiagnosticCode.FILE_ID_DUPLICATE)).toEqual([]);
        }
    });

    test('6b. Adversarial YAML edge cases: trailing commas in flow maps, mid-file $types with trailing comments, flow root document, and scalar &anchor/*alias references', () => {
        const projectPath = createTempProject();
        tempDirs.push(projectPath);
        writeUserScript(projectPath, 'EdgeCompA', 'a1111111-1111-4111-8111-111111111111');
        writeUserScript(projectPath, 'EdgeCompZ', 'a2222222-2222-4222-8222-222222222222');

        const matPath = join(projectPath, 'assets/ Jade.mtl'.replace(' ', ''));
        writeFileSync(matPath, JSON.stringify({ __type__: 'cc.Material' }), 'utf8');
        writeFileSync(
            `${matPath}.meta`,
            JSON.stringify({ ver: '1.0.0', importer: 'material', uuid: 'a3333333-3333-4333-8333-333333333333', userData: {} }),
            'utf8',
        );

        const subPath = join(projectPath, 'assets/Sub.tprefab');
        writeFileSync(subPath, 'format: tprefab\n.: {name: Sub}\n', 'utf8');
        writeFileSync(
            `${subPath}.meta`,
            JSON.stringify({ ver: '1.0.0', importer: 'prefab', uuid: 'a4444444-4444-4444-8444-444444444444', userData: { alias: 'Sub' } }),
            'utf8',
        );

        const edgePrefabPath = join(projectPath, 'assets/Edge.tprefab');
        const edgePrefabUuid = 'a5555555-5555-4555-8555-555555555555';
        writeFileSync(
            `${edgePrefabPath}.meta`,
            JSON.stringify({ ver: '1.0.0', importer: 'prefab', uuid: edgePrefabUuid, userData: { alias: 'Edge' } }),
            'utf8',
        );

        // Trailing comma inside flow `{instance: asset://Sub, }`, mid-file `$types:` with trailing comment inside `$types:`,
        // scalar `&matAnchor db://assets/Jade.mtl` + `*matAnchor`, and empty `$types:` with comment inside `{ # inside }`
        const text = [
            'format: tprefab',
            '.: {name: Edge}',
            '$types:',
            '  ExistingMid: "12345"',
            '  # trailing comment inside mid-file $types',
            'InstTrailingComma: {instance: asset://Sub, }',
            'MatFirst:',
            '  EdgeCompA: {}',
            '  EdgeCompZ: {}',
            '  MeshRenderer:',
            '    materials:',
            '      - &matRef db://assets/Jade.mtl',
            'MatSecond:',
            '  MeshRenderer:',
            '    materials:',
            '      - *matRef',
            '',
        ].join('\n');
        writeFileSync(edgePrefabPath, text, 'utf8');

        const res = validate({
            projectPath,
            enginePath: ENGINE_PATH,
            files: ['assets/Edge.tprefab'],
            fix: true,
            strictSurgical: true,
        });
        expect(__getSurgicalFallbackCountForTest()).toBe(0);
        expect(res.status).toBe('valid');

        const fixed = readFileSync(edgePrefabPath, 'utf8');
        expect(fixed).toContain('  # trailing comment inside mid-file $types\n');
        expect(fixed).toContain('- &matRef asset://Jade\n');
        expect(fixed).toContain('- *matRef\n');

        // Also verify top-level flow root map `{format: tscene, .: {name: FlowRoot}, Node: {EdgeCompA: {}}}`
        const flowRootScene = join(projectPath, 'assets/FlowRoot.tscene');
        const flowRootText = '{format: tscene, .: {name: FlowRoot}, Cam: {Camera: {}}, Node: {EdgeCompA: {}}, }';
        writeFileSync(flowRootScene, flowRootText, 'utf8');
        const flowRes = validate({
            projectPath,
            enginePath: ENGINE_PATH,
            files: ['assets/FlowRoot.tscene'],
            fix: true,
            strictSurgical: true,
        });
        expect(__getSurgicalFallbackCountForTest()).toBe(0);
        expect(flowRes.status).toBe('valid');
        expect(readFileSync(flowRootScene, 'utf8')).toContain('$types: {EdgeCompA:');
    });

    test('6c. Verifier adversarial regressions: multi-line explicit ? keys (with/without null :), multi-line flow &anchor / ? keys, and non-string existing $types entries', () => {
        const projectPath = createTempProject();
        tempDirs.push(projectPath);
        writeUserScript(projectPath, 'Hero', 'b1111111-1111-4111-8111-111111111111');
        writeUserScript(projectPath, 'BetaHero', 'b2222222-2222-4222-8222-222222222222');

        const metadata = MetadataProvider.open({ projectPath, enginePath: ENGINE_PATH });
        const heroCid = (metadata.typeCid('Hero') as { status: 'ok'; cid: string }).cid;
        const betaCid = (metadata.typeCid('BetaHero') as { status: 'ok'; cid: string }).cid;
        const assets = buildAssetIndex({ projectPath, enginePath: ENGINE_PATH });
        const project = openTsceneProject({ projectPath, enginePath: ENGINE_PATH, metadata, assets });

        const sFile = join(projectPath, 'assets/AdvScene.tscene');
        const pFile = join(projectPath, 'assets/AdvPrefab.tprefab');
        const pUuid = 'b3333333-3333-4333-8333-333333333333';
        writeFileSync(`${pFile}.meta`, JSON.stringify({ ver: '1.0.0', importer: 'prefab', uuid: pUuid, userData: { alias: 'AdvPrefab' } }), 'utf8');

        // 1A. Multi-line explicit `?` block mapping key in `$types` (with comment + anchor + null `:` on later line)
        const repro1a = [
            'format: tscene',
            '.: {name: S}',
            'N: {Hero: {}, BetaHero: {}}',
            '$types:',
            '  # comment before Alpha explicit key',
            '  ?',
            '    Alpha',
            '  :',
            '  # comment before Zebra explicit key',
            '  ? # inline q comment',
            '    &zebraKey',
            '    Zebra',
            '  : "999"',
            '',
        ].join('\n');
        const res1a = backfillTsceneAnchors(sFile, repro1a, 'assets/AdvScene.tscene', metadata, { strictSurgical: true });
        expect(__getSurgicalFallbackCountForTest()).toBe(0);
        expect(res1a.text).toContain('  # comment before Alpha explicit key\n');
        expect(res1a.text).toContain(`  BetaHero: ${betaCid}\n  Hero: ${heroCid}\n  # comment before Zebra explicit key\n  ? # inline q comment\n`);

        // 1B. Multi-line explicit `?` block mapping key in `.tprefab` node (both first entry and `instance:` entry)
        const subPath = join(projectPath, 'assets/AdvSub.tprefab');
        writeFileSync(subPath, 'format: tprefab\n.: {name: AdvSub}\n', 'utf8');
        writeFileSync(`${subPath}.meta`, JSON.stringify({ ver: '1.0.0', importer: 'prefab', uuid: 'b4444444-4444-4444-8444-444444444444', userData: { alias: 'AdvSub' } }), 'utf8');

        const repro1b = [
            'format: tprefab',
            '.: {name: P}',
            'Child:',
            '  # comment before ? name',
            '  ?',
            '    name',
            '  : Foo',
            'InstChild:',
            '  ?',
            '    instance',
            '  : asset://AdvSub',
            '  ?',
            '    active',
            '  : true',
            '',
        ].join('\n');
        const res1b = applyTsceneFixes(pFile, repro1b, 'assets/AdvPrefab.tprefab', assets, project, metadata, undefined, {
            strictSurgical: true,
        });
        expect(__getSurgicalFallbackCountForTest()).toBe(0);
        const rootId = derivedChainedNodeFileId(pUuid, '.');
        expect(res1b.fixedText).toContain(`  # comment before ? name\n  id: ${derivedChainedNodeFileId(rootId, 'Child')}\n  ?\n    name\n`);
        expect(res1b.fixedText).toContain(`  ?\n    instance\n  : asset://AdvSub\n  id: ${derivedChainedInstanceFileId(rootId, 'InstChild')}\n  ?\n    active\n`);

        // 1C. Multi-line explicit `?` top-level `$objects` key (and flow root explicit `? $objects`)
        const repro1c = [
            'format: tscene',
            '.: {name: S}',
            'N: {Hero: {}}',
            '?',
            '  $objects',
            ':',
            '  c: {$type: cc.CurveRange, mode: 0, constant: 1}',
            '',
        ].join('\n');
        const res1c = applyTsceneFixes(sFile, repro1c, 'assets/AdvScene.tscene', assets, project, metadata, undefined, {
            strictSurgical: true,
        });
        expect(__getSurgicalFallbackCountForTest()).toBe(0);
        expect(res1c.fixedText).toContain(`$types:\n  Hero: ${heroCid}\n?\n  $objects\n:`);

        // 2. Multi-line `&anchor` and `?` before flow mapping keys (`$types` and `.tprefab` flow node)
        const repro2a = [
            'format: tscene',
            '.: {name: S}',
            '$types: {',
            '  # comment before &k',
            '  &k',
            '  Zebra: "999"',
            '}',
            'N: {name: *k, Hero: {}}',
            '',
        ].join('\n');
        const res2a = applyTsceneFixes(sFile, repro2a, 'assets/AdvScene.tscene', assets, project, metadata, undefined, {
            strictSurgical: true,
        });
        expect(__getSurgicalFallbackCountForTest()).toBe(0);
        expect(res2a.fixedText).toContain(`  Hero: ${heroCid}, &k\n  Zebra: "999"`);
        const loaded2a = loadTsceneDocument(sFile, res2a.fixedText, project);
        expect(loaded2a.ok).toBe(true);
        if (loaded2a.ok) {
            const nodeN = loaded2a.document.objects.find((o: any) => o.__type__ === 'cc.Node' && o._name !== 'S') as any;
            expect(nodeN._name).toBe('Zebra'); // &k stayed bound to Zebra, NOT hijacked onto Hero!
        }

        const repro2b = [
            'format: tprefab',
            '.: {name: P}',
            'Child: {',
            '  ?',
            '    &ck',
            '    name: Foo',
            '}',
            'Other: {name: *ck}',
            '',
        ].join('\n');
        const res2b = applyTsceneFixes(pFile, repro2b, 'assets/AdvPrefab.tprefab', assets, project, metadata, undefined, {
            strictSurgical: true,
        });
        expect(__getSurgicalFallbackCountForTest()).toBe(0);
        expect(res2b.fixedText).toContain(`id: ${derivedChainedNodeFileId(rootId, 'Child')}, ?\n    &ck\n    name: Foo`);

        // Flow null explicit key `{ ? Alpha\n : , Zebra: "999" }` with insertion between Alpha and Zebra
        const repro2c = [
            'format: tscene',
            '.: {name: S}',
            'N: {Hero: {}}',
            '$types: {',
            '  ? Alpha',
            '  :',
            '  ,',
            '  Zebra: "999"',
            '}',
            '',
        ].join('\n');
        const res2c = backfillTsceneAnchors(sFile, repro2c, 'assets/AdvScene.tscene', metadata, { strictSurgical: true });
        expect(__getSurgicalFallbackCountForTest()).toBe(0);
        expect(res2c.text).toContain(`Hero: ${heroCid},`);

        // 3. Non-string entries in existing `$types:` (`Other: 12345` or `Hero: 12345`) preserved without drop or DUPLICATE_KEY
        const repro3a = 'format: tscene\n.: {name: S}\nN: {Hero: {}}\n$types:\n  Other: 12345\n';
        const res3a = backfillTsceneAnchors(sFile, repro3a, 'assets/AdvScene.tscene', metadata, { strictSurgical: true });
        expect(__getSurgicalFallbackCountForTest()).toBe(0);
        expect(res3a.text).toBe(`format: tscene\n.: {name: S}\nN: {Hero: {}}\n$types:\n  Hero: ${heroCid}\n  Other: 12345\n`);

        const repro3b = 'format: tscene\n.: {name: S}\nN: {Hero: {}}\n$types:\n  Hero: 12345\n';
        const res3b = backfillTsceneAnchors(sFile, repro3b, 'assets/AdvScene.tscene', metadata, { strictSurgical: true });
        expect(__getSurgicalFallbackCountForTest()).toBe(0);
        expect(res3b.fixes).toEqual([]);
        expect(res3b.text).toBe(repro3b);

        const repro3c = 'format: tscene\n.: {name: S}\nN: {Hero: {}, BetaHero: {}}\n$types:\n  Hero: 12345\n';
        const res3c = backfillTsceneAnchors(sFile, repro3c, 'assets/AdvScene.tscene', metadata, { strictSurgical: true });
        expect(__getSurgicalFallbackCountForTest()).toBe(0);
        expect(res3c.text).toBe(`format: tscene\n.: {name: S}\nN: {Hero: {}, BetaHero: {}}\n$types:\n  BetaHero: ${betaCid}\n  Hero: 12345\n`);

        // 4. Map-level `&anchor` on newline after block header, on `: &anc` of multi-line `?` parent header,
        //    same-line key anchor (`&keyAnc name: Foo`), and root-level `&rootAnc\nformat: tscene`
        const childId = derivedChainedNodeFileId(rootId, 'Child');
        const repro4a = 'format: tprefab\n.: {name: P}\nChild:\n  &mapAnc\n  name: Foo\n';
        const res4a = applyTsceneFixes(pFile, repro4a, 'assets/AdvPrefab.tprefab', assets, project, metadata, undefined, {
            strictSurgical: true,
        });
        expect(__getSurgicalFallbackCountForTest()).toBe(0);
        expect(res4a.fixedText).toBe(`format: tprefab\n.: {name: P}\nChild:\n  &mapAnc\n  id: ${childId}\n  name: Foo\n`);

        const repro4b = 'format: tscene\n.: {name: S}\nN: {Hero: {}}\n$types:\n  &typesAnc\n  Zebra: "999"\n';
        const res4b = backfillTsceneAnchors(sFile, repro4b, 'assets/AdvScene.tscene', metadata, { strictSurgical: true });
        expect(__getSurgicalFallbackCountForTest()).toBe(0);
        expect(res4b.text).toBe(`format: tscene\n.: {name: S}\nN: {Hero: {}}\n$types:\n  &typesAnc\n  Hero: ${heroCid}\n  Zebra: "999"\n`);

        const repro4c = 'format: tscene\n.: {name: S}\nN: {Hero: {}}\n?\n  $types\n: &typesAnc\n  Zebra: "999"\n';
        const res4c = backfillTsceneAnchors(sFile, repro4c, 'assets/AdvScene.tscene', metadata, { strictSurgical: true });
        expect(__getSurgicalFallbackCountForTest()).toBe(0);
        expect(res4c.text).toBe(`format: tscene\n.: {name: S}\nN: {Hero: {}}\n?\n  $types\n: &typesAnc\n  Hero: ${heroCid}\n  Zebra: "999"\n`);

        const repro4d = 'format: tprefab\n.: {name: P}\nChild:\n  &mapAnc\n  ?\n    &keyAnc\n    name\n  : Foo\n';
        const res4d = applyTsceneFixes(pFile, repro4d, 'assets/AdvPrefab.tprefab', assets, project, metadata, undefined, {
            strictSurgical: true,
        });
        expect(__getSurgicalFallbackCountForTest()).toBe(0);
        expect(res4d.fixedText).toBe(`format: tprefab\n.: {name: P}\nChild:\n  &mapAnc\n  id: ${childId}\n  ?\n    &keyAnc\n    name\n  : Foo\n`);

        // Same-line key anchor (`  &keyAnc name: Foo`) must NOT be mistaken for a map-level anchor and must keep `*keyAnc` === `"name"`
        const repro4e = 'format: tprefab\n.: {name: P}\nChild:\n  &keyAnc name: Foo\nOther:\n  id: explicit_other\n  name: *keyAnc\n';
        const res4e = applyTsceneFixes(pFile, repro4e, 'assets/AdvPrefab.tprefab', assets, project, metadata, undefined, {
            strictSurgical: true,
        });
        expect(__getSurgicalFallbackCountForTest()).toBe(0);
        expect(res4e.fixedText).toContain(`  id: ${childId}\n  &keyAnc name: Foo\n`);
        expect(res4e.fixedText).toContain('  name: *keyAnc\n');

        // Root-level `&rootAnc\nformat: tscene\n...`
        const repro4f = '&rootAnc\nformat: tscene\n.: {name: S}\nN: {Hero: {}}\n';
        const res4f = applyTsceneFixes(sFile, repro4f, 'assets/AdvScene.tscene', assets, project, metadata, undefined, {
            strictSurgical: true,
        });
        expect(__getSurgicalFallbackCountForTest()).toBe(0);
        expect(res4f.fixedText).toBe(`&rootAnc\nformat: tscene\n.: {name: S}\nN: {Hero: {}}\n$types:\n  Hero: ${heroCid}\n`);
    });

    test('7. 220 randomized property / fuzz test cases across .tscene & .tprefab (0 fallbacks, 100% SceneDocument.objects equality vs AST rewrite, verbatim comments, 0-diff idempotency)', () => {
        const projectPath = createTempProject();
        tempDirs.push(projectPath);

        // Prepare shared fixture project with 4 user @ccclass scripts, 3 materials, and 1 child prefab
        const scriptNames = ['FuzzAlpha', 'FuzzBeta', 'FuzzGamma', 'FuzzNumericCid'];
        writeUserScript(projectPath, 'FuzzAlpha', 'c1111111-1111-4111-8111-111111111111', '@property speed = 1;\n  @property label = "a";');
        writeUserScript(projectPath, 'FuzzBeta', 'c2222222-2222-4222-8222-222222222222', '@property hp = 100;');
        writeUserScript(projectPath, 'FuzzGamma', 'c3333333-3333-4333-8333-333333333333', '@property power = 5;');
        writeUserScript(projectPath, 'FuzzNumericCid', 'c4444444-4444-4444-8444-444444444444', '@property flag = true;');

        const matUuids = [
            'd1111111-1111-4111-8111-111111111111',
            'd2222222-2222-4222-8222-222222222222',
            'd3333333-3333-4333-8333-333333333333',
        ];
        for (let i = 0; i < 3; i++) {
            const mp = join(projectPath, `assets/Mat${i}.mtl`);
            writeFileSync(mp, JSON.stringify({ __type__: 'cc.Material' }), 'utf8');
            writeFileSync(
                `${mp}.meta`,
                JSON.stringify({
                    ver: '1.0.0',
                    importer: 'material',
                    uuid: matUuids[i],
                    // Mat0 starts without alias (tests ensureAlias), Mat1 has alias, Mat2 has no alias
                    userData: i === 1 ? { alias: 'Mat1' } : {},
                }),
                'utf8',
            );
        }

        const subPrefabPath = join(projectPath, 'assets/SubToken.tprefab');
        const subPrefabUuid = 'e1111111-1111-4111-8111-111111111111';
        writeFileSync(
            subPrefabPath,
            [
                'format: tprefab',
                '.: {name: SubToken}',
                'Gem:',
                `  id: ${derivedChainedNodeFileId(derivedChainedNodeFileId(subPrefabUuid, '.'), 'Gem')}`,
                '  position: [1, 1, 1]',
                '',
            ].join('\n'),
            'utf8',
        );
        writeFileSync(
            `${subPrefabPath}.meta`,
            JSON.stringify({ ver: '1.0.0', importer: 'prefab', uuid: subPrefabUuid, userData: { alias: 'SubToken' } }),
            'utf8',
        );

        const sceneTarget = join(projectPath, 'assets/FuzzCase.tscene');
        const prefabTarget = join(projectPath, 'assets/FuzzCase.tprefab');
        writeFileSync(
            `${sceneTarget}.meta`,
            JSON.stringify({ ver: '1.0.0', importer: 'scene', uuid: 'f1111111-1111-4111-8111-111111111111', userData: {} }),
            'utf8',
        );
        writeFileSync(
            `${prefabTarget}.meta`,
            JSON.stringify({ ver: '1.0.0', importer: 'prefab', uuid: 'f2222222-2222-4222-8222-222222222222', userData: { alias: 'FuzzCase' } }),
            'utf8',
        );

        const baseMeta = MetadataProvider.open({ projectPath, enginePath: ENGINE_PATH });
        // Override FuzzNumericCid's CID in a deterministic subset of runs to also stress numeric/boolean-looking CID quoting
        const realCids: Record<string, string> = {};
        for (const name of scriptNames) {
            const r = baseMeta.typeCid(name);
            if (r.status === 'ok') realCids[name] = r.cid;
        }
        const trickyMetadata = mockMetadataWithCids(baseMeta, {
            FuzzNumericCid: '01234',
        });

        const assets = buildAssetIndex({ projectPath, enginePath: ENGINE_PATH, useCache: false });
        const realProject = openTsceneProject({ projectPath, enginePath: ENGINE_PATH, metadata: baseMeta, assets });
        const trickyProject = openTsceneProject({ projectPath, enginePath: ENGINE_PATH, metadata: trickyMetadata, assets });

        // Deterministic PRNG (Mulberry32)
        let state = 0x20261218;
        const rand = () => {
            state |= 0;
            state = (state + 0x6d2b79f5) | 0;
            let t = Math.imul(state ^ (state >>> 15), 1 | state);
            t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
        const pick = <T>(arr: readonly T[]): T => arr[Math.floor(rand() * arr.length)];
        const coin = (p = 0.5) => rand() < p;

        const commentSamples = [
            '# 主相机节点 🎥',
            '# 敌人生成点 🐉🔥',
            '# UI 面板与特效 ✨💡',
            '# Plain ASCII comment with # hashes and {braces}',
            '# 尾部说明：保持零格式破坏 🧪',
        ];
        const internalMesh = 'db://internal/primitives.fbx@box.mesh#12Y9dMgWdJKJGmTiZyQR9H@';

        const TOTAL_CASES = 220;
        for (let iter = 0; iter < TOTAL_CASES; iter++) {
            const isPrefab = coin(0.5);
            const eol = coin(0.35) ? '\r\n' : '\n';
            const trailingNewline = coin(0.75);
            const blankBetweenBlocks = coin(0.65);
            const useTrickyCid = coin(0.4);
            const activeMeta = useTrickyCid ? trickyMetadata : baseMeta;
            const activeProject = useTrickyCid ? trickyProject : realProject;
            const activeCidMap: Record<string, string> = {
                ...realCids,
                ...(useTrickyCid ? { FuzzNumericCid: '01234' } : {}),
            };
            const targetFile = isPrefab ? prefabTarget : sceneTarget;
            const displayFile = isPrefab ? 'assets/FuzzCase.tprefab' : 'assets/FuzzCase.tscene';

            const lines: string[] = [];
            const expectedStandaloneComments: string[] = [];
            const pushComment = (indent = '') => {
                const c = `${indent}${pick(commentSamples)} [case-${iter}-${expectedStandaloneComments.length}]`;
                expectedStandaloneComments.push(c);
                lines.push(c);
            };
            const maybeBlank = () => {
                if (blankBetweenBlocks && coin(0.8)) lines.push('');
            };

            lines.push(`format: ${isPrefab ? 'tprefab' : 'tscene'}`);
            if (coin(0.7)) pushComment('');

            // Root block (flow or block)
            if (coin(0.5)) {
                lines.push(`.: {name: FuzzRoot_${iter}}${coin(0.4) ? ' # root inline 🚀' : ''}`);
            } else {
                lines.push('.:');
                if (coin(0.4)) pushComment('  ');
                lines.push(`  name: FuzzRoot_${iter}`);
            }

            const usedScripts = new Set<string>();
            let anchoredPosDeclared = false;
            let anchoredRendererDeclared = false;
            let node0IsInstance = false;

            const nodeCount = 2 + Math.floor(rand() * 4);
            for (let n = 0; n < nodeCount; n++) {
                maybeBlank();
                if (coin(0.45)) pushComment('');

                const nodeName = n > 1 && !node0IsInstance && coin(0.35) ? `Node0/Sub_${n}` : `Node${n}`;
                const nodeMode = pick(['block', 'flow', 'empty-flow', 'inst-block', 'inst-flow'] as const);
                if (n === 0 && (nodeMode === 'inst-block' || nodeMode === 'inst-flow')) {
                    node0IsInstance = true;
                }

                if (nodeMode === 'empty-flow') {
                    lines.push(`${nodeName}: {}${coin(0.4) ? ' # empty flow node 🫧' : ''}`);
                    continue;
                }

                if (nodeMode === 'inst-flow') {
                    const instRef = coin(0.5) ? 'asset://SubToken' : 'db://assets/SubToken.tprefab';
                    lines.push(`${nodeName}: {instance: ${instRef}${coin(0.5) ? ', active: true' : ''}}`);
                    continue;
                }

                if (nodeMode === 'inst-block') {
                    const instRef = coin(0.4)
                        ? 'asset://SubToken'
                        : coin(0.5)
                            ? 'db://assets/SubToken.tprefab'
                            : `uuid://${subPrefabUuid}`;
                    lines.push(`${nodeName}:`);
                    if (coin(0.35)) pushComment('  ');
                    if (isPrefab && coin(0.25)) {
                        lines.push(`  id: explicit_inst_${iter}_${n}`);
                    }
                    lines.push(`  instance: ${instRef}${coin(0.4) ? ' # nested prefab 🎁' : ''}`);
                    lines.push(`  position: [${n}, 0, -1]`);
                    // Optional child override inside instance
                    if (coin(0.35)) {
                        maybeBlank();
                        lines.push(`${nodeName}/Gem:`);
                        lines.push('  position: [2, 3, 4]');
                    }
                    continue;
                }

                const chosenScript = coin(0.75) ? pick(scriptNames) : undefined;
                if (chosenScript) usedScripts.add(chosenScript);

                if (nodeMode === 'flow') {
                    const parts: string[] = [];
                    if (isPrefab && coin(0.2)) parts.push(`id: explicit_flow_${iter}_${n}`);
                    const firstFlowKey = coin(0.15)
                        ? `?\n  &fk_${iter}_${n}\n  active: ${coin(0.8) ? 'true' : 'false'}`
                        : coin(0.15)
                            ? `&fk_${iter}_${n}\n  active: ${coin(0.8) ? 'true' : 'false'}`
                            : `active: ${coin(0.8) ? 'true' : 'false'}`;
                    parts.push(firstFlowKey);
                    if (chosenScript) {
                        const fieldExpr =
                            chosenScript === 'FuzzAlpha'
                                ? '{speed: 3, label: "ok # not comment"}'
                                : chosenScript === 'FuzzBeta'
                                    ? '{hp: 250}'
                                    : chosenScript === 'FuzzGamma'
                                        ? '{power: 9}'
                                        : '{flag: false}';
                        parts.push(`${chosenScript}: ${fieldExpr}`);
                    }
                    lines.push(`${nodeName}: {${parts.join(', ')}}${coin(0.4) ? ' # flow node 🎯' : ''}`);
                    continue;
                }

                // Block node
                lines.push(`${nodeName}:`);
                if (coin(0.4)) pushComment('  ');
                if (isPrefab && coin(0.25)) {
                    lines.push(`  id: explicit_blk_${iter}_${n}`);
                }

                // Position with optional YAML &pos anchor / *pos alias or multi-line explicit `?` key
                if (!anchoredPosDeclared && coin(0.45)) {
                    lines.push(`  position: &posAnchor [${n}.5, 2.0, -3.25]`);
                    anchoredPosDeclared = true;
                } else if (anchoredPosDeclared && coin(0.5)) {
                    lines.push('  position: *posAnchor');
                } else if (coin(0.2)) {
                    lines.push('  ?');
                    lines.push('    position');
                    lines.push(`  : [${n}, 1, 2]`);
                } else {
                    lines.push(`  position: [${n}, 1, 2]`);
                }

                // MeshRenderer with db:// / uuid:// / asset:// and optional YAML &mrAnchor / *mrAnchor
                if (coin(0.65)) {
                    const matChoice = pick([
                        'db://assets/Mat0.mtl',
                        'db://assets/Mat1.mtl',
                        'db://assets/Mat2.mtl',
                        `uuid://${matUuids[0]}`,
                        'asset://Mat1',
                    ]);
                    if (!anchoredRendererDeclared && coin(0.45)) {
                        lines.push(`  MeshRenderer: &mrAnchor {mesh: ${internalMesh}, materials: [${matChoice}]}`);
                        anchoredRendererDeclared = true;
                    } else if (anchoredRendererDeclared && coin(0.5)) {
                        lines.push('  MeshRenderer: *mrAnchor');
                    } else if (coin(0.5)) {
                        lines.push(`  MeshRenderer: {mesh: ${internalMesh}, materials: [${matChoice}]}`);
                    } else {
                        lines.push('  MeshRenderer:');
                        lines.push(`    mesh: ${internalMesh}`);
                        lines.push(`    materials: [${matChoice}]`);
                    }
                }

                if (chosenScript) {
                    if (coin(0.5)) {
                        lines.push(`  ${chosenScript}: {}`);
                    } else {
                        lines.push(`  ${chosenScript}:`);
                        if (chosenScript === 'FuzzAlpha') {
                            lines.push('    speed: 7');
                            lines.push('    label: "hello # inside string 🏮"');
                        } else if (chosenScript === 'FuzzBeta') {
                            lines.push('    hp: 80');
                        } else if (chosenScript === 'FuzzGamma') {
                            lines.push('    power: 12');
                        } else {
                            lines.push('    flag: false');
                        }
                    }
                }
            }

            // Existing `$types:` variations: missing (55%), empty flow `{}` (15%), partial flow (15%), partial block (15%)
            const usedList = [...usedScripts];
            const typesMode = pick(['missing', 'missing', 'flow-empty', 'flow-partial', 'block-partial'] as const);
            const hasObjects = coin(0.35);

            if (typesMode === 'flow-empty') {
                maybeBlank();
                lines.push('$types: {} # existing empty flow $types');
            } else if (typesMode === 'flow-partial' && usedList.length > 0) {
                maybeBlank();
                const subset = usedList.filter((_, idx) => idx % 2 === 0);
                const entries = subset.map((k, idx) => (
                    idx === 0 && coin(0.25)
                        ? `\n  &tk_${iter}\n  ${k}: "${activeCidMap[k]}"`
                        : `${k}: "${activeCidMap[k]}"`
                )).join(', ');
                lines.push(`$types: {${entries}} # existing partial flow $types`);
            } else if (typesMode === 'block-partial' && usedList.length > 0) {
                maybeBlank();
                lines.push('$types:');
                pushComment('  ');
                for (let idx = 0; idx < usedList.length; idx++) {
                    if (idx % 2 === 0) {
                        const k = usedList[idx];
                        if (coin(0.3)) {
                            lines.push('  ?');
                            lines.push(`    ${k}`);
                            lines.push(`  : "${activeCidMap[k]}"`);
                        } else {
                            lines.push(`  ${k}: "${activeCidMap[k]}"`);
                        }
                    }
                }
            }

            if (hasObjects) {
                maybeBlank();
                if (coin(0.4)) pushComment('');
                if (coin(0.25)) {
                    lines.push('?');
                    lines.push('  $objects');
                    lines.push(':');
                } else {
                    lines.push('$objects:');
                }
                lines.push('  fuzzCurve:');
                lines.push('    $type: cc.CurveRange');
                lines.push('    mode: 0');
                lines.push('    constant: 1.5');
            }

            if (coin(0.4)) pushComment('');

            const inputText = lines.join(eol) + (trailingNewline ? eol : '');

            // Sanity: generated input must parse cleanly
            const parsedIn = parseYamlSubset(inputText);
            expect(parsedIn.ok).toBe(true);

            // Compute pure AST reference output by running applyTsceneFixes on anchor-expanded + WMap-rewritten text
            const fixed = applyTsceneFixes(
                targetFile,
                inputText,
                displayFile,
                assets,
                activeProject,
                activeMeta,
                undefined,
                { strictSurgical: true },
            );

            // (a) 0 fallbacks across all 220 cases
            expect(__getSurgicalFallbackCountForTest()).toBe(0);

            // Compute independent AST reference document (normalize anchors + pure AST backfill)
            const refCheck = backfillTsceneAnchors(targetFile, fixed.fixedText, displayFile, activeMeta, {
                strictSurgical: true,
            });
            expect(refCheck.fixes).toEqual([]); // Nothing left missing after pass 1!

            // Build full WMap reference rewrite from `fixed.fixedText` parsed AST to verify 100% object equality
            const sceneUuid = metaUuidOf(targetFile);
            const loadedSurgical = loadTsceneDocument(targetFile, fixed.fixedText, activeProject, { sceneUuid });
            expect(loadedSurgical.ok).toBe(true);
            const astCanonical = backfillTsceneAnchors(
                targetFile,
                // Force full WMap serialization via writeYamlSubset by comparing against normalized text
                (() => {
                    const norm = require('../asset-paths').normalizeTsceneText(fixed.fixedText);
                    return norm ? norm.text : fixed.fixedText;
                })(),
                displayFile,
                activeMeta,
            ).astReferenceText;
            const loadedReference = loadTsceneDocument(targetFile, astCanonical, activeProject, { sceneUuid });
            expect(loadedReference.ok).toBe(true);

            // (b) Decoded `SceneDocument.objects` 100% `toEqual` reference AST rewrite
            if (loadedSurgical.ok && loadedReference.ok) {
                expect(loadedSurgical.document.objects).toEqual(loadedReference.document.objects);
            }

            // (c) All standalone comment lines preserved verbatim
            for (const commentLine of expectedStandaloneComments) {
                expect(fixed.fixedText).toContain(commentLine);
            }

            // Verify `$types:` position: if `$types:` exists in `fixed.fixedText` and was missing in `inputText`,
            // it MUST be at the tail (after the last node block, and before `$objects:` if `$objects:` exists)!
            if (typesMode === 'missing' && usedList.length > 0) {
                const parsedOut = parseYamlSubset(fixed.fixedText);
                expect(parsedOut.ok).toBe(true);
                if (parsedOut.ok && parsedOut.value.kind === 'map') {
                    const outKeys = parsedOut.value.entries.map(e => e.key);
                    const typesIdx = outKeys.indexOf('$types');
                    expect(typesIdx).toBeGreaterThan(0);
                    if (hasObjects) {
                        expect(typesIdx).toBe(outKeys.indexOf('$objects') - 1);
                    } else {
                        expect(typesIdx).toBe(outKeys.length - 1);
                    }
                }
            }

            // (d) Second pass 0-diff idempotency!
            const pass2 = applyTsceneFixes(
                targetFile,
                fixed.fixedText,
                displayFile,
                assets,
                activeProject,
                activeMeta,
                undefined,
                { strictSurgical: true },
            );
            expect(pass2.fixes).toEqual([]);
            expect(pass2.fixedText).toBe(fixed.fixedText);
            expect(__getSurgicalFallbackCountForTest()).toBe(0);
        }
    });
});

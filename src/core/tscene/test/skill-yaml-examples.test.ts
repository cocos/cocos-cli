import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { TEXT_SCENE_FILE_TOOLS } from '../../../mcp/project-mode';
import { MetadataProvider } from '../../metadata';
import { validate } from '../validation';

const root = resolve(__dirname, '../../../..');
const guide = readFileSync(join(root, 'static/game-agent/cocos-game-development/variants/text/references/tscene.md'), 'utf8');

test('the text guide names the scene file tools and stays within the bundled pipeline', () => {
    for (const name of Object.keys(TEXT_SCENE_FILE_TOOLS)) expect(guide).toContain(`\`${name}\``);
    expect(guide).not.toMatch(/\.tmtl\b|render-probe|PostProcessStack|effect describe/);
});

test('every YAML example validates with the documented script, prefab and built-in materials', async () => {
    const enginePath = join(root, 'packages/engine');
    const files = ['assets/Main.tscene', 'assets/Box.tprefab', 'assets/Level.tscene', 'assets/Glow.tscene'];
    const examples = [...guide.matchAll(/^```yaml\r?\n([\s\S]*?)^```/gm)].map(match => match[1]);
    const script = guide.match(/^```ts\r?\n([\s\S]*?)^```/m)![1];
    expect(examples).toHaveLength(files.length);
    expect(examples[3]).toContain('BuiltinPipelineSettings:');
    await MetadataProvider.prepare({ enginePath });
    const projectPath = mkdtempSync(join(tmpdir(), 'skill-yaml-'));
    try {
        mkdirSync(join(projectPath, 'assets'));
        mkdirSync(join(projectPath, 'settings'));
        writeFileSync(join(projectPath, 'settings/cocos.config.json'), '{"sceneFormat":"text"}');
        writeFileSync(join(projectPath, 'assets/TrackBox.ts'), script);
        writeFileSync(join(projectPath, 'assets/TrackBox.ts.meta'), JSON.stringify({
            importer: 'typescript', uuid: '11111111-1111-4111-8111-111111111111',
        }));
        writeFileSync(join(projectPath, 'assets/Box.tprefab.meta'), JSON.stringify({
            importer: 'prefab', uuid: '22222222-2222-4222-8222-222222222222',
        }));
        files.forEach((file, index) => writeFileSync(join(projectPath, file), examples[index]));
        for (const fix of [true, false]) {
            const result = validate({ projectPath, enginePath, files, fix });
            if (result.status === 'error') throw new Error(result.message);
            expect(result.files.flatMap(file => file.diagnostics)).toEqual([]);
            expect(result.status).toBe('valid');
        }
        expect(readFileSync(join(projectPath, 'assets/Level.tscene'), 'utf8')).toContain('instance: asset://Box');
    } finally {
        rmSync(projectPath, { recursive: true, force: true });
    }
});

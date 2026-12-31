import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { sceneSessionMethods } from '../src/core/scene/session/methods';

const root = resolve(__dirname, '..');
const generator = resolve(root, 'workflow/generate-scene-session-methods.js');

/** Calls the process that owns the scene worker makes on it. None may be reachable over the network. */
const HOST_ONLY = ['queryReclaimBlockers', 'seedSessionGeneration', 'querySyncState', 'setImplicitSaveCheckConflict', 'queryRenderSnapshot'];

describe('shared scene session method contract', () => {
    it('is what the generator derives from the public scene API', () => {
        const result = spawnSync(process.execPath, [generator, '--check'], { cwd: root, encoding: 'utf8' });
        expect(result.stderr).toBe('');
        expect(result.status).toBe(0);
    }, 180000);

    it('exposes none of the host-only editor calls, in any module', () => {
        expect(Object.keys(sceneSessionMethods).sort()).toEqual(
            ['Component', 'Editor', 'Node', 'Prefab', 'Redo', 'ReferenceImage', 'Selection', 'Terrain', 'Undo']);
        for (const [module, methods] of Object.entries(sceneSessionMethods)) {
            for (const method of HOST_ONLY) {
                expect({ module, exposed: methods.includes(method) }).toEqual({ module, exposed: false });
            }
        }
        expect(sceneSessionMethods.Editor).toEqual(expect.arrayContaining(['open', 'close', 'save', 'queryCurrent', 'hasOpen']));
    });

    it('leaves the worker lifetime calls out even when a later change declares them on the public editor', () => {
        // The real generator, run on a miniature project whose public Editor declares the two calls.
        const project = mkdtempSync(join(tmpdir(), 'cocos-session-methods-'));
        try {
            const service = join(project, 'src/core/scene/scene-process/service');
            mkdirSync(service, { recursive: true });
            mkdirSync(join(project, 'src/core/scene/session'), { recursive: true });
            mkdirSync(join(project, 'workflow'));
            copyFileSync(generator, join(project, 'workflow/generate-scene-session-methods.js'));
            writeFileSync(join(project, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, target: 'es2022' } }));
            const empty = ['Node', 'Component', 'Prefab', 'Selection', 'Undo', 'Redo', 'ReferenceImage', 'Terrain']
                .map(name => `    ${name}: { query(): void };`).join('\n');
            writeFileSync(join(service, 'interfaces.ts'), [
                'export interface IPublicServiceManager {',
                '    Editor: { open(): void; queryReclaimBlockers(): Promise<unknown>; seedSessionGeneration(generation: number): void };',
                empty,
                '}',
            ].join('\n'));
            const result = spawnSync(process.execPath, [join(project, 'workflow/generate-scene-session-methods.js')], {
                cwd: project, encoding: 'utf8', env: { ...process.env, NODE_PATH: join(root, 'node_modules') },
            });
            expect(result.stderr).toBe('');
            expect(result.status).toBe(0);
            const generated = readFileSync(join(project, 'src/core/scene/session/methods.ts'), 'utf8');
            expect(generated).toContain('"open"');
            expect(generated).not.toContain('queryReclaimBlockers');
            expect(generated).not.toContain('seedSessionGeneration');
        } finally {
            rmSync(project, { recursive: true, force: true });
        }
    }, 180000);
});

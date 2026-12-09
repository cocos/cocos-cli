import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { runStaticCompileCheck } from './static-compile-check';

function project(script: string): string {
    const root = mkdtempSync(join(tmpdir(), 'static-compile-check-'));
    mkdirSync(join(root, 'assets'));
    writeFileSync(join(root, 'assets', 'main.ts'), script);
    writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true }, include: ['assets/**/*.ts'] }));
    return root;
}

describe('runStaticCompileCheck', () => {
    const roots: string[] = [];
    afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));

    it('runs the TypeScript compiler bundled with the CLI, without a tsc on PATH', async () => {
        const root = project('const count: number = "one";\nexport { count };\n');
        roots.push(root);
        const path = process.env.PATH;
        process.env.PATH = '';
        try {
            const result = await runStaticCompileCheck(root, false, join(root, 'tsconfig.json'));
            expect(result.passed).toBe(false);
            expect(result.errorMessage).toMatch(/assets[\\/]main\.ts.*TS2322/);
        } finally {
            process.env.PATH = path;
        }
    }, 60000);

    it('passes a project whose scripts type-check', async () => {
        const root = project('const count: number = 1;\nexport { count };\n');
        roots.push(root);
        await expect(runStaticCompileCheck(root, false, join(root, 'tsconfig.json'))).resolves.toEqual({ passed: true });
    }, 60000);

    it('passes a project without scripts quietly, instead of reporting TS18003', async () => {
        const root = project('');
        roots.push(root);
        rmSync(join(root, 'assets', 'main.ts'));
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const error = jest.spyOn(console, 'error').mockImplementation(() => {});
        jest.spyOn(console, 'log').mockImplementation(() => {});
        try {
            await expect(runStaticCompileCheck(root, true, join(root, 'tsconfig.json'))).resolves.toEqual({ passed: true });
            expect(warn).not.toHaveBeenCalled();
            expect(error).not.toHaveBeenCalled();
        } finally {
            jest.restoreAllMocks();
        }
    }, 60000);
});

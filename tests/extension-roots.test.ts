import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { resolveBuiltinExtensionsRoot, resolveExtensionRoots } from '../src/core/extension-roots';

import { configureExtensionSources, resolveExtensionManifests } from '../src/core/extension-contributions';

const OVERRIDE_ENV = 'COCOS_CLI_DEV_BUILTIN_EXTENSIONS_ROOT';

function devEnv(override?: string): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { VSCODE_DEV: '1' };
    if (override !== undefined) {
        env[OVERRIDE_ENV] = override;
    }
    return env;
}

describe('extension roots', () => {
    let tempRoot: string;

    beforeEach(() => {
        tempRoot = mkdtempSync(join(tmpdir(), 'cocos-extension-roots-'));
    });

    afterEach(() => {
        configureExtensionSources(tempRoot);
        rmSync(tempRoot, { recursive: true, force: true });
    });

    test('valid Dev override wins and is the only builtin root', () => {
        const resourcesPath = join(tempRoot, 'resources');
        const packagedRoot = join(resourcesPath, 'app', 'extensions');
        const overrideRoot = join(tempRoot, 'dev-extensions');
        const projectPath = join(tempRoot, 'project');
        mkdirSync(packagedRoot, { recursive: true });
        mkdirSync(overrideRoot, { recursive: true });

        expect(resolveBuiltinExtensionsRoot(resourcesPath, devEnv(overrideRoot))).toBe(overrideRoot);
        expect(resolveExtensionRoots(projectPath, devEnv(overrideRoot))).toEqual([
            { kind: 'project', path: join(projectPath, 'extensions') },
            { kind: 'builtin', path: overrideRoot },
        ]);
    });

    test('ignores an override outside Dev mode', () => {
        const resourcesPath = join(tempRoot, 'resources');
        const packagedRoot = join(resourcesPath, 'app', 'extensions');
        mkdirSync(packagedRoot, { recursive: true });

        expect(resolveBuiltinExtensionsRoot(resourcesPath, { [OVERRIDE_ENV]: 'relative/dev-extensions' })).toBe(packagedRoot);
    });

    test('preserves project-first ordering with the packaged default', () => {
        const resourcesPath = join(tempRoot, 'resources');
        const packagedRoot = join(resourcesPath, 'app', 'extensions');
        const projectPath = join(tempRoot, 'project');
        mkdirSync(packagedRoot, { recursive: true });

        const processObject = process as NodeJS.Process & { resourcesPath?: string };
        const previous = Object.getOwnPropertyDescriptor(processObject, 'resourcesPath');
        Object.defineProperty(processObject, 'resourcesPath', {
            configurable: true,
            value: resourcesPath,
            writable: true,
        });
        try {
            expect(resolveExtensionRoots(projectPath, devEnv())).toEqual([
                { kind: 'project', path: join(projectPath, 'extensions') },
                { kind: 'builtin', path: packagedRoot },
            ]);
        } finally {
            if (previous) {
                Object.defineProperty(processObject, 'resourcesPath', previous);
            } else {
                delete processObject.resourcesPath;
            }
        }
    });
    test('uses the host directory and applies plugin-owned project replacement declarations', () => {
        const oldDirectory = join(tempRoot, 'extensions', 'old-package');
        const newDirectory = join(tempRoot, 'host-selected-package');
        mkdirSync(oldDirectory, { recursive: true });
        mkdirSync(newDirectory, { recursive: true });
        writeFileSync(join(oldDirectory, 'package.json'), JSON.stringify({ name: 'old-package' }));
        writeFileSync(join(newDirectory, 'package.json'), JSON.stringify({
            name: 'new-package', contributions: { replacesProjectExtensions: ['old-package'] },
        }));
        configureExtensionSources(tempRoot, [{ name: 'new-package', directory: newDirectory }]);
        expect(resolveExtensionManifests(tempRoot).map(extension => ({ name: extension.name, directory: extension.directory })))
            .toEqual([{ name: 'new-package', directory: newDirectory }]);
    });

    test('does not replace an invalid explicit source with automatic discovery', () => {
        const directory = join(tempRoot, 'host-selected-package');
        mkdirSync(directory, { recursive: true });
        writeFileSync(join(directory, 'package.json'), JSON.stringify({ name: 'another-package' }));
        configureExtensionSources(tempRoot, [{ name: 'required-package', directory }]);
        expect(() => resolveExtensionManifests(tempRoot)).toThrow('identity mismatch');
    });

    test('treats an explicit empty host list as authoritative', () => {
        const previous = (process as { resourcesPath?: string }).resourcesPath;
        const builtin = join(tempRoot, 'resources', 'app', 'extensions', 'builtin');
        mkdirSync(builtin, { recursive: true });
        writeFileSync(join(builtin, 'package.json'), JSON.stringify({ name: 'builtin' }));
        (process as { resourcesPath?: string }).resourcesPath = join(tempRoot, 'resources');
        try {
            configureExtensionSources(tempRoot, []);
            expect(resolveExtensionManifests(tempRoot)).toEqual([]);
        } finally {
            (process as { resourcesPath?: string }).resourcesPath = previous;
        }
    });

});

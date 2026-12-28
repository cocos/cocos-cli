import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, normalize, relative, sep } from 'node:path';

/** Legacy editor extensions may query project metadata. Never expose Node's module loader. */
export function createEditorRequire(projectPath: string) {
    const paths = Object.freeze({ basename, dirname, extname, join, normalize, relative, sep });
    const warned = new Set<string>();

    function metadataPath(file: string): string {
        const root = realpathSync(projectPath);
        const target = realpathSync(file);
        const local = relative(root, target);
        const top = local.split(sep, 1)[0];
        if (isAbsolute(local) || (top !== 'assets' && top !== 'extensions')) {
            throw new Error('Scene editor metadata must be inside project assets or extensions.');
        }
        return target;
    }

    const metadata = Object.freeze({
        readFileSync(file: string, encoding?: 'utf8') {
            const target = metadataPath(file);
            if (!target.endsWith('.meta') || (encoding !== undefined && encoding !== 'utf8')) {
                throw new Error('Scene editor only supports reading .meta files as bytes or UTF-8.');
            }
            return readFileSync(target, encoding);
        },
    });

    function listMetadata(pattern: string) {
        const suffix = '/**/*.meta';
        if (!pattern.endsWith(suffix)) {
            throw new Error('Scene editor only supports recursive .meta searches.');
        }
        const files: string[] = [];
        function visit(directory: string) {
            for (const entry of readdirSync(directory, { withFileTypes: true })) {
                if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
                const file = join(directory, entry.name);
                if (entry.isDirectory()) visit(file);
                else if (entry.isFile() && entry.name.endsWith('.meta')) files.push(file);
            }
        }
        visit(metadataPath(pattern.slice(0, -suffix.length)));
        return files;
    }

    const globby = Object.freeze(Object.assign(async (pattern: string) => listMetadata(pattern), {
        sync: listMetadata,
        globbySync: listMetadata,
    }));

    return (name: string): unknown => {
        switch (name) {
            case 'path': return paths;
            case 'fs-extra': return metadata;
            case 'globby': return globby;
            // Mirror the browser editor's optional package checks without opening network or native APIs.
            case 'socket.io':
            case 'ws':
            case 'sharp':
            case 'request':
            case 'base64-arraybuffer':
                if (!warned.has(name)) {
                    warned.add(name);
                    console.warn(`[Scene] Optional editor module '${name}' is unavailable in the CLI scene worker.`);
                }
                return null;
            default:
                throw new Error(`Unsupported scene editor module: ${name}`);
        }
    };
}

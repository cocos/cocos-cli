import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'path';
import { resolveExtensionRoots } from './extension-roots';

/** An extension selected by the host; contribution paths remain manifest-owned. */
export interface ExtensionSource {
    name: string;
    directory: string;
}

export interface ExtensionManifest extends ExtensionSource {
    kind: 'project' | 'builtin';
    manifest: Record<string, any>;
}

let hostSources: { projectPath: string; sources: readonly ExtensionSource[] } | undefined;

/** Bind host sources before initializing any contribution consumer. */
export function configureExtensionSources(projectPath: string, sources?: readonly ExtensionSource[]): void {
    if (sources === undefined) {
        hostSources = undefined;
        return;
    }
    if (!Array.isArray(sources) || sources.some(source => !source || typeof source.name !== 'string'
        || !source.name.trim() || typeof source.directory !== 'string' || !isAbsolute(source.directory))) {
        throw new Error('Extension sources must contain a name and an absolute directory.');
    }
    hostSources = { projectPath: resolve(projectPath), sources: sources.map(source => ({ name: source.name, directory: resolve(source.directory) })) };
}

function readManifest(directory: string, kind: ExtensionManifest['kind'], expectedName?: string): ExtensionManifest {
    const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')) as Record<string, any>;
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
        throw new Error(`Invalid extension manifest: ${directory}`);
    }
    const name = typeof manifest.name === 'string' && manifest.name ? manifest.name : basename(directory);
    if (expectedName !== undefined && manifest.name !== expectedName) {
        throw new Error(`Extension identity mismatch: expected '${expectedName}' in ${directory}.`);
    }
    return { name, directory: resolve(directory), kind, manifest };
}

/** Discover metadata only; replacement declarations are applied before loading contributions. */
export function resolveExtensionManifests(projectPath: string): ExtensionManifest[] {
    if (hostSources && hostSources.projectPath !== resolve(projectPath)) {
        throw new Error('Extension sources belong to a different project.');
    }
    const discovered: ExtensionManifest[] = [];
    const roots = hostSources ? [{ kind: 'project' as const, path: join(projectPath, 'extensions') }] : resolveExtensionRoots(projectPath);
    for (const root of roots) {
        if (root.kind === 'builtin' && hostSources) {
            continue;
        }
        if (!existsSync(root.path)) {
            continue;
        }
        let entries: import('fs').Dirent[];
        try {
            entries = readdirSync(root.path, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
            if (!entry.isDirectory()) {
                continue;
            }
            try {
                discovered.push(readManifest(join(root.path, entry.name), root.kind));
            } catch {
                // Automatic discovery retains its existing tolerance of invalid manifests.
            }
        }
    }
    const explicit = new Map<string, ExtensionManifest>();
    for (const source of hostSources?.sources ?? []) {
        const extension = readManifest(source.directory, 'builtin', source.name);
        const previous = explicit.get(extension.name);
        if (previous && realpathSync(previous.directory) !== realpathSync(extension.directory)) {
            throw new Error(`Conflicting extension sources for '${extension.name}'.`);
        }
        explicit.set(extension.name, extension);
    }
    const extensions = [...discovered.filter(extension => !explicit.has(extension.name)), ...explicit.values()];
    const replacedNames = new Set<string>();
    for (const extension of extensions) {
        const replacements: unknown = extension.manifest.contributions?.replacesProjectExtensions;
        if (replacements === undefined) {
            continue;
        }
        if (!Array.isArray(replacements) || replacements.some(name => typeof name !== 'string' || !name.trim()
            || name === extension.name)) {
            throw new Error(`Invalid contributions.replacesProjectExtensions in ${extension.directory}.`);
        }
        replacements.forEach(name => replacedNames.add(name));
    }
    return extensions.filter(extension => extension.kind !== 'project' || !replacedNames.has(extension.name));
}

/** Resolve a declared file or directory without allowing it to escape its owner. */
export function resolveExtensionContributionPath(directory: string, declaration: unknown, kind: 'file' | 'directory'): string {
    if (typeof declaration !== 'string' || !declaration.trim() || isAbsolute(declaration)
        || /^[a-z][a-z\d+.-]*:/i.test(declaration) || /^[/\\]{2}/.test(declaration)) {
        throw new Error(`Invalid extension contribution path in ${directory}: ${String(declaration)}`);
    }
    const target = resolve(directory, declaration);
    const inside = (root: string, path: string): boolean => {
        const local = relative(root, path);
        if (!local && kind === 'directory') {
            return true;
        }
        return !!local && local !== '..' && !local.startsWith(`..${sep}`) && !isAbsolute(local);
    };
    if (!inside(resolve(directory), target) || !inside(realpathSync(directory), realpathSync(target))) {
        throw new Error(`Extension contribution escapes its owner: ${target}`);
    }
    const stats = statSync(target);
    if (kind === 'file' ? !stats.isFile() : !stats.isDirectory()) {
        throw new Error(`Extension contribution must be a ${kind}: ${target}`);
    }
    return target;
}

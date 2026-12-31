import { isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export function resolveAndroidFilePath(value: string, projectRoot?: string): string {
    if (value?.startsWith('file:')) {
        return fileURLToPath(value);
    }
    if (!value?.startsWith('project://')) {
        return value;
    }
    const path = value.slice('project://'.length);
    if (!projectRoot || !path || isAbsolute(path)) {
        throw new Error(`Invalid project file path: ${value}`);
    }
    const target = resolve(projectRoot, path);
    const local = relative(projectRoot, target);
    if (local === '..' || local.startsWith('..' + sep) || isAbsolute(local)) {
        throw new Error(`File path escapes the project: ${value}`);
    }
    return target;
}

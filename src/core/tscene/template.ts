import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { tsceneToSceneJson } from './decode';
import {
    ALL_SCENE_EXTS,
    extensionForKind,
    findConflictingSibling,
    FORMAT_HEADER,
    isTextSceneFile,
    ProjectFormatMode,
    resolveProjectFormatMode,
    resolveProjectMaxUnpackedFoldChainLength,
} from './format-registry';

export const SCENE_TEMPLATES = ['2d', '3d', 'empty'] as const;
export type SceneTemplate = typeof SCENE_TEMPLATES[number];

export interface Resolution {
    width: number;
    height: number;
    source: string;
    fitWidth?: boolean;
    fitHeight?: boolean;
    synced?: boolean;
    syncedFiles?: string[];
}

export interface CreateAssetResult {
    ok: boolean;
    code?: string;
    message?: string;
    file?: string;
    format?: ProjectFormatMode;
    template?: string;
    designResolution?: Resolution;
    parent?: string;
    camera?: string;
    light?: string;
    conflictingSibling?: string;
}

const DEFAULT_DESIGN_WIDTH = 960;
const DEFAULT_DESIGN_HEIGHT = 640;

const isPositiveNumber = (value: unknown): value is number =>
    typeof value === 'number' && Number.isFinite(value) && value > 0;

export function designResolution(projectPath: string): Resolution {
    const candidates: [string, (json: any) => any][] = [
        ['settings/cocos.config.json', json => json?.engine?.designResolution],
        ['settings/v2/packages/project.json', json => json?.general?.designResolution],
    ];
    for (const [file, pick] of candidates) {
        try {
            const value = pick(JSON.parse(readFileSync(join(projectPath, file), 'utf8')));
            if (isPositiveNumber(value?.width) && isPositiveNumber(value?.height)) {
                return {
                    width: value.width,
                    height: value.height,
                    source: file,
                    fitWidth: value.fitWidth ?? true,
                    fitHeight: value.fitHeight ?? false,
                };
            }
        } catch {
            continue;
        }
    }
    return {
        width: DEFAULT_DESIGN_WIDTH,
        height: DEFAULT_DESIGN_HEIGHT,
        source: 'default',
        fitWidth: true,
        fitHeight: false,
    };
}

export function syncProjectDesignResolution(projectPath: string, width: number, height: number): string[] {
    const syncedFiles: string[] = [];
    const targets: [string, 'engine' | 'general'][] = [
        ['settings/cocos.config.json', 'engine'],
        ['settings/v2/packages/project.json', 'general'],
    ];
    for (const [relPath, section] of targets) {
        const fullPath = join(projectPath, relPath);
        if (!existsSync(fullPath)) continue;
        try {
            const parsed = JSON.parse(readFileSync(fullPath, 'utf8'));
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
            const container = parsed[section] && typeof parsed[section] === 'object' && !Array.isArray(parsed[section])
                ? parsed[section]
                : {};
            const existingDr = container.designResolution && typeof container.designResolution === 'object' && !Array.isArray(container.designResolution)
                ? container.designResolution
                : {};
            container.designResolution = { ...existingDr, width, height };
            parsed[section] = container;
            writeFileSync(fullPath, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
            syncedFiles.push(relPath);
        } catch {
            continue;
        }
    }
    return syncedFiles;
}

const yamlName = (name: string) =>
    /^[\w\u4e00-\u9fff][\w\u4e00-\u9fff .-]*$/.test(name) && !/^(true|false|null|~|[-+.\d])/i.test(name)
        ? name
        : JSON.stringify(name);

export function sceneTemplateText(template: SceneTemplate, name: string, resolution: Resolution): string {
    const header = `format: ${FORMAT_HEADER.scene}\n\n.:\n  name: ${yamlName(name)}\n`;
    if (template === 'empty') return header;
    if (template === '3d') {
        return `${header}
Main Light:
  rotation: {euler: [-117.894, -194.909, 38.562]}
  DirectionalLight:
    color: "#FFFAF0"

Main Camera:
  position: [-10, 10, 10]
  rotation: {euler: [-35, -45, 0]}
  Camera:
    projection: PERSPECTIVE
    fov: 45
    near: 1
    far: 1000
    color: "#333333"
`;
    }
    const { width, height } = resolution;
    return `${header}
Canvas:
  position: [${width / 2}, ${height / 2}, 0]
  layer: UI_2D
  UITransform:
    contentSize: [${width}, ${height}]
  Canvas:
    cameraComponent: {$ref: {node: Canvas/Camera, component: Camera}}
  Widget:
    alignFlags:
      - TOP
      - BOT
      - LEFT
      - RIGHT

Canvas/Camera:
  position: [0, 0, 1000]
  Camera:
    projection: ORTHO
    orthoHeight: ${height / 2}
    near: 0
    far: 2000
    color: "#000000"
    visibility:
      - IGNORE_RAYCAST
      - UI_2D
      - DEFAULT
`;
}

function resolveTargetSceneFile(projectPath: string, rawFile: string): { file: string; format: ProjectFormatMode } | { error: CreateAssetResult } {
    const ext = extname(rawFile).toLowerCase();
    const mode = resolveProjectFormatMode(projectPath);
    let targetPath = rawFile;
    if (!ext) {
        targetPath = `${rawFile}${extensionForKind('scene', mode)}`;
    } else if (!ALL_SCENE_EXTS.includes(ext)) {
        return {
            error: {
                ok: false,
                code: 'INVALID_EXTENSION',
                message: `Unsupported scene extension ${JSON.stringify(ext)}; expected one of ${ALL_SCENE_EXTS.join(', ')}`,
            },
        };
    }
    const file = isAbsolute(targetPath) ? targetPath : resolve(projectPath, targetPath);
    const display = relative(projectPath, file).replace(/\\/g, '/');
    if (display.startsWith('..') || !display.startsWith('assets/')) {
        return {
            error: {
                ok: false,
                code: 'OUTSIDE_ASSETS',
                message: `Assets must be created under the project's assets/ directory: ${rawFile}`,
            },
        };
    }
    return { file, format: isTextSceneFile(file) ? 'text' : 'json' };
}

export function createSceneFile(
    projectPath: string,
    args: { file: string; template?: string; width?: number; height?: number; force?: boolean },
): CreateAssetResult {
    const template = (args.template ?? '2d') as SceneTemplate;
    if (!SCENE_TEMPLATES.includes(template)) {
        return {
            ok: false,
            code: 'INVALID_TEMPLATE',
            message: `--template must be one of ${SCENE_TEMPLATES.join(', ')}, got ${JSON.stringify(args.template)}`,
        };
    }
    const resolved = resolveTargetSceneFile(projectPath, args.file);
    if ('error' in resolved) return resolved.error;
    const { file, format } = resolved;
    const display = relative(projectPath, file).replace(/\\/g, '/');

    if (existsSync(file) && !args.force) {
        return { ok: false, code: 'ALREADY_EXISTS', message: `${display} already exists; pass --force to overwrite`, file: display };
    }
    const sibling = findConflictingSibling(file);
    if (sibling) {
        const siblingDisplay = relative(projectPath, sibling).replace(/\\/g, '/');
        return {
            ok: false,
            code: 'ASSET_FORMAT_COLLISION',
            message: `Cannot create ${display}: conflicting format sibling ${siblingDisplay} already exists in the same directory`,
            file: display,
            conflictingSibling: siblingDisplay,
        };
    }

    let resolution = designResolution(projectPath);
    const hasExplicitSize = args.width !== undefined || args.height !== undefined;
    if (hasExplicitSize) {
        if (!isPositiveNumber(args.width) || !isPositiveNumber(args.height)) {
            return { ok: false, code: 'INVALID_SIZE', message: '--size must be <width>x<height> with positive numbers' };
        }
        resolution = { width: args.width, height: args.height, source: '--size' };
    }

    const name = basename(file, extname(file));
    const text = sceneTemplateText(template, name, resolution);
    let content = text;
    if (format === 'json') {
        const compiled = tsceneToSceneJson(text, {
            kind: 'scene',
            assetName: name,
            editorExtras: false,
            maxUnpackedFoldChainLength: resolveProjectMaxUnpackedFoldChainLength(projectPath),
        });
        if (!compiled.ok) {
            return { ok: false, code: 'COMPILE_FAILED', message: compiled.diagnostics.map(d => d.message).join('; ') };
        }
        content = `${JSON.stringify(compiled.objects, null, 2)}\n`;
    }

    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content, 'utf8');
    if (template === '2d' && hasExplicitSize) {
        const syncedFiles = syncProjectDesignResolution(projectPath, resolution.width, resolution.height);
        resolution = { ...resolution, synced: syncedFiles.length > 0, ...(syncedFiles.length > 0 ? { syncedFiles } : {}) };
    }

    return {
        ok: true,
        file: display,
        format,
        template,
        designResolution: resolution,
        ...(template === '2d' ? { parent: 'Canvas', camera: 'Canvas/Camera' } : {}),
        ...(template === '3d' ? { camera: 'Main Camera', light: 'Main Light' } : {}),
    };
}

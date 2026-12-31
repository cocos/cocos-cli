import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MAX_LAYER_BIT, MAX_USER_LAYER_BIT } from './constants';
import { sha256, stableJson } from './stable-json';
import { ClassInfo } from './types';

export interface ProjectLayerEntry {
    name: string;
    bit: number;
    value: number;
}

export interface ProjectLayersTable {
    entries: ProjectLayerEntry[];
    symbols: Record<string, number>;
    hash: string;
}

export const BUILTIN_LAYER_SYMBOLS: Readonly<Record<string, number>> = {
    NONE: 0,
    IGNORE_RAYCAST: 1 << 20,
    GIZMOS: 1 << 21,
    EDITOR: 1 << 22,
    UI_3D: 1 << 23,
    SCENE_GIZMO: 1 << 24,
    UI_2D: 1 << 25,
    PROFILER: 1 << 28,
    DEFAULT: 1 << 30,
    ALL: -1,
};

const LAYER_CONFIG_RELATIVE_PATHS = [
    'settings/cocos.config.json',
    'settings/v2/packages/project.json',
    'settings/project.json',
] as const;

function readJsonSilent(filePath: string): Record<string, unknown> | undefined {
    if (!existsSync(filePath)) return undefined;
    try {
        const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
        return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined;
    } catch {
        return undefined;
    }
}

function extractCustomLayerArray(doc: Record<string, unknown>): unknown[] | undefined {
    const projectSection = doc.project as Record<string, unknown> | undefined;
    const candidates = [
        (projectSection?.layer as unknown[] | undefined),
        ((projectSection?.general as Record<string, unknown> | undefined)?.layer as unknown[] | undefined),
        (doc.layer as unknown[] | undefined),
        ((doc.general as Record<string, unknown> | undefined)?.layer as unknown[] | undefined),
        ((doc.layers as Record<string, unknown> | undefined)?.custom_layers as unknown[] | undefined),
    ];
    for (const candidate of candidates) {
        if (Array.isArray(candidate) && candidate.length > 0) {
            return candidate;
        }
    }
    return undefined;
}

export function loadProjectLayers(projectPath: string): ProjectLayersTable {
    const symbols: Record<string, number> = { ...BUILTIN_LAYER_SYMBOLS };
    const entries: ProjectLayerEntry[] = [];
    let rawLayers: unknown[] | undefined;

    for (const relPath of LAYER_CONFIG_RELATIVE_PATHS) {
        const doc = readJsonSilent(join(projectPath, relPath));
        if (!doc) continue;
        const found = extractCustomLayerArray(doc);
        if (found) {
            rawLayers = found;
            break;
        }
    }

    if (rawLayers) {
        for (const item of rawLayers) {
            if (!item || typeof item !== 'object') continue;
            const record = item as Record<string, unknown>;
            const name = typeof record.name === 'string' ? record.name.trim() : '';
            if (!name) continue;
            let bit: number | undefined;
            if (typeof record.bit === 'number' && Number.isInteger(record.bit) && record.bit >= 0 && record.bit <= MAX_LAYER_BIT) {
                bit = record.bit;
            } else if (typeof record.value === 'number' && Number.isFinite(record.value) && record.value !== 0) {
                const unsigned = record.value >>> 0;
                const derived = Math.log2(unsigned);
                if (Number.isInteger(derived) && derived >= 0 && derived <= MAX_LAYER_BIT) {
                    bit = derived;
                }
            }
            if (bit === undefined || bit > MAX_USER_LAYER_BIT) continue;
            const normalizedValue = (1 << bit) | 0;
            symbols[name] = normalizedValue;
            entries.push({ name, bit, value: normalizedValue });
        }
    }

    const hash = sha256(stableJson(symbols));
    return { entries, symbols, hash };
}

export function applyProjectLayersOverlay(
    classes: Record<string, ClassInfo>,
    layers: ProjectLayersTable,
): Record<string, ClassInfo> {
    const nodeClass = classes['cc.Node'];
    if (!nodeClass?.fields._layer) {
        return classes;
    }
    const updatedNode: ClassInfo = {
        ...nodeClass,
        fields: {
            ...nodeClass.fields,
            _layer: {
                ...nodeClass.fields._layer,
                type: {
                    kind: 'bitmask',
                    symbols: { ...layers.symbols },
                    dynamic: false,
                },
            },
        },
    };
    return {
        ...classes,
        'cc.Node': updatedNode,
    };
}

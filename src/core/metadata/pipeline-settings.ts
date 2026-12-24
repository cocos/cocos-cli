import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { ClassDeclaration, Statement, TSTypeElement } from '@babel/types';
import { z } from 'zod';
import { statTokenOf } from './ast/cache';
import { evalConstNode, evaluateTsEnumMembers } from './ast/eval-const';
import { astPropertyKey, parseModule, unwrapTypeExpressions } from './ast/parser';
import { CACHE_LRU_MAX_ENTRIES } from './constants';
import type { FieldType, JsonValue } from './types';

export interface PipelineSettingsRange {
    min?: number;
    max?: number;
    step?: number;
    integer?: boolean;
    choices?: number[];
}

interface SettingsGroup {
    type: Extract<FieldType, { kind: 'object' }>;
    defaults: Record<string, JsonValue>;
}

interface PipelineSettingsMetadata extends SettingsGroup {
    status: 'ok';
    ranges: Record<string, PipelineSettingsRange>;
    accessors: Record<string, string>;
    passthrough?: Record<string, { field: string; default: JsonValue }>;
}

export type PipelineSettingsDescriptor = PipelineSettingsMetadata | { status: 'unavailable'; reason: string };

const directory = 'editor/assets/default_renderpipeline';
const typesFile = 'builtin-pipeline-types.ts';
const settingsFile = 'builtin-pipeline-settings.ts';
const gfxFile = 'cocos/gfx/base/define.ts';
const cache = new Map<string, { key: string; descriptor: PipelineSettingsDescriptor }>();

/** The gfx enum is outside editor/assets, so it must also invalidate the Layer S disk cache. */
export function pipelineSettingsCacheKey(enginePath: string): string {
    return JSON.stringify([
        enginePath,
        statTokenOf(join(enginePath, directory, typesFile)),
        statTokenOf(join(enginePath, directory, settingsFile)),
        statTokenOf(join(enginePath, gfxFile)),
    ]);
}

function declarations(file: string): Statement[] {
    const parsed = parseModule(readFileSync(file, 'utf8'), file);
    if (parsed.hasErrors) throw new Error(`${basename(file)}: ${parsed.errors[0]}`);
    const result: Statement[] = [];
    for (const stmt of parsed.ast.program.body as Statement[]) {
        const node = stmt.type === 'ExportNamedDeclaration' ? stmt.declaration : stmt;
        if (node) result.push(node);
    }
    return result;
}

function emptyGroup(): SettingsGroup {
    return { type: { kind: 'object', fields: Object.create(null) }, defaults: Object.create(null) };
}

function staticValue(node: unknown): JsonValue {
    const result = evalConstNode(node);
    if (!result.ok) throw new Error(result.reason);
    return result.value;
}

// Data-only engine exports. Never import or execute the selected engine's editor scripts.
const valueSchema = z.union([z.boolean(), z.number(), z.string(), z.null()]);
const fieldSchema = z.object({
    type: z.enum(['asset', 'number', 'boolean', 'string']),
    asset: z.string().optional(),
    default: valueSchema,
    symbols: z.record(z.number()).optional(),
    min: z.number().optional(),
    max: z.number().optional(),
    step: z.number().optional(),
    integer: z.boolean().optional(),
    choices: z.array(z.number()).optional(),
});
const componentSchema = z.object({
    className: z.literal('BuiltinPipelineSettings'),
    storage: z.literal('_settings'),
    passthrough: z.record(z.object({ field: z.string(), default: valueSchema })).optional(),
});

function exportedGroup(schema: JsonValue, ranges: PipelineSettingsMetadata['ranges'], prefix = ''): SettingsGroup {
    if (!schema || typeof schema !== 'object' || Array.isArray(schema)) throw new Error('Invalid pipelineSettingsSchema');
    const { type, defaults } = emptyGroup();
    for (const [key, value] of Object.entries(schema)) {
        const path = prefix + key;
        if (value && typeof value === 'object' && 'fields' in value) {
            const nested = exportedGroup(value.fields, ranges, `${path}.`);
            type.fields[key] = nested.type;
            defaults[key] = nested.defaults;
        } else {
            const { type: name, asset, symbols, default: initial, ...range } = fieldSchema.parse(value);
            if (name === 'asset') {
                if (!asset) throw new Error(`Missing asset class for ${path}`);
                type.fields[key] = { kind: 'class', cid: asset };
            } else if (symbols) {
                type.fields[key] = { kind: 'enum', symbols, dynamic: false };
            } else {
                type.fields[key] = { kind: 'primitive', name };
            }
            defaults[key] = initial;
            if (Object.keys(range).length) ranges[path] = { ...ranges[path], ...range };
        }
    }
    if (!Object.keys(type.fields).length) throw new Error(`Empty settings group ${prefix || 'PipelineSettings'}`);
    return { type, defaults };
}

/** Older engines generate paired interface X / makeX declarations. Follow only groups reachable
 * from PipelineSettings, ignoring unrelated interfaces and extensibility index signatures. */
function legacyGroup(statements: Statement[], enginePath: string): SettingsGroup {
    const interfaces = new Map<string, TSTypeElement[]>();
    const factories = new Map<string, Map<string, unknown>>();
    const enums = new Map<string, Record<string, number | string>>();
    for (const stmt of statements) {
        if (stmt.type === 'TSInterfaceDeclaration') {
            interfaces.set(stmt.id.name, stmt.body.body);
        } else if (stmt.type === 'FunctionDeclaration' && stmt.id?.name.startsWith('make')) {
            const result = stmt.body.body.find(s => s.type === 'ReturnStatement');
            const values = result?.type === 'ReturnStatement' && unwrapTypeExpressions(result.argument);
            if (values?.type !== 'ObjectExpression') continue;
            const fields = new Map<string, unknown>();
            for (const prop of values.properties) {
                const key = astPropertyKey(prop.key);
                if (key && !prop.computed && prop.type === 'ObjectProperty') fields.set(key, prop.value);
            }
            factories.set(stmt.id.name, fields);
        }
    }

    function enumSymbols(name: string): Record<string, number | string> | undefined {
        const known = enums.get(name);
        if (known) return known;
        const match = (node: Statement) => node.type === 'TSEnumDeclaration' && node.id.name === name;
        let decl = statements.find(match);
        if (!decl && name === 'SampleCount') {
            try {
                decl = declarations(join(enginePath, gfxFile)).find(match);
            } catch {
                // Older engine layouts may lack the gfx declarations.
                return undefined;
            }
        }
        if (decl?.type !== 'TSEnumDeclaration') return undefined;
        const table = evaluateTsEnumMembers(decl.members, {});
        if (!table.ok) return undefined;
        enums.set(name, table.symbols);
        return table.symbols;
    }

    function expand(name: string, factory: string, depth: number): SettingsGroup | undefined {
        const members = interfaces.get(name);
        const values = factories.get(factory);
        if (!members || !values || depth > 16) return undefined;
        const { type, defaults } = emptyGroup();
        for (const prop of members) {
            if (prop.type !== 'TSPropertySignature' || prop.computed) continue;
            const key = astPropertyKey(prop.key);
            if (!key) continue;
            const initial = unwrapTypeExpressions(values.get(key));
            let annotation = prop.typeAnnotation?.typeAnnotation;
            if (annotation?.type === 'TSUnionType') {
                const types = annotation.types.filter(t => t.type !== 'TSNullKeyword');
                annotation = types.length === 1 ? types[0] : undefined;
            }
            switch (annotation?.type) {
                case 'TSNumberKeyword': type.fields[key] = { kind: 'primitive', name: 'number' }; break;
                case 'TSBooleanKeyword': type.fields[key] = { kind: 'primitive', name: 'boolean' }; break;
                case 'TSStringKeyword': type.fields[key] = { kind: 'primitive', name: 'string' }; break;
                case 'TSTypeReference': {
                    const ref = annotation.typeName;
                    const id = ref.type === 'TSQualifiedName' ? ref.right.name : ref.name;
                    const nested = initial?.type === 'CallExpression' && initial.callee.type === 'Identifier'
                        ? expand(id, initial.callee.name, depth + 1) : undefined;
                    if (nested) {
                        type.fields[key] = nested.type;
                        defaults[key] = nested.defaults;
                        continue;
                    }
                    if (id === 'Material' || id === 'Texture2D') {
                        type.fields[key] = { kind: 'class', cid: `cc.${id}` };
                    } else {
                        const symbols = enumSymbols(id);
                        if (!symbols) {
                            type.fields[key] = { kind: 'unknown', reason: `Unresolved ${id} in ${name}.${key}` };
                            break;
                        }
                        type.fields[key] = { kind: 'enum', symbols, dynamic: false };
                        const symbol = initial?.type === 'MemberExpression' && !initial.computed && astPropertyKey(initial.property);
                        if (symbol && Object.hasOwn(symbols, symbol)) {
                            defaults[key] = symbols[symbol];
                            continue;
                        }
                    }
                    break;
                }
                default: type.fields[key] = { kind: 'unknown', reason: `Unsupported type for ${name}.${key}` };
            }
            // A dynamic or omitted default cannot be inferred safely. Keep its siblings usable.
            const value = evalConstNode(initial);
            if (value.ok) defaults[key] = value.value;
        }
        return Object.keys(type.fields).length ? { type, defaults } : undefined;
    }
    const root = expand('PipelineSettings', 'makePipelineSettings', 0);
    if (!root) throw new Error('Missing or empty PipelineSettings interface or makePipelineSettings() defaults');
    return root;
}

function accessorPath(node: unknown): string | undefined {
    const path: string[] = [];
    let current = unwrapTypeExpressions(node);
    while (current?.type === 'MemberExpression' && !current.computed) {
        path.unshift(current.property.name);
        current = current.object;
    }
    if (current?.type !== 'ThisExpression') return undefined;
    if (path[0] === '_settings') path.shift();
    return path.join('.');
}

function readAccessors(
    cls: ClassDeclaration,
    ranges: PipelineSettingsMetadata['ranges'],
    accessors: PipelineSettingsMetadata['accessors'],
): void {
    for (const member of cls.body.body) {
        if (member.type !== 'ClassMethod' || (member.kind !== 'get' && member.kind !== 'set')) continue;
        const name = astPropertyKey(member.key);
        if (!name) continue;
        for (const stmt of member.body.body) {
            const expr = stmt.type === 'ReturnStatement' ? stmt.argument
                : stmt.type === 'ExpressionStatement' && stmt.expression.type === 'AssignmentExpression' ? stmt.expression.left : undefined;
            const path = accessorPath(expr);
            if (path) accessors[name] = path;
        }
        const path = accessors[name];
        if (!path) continue;
        for (const { expression } of member.decorators ?? []) {
            if (expression.type !== 'CallExpression' || astPropertyKey(expression.callee) !== 'property') continue;
            const options = expression.arguments[0];
            if (options?.type !== 'ObjectExpression') continue;
            const range: PipelineSettingsRange = {};
            for (const opt of options.properties) {
                if (opt.type !== 'ObjectProperty') continue;
                const key = astPropertyKey(opt.key);
                if (key === 'type' && astPropertyKey(opt.value) === 'CCInteger') range.integer = true;
                if (key === 'range' || key === 'min' || key === 'max' || key === 'step') {
                    const value = staticValue(opt.value);
                    if (key === 'range' && Array.isArray(value)) {
                        const [min, max, step] = value;
                        if (typeof min === 'number') range.min = min;
                        if (typeof max === 'number') range.max = max;
                        if (typeof step === 'number') range.step = step;
                    } else if (key !== 'range' && typeof value === 'number') range[key] = value;
                }
            }
            if (Object.keys(range).length) ranges[path] = range;
        }
    }
}

function extract(enginePath: string): PipelineSettingsMetadata {
    const root = join(enginePath, directory);
    const statements = declarations(join(root, typesFile));
    const ranges: PipelineSettingsMetadata['ranges'] = Object.create(null);
    const accessors: PipelineSettingsMetadata['accessors'] = Object.create(null);
    const componentFile = join(root, settingsFile);
    if (statTokenOf(componentFile)) {
        for (const stmt of declarations(componentFile)) {
            if (stmt.type === 'ClassDeclaration' && stmt.id?.name === 'BuiltinPipelineSettings') {
                readAccessors(stmt, ranges, accessors);
            }
        }
    }

    let schema: JsonValue | undefined;
    let passthrough: PipelineSettingsMetadata['passthrough'];
    for (const stmt of statements) {
        if (stmt.type !== 'VariableDeclaration' || stmt.kind !== 'const') continue;
        for (const decl of stmt.declarations) {
            if (decl.id.type !== 'Identifier') continue;
            if (decl.id.name === 'pipelineSettingsSchema') schema = staticValue(decl.init);
            if (decl.id.name === 'pipelineSettingsComponent') {
                passthrough = componentSchema.parse(staticValue(decl.init)).passthrough;
                for (const [key, value] of Object.entries(passthrough ?? {})) accessors[key] = value.field;
            }
        }
    }
    const settings = schema === undefined ? legacyGroup(statements, enginePath) : exportedGroup(schema, ranges);
    return { status: 'ok', ...settings, ranges, accessors, ...(passthrough ? { passthrough } : {}) };
}

export function readPipelineSettings(enginePath: string): PipelineSettingsDescriptor {
    if (!enginePath) return { status: 'unavailable', reason: `No engine selected for ${typesFile}` };
    const key = pipelineSettingsCacheKey(enginePath);
    const hit = cache.get(enginePath);
    if (hit?.key === key) return hit.descriptor;
    let descriptor: PipelineSettingsDescriptor;
    try {
        descriptor = extract(enginePath);
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        descriptor = { status: 'unavailable', reason: `Selected engine lacks usable BuiltinPipelineSettings metadata in ${typesFile}: ${detail}` };
    }
    if (cache.size >= CACHE_LRU_MAX_ENTRIES) cache.delete(cache.keys().next().value!);
    cache.set(enginePath, { key, descriptor });
    return descriptor;
}

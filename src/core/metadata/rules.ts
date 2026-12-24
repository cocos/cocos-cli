import { readFileSync } from 'node:fs';
import { ClassInfo, EditorAccessorInfo, FieldInfo, FieldType } from './types';

export interface FieldRule {
    public?: string;
    type?: FieldType;
    textType?: FieldType;
    metadataFrom?: string;
    enumSource?: string;
    bitmask?: boolean;
    dynamic?: boolean;
    structural?: boolean;
    defaultUnknown?: string;
}

export interface ClassRule {
    serializer?: 'node';
    fields: Record<string, FieldRule>;
    editorAccessors?: Record<string, EditorAccessorInfo>;
}

export interface MetadataRules {
    version: number;
    classes: Record<string, ClassRule>;
}

export function readMetadataRules(filePath: string): MetadataRules {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as MetadataRules;
    if (!raw || typeof raw !== 'object' || typeof raw.classes !== 'object') {
        throw new Error(`Invalid metadata rules file: ${filePath}`);
    }
    return raw;
}

export function resolveInheritedRules(
    cid: string,
    classes: Readonly<Record<string, ClassInfo>>,
    rules: MetadataRules,
): ClassRule {
    const chain: string[] = [];
    const seen = new Set<string>();
    let current: string | null = cid;
    while (current && !seen.has(current)) {
        seen.add(current);
        chain.push(current);
        current = classes[current]?.base ?? null;
    }
    const fields: Record<string, FieldRule> = Object.create(null);
    const editorAccessors: Record<string, EditorAccessorInfo> = Object.create(null);
    let serializer: 'node' | undefined;
    for (const entryCid of chain.reverse()) {
        const classRule = rules.classes[entryCid];
        if (!classRule) continue;
        if (classRule.serializer) serializer = classRule.serializer;
        Object.assign(editorAccessors, classRule.editorAccessors);
        for (const [field, fieldRule] of Object.entries(classRule.fields ?? {})) {
            fields[field] = { ...(fields[field] ?? {}), ...fieldRule };
        }
    }
    return { ...(serializer ? { serializer } : {}), fields, editorAccessors };
}

/** Only annotate accessors actually discovered on this version of the class. */
export function resolveEditorAccessors(
    fields: Readonly<Record<string, FieldInfo>>,
    discovered: Readonly<Record<string, EditorAccessorInfo>>,
    curated?: Readonly<Record<string, EditorAccessorInfo>>,
    additionalPublicNames: readonly string[] = [],
): ClassInfo['editorAccessors'] {
    const writable = new Set(additionalPublicNames);
    for (const field of Object.values(fields)) writable.add(field.public);
    const result: Record<string, EditorAccessorInfo> = Object.create(null);
    for (const [name, info] of Object.entries(discovered)) {
        if (Object.prototype.hasOwnProperty.call(fields, name) || writable.has(name)) continue;
        const rule = curated && Object.prototype.hasOwnProperty.call(curated, name) ? curated[name] : undefined;
        if (name.startsWith('__') && !rule) continue;
        if (rule || info.target || info.hint) {
            result[name] = rule ?? info;
        } else {
            const backing = `_${name}`;
            result[name] = fields[backing] ? { target: backing } : {};
        }
    }
    return Object.keys(result).length ? result : undefined;
}

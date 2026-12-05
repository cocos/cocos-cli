import { readFileSync } from 'node:fs';
import { ClassInfo, FieldType } from './types';

export interface FieldRule {
    public?: string;
    type?: FieldType;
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
    let serializer: 'node' | undefined;
    for (const entryCid of chain.reverse()) {
        const classRule = rules.classes[entryCid];
        if (!classRule) continue;
        if (classRule.serializer) serializer = classRule.serializer;
        for (const [field, fieldRule] of Object.entries(classRule.fields ?? {})) {
            fields[field] = { ...(fields[field] ?? {}), ...fieldRule };
        }
    }
    return { ...(serializer ? { serializer } : {}), fields };
}

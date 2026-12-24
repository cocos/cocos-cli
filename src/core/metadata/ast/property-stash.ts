import {
    ENGINE_VALUE_TYPE_NAMES,
    PRIMITIVE_CONSTRUCTOR_TO_TYPE,
    SERIALIZATION_IMPLICIT_DECORATORS,
    STANDALONE_EDITOR_DECORATORS,
    TYPE_SHORTHAND_DECORATORS,
} from '../constants';
import { applyAccessorTypeFallback } from '../projection';
import { DefaultValue, EditorAccessorInfo, FieldInfo, FieldType, ScriptDiagnostic } from '../types';
import { classifyInitializerDefault, ConstScope, evalConstNode } from './eval-const';
import { astPropertyKey, unwrapTypeExpressions } from './parser';
import { ModuleBindings, resolveDecoratorBindingName } from './resolver';

export interface TypeLookupContext {
    resolveTypeIdent: (name: string) =>
        | { kind: 'primitive'; name: 'string' | 'number' | 'boolean' }
        | { kind: 'class'; cid: string }
        | { kind: 'enum'; symbols: Record<string, number | string>; dynamic: boolean; bareTsEnum?: boolean }
        | { kind: 'bitmask'; symbols: Record<string, number>; dynamic: boolean }
        | { kind: 'object'; fields: Record<string, FieldType> }
        | { kind: 'unknown'; reason: string };
    constScope: ConstScope;
    filePath: string;
    className: string;
    isSubclass?: (candidateCid: string, expectedCid: string) => boolean;
}

interface StashState {
    standalone: boolean;
    implicitSerializable: boolean;
    hasPropertyDecorator: boolean;
    explicitSerializable?: boolean;
    hasNotify: boolean;
    editorOnly: boolean;
    formerlySerializedAs?: string;
    declaredType?: FieldType;
    declaredArray: boolean;
    shorthandDefault?: DefaultValue;
    unknownDecoratorReason?: string;
    decoratorLine: number;
    decoratorColumn: number;
}

export interface ExtractedClassMembers {
    fields: Record<string, FieldInfo>;
    editorAccessors: Record<string, EditorAccessorInfo>;
    inheritedUnserializedOverrides: Set<string>;
    unknownMembers: Map<string, string>;
    diagnostics: ScriptDiagnostic[];
    classHasOpaqueSerializer: boolean;
    openReason?: string;
}

function collectConstructorAssignedFields(classBody: any[]): Set<string> {
    const assigned = new Set<string>();
    const walkBody = (node: any): void => {
        if (!node || typeof node !== 'object') return;
        if (
            node.type === 'AssignmentExpression' &&
            node.left?.type === 'MemberExpression' &&
            !node.left.computed &&
            node.left.object?.type === 'ThisExpression'
        ) {
            const key = astPropertyKey(node.left.property);
            if (key) assigned.add(key);
        }
        for (const [key, value] of Object.entries(node)) {
            if (key === 'loc' || key === 'start' || key === 'end') continue;
            if (Array.isArray(value)) value.forEach(walkBody);
            else if (value && typeof value === 'object') walkBody(value);
        }
    };

    for (const member of classBody) {
        if (member.type === 'ClassMethod' && member.kind === 'constructor') {
            for (const param of member.params ?? []) {
                if (param.type === 'TSParameterProperty') {
                    const inner = param.parameter?.type === 'AssignmentPattern' ? param.parameter.left : param.parameter;
                    if (inner?.type === 'Identifier') assigned.add(inner.name);
                }
            }
            walkBody(member.body);
        }
    }
    return assigned;
}

function resolveTypeExpression(
    rawExpr: any,
    ctx: TypeLookupContext,
    diagnostics: ScriptDiagnostic[],
    fieldName: string,
    loc: { line: number; column: number },
): { type: FieldType; isArray: boolean; shorthandDefault?: DefaultValue } {
    const expr = unwrapTypeExpressions(rawExpr);
    if (!expr) {
        return { type: { kind: 'unknown', reason: 'Missing type expression' }, isArray: false };
    }

    if (expr.type === 'ArrayExpression') {
        if ((expr.elements ?? []).length !== 1 || !expr.elements[0] || expr.elements[0].type === 'SpreadElement') {
            return { type: { kind: 'unknown', reason: 'Non-unary array type decorator' }, isArray: true, shorthandDefault: { kind: 'factory', expression: '[]' } };
        }
        const inner = resolveTypeExpression(expr.elements[0], ctx, diagnostics, fieldName, loc);
        return {
            type: { kind: 'array', element: inner.type },
            isArray: true,
            shorthandDefault: { kind: 'factory', expression: '[]' },
        };
    }

    if (expr.type === 'Identifier') {
        const prim = PRIMITIVE_CONSTRUCTOR_TO_TYPE[expr.name];
        if (prim) {
            return {
                type: { kind: 'primitive', name: prim },
                isArray: false,
                shorthandDefault: prim === 'string'
                    ? { kind: 'static', value: '' }
                    : prim === 'number'
                        ? { kind: 'static', value: 0 }
                        : { kind: 'static', value: false },
            };
        }
        const resolved = ctx.resolveTypeIdent(expr.name);
        if (resolved.kind === 'enum') {
            if (resolved.bareTsEnum) {
                diagnostics.push({
                    file: ctx.filePath,
                    line: loc.line,
                    column: loc.column,
                    code: 'BARE_TS_ENUM',
                    severity: 'warning',
                    className: ctx.className,
                    field: fieldName,
                    message: `Enum "${expr.name}" on ${ctx.className}.${fieldName} is not registered via Enum()/ccenum(); runtime triggers error 3645.`,
                });
                return { type: { kind: 'unknown', reason: `Unregistered TS enum ${expr.name}` }, isArray: false };
            }
            return { type: { kind: 'enum', symbols: resolved.symbols, dynamic: resolved.dynamic }, isArray: false };
        }
        if (resolved.kind === 'bitmask') {
            return { type: { kind: 'bitmask', symbols: resolved.symbols, dynamic: resolved.dynamic }, isArray: false };
        }
        if (resolved.kind === 'class') {
            const isValueType = resolved.cid.startsWith('cc.') && ENGINE_VALUE_TYPE_NAMES.has(resolved.cid.slice(3));
            return {
                type: { kind: 'class', cid: resolved.cid },
                isArray: false,
                shorthandDefault: isValueType ? { kind: 'factory', expression: `new ${resolved.cid}` } : { kind: 'static', value: null },
            };
        }
        if (resolved.kind === 'object') {
            return { type: { kind: 'object', fields: resolved.fields }, isArray: false };
        }
        if (resolved.kind === 'primitive') {
            return { type: { kind: 'primitive', name: resolved.name }, isArray: false };
        }
        return { type: { kind: 'unknown', reason: resolved.reason }, isArray: false };
    }

    if (expr.type === 'MemberExpression' && !expr.computed) {
        const obj = unwrapTypeExpressions(expr.object);
        const prop = astPropertyKey(expr.property);
        if (obj?.type === 'Identifier' && obj.name === 'cc' && prop) {
            return resolveTypeExpression({ type: 'Identifier', name: prop }, ctx, diagnostics, fieldName, loc);
        }
    }

    return { type: { kind: 'unknown', reason: `Dynamic type expression (${expr.type})` }, isArray: false };
}

function extractTsAnnotationHint(member: any): string | undefined {
    const ann = member.typeAnnotation?.typeAnnotation;
    if (!ann) return undefined;
    if (ann.type === 'TSStringKeyword') return 'string';
    if (ann.type === 'TSNumberKeyword') return 'number';
    if (ann.type === 'TSBooleanKeyword') return 'boolean';
    if (ann.type === 'TSTypeReference' && ann.typeName?.type === 'Identifier') return ann.typeName.name;
    if (ann.type === 'TSArrayType') {
        const inner = ann.elementType;
        if (inner?.type === 'TSStringKeyword') return 'string[]';
        if (inner?.type === 'TSTypeReference' && inner.typeName?.type === 'Identifier') return `${inner.typeName.name}[]`;
    }
    if (ann.type === 'TSUnionType') {
        const nonNull = (ann.types ?? []).filter((t: any) => t.type !== 'TSNullKeyword' && t.type !== 'TSUndefinedKeyword');
        if (nonNull.length === 1) {
            return extractTsAnnotationHint({ typeAnnotation: { typeAnnotation: nonNull[0] } });
        }
    }
    return undefined;
}

function applyDecoratorsToStash(
    decorators: any[],
    bindings: ModuleBindings,
    ctx: TypeLookupContext,
    diagnostics: ScriptDiagnostic[],
    fieldName: string,
): StashState {
    const stash: StashState = {
        standalone: false,
        implicitSerializable: false,
        hasPropertyDecorator: false,
        hasNotify: false,
        editorOnly: false,
        declaredArray: false,
        decoratorLine: 1,
        decoratorColumn: 1,
    };

    // Decorators evaluate bottom-up in JS/TS legacy decorator semantics.
    for (let i = decorators.length - 1; i >= 0; i--) {
        const dec = decorators[i];
        const loc = { line: dec.loc?.start?.line ?? 1, column: (dec.loc?.start?.column ?? 0) + 1 };
        stash.decoratorLine = loc.line;
        stash.decoratorColumn = loc.column;

        const expr = unwrapTypeExpressions(dec.expression);
        const isCall = expr?.type === 'CallExpression';
        const callee = isCall ? expr.callee : expr;
        const args: any[] = isCall ? (expr.arguments ?? []) : [];
        const resolved = resolveDecoratorBindingName(callee, bindings);

        if (resolved.kind !== 'cc') {
            stash.unknownDecoratorReason = `Unrecognized member decorator on ${ctx.className}.${fieldName}`;
            continue;
        }

        const decName = resolved.name;

        if (decName === 'property') {
            stash.hasPropertyDecorator = true;
            if (isCall && args.length > 0) {
                const firstArg = unwrapTypeExpressions(args[0]);
                // Engine property.ts:200 guards `if (options)` so falsy literals 0 / '' / false / null are skipped.
                const evalScalar = evalConstNode(firstArg, ctx.constScope);
                if (evalScalar.ok && !evalScalar.value) {
                    continue;
                }
                if (firstArg?.type === 'ObjectExpression') {
                    for (const prop of firstArg.properties ?? []) {
                        if (prop.type === 'ObjectMethod' && !prop.computed) {
                            const methodKey = astPropertyKey(prop.key);
                            if (methodKey === 'notify') {
                                stash.hasNotify = true;
                            }
                            continue;
                        }
                        if (prop.type !== 'ObjectProperty' || prop.computed) {
                            stash.unknownDecoratorReason = `Dynamic @property option on ${ctx.className}.${fieldName}`;
                            continue;
                        }
                        const optKey = astPropertyKey(prop.key);
                        if (!optKey) continue;
                        if (optKey === 'type') {
                            const typed = resolveTypeExpression(prop.value, ctx, diagnostics, fieldName, loc);
                            stash.declaredType = typed.type;
                            if (typed.isArray) stash.declaredArray = true;
                        } else if (optKey === 'serializable') {
                            const val = evalConstNode(prop.value, ctx.constScope);
                            if (val.ok && typeof val.value === 'boolean') {
                                stash.explicitSerializable = val.value;
                            } else {
                                stash.unknownDecoratorReason = `Dynamic serializable flag on ${ctx.className}.${fieldName}`;
                            }
                        } else if (optKey === 'formerlySerializedAs') {
                            const val = evalConstNode(prop.value, ctx.constScope);
                            if (val.ok && typeof val.value === 'string') {
                                stash.formerlySerializedAs = val.value;
                            }
                        } else if (optKey === 'editorOnly') {
                            const val = evalConstNode(prop.value, ctx.constScope);
                            if (val.ok && typeof val.value === 'boolean') {
                                stash.editorOnly = val.value;
                            }
                        } else if (optKey === 'notify') {
                            stash.hasNotify = true;
                        }
                    }
                } else if (firstArg?.type === 'Identifier' || firstArg?.type === 'ArrayExpression' || firstArg?.type === 'MemberExpression') {
                    const typed = resolveTypeExpression(firstArg, ctx, diagnostics, fieldName, loc);
                    stash.declaredType = typed.type;
                    if (typed.isArray) stash.declaredArray = true;
                    if (typed.shorthandDefault) stash.shorthandDefault = typed.shorthandDefault;
                } else if (!evalScalar.ok) {
                    stash.unknownDecoratorReason = `Dynamic @property argument on ${ctx.className}.${fieldName}`;
                }
            }
            continue;
        }

        if (TYPE_SHORTHAND_DECORATORS.has(decName)) {
            stash.hasPropertyDecorator = true;
            if (decName === 'integer' || decName === 'float') {
                stash.declaredType = { kind: 'primitive', name: 'number' };
            } else if (decName === 'boolean') {
                stash.declaredType = { kind: 'primitive', name: 'boolean' };
            } else if (decName === 'string') {
                stash.declaredType = { kind: 'primitive', name: 'string' };
            } else if (decName === 'type' && args.length > 0) {
                const typed = resolveTypeExpression(args[0], ctx, diagnostics, fieldName, loc);
                stash.declaredType = typed.type;
                if (typed.isArray) stash.declaredArray = true;
            }
            continue;
        }

        if (STANDALONE_EDITOR_DECORATORS.has(decName)) {
            stash.standalone = true;
            if (SERIALIZATION_IMPLICIT_DECORATORS.has(decName)) {
                stash.implicitSerializable = true;
            }
            if (decName === 'editorOnly') {
                stash.editorOnly = true;
            }
            if (decName === 'formerlySerializedAs' && args.length > 0) {
                const val = evalConstNode(args[0], ctx.constScope);
                if (val.ok && typeof val.value === 'string') {
                    stash.formerlySerializedAs = val.value;
                }
            }
            if (decName === 'serializable' && isCall && args.length > 0) {
                const val = evalConstNode(args[0], ctx.constScope);
                if (val.ok && typeof val.value === 'boolean') {
                    stash.explicitSerializable = val.value;
                }
            }
            continue;
        }

        stash.unknownDecoratorReason = `Unrecognized cc decorator @${decName} on ${ctx.className}.${fieldName}`;
    }

    return stash;
}

export function extractClassMembersFromAst(
    classNode: any,
    bindings: ModuleBindings,
    ctx: TypeLookupContext,
    inheritedFields: Readonly<Record<string, FieldInfo>>,
    inheritedUnserialized: ReadonlySet<string>,
): ExtractedClassMembers {
    const body: any[] = classNode.body?.body ?? [];
    const fields: Record<string, FieldInfo> = Object.create(null);
    const editorAccessors: Record<string, EditorAccessorInfo> = Object.create(null);
    const inheritedUnserializedOverrides = new Set<string>(inheritedUnserialized);
    const unknownMembers = new Map<string, string>();
    const diagnostics: ScriptDiagnostic[] = [];
    let classHasOpaqueSerializer = false;

    const constructorAssigned = collectConstructorAssignedFields(body);
    const accessorTypes = new Map<string, FieldType>();
    const getters = new Set<string>();

    // First pass: detect custom _serialize and inspect getters/setters
    for (const member of body) {
        if (member.static) continue;
        const name = astPropertyKey(member.key);
        if (!name) continue;
        if (member.type === 'ClassMethod' && name === '_serialize') {
            classHasOpaqueSerializer = true;
        }
        if (member.type === 'ClassMethod' && (member.kind === 'get' || member.kind === 'set')) {
            if (member.kind === 'get') getters.add(name);
            // Legacy decorators can be attached to either half of a pair.
            if (member.decorators?.length && !member.computed) {
                const stash = applyDecoratorsToStash(member.decorators, bindings, ctx, diagnostics, name);
                if (stash.hasPropertyDecorator || stash.standalone) editorAccessors[name] = {};
                if (member.kind === 'get' && stash.declaredType) accessorTypes.set(name, stash.declaredType);
            }
        }
    }
    for (const getter of getters) {
        // Getters always force serializable = false in class.ts:98-125
        inheritedUnserializedOverrides.add(getter);
    }

    if (classHasOpaqueSerializer) {
        return {
            fields,
            editorAccessors,
            inheritedUnserializedOverrides,
            unknownMembers,
            diagnostics,
            classHasOpaqueSerializer: true,
        };
    }

    // Copy inherited fields unless overridden as non-serialized
    for (const [name, field] of Object.entries(inheritedFields)) {
        if (!inheritedUnserializedOverrides.has(name)) {
            fields[name] = field;
        }
    }

    // Second pass: extract decorated ClassProperty members
    for (const member of body) {
        if (member.static || member.type !== 'ClassProperty') continue;
        if (member.computed) {
            return {
                fields,
                editorAccessors,
                inheritedUnserializedOverrides,
                unknownMembers,
                diagnostics,
                classHasOpaqueSerializer: false,
                openReason: `Computed property key in ${ctx.className}`,
            };
        }
        const name = astPropertyKey(member.key);
        if (!name) continue;
        const decorators: any[] = member.decorators ?? [];
        if (decorators.length === 0) continue;

        const stash = applyDecoratorsToStash(decorators, bindings, ctx, diagnostics, name);
        if (stash.unknownDecoratorReason) {
            unknownMembers.set(name, stash.unknownDecoratorReason);
            continue;
        }

        if (stash.hasNotify) {
            diagnostics.push({
                file: ctx.filePath,
                line: stash.decoratorLine,
                column: stash.decoratorColumn,
                code: 'NOTIFY_DEV_UNSUPPORTED',
                severity: 'warning',
                className: ctx.className,
                field: name,
                message: `Property "${ctx.className}.${name}" uses "notify", which fails in DEV and diverges from release serialization.`,
            });
            fields[name] = {
                public: name,
                aliases: stash.formerlySerializedAs ? [stash.formerlySerializedAs] : [],
                editorOnly: stash.editorOnly,
                type: stash.declaredType ?? { kind: 'unknown', reason: 'notify option diverges between DEV and release' },
                default: { kind: 'unknown', reason: 'notify option diverges between DEV and release' },
                serialization: 'divergent',
                divergenceReason: 'notify option diverges between DEV and release',
            };
            continue;
        }

        // Exact class.ts:528-544 serialization formula, preserving inherited serializable: false when own write is omitted.
        let isSerialized: boolean;
        let isDivergentStandaloneDrop = false;
        if (stash.standalone) {
            isSerialized = stash.explicitSerializable === true || stash.implicitSerializable;
            if (!isSerialized && stash.hasPropertyDecorator && stash.explicitSerializable !== false) {
                isDivergentStandaloneDrop = true;
            }
        } else if (stash.explicitSerializable === false) {
            isSerialized = false;
        } else if (stash.explicitSerializable === true) {
            isSerialized = true;
        } else {
            isSerialized = !inheritedUnserialized.has(name);
        }

        const initDefault = classifyInitializerDefault(member.value, ctx.constScope, constructorAssigned.has(name));
        const inheritedField = inheritedFields[name];
        const effectiveDefault: DefaultValue =
            initDefault.kind !== 'absent'
                ? initDefault
                : stash.shorthandDefault
                    ? stash.shorthandDefault
                    : inheritedField
                        ? inheritedField.default
                        : { kind: 'absent' };

        let fieldType: FieldType;
        if (stash.declaredType) {
            fieldType = stash.declaredType;
        } else if (effectiveDefault.kind === 'static' && (typeof effectiveDefault.value === 'string' || typeof effectiveDefault.value === 'number' || typeof effectiveDefault.value === 'boolean')) {
            fieldType = { kind: 'primitive', name: typeof effectiveDefault.value as 'string' | 'number' | 'boolean' };
        } else if (member.value && unwrapTypeExpressions(member.value)?.type === 'ArrayExpression') {
            fieldType = { kind: 'array', element: { kind: 'unknown', reason: 'Untyped array initializer' } };
        } else if (inheritedField && inheritedField.type.kind !== 'unknown') {
            fieldType = inheritedField.type;
        } else {
            fieldType = { kind: 'unknown', reason: 'No runtime type decorator or primitive default' };
        }

        fieldType = applyAccessorTypeFallback(name, fieldType, accessor => accessorTypes.get(accessor));

        const tsHint = extractTsAnnotationHint(member);
        if (tsHint && isSerialized) {
            if (fieldType.kind === 'unknown') {
                diagnostics.push({
                    file: ctx.filePath,
                    line: member.loc?.start?.line ?? stash.decoratorLine,
                    column: (member.loc?.start?.column ?? 0) + 1,
                    code: 'TS_TYPE_MISMATCH',
                    severity: 'warning',
                    className: ctx.className,
                    field: name,
                    message: `Field "${ctx.className}.${name}" has TS type "${tsHint}" but no Cocos type decorator; add @property(${tsHint.replace('[]', '')}) to align runtime serialization.`,
                });
            } else if (fieldType.kind === 'class' && !tsHint.endsWith('[]') && !['string', 'number', 'boolean'].includes(tsHint)) {
                const resolvedHint = ctx.resolveTypeIdent(tsHint);
                if (resolvedHint.kind === 'class' && resolvedHint.cid !== fieldType.cid) {
                    const compatible = ctx.isSubclass ? ctx.isSubclass(resolvedHint.cid, fieldType.cid) : false;
                    if (!compatible) {
                        diagnostics.push({
                            file: ctx.filePath,
                            line: member.loc?.start?.line ?? stash.decoratorLine,
                            column: (member.loc?.start?.column ?? 0) + 1,
                            code: 'TS_TYPE_MISMATCH',
                            severity: 'warning',
                            className: ctx.className,
                            field: name,
                            message: `Field "${ctx.className}.${name}" declares @property(${fieldType.cid}) but TypeScript annotation is "${tsHint}" (${resolvedHint.cid}).`,
                        });
                    }
                }
            }
        }

        if (isDivergentStandaloneDrop) {
            diagnostics.push({
                file: ctx.filePath,
                line: stash.decoratorLine,
                column: stash.decoratorColumn,
                code: 'PROPERTY_SERIALIZATION_DROPPED',
                severity: 'warning',
                className: ctx.className,
                field: name,
                message: `@property on "${ctx.className}.${name}" is combined with a standalone editor decorator without serializable: true, so DEV drops serialization while release may keep it. Add serializable: true or serializable: false explicitly.`,
            });
            fields[name] = {
                public: name,
                aliases: stash.formerlySerializedAs ? [stash.formerlySerializedAs] : [],
                editorOnly: stash.editorOnly,
                type: fieldType,
                default: effectiveDefault,
                serialization: 'divergent',
                divergenceReason: '@property combined with standalone editor decorator drops serialization in DEV',
                ...(tsHint ? { tsTypeHint: tsHint } : {}),
            };
            continue;
        }

        if (!isSerialized) {
            delete fields[name];
            inheritedUnserializedOverrides.add(name);
            continue;
        }

        inheritedUnserializedOverrides.delete(name);
        fields[name] = {
            public: name,
            aliases: stash.formerlySerializedAs ? [stash.formerlySerializedAs] : [],
            editorOnly: stash.editorOnly,
            type: fieldType,
            default: effectiveDefault,
            serialization: 'serialized',
            ...(tsHint ? { tsTypeHint: tsHint } : {}),
        };
    }

    return {
        fields,
        editorAccessors,
        inheritedUnserializedOverrides,
        unknownMembers,
        diagnostics,
        classHasOpaqueSerializer: false,
    };
}

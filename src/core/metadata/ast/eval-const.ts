import { ENGINE_VALUE_TYPE_NAMES } from '../constants';
import { DefaultValue, JsonValue } from '../types';
import { astPropertyKey, unwrapTypeExpressions } from './parser';

export type ConstEvalResult =
    | { ok: true; value: JsonValue }
    | { ok: false; reason: string };

export interface ConstScope {
    resolveIdentifier?: (name: string) => ConstEvalResult | undefined;
    resolveMember?: (objectName: string, propertyName: string) => ConstEvalResult | undefined;
    resolveEngineImport?: (localName: string) => string | undefined;
}

export function evalConstNode(rawNode: any, scope: ConstScope = {}, depth = 0): ConstEvalResult {
    if (depth > 32) {
        return { ok: false, reason: 'Constant evaluation depth limit exceeded' };
    }
    const node = unwrapTypeExpressions(rawNode);
    if (!node) {
        return { ok: false, reason: 'Empty expression' };
    }

    switch (node.type) {
        case 'StringLiteral':
        case 'BooleanLiteral':
            return { ok: true, value: node.value };
        case 'NumericLiteral':
            if (!Number.isFinite(node.value)) return { ok: false, reason: 'Non-finite number' };
            return { ok: true, value: Object.is(node.value, -0) ? 0 : node.value };
        case 'NullLiteral':
            return { ok: true, value: null };
        case 'TemplateLiteral':
            if (node.expressions?.length === 0 && node.quasis?.length === 1) {
                return { ok: true, value: node.quasis[0].value.cooked ?? node.quasis[0].value.raw };
            }
            return { ok: false, reason: 'Dynamic template literal' };
        case 'UnaryExpression': {
            const inner = evalConstNode(node.argument, scope, depth + 1);
            if (!inner.ok) return inner;
            if (node.operator === '+' && typeof inner.value === 'number') return { ok: true, value: +inner.value };
            if (node.operator === '-' && typeof inner.value === 'number') return { ok: true, value: Object.is(-inner.value, -0) ? 0 : -inner.value };
            if (node.operator === '~' && typeof inner.value === 'number') return { ok: true, value: ~inner.value };
            if (node.operator === '!' && typeof inner.value === 'boolean') return { ok: true, value: !inner.value };
            return { ok: false, reason: `Unsupported unary operator ${node.operator}` };
        }
        case 'BinaryExpression': {
            const left = evalConstNode(node.left, scope, depth + 1);
            if (!left.ok) return left;
            const right = evalConstNode(node.right, scope, depth + 1);
            if (!right.ok) return right;
            if (node.operator === '+' && typeof left.value === 'string' && typeof right.value === 'string') {
                return { ok: true, value: left.value + right.value };
            }
            if (typeof left.value !== 'number' || typeof right.value !== 'number') {
                return { ok: false, reason: `Non-numeric operands for ${node.operator}` };
            }
            const a = left.value;
            const b = right.value;
            let computed: number;
            switch (node.operator) {
                case '+': computed = a + b; break;
                case '-': computed = a - b; break;
                case '*': computed = a * b; break;
                case '/': computed = a / b; break;
                case '%': computed = a % b; break;
                case '<<': computed = a << b; break;
                case '>>': computed = a >> b; break;
                case '>>>': computed = a >>> b; break;
                case '&': computed = a & b; break;
                case '|': computed = a | b; break;
                case '^': computed = a ^ b; break;
                default: return { ok: false, reason: `Unsupported binary operator ${node.operator}` };
            }
            if (!Number.isFinite(computed)) return { ok: false, reason: 'Non-finite arithmetic result' };
            return { ok: true, value: Object.is(computed, -0) ? 0 : computed };
        }
        case 'Identifier': {
            if (node.name === 'undefined') return { ok: false, reason: 'undefined is not JSON' };
            const resolved = scope.resolveIdentifier?.(node.name);
            return resolved ?? { ok: false, reason: `Unresolved identifier ${node.name}` };
        }
        case 'MemberExpression': {
            if (node.computed) return { ok: false, reason: 'Computed member access' };
            const obj = unwrapTypeExpressions(node.object);
            const prop = astPropertyKey(node.property);
            if (obj?.type === 'Identifier' && prop) {
                const resolved = scope.resolveMember?.(obj.name, prop);
                if (resolved) return resolved;
            }
            return { ok: false, reason: 'Unresolved member expression' };
        }
        case 'ArrayExpression': {
            const items: JsonValue[] = [];
            for (const element of node.elements ?? []) {
                if (!element || element.type === 'SpreadElement') {
                    return { ok: false, reason: 'Sparse or spread array literal' };
                }
                const evaluated = evalConstNode(element, scope, depth + 1);
                if (!evaluated.ok) return evaluated;
                items.push(evaluated.value);
            }
            return { ok: true, value: items };
        }
        case 'ObjectExpression': {
            const obj: Record<string, JsonValue> = {};
            for (const prop of node.properties ?? []) {
                if (prop.type !== 'ObjectProperty' || prop.computed) {
                    return { ok: false, reason: 'Non-static object property' };
                }
                const key = astPropertyKey(prop.key);
                if (!key || key === '__proto__') {
                    return { ok: false, reason: 'Invalid object property key' };
                }
                const evaluated = evalConstNode(prop.value, scope, depth + 1);
                if (!evaluated.ok) return evaluated;
                obj[key] = evaluated.value;
            }
            return { ok: true, value: obj };
        }
        default:
            return { ok: false, reason: `Unsupported expression ${node.type}` };
    }
}

export function classifyInitializerDefault(
    rawNode: any,
    scope: ConstScope,
    mutatedInConstructor: boolean,
): DefaultValue {
    if (mutatedInConstructor) {
        return { kind: 'unknown', reason: 'Assigned inside constructor' };
    }
    if (!rawNode) {
        return { kind: 'absent' };
    }
    const node = unwrapTypeExpressions(rawNode);
    if (!node) {
        return { kind: 'absent' };
    }

    if (node.type === 'ArrayExpression' || node.type === 'ObjectExpression') {
        return { kind: 'factory', expression: node.type };
    }

    if (node.type === 'NewExpression') {
        const callee = unwrapTypeExpressions(node.callee);
        const engineName = callee?.type === 'Identifier' ? scope.resolveEngineImport?.(callee.name) : undefined;
        if (engineName && ENGINE_VALUE_TYPE_NAMES.has(engineName)) {
            return { kind: 'factory', expression: `new ${engineName}` };
        }
        return { kind: 'factory', expression: 'new' };
    }

    const evaluated = evalConstNode(node, scope);
    if (evaluated.ok && (evaluated.value === null || typeof evaluated.value !== 'object')) {
        return { kind: 'static', value: evaluated.value };
    }

    return { kind: 'unknown', reason: evaluated.ok ? 'Non-primitive constant default' : evaluated.reason };
}

export function evaluateTsEnumMembers(
    members: any[],
    scope: ConstScope,
): { ok: true; symbols: Record<string, number | string> } | { ok: false; reason: string } {
    const symbols: Record<string, number | string> = Object.create(null);
    let nextAuto: number | undefined = 0;

    const localScope: ConstScope = {
        ...scope,
        resolveIdentifier: name => {
            if (Object.prototype.hasOwnProperty.call(symbols, name)) {
                return { ok: true, value: symbols[name] };
            }
            return scope.resolveIdentifier?.(name);
        },
    };

    for (const member of members) {
        const key = astPropertyKey(member.id);
        if (!key) return { ok: false, reason: 'Computed enum member key' };
        if (member.initializer) {
            const res = evalConstNode(member.initializer, localScope);
            if (!res.ok || (typeof res.value !== 'number' && typeof res.value !== 'string')) {
                return { ok: false, reason: res.ok ? 'Non-primitive enum member value' : res.reason };
            }
            symbols[key] = res.value;
            nextAuto = typeof res.value === 'number' ? res.value + 1 : undefined;
        } else {
            if (nextAuto === undefined) {
                return { ok: false, reason: `Enum member ${key} requires initializer` };
            }
            symbols[key] = nextAuto;
            nextAuto += 1;
        }
    }

    return { ok: true, symbols };
}

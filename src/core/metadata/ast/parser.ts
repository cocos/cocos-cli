import { parse, ParserOptions } from '@babel/parser';

export interface ParseResult {
    ast: any;
    hasErrors: boolean;
    errors: string[];
}

const PARSER_OPTIONS: ParserOptions = {
    sourceType: 'unambiguous',
    errorRecovery: true,
    plugins: [
        'typescript',
        'decorators-legacy',
        'classProperties',
        'classPrivateProperties',
        'classPrivateMethods',
        'importAttributes',
    ],
};

export function parseModule(code: string, filename?: string): ParseResult {
    try {
        const ast = parse(code, {
            ...PARSER_OPTIONS,
            sourceFilename: filename,
        });
        const rawErrors = ((ast as any).errors as { message?: string }[] | undefined) ?? [];
        return {
            ast,
            hasErrors: rawErrors.length > 0,
            errors: rawErrors.map(err => err.message ?? String(err)),
        };
    } catch (error) {
        return {
            ast: null,
            hasErrors: true,
            errors: [error instanceof Error ? error.message : String(error)],
        };
    }
}

export function astPropertyKey(node: any): string | undefined {
    if (!node) return undefined;
    if (node.type === 'Identifier') return node.name;
    if (node.type === 'StringLiteral') return node.value;
    if (node.type === 'NumericLiteral') return String(node.value);
    return undefined;
}

export function unwrapTypeExpressions(node: any): any {
    let current = node;
    while (
        current &&
        (current.type === 'TSAsExpression' ||
            current.type === 'TSTypeAssertion' ||
            current.type === 'TSNonNullExpression' ||
            current.type === 'TSSatisfiesExpression' ||
            current.type === 'ParenthesizedExpression')
    ) {
        current = current.expression;
    }
    return current;
}

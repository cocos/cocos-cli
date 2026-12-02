import { existsSync, readFileSync, statSync } from 'node:fs';
import {
    CLASS_EDITOR_DECORATORS,
    EXTRACTOR_VERSION,
    MODULE_PREFILTER_TOKENS,
    RACY_CLEAN_WINDOW_MS,
    ROSTER_ESCAPE_SUBSTRINGS,
} from '../constants';
import { sha256 } from '../stable-json';
import { astPropertyKey, parseModule, unwrapTypeExpressions } from './parser';
import { extractModuleBindings, ModuleBindings, resolveDecoratorBindingName } from './resolver';

export interface FileStatToken {
    ino: number;
    size: number;
    mtimeMs: number;
    ctimeMs: number;
}

export interface ScriptMetaFacts {
    uuid?: string;
    isPlugin: boolean;
    metaStat?: FileStatToken;
    metaHash?: string;
}

export interface ClassDeclarationSummary {
    localName: string;
    ccclassName: string | 'bare' | null;
    superIdent?: string;
    superIsCallExpression: boolean;
    superMember?: { object: string; property: string };
    hasUnrecognizedClassDecorator: boolean;
    unrecognizedClassDecoratorSource?: string;
    editorDecorators: {
        requireComponent?: string[];
        disallowMultiple?: boolean;
        executeInEditMode?: boolean;
        menu?: string;
    };
    node: any;
    line: number;
    column: number;
}

export interface GlobalCallSummary {
    kind: 'Enum' | 'ccenum' | 'BitMask' | 'setClassAttr' | 'setClassAlias';
    targetIdent?: string;
    objectLiteralNode?: any;
    aliasName?: string;
    line: number;
}

export interface ModuleSummary {
    filePath: string;
    contentHash: string;
    extractorVersion: string;
    meta: ScriptMetaFacts;
    skippedByPrefilter: boolean;
    hasParseErrors: boolean;
    parseErrors: string[];
    hasRosterEscapeSubstring: boolean;
    bindings: ModuleBindings;
    classes: ClassDeclarationSummary[];
    enums: Map<string, any>;
    constInitializers: Map<string, any>;
    globalCalls: GlobalCallSummary[];
}

interface CachedModuleEntry {
    stat: FileStatToken;
    metaStat?: FileStatToken;
    racilyClean: boolean;
    summary: ModuleSummary;
}

const moduleCache = new Map<string, CachedModuleEntry>();

export function statTokenOf(filePath: string): FileStatToken | undefined {
    try {
        const st = statSync(filePath);
        return { ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs };
    } catch {
        return undefined;
    }
}

export function sameStatToken(a: FileStatToken | undefined, b: FileStatToken | undefined): boolean {
    if (!a && !b) return true;
    if (!a || !b) return false;
    return a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

function readScriptMeta(scriptFile: string): ScriptMetaFacts {
    const metaPath = `${scriptFile}.meta`;
    const metaStat = statTokenOf(metaPath);
    if (!metaStat || !existsSync(metaPath)) {
        return { isPlugin: false };
    }
    try {
        const raw = readFileSync(metaPath, 'utf8');
        const parsed = JSON.parse(raw) as { uuid?: string; userData?: { isPlugin?: boolean } };
        return {
            uuid: typeof parsed.uuid === 'string' && parsed.uuid.trim() ? parsed.uuid.trim() : undefined,
            isPlugin: parsed.userData?.isPlugin === true,
            metaStat,
            metaHash: sha256(raw),
        };
    } catch {
        return { isPlugin: false, metaStat };
    }
}

function matchesPrefilter(content: string): boolean {
    for (const token of MODULE_PREFILTER_TOKENS) {
        if (content.includes(token)) return true;
    }
    return false;
}

function emptyBindings(): ModuleBindings {
    return {
        imports: new Map(),
        exportAllSources: [],
        reExports: new Map(),
        localExports: new Map(),
        decoratorAliases: new Map(),
        ccNamespaces: new Set(),
        decoratorNamespaces: new Set(),
        decoratorEscaped: false,
        hasUnresolvedSideEffectImport: false,
    };
}

const AST_DROP_KEYS = new Set([
    'start',
    'end',
    'tokens',
    'comments',
    'leadingComments',
    'trailingComments',
    'innerComments',
    'extra',
]);

/**
 * Strip heavy Babel AST metadata (byte offsets, comments, tokens, extra) and non-constructor
 * method bodies from retained AST nodes so in-memory caches hold only compact metadata IR.
 */
function stripAstForMetadata(node: any): any {
    if (node === null || node === undefined || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map(stripAstForMetadata);
    const out: Record<string, any> = {};
    const isRegularClassMethod = node.type === 'ClassMethod' && node.kind === 'method';
    for (const [key, value] of Object.entries(node)) {
        if (AST_DROP_KEYS.has(key)) continue;
        if (key === 'loc') {
            if (value && typeof value === 'object' && (value as any).start) {
                out.loc = {
                    start: {
                        line: (value as any).start.line,
                        column: (value as any).start.column,
                    },
                };
            }
            continue;
        }
        if (isRegularClassMethod && (key === 'body' || key === 'params')) {
            out[key] = key === 'params' ? [] : null;
            continue;
        }
        out[key] = stripAstForMetadata(value);
    }
    return out;
}

function extractClassSummary(classNode: any, bindings: ModuleBindings): ClassDeclarationSummary {
    const localName: string = classNode.id?.name ?? '';
    let ccclassName: string | 'bare' | null = null;
    let hasUnrecognizedClassDecorator = false;
    let unrecognizedClassDecoratorSource: string | undefined;
    const editorDecorators: ClassDeclarationSummary['editorDecorators'] = {};

    for (const dec of classNode.decorators ?? []) {
        const expr = unwrapTypeExpressions(dec.expression);
        const isCall = expr?.type === 'CallExpression';
        const callee = isCall ? expr.callee : expr;
        const args: any[] = isCall ? (expr.arguments ?? []) : [];
        const resolved = resolveDecoratorBindingName(callee, bindings);

        if (resolved.kind !== 'cc') {
            hasUnrecognizedClassDecorator = true;
            if (resolved.kind === 'external') {
                const imp = bindings.imports.get(resolved.name);
                unrecognizedClassDecoratorSource = imp?.source ?? resolved.name;
            }
            continue;
        }

        if (resolved.name === 'ccclass') {
            if (isCall && args.length > 0 && args[0]?.type === 'StringLiteral') {
                ccclassName = args[0].value;
            } else if (!isCall || args.length === 0) {
                ccclassName = 'bare';
            } else {
                hasUnrecognizedClassDecorator = true;
            }
            continue;
        }

        if (CLASS_EDITOR_DECORATORS.has(resolved.name)) {
            if (resolved.name === 'disallowMultiple') {
                editorDecorators.disallowMultiple = true;
            } else if (resolved.name === 'executeInEditMode') {
                editorDecorators.executeInEditMode = true;
            } else if (resolved.name === 'menu' && isCall && args[0]?.type === 'StringLiteral') {
                editorDecorators.menu = args[0].value;
            } else if (resolved.name === 'requireComponent' && isCall) {
                const reqs = editorDecorators.requireComponent ?? [];
                for (const arg of args) {
                    const inner = unwrapTypeExpressions(arg);
                    if (inner?.type === 'Identifier') reqs.push(inner.name);
                }
                if (reqs.length > 0) editorDecorators.requireComponent = reqs;
            }
            continue;
        }

        hasUnrecognizedClassDecorator = true;
    }

    const superExpr = unwrapTypeExpressions(classNode.superClass);
    let superIdent: string | undefined;
    let superIsCallExpression = false;
    let superMember: { object: string; property: string } | undefined;

    if (superExpr) {
        if (superExpr.type === 'Identifier') {
            superIdent = superExpr.name;
        } else if (superExpr.type === 'MemberExpression' && !superExpr.computed) {
            const obj = unwrapTypeExpressions(superExpr.object);
            const prop = astPropertyKey(superExpr.property);
            if (obj?.type === 'Identifier' && prop) {
                superMember = { object: obj.name, property: prop };
            } else {
                superIsCallExpression = true;
            }
        } else {
            superIsCallExpression = true;
        }
    }

    return {
        localName,
        ccclassName,
        superIdent,
        superIsCallExpression,
        superMember,
        hasUnrecognizedClassDecorator,
        unrecognizedClassDecoratorSource,
        editorDecorators,
        node: stripAstForMetadata(classNode),
        line: classNode.loc?.start?.line ?? 1,
        column: (classNode.loc?.start?.column ?? 0) + 1,
    };
}

function collectGlobalCalls(ast: any, bindings: ModuleBindings): GlobalCallSummary[] {
    const calls: GlobalCallSummary[] = [];

    const resolveCcCallee = (callee: any): string | undefined => {
        const expr = unwrapTypeExpressions(callee);
        if (!expr) return undefined;
        if (expr.type === 'Identifier') {
            const imp = bindings.imports.get(expr.name);
            if (imp && imp.source === 'cc' && !imp.isNamespace) return imp.imported;
            return expr.name;
        }
        if (expr.type === 'MemberExpression' && !expr.computed) {
            return astPropertyKey(expr.property);
        }
        return undefined;
    };

    const visit = (node: any): void => {
        if (!node || typeof node !== 'object') return;
        if (node.type === 'CallExpression') {
            const name = resolveCcCallee(node.callee);
            const args: any[] = node.arguments ?? [];
            const line = node.loc?.start?.line ?? 1;
            if ((name === 'Enum' || name === 'ccenum' || name === 'BitMask') && args.length > 0) {
                const first = unwrapTypeExpressions(args[0]);
                if (first?.type === 'Identifier') {
                    calls.push({ kind: name, targetIdent: first.name, line });
                } else if (first?.type === 'ObjectExpression') {
                    calls.push({ kind: name, objectLiteralNode: first, line });
                }
            } else if (name === 'setClassAttr') {
                const first = unwrapTypeExpressions(args[0]);
                calls.push({ kind: 'setClassAttr', targetIdent: first?.type === 'Identifier' ? first.name : undefined, line });
            } else if (name === 'setClassAlias') {
                const first = unwrapTypeExpressions(args[0]);
                const second = unwrapTypeExpressions(args[1]);
                calls.push({
                    kind: 'setClassAlias',
                    targetIdent: first?.type === 'Identifier' ? first.name : undefined,
                    aliasName: second?.type === 'StringLiteral' ? second.value : undefined,
                    line,
                });
            }
        }
        for (const [key, value] of Object.entries(node)) {
            if (key === 'loc' || key === 'start' || key === 'end' || key === 'comments' || key === 'tokens') continue;
            if (Array.isArray(value)) value.forEach(visit);
            else if (value && typeof value === 'object') visit(value);
        }
    };

    visit(ast?.program);
    return calls;
}

export function extractModuleSummaryPure(
    filePath: string,
    content: string,
    meta: ScriptMetaFacts,
    forceParse = false,
): ModuleSummary {
    const contentHash = sha256(content);
    const hasRosterEscapeSubstring = ROSTER_ESCAPE_SUBSTRINGS.some(token => content.includes(token));

    if (!forceParse && !matchesPrefilter(content)) {
        return {
            filePath,
            contentHash,
            extractorVersion: EXTRACTOR_VERSION,
            meta,
            skippedByPrefilter: true,
            hasParseErrors: false,
            parseErrors: [],
            hasRosterEscapeSubstring: false,
            bindings: emptyBindings(),
            classes: [],
            enums: new Map(),
            constInitializers: new Map(),
            globalCalls: [],
        };
    }

    const parsed = parseModule(content, filePath);
    if (!parsed.ast) {
        return {
            filePath,
            contentHash,
            extractorVersion: EXTRACTOR_VERSION,
            meta,
            skippedByPrefilter: false,
            hasParseErrors: true,
            parseErrors: parsed.errors,
            hasRosterEscapeSubstring,
            bindings: emptyBindings(),
            classes: [],
            enums: new Map(),
            constInitializers: new Map(),
            globalCalls: [],
        };
    }

    const bindings = extractModuleBindings(parsed.ast);
    const classes: ClassDeclarationSummary[] = [];
    const enums = new Map<string, any>();
    const constInitializers = new Map<string, any>();
    const body: any[] = parsed.ast.program?.body ?? [];

    for (const stmt of body) {
        const inner =
            stmt.type === 'ExportNamedDeclaration' || stmt.type === 'ExportDefaultDeclaration'
                ? stmt.declaration
                : stmt;
        if (!inner) continue;
        if (inner.type === 'ClassDeclaration') {
            classes.push(extractClassSummary(inner, bindings));
        } else if (inner.type === 'TSEnumDeclaration' && inner.id?.name) {
            enums.set(inner.id.name, stripAstForMetadata(inner));
        } else if (inner.type === 'VariableDeclaration' && inner.kind === 'const') {
            for (const decl of inner.declarations ?? []) {
                if (decl.id?.type === 'Identifier' && decl.init) {
                    constInitializers.set(decl.id.name, stripAstForMetadata(decl.init));
                }
            }
        }
    }

    const globalCalls = collectGlobalCalls(parsed.ast, bindings);

    return {
        filePath,
        contentHash,
        extractorVersion: EXTRACTOR_VERSION,
        meta,
        skippedByPrefilter: false,
        hasParseErrors: parsed.hasErrors,
        parseErrors: parsed.errors,
        hasRosterEscapeSubstring,
        bindings,
        classes,
        enums,
        constInitializers,
        globalCalls,
    };
}

export function readModuleSummaryCached(
    filePath: string,
    options: { forceParse?: boolean; useCache?: boolean } = {},
): ModuleSummary | undefined {
    const stat = statTokenOf(filePath);
    if (!stat) {
        moduleCache.delete(filePath);
        return undefined;
    }

    const metaStat = statTokenOf(`${filePath}.meta`);
    const useCache = options.useCache !== false;
    const cached = useCache ? moduleCache.get(filePath) : undefined;

    if (cached && sameStatToken(cached.stat, stat) && sameStatToken(cached.metaStat, metaStat)) {
        if (!options.forceParse || !cached.summary.skippedByPrefilter) {
            if (!cached.racilyClean) {
                return cached.summary;
            }
            const currentBytes = readFileSync(filePath, 'utf8');
            const currentHash = sha256(currentBytes);
            if (currentHash === cached.summary.contentHash) {
                if (Date.now() - stat.mtimeMs >= RACY_CLEAN_WINDOW_MS) {
                    cached.racilyClean = false;
                }
                return cached.summary;
            }
            const freshMeta = readScriptMeta(filePath);
            const freshSummary = extractModuleSummaryPure(filePath, currentBytes, freshMeta, options.forceParse);
            const populatedAt = Date.now();
            moduleCache.set(filePath, {
                stat,
                metaStat: freshMeta.metaStat,
                racilyClean: Math.abs(populatedAt - stat.mtimeMs) < RACY_CLEAN_WINDOW_MS,
                summary: freshSummary,
            });
            return freshSummary;
        }
    }

    const content = readFileSync(filePath, 'utf8');
    const meta = readScriptMeta(filePath);
    const summary = extractModuleSummaryPure(filePath, content, meta, options.forceParse);
    if (useCache) {
        const populatedAt = Date.now();
        moduleCache.set(filePath, {
            stat,
            metaStat: meta.metaStat,
            racilyClean: Math.abs(populatedAt - stat.mtimeMs) < RACY_CLEAN_WINDOW_MS,
            summary,
        });
    }
    return summary;
}

export function clearModuleSummaryCache(): void {
    moduleCache.clear();
}

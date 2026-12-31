import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { SCRIPT_FILE_EXTENSIONS } from '../constants';
import { sha256, stableJson } from '../stable-json';
import { astPropertyKey, unwrapTypeExpressions } from './parser';

export interface TsConfigPathRule {
    prefix: string;
    suffix: string;
    targets: { prefix: string; suffix: string }[];
}

export interface ModuleResolverConfig {
    projectPath: string;
    baseUrl?: string;
    paths: TsConfigPathRule[];
    importMap: Record<string, string>;
    configHash: string;
}

export type ResolvedModuleTarget =
    | { kind: 'cc' }
    | { kind: 'file'; filePath: string }
    | { kind: 'external'; specifier: string }
    | { kind: 'unresolved'; specifier: string };

export interface ImportBinding {
    source: string;
    imported: string;
    isNamespace: boolean;
}

export interface ReExportRecord {
    source: string;
    exported: string;
    imported: string;
}

export interface ModuleBindings {
    imports: Map<string, ImportBinding>;
    exportAllSources: string[];
    reExports: Map<string, ReExportRecord>;
    localExports: Map<string, string>;
    decoratorAliases: Map<string, string>;
    ccNamespaces: Set<string>;
    decoratorNamespaces: Set<string>;
    decoratorEscaped: boolean;
    decoratorEscapeReason?: string;
    hasUnresolvedSideEffectImport: boolean;
}

function stripJsonComments(text: string): string {
    return text
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:\\])\/\/.*$/gm, '$1')
        .replace(/,\s*([}\]])/g, '$1');
}

function readJsonLoose(filePath: string): Record<string, unknown> | undefined {
    if (!existsSync(filePath)) return undefined;
    try {
        return JSON.parse(stripJsonComments(readFileSync(filePath, 'utf8'))) as Record<string, unknown>;
    } catch {
        return undefined;
    }
}

function loadTsConfigChain(tsConfigPath: string, seen = new Set<string>()): { baseUrl?: string; paths: Record<string, string[]>; rawHashes: string[] } {
    const abs = resolve(tsConfigPath);
    if (seen.has(abs) || !existsSync(abs)) {
        return { paths: {}, rawHashes: [] };
    }
    seen.add(abs);
    const rawText = readFileSync(abs, 'utf8');
    const parsed = readJsonLoose(abs);
    if (!parsed) return { paths: {}, rawHashes: [sha256(rawText)] };

    let inherited: { baseUrl?: string; paths: Record<string, string[]>; rawHashes: string[] } = { paths: {}, rawHashes: [] };
    if (typeof parsed.extends === 'string') {
        const extBase = resolve(dirname(abs), parsed.extends);
        const extPath = existsSync(extBase) ? extBase : existsSync(`${extBase}.json`) ? `${extBase}.json` : undefined;
        if (extPath) {
            inherited = loadTsConfigChain(extPath, seen);
        }
    }

    const opts = (parsed.compilerOptions ?? {}) as Record<string, unknown>;
    const baseUrl = typeof opts.baseUrl === 'string' ? resolve(dirname(abs), opts.baseUrl) : inherited.baseUrl;
    const ownPaths = opts.paths && typeof opts.paths === 'object' ? (opts.paths as Record<string, string[]>) : {};
    const mergedPaths: Record<string, string[]> = { ...inherited.paths };
    for (const [pattern, targets] of Object.entries(ownPaths)) {
        if (Array.isArray(targets)) {
            mergedPaths[pattern] = targets.map(t => resolve(baseUrl ?? dirname(abs), t));
        }
    }

    return {
        baseUrl,
        paths: mergedPaths,
        rawHashes: [...inherited.rawHashes, sha256(rawText)],
    };
}

function loadProjectImportMap(projectPath: string): { imports: Record<string, string>; hash: string } {
    const candidates = [
        join(projectPath, 'import-map.json'),
        join(projectPath, 'settings/import-map.json'),
    ];
    for (const candidate of candidates) {
        const doc = readJsonLoose(candidate);
        if (doc && doc.imports && typeof doc.imports === 'object') {
            const imports: Record<string, string> = {};
            for (const [k, v] of Object.entries(doc.imports as Record<string, unknown>)) {
                if (typeof v === 'string') {
                    imports[k] = resolve(dirname(candidate), v);
                }
            }
            return { imports, hash: sha256(readFileSync(candidate, 'utf8')) };
        }
    }
    return { imports: {}, hash: '' };
}

export function loadModuleResolverConfig(projectPath: string): ModuleResolverConfig {
    const tsChain = loadTsConfigChain(join(projectPath, 'tsconfig.json'));
    const importMapInfo = loadProjectImportMap(projectPath);

    const rules: TsConfigPathRule[] = [];
    for (const [pattern, targetList] of Object.entries(tsChain.paths)) {
        const starIndex = pattern.indexOf('*');
        const prefix = starIndex === -1 ? pattern : pattern.slice(0, starIndex);
        const suffix = starIndex === -1 ? '' : pattern.slice(starIndex + 1);
        const targets = targetList.map(target => {
            const tStar = target.indexOf('*');
            return {
                prefix: tStar === -1 ? target : target.slice(0, tStar),
                suffix: tStar === -1 ? '' : target.slice(tStar + 1),
            };
        });
        rules.push({ prefix, suffix, targets });
    }

    const configHash = sha256(stableJson({
        tsHashes: tsChain.rawHashes,
        importMapHash: importMapInfo.hash,
    }));

    return {
        projectPath,
        baseUrl: tsChain.baseUrl,
        paths: rules,
        importMap: importMapInfo.imports,
        configHash,
    };
}

function resolveExactOnDiskCase(candidate: string, roots: readonly (string | undefined)[]): string {
    const absFile = resolve(candidate);
    for (const root of roots) {
        if (!root) continue;
        const absRoot = resolve(root);
        const rel = relative(absRoot, absFile);
        if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith(sep)) continue;
        const parts = rel.split(sep);
        let cur = absRoot;
        for (const part of parts) {
            try {
                const entries = readdirSync(cur);
                if (entries.includes(part)) {
                    cur = join(cur, part);
                } else {
                    const lower = part.toLowerCase();
                    const matched = entries.find(e => e.toLowerCase() === lower);
                    cur = join(cur, matched ?? part);
                }
            } catch {
                cur = join(cur, part);
            }
        }
        return cur;
    }
    const dir = dirname(absFile);
    const base = basename(absFile);
    try {
        const entries = readdirSync(dir);
        if (entries.includes(base)) return absFile;
        const lower = base.toLowerCase();
        const matched = entries.find(e => e.toLowerCase() === lower);
        return matched ? join(dir, matched) : absFile;
    } catch {
        return absFile;
    }
}

function tryResolveFileCandidate(basePath: string, roots: readonly (string | undefined)[] = []): string | undefined {
    const check = (candidate: string): string | undefined => {
        if (!existsSync(candidate)) return undefined;
        try {
            if (statSync(candidate).isFile()) return resolveExactOnDiskCase(candidate, roots);
        } catch {
            return undefined;
        }
        return undefined;
    };

    const exact = check(basePath);
    if (exact && !exact.endsWith('.d.ts')) return exact;

    for (const ext of SCRIPT_FILE_EXTENSIONS) {
        const found = check(`${basePath}${ext}`);
        if (found) return found;
    }
    for (const ext of SCRIPT_FILE_EXTENSIONS) {
        const found = check(join(basePath, `index${ext}`));
        if (found) return found;
    }
    return undefined;
}

export function resolveModuleSpecifier(
    fromFile: string,
    specifier: string,
    config: ModuleResolverConfig,
    enginePath?: string,
): ResolvedModuleTarget {
    if (specifier === 'cc' || specifier === 'cc/env' || specifier.startsWith('cc/')) {
        return { kind: 'cc' };
    }

    const roots = [config.projectPath, enginePath ? join(enginePath, 'editor', 'assets') : undefined];

    if (specifier.startsWith('db://assets/')) {
        const rel = specifier.slice('db://assets/'.length);
        const found = tryResolveFileCandidate(join(config.projectPath, 'assets', rel), roots);
        return found ? { kind: 'file', filePath: found } : { kind: 'unresolved', specifier };
    }

    if (specifier.startsWith('db://internal/') && enginePath) {
        const rel = specifier.slice('db://internal/'.length);
        const found = tryResolveFileCandidate(join(enginePath, 'editor', 'assets', rel), roots);
        return found ? { kind: 'file', filePath: found } : { kind: 'unresolved', specifier };
    }

    if (specifier.startsWith('.')) {
        const found = tryResolveFileCandidate(resolve(dirname(fromFile), specifier), roots);
        return found ? { kind: 'file', filePath: found } : { kind: 'unresolved', specifier };
    }

    if (Object.prototype.hasOwnProperty.call(config.importMap, specifier)) {
        const found = tryResolveFileCandidate(config.importMap[specifier], roots);
        if (found) return { kind: 'file', filePath: found };
    }
    for (const [prefix, targetDir] of Object.entries(config.importMap)) {
        if (prefix.endsWith('/') && specifier.startsWith(prefix)) {
            const found = tryResolveFileCandidate(join(targetDir, specifier.slice(prefix.length)), roots);
            if (found) return { kind: 'file', filePath: found };
        }
    }

    for (const rule of config.paths) {
        if (specifier.startsWith(rule.prefix) && specifier.endsWith(rule.suffix) && specifier.length >= rule.prefix.length + rule.suffix.length) {
            const wildcard = specifier.slice(rule.prefix.length, specifier.length - rule.suffix.length);
            for (const target of rule.targets) {
                const candidate = `${target.prefix}${wildcard}${target.suffix}`;
                const found = tryResolveFileCandidate(candidate, roots);
                if (found) return { kind: 'file', filePath: found };
            }
        }
    }

    if (config.baseUrl) {
        const found = tryResolveFileCandidate(join(config.baseUrl, specifier), roots);
        if (found) return { kind: 'file', filePath: found };
    }

    return { kind: 'external', specifier };
}

export function extractModuleBindings(ast: any): ModuleBindings {
    const imports = new Map<string, ImportBinding>();
    const exportAllSources: string[] = [];
    const reExports = new Map<string, ReExportRecord>();
    const localExports = new Map<string, string>();
    const decoratorAliases = new Map<string, string>();
    const ccNamespaces = new Set<string>();
    const decoratorNamespaces = new Set<string>();
    let decoratorEscaped = false;
    let decoratorEscapeReason: string | undefined;
    let hasUnresolvedSideEffectImport = false;

    const programBody: any[] = ast?.program?.body ?? [];

    for (const stmt of programBody) {
        if (stmt.type === 'ImportDeclaration') {
            if (stmt.importKind === 'type') continue;
            const source: string = stmt.source?.value ?? '';
            if (!stmt.specifiers || stmt.specifiers.length === 0) {
                if (source && source !== 'cc' && !source.startsWith('cc/')) {
                    hasUnresolvedSideEffectImport = true;
                }
                continue;
            }
            for (const spec of stmt.specifiers) {
                if (spec.importKind === 'type') continue;
                const localName: string = spec.local?.name;
                if (!localName) continue;
                if (spec.type === 'ImportNamespaceSpecifier') {
                    imports.set(localName, { source, imported: '*', isNamespace: true });
                    if (source === 'cc') ccNamespaces.add(localName);
                } else if (spec.type === 'ImportDefaultSpecifier') {
                    imports.set(localName, { source, imported: 'default', isNamespace: false });
                } else if (spec.type === 'ImportSpecifier') {
                    const imported = astPropertyKey(spec.imported) ?? localName;
                    imports.set(localName, { source, imported, isNamespace: false });
                    if (source === 'cc' && imported === '_decorator') {
                        decoratorNamespaces.add(localName);
                    }
                }
            }
        } else if (stmt.type === 'ExportAllDeclaration') {
            if (stmt.exportKind !== 'type' && stmt.source?.value) {
                exportAllSources.push(stmt.source.value);
            }
        } else if (stmt.type === 'ExportNamedDeclaration') {
            if (stmt.exportKind === 'type') continue;
            if (stmt.source?.value) {
                for (const spec of stmt.specifiers ?? []) {
                    if (spec.exportKind === 'type') continue;
                    const exported = astPropertyKey(spec.exported);
                    const imported = astPropertyKey(spec.local);
                    if (exported && imported) {
                        reExports.set(exported, { source: stmt.source.value, exported, imported });
                    }
                }
            } else if (stmt.declaration) {
                const decl = stmt.declaration;
                if ((decl.type === 'ClassDeclaration' || decl.type === 'FunctionDeclaration' || decl.type === 'TSEnumDeclaration') && decl.id?.name) {
                    localExports.set(decl.id.name, decl.id.name);
                } else if (decl.type === 'VariableDeclaration') {
                    for (const d of decl.declarations ?? []) {
                        if (d.id?.type === 'Identifier') {
                            localExports.set(d.id.name, d.id.name);
                        }
                    }
                }
            } else {
                for (const spec of stmt.specifiers ?? []) {
                    if (spec.exportKind === 'type') continue;
                    const exported = astPropertyKey(spec.exported);
                    const local = astPropertyKey(spec.local);
                    if (exported && local) {
                        localExports.set(exported, local);
                    }
                }
            }
        } else if (stmt.type === 'ExportDefaultDeclaration') {
            const decl = stmt.declaration;
            if (decl?.type === 'ClassDeclaration' && decl.id?.name) {
                localExports.set('default', decl.id.name);
            } else if (decl?.type === 'Identifier') {
                localExports.set('default', decl.name);
            }
        }
    }

    const isDecoratorObjectRef = (node: any): boolean => {
        const expr = unwrapTypeExpressions(node);
        if (!expr) return false;
        if (expr.type === 'Identifier' && decoratorNamespaces.has(expr.name)) return true;
        if (expr.type === 'MemberExpression' && !expr.computed) {
            const obj = unwrapTypeExpressions(expr.object);
            const prop = astPropertyKey(expr.property);
            if (prop === '_decorator' && obj?.type === 'Identifier' && (ccNamespaces.has(obj.name) || obj.name === 'cc')) {
                return true;
            }
        }
        return false;
    };

    const allowedIdentNodes = new Set<any>();

    for (const stmt of programBody) {
        const varDecl = stmt.type === 'VariableDeclaration'
            ? stmt
            : stmt.type === 'ExportNamedDeclaration' && stmt.declaration?.type === 'VariableDeclaration'
                ? stmt.declaration
                : null;
        if (!varDecl) continue;
        for (const decl of varDecl.declarations ?? []) {
            if (!isDecoratorObjectRef(decl.init)) continue;
            if (decl.id?.type === 'ObjectPattern') {
                markSubtreeAllowed(decl.init, allowedIdentNodes);
                for (const prop of decl.id.properties ?? []) {
                    if (prop.type === 'RestElement') {
                        decoratorEscaped = true;
                        decoratorEscapeReason = 'Rest destructuring of _decorator';
                        continue;
                    }
                    if (prop.type === 'ObjectProperty' && !prop.computed && prop.value?.type === 'Identifier') {
                        const key = astPropertyKey(prop.key);
                        if (key) {
                            decoratorAliases.set(prop.value.name, key);
                            allowedIdentNodes.add(prop.value);
                            allowedIdentNodes.add(prop.key);
                        }
                    } else {
                        decoratorEscaped = true;
                        decoratorEscapeReason = 'Non-static destructuring of _decorator';
                    }
                }
            } else {
                decoratorEscaped = true;
                decoratorEscapeReason = 'Non-destructuring aliasing of _decorator';
            }
        }
    }

    // Walk AST to enforce closed whitelist on _decorator and ccclass bindings
    const trackedDecoratorNames = new Set<string>([...decoratorNamespaces, ...decoratorAliases.keys()]);
    if (trackedDecoratorNames.size > 0 && !decoratorEscaped) {
        const inspectUsage = (node: any, parent: any, parentKey: string | undefined): void => {
            if (!node || typeof node !== 'object' || decoratorEscaped) return;
            if (node.type === 'ImportDeclaration') return;

            if (node.type === 'Decorator') {
                const expr = unwrapTypeExpressions(node.expression);
                if (expr?.type === 'CallExpression') {
                    markDecoratorCalleeAllowed(expr.callee, allowedIdentNodes);
                    for (const arg of expr.arguments ?? []) {
                        inspectUsage(arg, expr, 'arguments');
                    }
                } else {
                    markDecoratorCalleeAllowed(expr, allowedIdentNodes);
                }
                return;
            }

            if (node.type === 'Identifier' && trackedDecoratorNames.has(node.name) && !allowedIdentNodes.has(node)) {
                const isPropertyKey = parent?.type === 'MemberExpression' && parentKey === 'property' && !parent.computed;
                const isObjPropKey = parent?.type === 'ObjectProperty' && parentKey === 'key' && !parent.computed;
                const isClassPropKey = (parent?.type === 'ClassProperty' || parent?.type === 'ClassMethod') && parentKey === 'key' && !parent.computed;
                const isTypeNode = parent?.type?.startsWith('TS');
                if (!isPropertyKey && !isObjPropKey && !isClassPropKey && !isTypeNode) {
                    if (decoratorNamespaces.has(node.name) && parent?.type === 'MemberExpression' && parentKey === 'object' && !parent.computed) {
                        // Allowed only if the parent MemberExpression itself is consumed in an allowed decorator position.
                        return;
                    }
                    decoratorEscaped = true;
                    decoratorEscapeReason = `Decorator binding "${node.name}" used outside decorator position`;
                    return;
                }
            }

            for (const [key, value] of Object.entries(node)) {
                if (key === 'loc' || key === 'start' || key === 'end' || key === 'comments' || key === 'tokens') continue;
                if (Array.isArray(value)) {
                    for (const child of value) inspectUsage(child, node, key);
                } else if (value && typeof value === 'object') {
                    inspectUsage(value, node, key);
                }
            }
        };

        for (const stmt of programBody) {
            inspectUsage(stmt, ast.program, 'body');
        }
    }

    return {
        imports,
        exportAllSources,
        reExports,
        localExports,
        decoratorAliases,
        ccNamespaces,
        decoratorNamespaces,
        decoratorEscaped,
        decoratorEscapeReason,
        hasUnresolvedSideEffectImport,
    };
}

function markSubtreeAllowed(node: any, allowed: Set<any>): void {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'Identifier') allowed.add(node);
    for (const [key, value] of Object.entries(node)) {
        if (key === 'loc' || key === 'start' || key === 'end') continue;
        if (Array.isArray(value)) value.forEach(c => markSubtreeAllowed(c, allowed));
        else if (value && typeof value === 'object') markSubtreeAllowed(value, allowed);
    }
}

function markDecoratorCalleeAllowed(node: any, allowed: Set<any>): void {
    const expr = unwrapTypeExpressions(node);
    if (!expr) return;
    if (expr.type === 'Identifier') {
        allowed.add(expr);
    } else if (expr.type === 'MemberExpression' && !expr.computed) {
        markDecoratorCalleeAllowed(expr.object, allowed);
        allowed.add(expr.property);
    }
}

export function resolveDecoratorBindingName(calleeNode: any, bindings: ModuleBindings): { kind: 'cc'; name: string } | { kind: 'external'; name: string } | { kind: 'unknown' } {
    const expr = unwrapTypeExpressions(calleeNode);
    if (!expr) return { kind: 'unknown' };

    if (expr.type === 'Identifier') {
        const aliased = bindings.decoratorAliases.get(expr.name);
        if (aliased) return { kind: 'cc', name: aliased };
        const imp = bindings.imports.get(expr.name);
        if (imp && imp.source === 'cc' && !imp.isNamespace) {
            return { kind: 'cc', name: imp.imported };
        }
        return { kind: 'external', name: expr.name };
    }

    if (expr.type === 'MemberExpression' && !expr.computed) {
        const prop = astPropertyKey(expr.property);
        const obj = unwrapTypeExpressions(expr.object);
        if (prop && obj?.type === 'Identifier' && bindings.decoratorNamespaces.has(obj.name)) {
            return { kind: 'cc', name: prop };
        }
        if (prop && obj?.type === 'MemberExpression' && !obj.computed) {
            const innerProp = astPropertyKey(obj.property);
            const root = unwrapTypeExpressions(obj.object);
            if (innerProp === '_decorator' && root?.type === 'Identifier' && (bindings.ccNamespaces.has(root.name) || root.name === 'cc')) {
                return { kind: 'cc', name: prop };
            }
        }
    }

    return { kind: 'unknown' };
}

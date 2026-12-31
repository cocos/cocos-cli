import { existsSync, readdirSync } from 'node:fs';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import utils from '../../base/utils';
import { SCRIPT_FILE_EXTENSIONS } from '../constants';
import { isSubclassOf } from '../projection';
import { ClassInfo, ScriptDiagnostic } from '../types';
import { ClassDeclarationSummary, ModuleSummary, readModuleSummaryCached } from './cache';
import { ModuleResolverConfig, resolveModuleSpecifier } from './resolver';

export interface LinkedClassRecord {
    cid: string;
    cidAliases: string[];
    name: string;
    filePath: string;
    dbUrl: string;
    isInternal: boolean;
    summary: ClassDeclarationSummary;
    moduleSummary: ModuleSummary;
    baseCid: string | null;
    baseFilePath?: string;
    baseClassLocalName?: string;
    isComponent: boolean;
    isAsset: boolean;
    isValueType: boolean;
    openReason?: string;
}

export interface ProjectRoster {
    modules: Map<string, ModuleSummary>;
    classesByCid: Map<string, LinkedClassRecord>;
    classesByFileAndLocal: Map<string, LinkedClassRecord>;
    registeredEnumKeys: Set<string>;
    registeredBitMaskKeys: Set<string>;
    setClassAttrTargets: Set<string>;
    hasGlobalSetClassAttr: boolean;
    rosterOpen: boolean;
    rosterOpenReasons: string[];
    diagnostics: ScriptDiagnostic[];
}

interface InternalScriptsMemo {
    enginePath: string;
    files: string[];
}

let internalScriptsMemo: InternalScriptsMemo | undefined;

export function collectScriptFiles(rootDir: string): string[] {
    if (!existsSync(rootDir)) return [];
    const results: string[] = [];
    const stack = [rootDir];
    while (stack.length > 0) {
        const current = stack.pop()!;
        let entries;
        try {
            entries = readdirSync(current, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const entry of entries) {
            if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
            const fullPath = join(current, entry.name);
            if (entry.isDirectory()) {
                stack.push(fullPath);
            } else if (entry.isFile()) {
                const lower = entry.name.toLowerCase();
                if (lower.endsWith('.d.ts')) continue;
                if (SCRIPT_FILE_EXTENSIONS.has(extname(lower))) {
                    results.push(fullPath);
                }
            }
        }
    }
    results.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return results;
}

export function collectEngineInternalScripts(enginePath?: string): string[] {
    if (!enginePath) return [];
    if (internalScriptsMemo && internalScriptsMemo.enginePath === enginePath) {
        return internalScriptsMemo.files;
    }
    const files = collectScriptFiles(join(enginePath, 'editor', 'assets'));
    internalScriptsMemo = { enginePath, files };
    return files;
}

function isWithinDir(rel: string): boolean {
    return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}

export function toScriptDbUrl(filePath: string, projectPath: string, enginePath?: string): string {
    const assetsRoot = resolve(projectPath, 'assets');
    const relProject = relative(assetsRoot, resolve(filePath));
    if (isWithinDir(relProject)) {
        return `db://assets/${relProject.replace(/\\/g, '/')}`;
    }
    if (enginePath) {
        const internalRoot = resolve(enginePath, 'editor', 'assets');
        const relInternal = relative(internalRoot, resolve(filePath));
        if (isWithinDir(relInternal)) {
            return `db://internal/${relInternal.replace(/\\/g, '/')}`;
        }
    }
    return `file://${resolve(filePath)}`;
}

export function resolveExportedSymbol(
    filePath: string,
    exportedName: string,
    modules: Map<string, ModuleSummary>,
    resolverConfig: ModuleResolverConfig,
    enginePath?: string,
    visited = new Set<string>(),
): { filePath: string; localName: string } | { kind: 'cc'; name: string } | { kind: 'external'; specifier: string } | undefined {
    const key = `${filePath}#${exportedName}`;
    if (visited.has(key)) return undefined;
    visited.add(key);

    let mod = modules.get(filePath);
    if (!mod || mod.skippedByPrefilter) {
        const forced = readModuleSummaryCached(filePath, { forceParse: true });
        if (forced) {
            modules.set(filePath, forced);
            mod = forced;
        }
    }
    if (!mod) return undefined;

    const local = mod.bindings.localExports.get(exportedName);
    if (local) {
        return { filePath, localName: local };
    }

    const reExp = mod.bindings.reExports.get(exportedName);
    if (reExp) {
        const target = resolveModuleSpecifier(filePath, reExp.source, resolverConfig, enginePath);
        if (target.kind === 'cc') return { kind: 'cc', name: reExp.imported };
        if (target.kind === 'external') return { kind: 'external', specifier: target.specifier };
        if (target.kind === 'file') {
            return resolveExportedSymbol(target.filePath, reExp.imported, modules, resolverConfig, enginePath, visited);
        }
        return undefined;
    }

    for (const starSource of mod.bindings.exportAllSources) {
        const target = resolveModuleSpecifier(filePath, starSource, resolverConfig, enginePath);
        if (target.kind === 'file') {
            const found = resolveExportedSymbol(target.filePath, exportedName, modules, resolverConfig, enginePath, visited);
            if (found) return found;
        }
    }

    return undefined;
}

export function resolveIdentifierOrigin(
    filePath: string,
    identName: string,
    modules: Map<string, ModuleSummary>,
    resolverConfig: ModuleResolverConfig,
    enginePath?: string,
): { kind: 'cc'; name: string } | { kind: 'local'; filePath: string; localName: string } | { kind: 'external'; specifier: string } | { kind: 'unresolved' } {
    const mod = modules.get(filePath);
    if (!mod) return { kind: 'unresolved' };

    const imp = mod.bindings.imports.get(identName);
    if (!imp) {
        return { kind: 'local', filePath, localName: identName };
    }

    const target = resolveModuleSpecifier(filePath, imp.source, resolverConfig, enginePath);
    if (target.kind === 'cc') {
        return { kind: 'cc', name: imp.isNamespace ? '*' : imp.imported };
    }
    if (target.kind === 'external') {
        return { kind: 'external', specifier: target.specifier };
    }
    if (target.kind === 'file') {
        const resolved = resolveExportedSymbol(target.filePath, imp.imported, modules, resolverConfig, enginePath);
        if (!resolved) return { kind: 'unresolved' };
        if ('kind' in resolved) return resolved;
        return { kind: 'local', filePath: resolved.filePath, localName: resolved.localName };
    }
    return { kind: 'unresolved' };
}

function resolveBuiltinCidByName(name: string, builtinClasses: Readonly<Record<string, ClassInfo>>): string | undefined {
    const ccPrefixed = `cc.${name}`;
    if (builtinClasses[ccPrefixed]) return ccPrefixed;
    if (builtinClasses[name]) return name;
    for (const cls of Object.values(builtinClasses)) {
        if (cls.short === name || cls.name === name) return cls.cid;
    }
    return undefined;
}

export function buildProjectRoster(
    projectPath: string,
    builtinClasses: Readonly<Record<string, ClassInfo>>,
    resolverConfig: ModuleResolverConfig,
    options: { enginePath?: string; tier0Available: boolean; useCache?: boolean } = { tier0Available: true },
): ProjectRoster {
    const modules = new Map<string, ModuleSummary>();
    const projectFiles = collectScriptFiles(join(projectPath, 'assets'));
    const internalFiles = collectEngineInternalScripts(options.enginePath);
    const internalFileSet = new Set(internalFiles.map(f => resolve(f)));

    const rosterOpenReasons: string[] = [];
    const registeredEnumKeys = new Set<string>();
    const registeredBitMaskKeys = new Set<string>();
    const setClassAttrTargets = new Set<string>();
    let hasGlobalSetClassAttr = false;
    const diagnostics: ScriptDiagnostic[] = [];

    for (const file of [...projectFiles, ...internalFiles]) {
        const summary = readModuleSummaryCached(file, { useCache: options.useCache });
        if (!summary) continue;
        modules.set(file, summary);

        const isInternal = internalFileSet.has(resolve(file));
        if (!isInternal) {
            if (summary.bindings.decoratorEscaped) {
                rosterOpenReasons.push(`${relative(projectPath, file)}: ${summary.bindings.decoratorEscapeReason}`);
            }
            if (summary.hasRosterEscapeSubstring) {
                rosterOpenReasons.push(`${relative(projectPath, file)}: dynamic class registration API detected`);
            }
            if (summary.meta.isPlugin && !summary.skippedByPrefilter) {
                rosterOpenReasons.push(`${relative(projectPath, file)}: global plugin script may register or mutate classes`);
            }
        }

        for (const call of summary.globalCalls) {
            if (call.kind === 'Enum' || call.kind === 'ccenum') {
                if (call.targetIdent) {
                    const origin = resolveIdentifierOrigin(file, call.targetIdent, modules, resolverConfig, options.enginePath);
                    if (origin.kind === 'local') {
                        registeredEnumKeys.add(`${origin.filePath}#${origin.localName}`);
                    }
                }
            } else if (call.kind === 'BitMask') {
                if (call.targetIdent) {
                    const origin = resolveIdentifierOrigin(file, call.targetIdent, modules, resolverConfig, options.enginePath);
                    if (origin.kind === 'local') {
                        registeredBitMaskKeys.add(`${origin.filePath}#${origin.localName}`);
                    }
                }
            } else if (call.kind === 'setClassAttr' && !isInternal) {
                if (call.targetIdent) {
                    const origin = resolveIdentifierOrigin(file, call.targetIdent, modules, resolverConfig, options.enginePath);
                    if (origin.kind === 'local') {
                        setClassAttrTargets.add(`${origin.filePath}#${origin.localName}`);
                    } else {
                        hasGlobalSetClassAttr = true;
                    }
                } else {
                    hasGlobalSetClassAttr = true;
                }
            }
        }

        for (const cls of summary.classes) {
            if (!isInternal && cls.hasUnrecognizedClassDecorator && cls.unrecognizedClassDecoratorSource) {
                const target = resolveModuleSpecifier(file, cls.unrecognizedClassDecoratorSource, resolverConfig, options.enginePath);
                if (target.kind === 'external') {
                    rosterOpenReasons.push(
                        `${relative(projectPath, file)}:${cls.line}: class decorator from external package "${target.specifier}"`,
                    );
                }
            }
        }
    }

    // Index all raw class declarations by (filePath#localName) to resolve inheritance before CID assignment.
    const declByKey = new Map<string, { filePath: string; summary: ClassDeclarationSummary; mod: ModuleSummary }>();
    for (const [filePath, mod] of modules) {
        for (const cls of mod.classes) {
            if (cls.localName) {
                declByKey.set(`${filePath}#${cls.localName}`, { filePath, summary: cls, mod });
            }
        }
    }

    const baseInfoCache = new Map<string, {
        rootBuiltinCid: string | null;
        directBaseCid?: string;
        directBaseKey?: string;
        openReason?: string;
    }>();

    const resolveInheritance = (key: string, stack = new Set<string>()): {
        rootBuiltinCid: string | null;
        directBaseCid?: string;
        directBaseKey?: string;
        openReason?: string;
    } => {
        const cached = baseInfoCache.get(key);
        if (cached) return cached;
        if (stack.has(key)) {
            return { rootBuiltinCid: null, openReason: 'Inheritance cycle' };
        }
        const entry = declByKey.get(key);
        if (!entry) {
            return { rootBuiltinCid: null, openReason: `Unresolved class ${key}` };
        }
        stack.add(key);

        const cls = entry.summary;
        let result: { rootBuiltinCid: string | null; directBaseCid?: string; directBaseKey?: string; openReason?: string };

        if (cls.superIsCallExpression) {
            result = { rootBuiltinCid: null, openReason: 'Dynamic superclass expression' };
        } else if (cls.superMember) {
            if (cls.superMember.object === 'cc' || entry.mod.bindings.ccNamespaces.has(cls.superMember.object)) {
                const builtinCid = resolveBuiltinCidByName(cls.superMember.property, builtinClasses) ?? `cc.${cls.superMember.property}`;
                result = { rootBuiltinCid: builtinCid, directBaseCid: builtinCid };
            } else {
                result = { rootBuiltinCid: null, openReason: `Dynamic member superclass ${cls.superMember.object}.${cls.superMember.property}` };
            }
        } else if (cls.superIdent) {
            const origin = resolveIdentifierOrigin(entry.filePath, cls.superIdent, modules, resolverConfig, options.enginePath);
            if (origin.kind === 'cc') {
                const builtinCid = resolveBuiltinCidByName(origin.name, builtinClasses) ?? `cc.${origin.name}`;
                result = { rootBuiltinCid: builtinCid, directBaseCid: builtinCid };
            } else if (origin.kind === 'external') {
                result = { rootBuiltinCid: null, openReason: `External superclass from "${origin.specifier}"` };
            } else if (origin.kind === 'local') {
                const parentKey = `${origin.filePath}#${origin.localName}`;
                if (declByKey.has(parentKey)) {
                    const parentRes = resolveInheritance(parentKey, stack);
                    result = {
                        rootBuiltinCid: parentRes.rootBuiltinCid,
                        directBaseKey: parentKey,
                        openReason: parentRes.openReason,
                    };
                } else {
                    result = { rootBuiltinCid: null, openReason: `Unresolved superclass ${cls.superIdent}` };
                }
            } else {
                result = { rootBuiltinCid: null, openReason: `Unresolved superclass ${cls.superIdent}` };
            }
        } else {
            result = { rootBuiltinCid: null };
        }

        stack.delete(key);
        baseInfoCache.set(key, result);
        return result;
    };

    const classesByCid = new Map<string, LinkedClassRecord>();
    const classesByFileAndLocal = new Map<string, LinkedClassRecord>();

    // Strict class.ts:164-226 CID allocation per module
    for (const [filePath, mod] of modules) {
        const isInternal = internalFileSet.has(resolve(filePath));
        let componentSlotUsed = false;
        const scriptStem = basename(filePath, extname(filePath));
        const dbUrl = toScriptDbUrl(filePath, projectPath, options.enginePath);

        for (const cls of mod.classes) {
            if (cls.ccclassName === null) continue;
            const key = `${filePath}#${cls.localName}`;
            const inh = resolveInheritance(key);

            let isComponent = false;
            let isAsset = false;
            let isValueType = false;
            let openReason = inh.openReason;

            if (inh.rootBuiltinCid) {
                if (inh.rootBuiltinCid === 'cc.Component') {
                    isComponent = true;
                } else if (options.tier0Available && builtinClasses[inh.rootBuiltinCid]) {
                    isComponent = isSubclassOf(builtinClasses, inh.rootBuiltinCid, 'cc.Component');
                    isAsset = isSubclassOf(builtinClasses, inh.rootBuiltinCid, 'cc.Asset');
                    isValueType = isSubclassOf(builtinClasses, inh.rootBuiltinCid, 'cc.ValueType');
                } else if (!options.tier0Available) {
                    openReason = openReason ?? `Tier 0 unavailable; cannot determine whether ${inh.rootBuiltinCid} extends cc.Component`;
                }
            }

            if (cls.hasUnrecognizedClassDecorator) {
                openReason = openReason ?? 'Unrecognized class decorator';
            }
            if (mod.hasParseErrors) {
                openReason = openReason ?? 'Module parsed with syntax error recovery';
            }
            if (hasGlobalSetClassAttr || setClassAttrTargets.has(key)) {
                openReason = openReason ?? 'Class modified by setClassAttr';
            }

            const className = cls.ccclassName === 'bare'
                ? (isComponent ? scriptStem : cls.localName)
                : cls.ccclassName;

            if (isComponent) {
                if (componentSlotUsed) {
                    if (!isInternal) {
                        diagnostics.push({
                            file: filePath,
                            line: cls.line,
                            column: cls.column,
                            code: 'DUPLICATE_COMPONENT',
                            severity: 'error',
                            className,
                            message: `Multiple @ccclass Component subclasses in one module (${scriptStem}); engine triggers error 3615 and ignores "${className}".`,
                        });
                    }
                    continue;
                }
                componentSlotUsed = true;
            }

            let cid: string;
            if (isComponent && !mod.meta.isPlugin) {
                if (mod.meta.uuid) {
                    cid = utils.UUID.compressUUID(mod.meta.uuid, false);
                } else {
                    cid = className || scriptStem;
                    openReason = openReason ?? 'Script .meta UUID is missing; component CID cannot be proven';
                }
            } else {
                cid = className || cls.localName;
            }
            if (!cid) continue;

            const record: LinkedClassRecord = {
                cid,
                cidAliases: [],
                name: className,
                filePath,
                dbUrl,
                isInternal,
                summary: cls,
                moduleSummary: mod,
                baseCid: inh.directBaseCid ?? null,
                baseFilePath: inh.directBaseKey ? declByKey.get(inh.directBaseKey)?.filePath : undefined,
                baseClassLocalName: inh.directBaseKey ? declByKey.get(inh.directBaseKey)?.summary.localName : undefined,
                isComponent,
                isAsset,
                isValueType,
                openReason,
            };

            classesByCid.set(cid, record);
            if (cls.localName) {
                classesByFileAndLocal.set(key, record);
            }
        }
    }

    // Wire direct user-class baseCid and setClassAlias entries
    for (const record of classesByCid.values()) {
        if (!record.baseCid && record.baseFilePath && record.baseClassLocalName) {
            const parent = classesByFileAndLocal.get(`${record.baseFilePath}#${record.baseClassLocalName}`);
            if (parent) {
                record.baseCid = parent.cid;
            } else {
                record.openReason = record.openReason ?? `Base class "${record.baseClassLocalName}" is not registered with @ccclass`;
            }
        }
    }

    for (const [filePath, mod] of modules) {
        for (const call of mod.globalCalls) {
            if (call.kind === 'setClassAlias' && call.targetIdent && call.aliasName) {
                const origin = resolveIdentifierOrigin(filePath, call.targetIdent, modules, resolverConfig, options.enginePath);
                if (origin.kind === 'local') {
                    const target = classesByFileAndLocal.get(`${origin.filePath}#${origin.localName}`);
                    if (target && !target.cidAliases.includes(call.aliasName) && target.cid !== call.aliasName) {
                        target.cidAliases.push(call.aliasName);
                    }
                }
            }
        }
    }

    return {
        modules,
        classesByCid,
        classesByFileAndLocal,
        registeredEnumKeys,
        registeredBitMaskKeys,
        setClassAttrTargets,
        hasGlobalSetClassAttr,
        rosterOpen: rosterOpenReasons.length > 0,
        rosterOpenReasons,
        diagnostics,
    };
}

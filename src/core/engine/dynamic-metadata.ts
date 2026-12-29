import { readFileSync } from 'fs';
import path from 'path';
import lodash from 'lodash';
import type { ICocosConfigurationPropertySchema } from '../configuration/script/metadata';
import { objectSchema, translateMetadataText } from '../configuration/script/metadata';
import type { IEngineConfig } from './@types/config';
import type { IFeatureItem, IModuleItem, ModuleRenderConfig } from './@types/modules';

type Primitive = string | number | boolean;
type FlagValue = boolean | number;
// The backend can read raw defaults without loading the engine pack.
type TranslateDisplayText = (value: string) => string;

export interface IEngineDynamicMetadataSchemas {
    includeModules: ICocosConfigurationPropertySchema;
    flagProperties: Record<string, ICocosConfigurationPropertySchema>;
    flagsObject: ICocosConfigurationPropertySchema;
    macroProperties: Record<string, ICocosConfigurationPropertySchema>;
}

export interface IEngineDynamicConfigDefaults {
    includeModules: string[];
    flags: Record<string, FlagValue>;
    macroConfig: Record<string, Primitive>;
}

export interface IEngineDynamicConfigOptions {
    engineRoot: string;
    fallbackConfig: Pick<IEngineConfig, 'includeModules' | 'flags' | 'macroConfig'>;
}

interface DisplayFields {
    label?: string;
    description?: string;
}

interface IFeatureDescriptor extends DisplayFields {
    id: string;
    default: boolean;
    flags: IFlagDescriptor[];
}

interface IFlagDescriptor extends DisplayFields {
    key: string;
    default: FlagValue;
}

export interface IMacroDescriptor {
    key: string;
    descriptions: { en?: string; zh?: string };
    default: Primitive;
}

const ENGINE_RENDER_CONFIG_PATH = path.join('editor', 'engine-features', 'render-config.json');
const ENGINE_MACRO_SOURCE_PATH = path.join('cocos', 'core', 'platform', 'macro.ts');

let cachedTsModule: typeof import('typescript') | undefined;

function getTypeScript(): typeof import('typescript') {
    if (!cachedTsModule) {
        cachedTsModule = require('typescript') as typeof import('typescript');
    }
    return cachedTsModule;
}

const computedMacroDescriptorsCache = new Map<string, IMacroDescriptor[]>();
const precomputedMacroDescriptors = new Map<string, IMacroDescriptor[]>();

function cloneMacroDescriptors(list: IMacroDescriptor[]): IMacroDescriptor[] {
    return list.map(d => ({
        key: d.key,
        descriptions: { en: d.descriptions?.en, zh: d.descriptions?.zh },
        default: d.default,
    }));
}

export function setPrecomputedMacroDescriptors(engineRoot: string, descriptors: IMacroDescriptor[]): void {
    precomputedMacroDescriptors.set(engineRoot, cloneMacroDescriptors(descriptors));
}

export function getOrCollectMacroDescriptors(engineRoot: string): IMacroDescriptor[] {
    return collectMacroDescriptors(engineRoot);
}

export function getEngineRenderConfig(engineRoot: string): ModuleRenderConfig {
    const renderConfigPath = path.join(engineRoot, ENGINE_RENDER_CONFIG_PATH);
    return JSON.parse(readUtf8File(renderConfigPath)) as ModuleRenderConfig;
}

export function getLocalizedEngineRenderConfig(engineRoot: string, translate: TranslateDisplayText): ModuleRenderConfig {
    const renderConfig = getEngineRenderConfig(engineRoot);
    Object.values(renderConfig.categories ?? {}).forEach((item) => localizeDisplayFields(item, translate));
    Object.values(renderConfig.features ?? {}).forEach((item) => localizeModuleItem(item, translate));
    return renderConfig;
}

function localizeDisplayFields(item: DisplayFields | null, translate: TranslateDisplayText): void {
    if (typeof item?.label === 'string') {
        item.label = translate(item.label);
    }
    if (typeof item?.description === 'string') {
        item.description = translate(item.description);
    }
}

function localizeModuleItem(item: IModuleItem, translate: TranslateDisplayText): void {
    if (!item || typeof item !== 'object') {
        return;
    }
    localizeDisplayFields(item, translate);
    if (isFeatureGroup(item)) {
        Object.values(item.options ?? {}).forEach((option) => localizeModuleItem(option, translate));
    } else {
        Object.values(item.flags ?? {}).forEach((flag) => localizeDisplayFields(flag, translate));
    }
}

function readDynamicConfig(engineRoot: string) {
    try {
        return {
            features: collectFeatureDescriptors(getEngineRenderConfig(engineRoot)),
            macros: collectMacroDescriptors(engineRoot),
        };
    } catch (error) {
        console.warn('[Engine] Failed to read dynamic configuration from engine source, fallback to static defaults.', error);
        return undefined;
    }
}

export function getEngineDynamicConfigDefaults(options: IEngineDynamicConfigOptions): IEngineDynamicConfigDefaults {
    const config = readDynamicConfig(options.engineRoot);
    if (!config) {
        return normalizeFallbackConfig(options.fallbackConfig);
    }
    return {
        includeModules: getDefaultModules(config.features),
        flags: buildFlagDefaults(collectFlagDescriptors(config.features)),
        macroConfig: buildMacroDefaults(config.macros),
    };
}

export function getEngineDynamicConfigMetadata(
    options: IEngineDynamicConfigOptions,
    translate: TranslateDisplayText,
    language: string,
): IEngineDynamicMetadataSchemas {
    const config = readDynamicConfig(options.engineRoot);
    if (!config) {
        return createFallbackMetadata(normalizeFallbackConfig(options.fallbackConfig));
    }

    const features = config.features.map((feature) => ({
        ...localizeDescriptor(feature, feature.id, translate),
        flags: feature.flags.map((flag) => localizeDescriptor(flag, flag.key, translate)),
    }));
    const flagProperties = buildFlagProperties(collectFlagDescriptors(features));
    return {
        includeModules: buildIncludeModulesSchema(getDefaultModules(features), features),
        flagProperties,
        flagsObject: buildFlagsObjectSchema(flagProperties),
        macroProperties: buildMacroProperties(config.macros, language),
    };
}

function localizeDescriptor<T extends DisplayFields>(descriptor: T, id: string, translate: TranslateDisplayText): T & { label: string } {
    const localized = { ...descriptor };
    localizeDisplayFields(localized, translate);
    return {
        ...localized,
        label: typeof localized.label === 'string' && localized.label ? localized.label : lodash.startCase(id),
        description: typeof localized.description === 'string' ? localized.description || undefined : undefined,
    };
}

function collectFeatureDescriptors(
    renderConfig: ModuleRenderConfig
): IFeatureDescriptor[] {
    const descriptors: IFeatureDescriptor[] = [];

    for (const [featureKey, moduleItem] of Object.entries(renderConfig.features)) {
        if (isFeatureGroup(moduleItem)) {
            for (const [optionKey, optionItem] of Object.entries(moduleItem.options)) {
                descriptors.push(createFeatureDescriptor(optionKey, optionItem));
            }
            continue;
        }

        descriptors.push(createFeatureDescriptor(featureKey, moduleItem));
    }

    return descriptors;
}

function isFeatureGroup(moduleItem: IModuleItem): moduleItem is Extract<IModuleItem, { options: Record<string, IFeatureItem> }> {
    return 'options' in moduleItem;
}

function createFeatureDescriptor(
    featureKey: string,
    featureItem: IFeatureItem
): IFeatureDescriptor {
    const flags: IFlagDescriptor[] = [];
    for (const [flagKey, flagItem] of Object.entries(featureItem.flags ?? {})) {
        flags.push({
            key: flagKey,
            label: flagItem.label,
            description: flagItem.description,
            default: normalizeFlagValue(flagItem.default),
        });
    }

    return {
        id: featureKey,
        label: featureItem.label,
        description: featureItem.description,
        default: Boolean(featureItem.default),
        flags,
    };
}

function collectFlagDescriptors(features: IFeatureDescriptor[]): IFlagDescriptor[] {
    const propertyMap = new Map<string, IFlagDescriptor>();
    for (const feature of features) {
        for (const flag of feature.flags) {
            if (!propertyMap.has(flag.key)) {
                propertyMap.set(flag.key, { ...flag });
                continue;
            }

            const existing = propertyMap.get(flag.key)!;
            if (!existing.description && flag.description) {
                existing.description = flag.description;
            }
        }
    }

    return Array.from(propertyMap.values());
}

function getDefaultModules(features: IFeatureDescriptor[]): string[] {
    return features.filter((feature) => feature.default).map((feature) => feature.id);
}

function buildIncludeModulesSchema(
    defaults: string[],
    features?: (IFeatureDescriptor & { label: string })[],
): ICocosConfigurationPropertySchema {
    return {
        type: 'array',
        default: defaults,
        title: translateMetadataText('i18n:configuration.engine.dynamic.includeModules.title'),
        description: translateMetadataText('i18n:configuration.engine.dynamic.includeModules.description'),
        items: {
            type: 'string',
            title: translateMetadataText('i18n:configuration.engine.dynamic.includeModules.itemTitle'),
            enum: features?.map((feature) => feature.id),
            enumDescriptions: features?.map((feature) => {
                if (feature.description && feature.description !== feature.label) {
                    return `${feature.label} - ${feature.description}`;
                }
                return feature.label;
            }),
        },
    };
}

function buildFlagProperties(flags: IFlagDescriptor[]): Record<string, ICocosConfigurationPropertySchema> {
    const properties: Record<string, ICocosConfigurationPropertySchema> = {};
    for (const flag of flags) {
        properties[flag.key] = {
            type: inferPrimitiveSchemaType(flag.default),
            default: flag.default,
            title: flag.label,
            description: flag.description,
        };
    }

    return properties;
}

function buildFlagDefaults(flags: IFlagDescriptor[]): Record<string, FlagValue> {
    return Object.fromEntries(
        flags.map((flag) => [flag.key, flag.default])
    );
}

function buildFlagsObjectSchema(
    flagProperties: Record<string, ICocosConfigurationPropertySchema>
): ICocosConfigurationPropertySchema {
    const defaults = Object.fromEntries(
        Object.entries(flagProperties).map(([key, value]) => [key, value.default])
    );

    return objectSchema(flagProperties, {
        default: defaults,
        title: translateMetadataText('i18n:configuration.engine.dynamic.flags.title'),
        description: translateMetadataText('i18n:configuration.engine.dynamic.flags.description'),
    });
}

function buildMacroProperties(macros: IMacroDescriptor[], language: string): Record<string, ICocosConfigurationPropertySchema> {
    const properties: Record<string, ICocosConfigurationPropertySchema> = {};
    const english = language.split('-')[0].toLowerCase() === 'en';

    for (const macro of macros) {
        const { en, zh } = macro.descriptions;
        properties[macro.key] = {
            type: inferPrimitiveSchemaType(macro.default),
            default: macro.default,
            title: macro.key,
            description: english ? en ?? zh : zh ?? en,
        };
    }

    return properties;
}

function buildMacroDefaults(macros: IMacroDescriptor[]): Record<string, Primitive> {
    return Object.fromEntries(
        macros.map((macro) => [macro.key, macro.default])
    );
}

function collectMacroDescriptors(engineRoot: string): IMacroDescriptor[] {
    const pre = precomputedMacroDescriptors.get(engineRoot);
    if (pre) return cloneMacroDescriptors(pre);
    const hit = computedMacroDescriptorsCache.get(engineRoot);
    if (hit) return cloneMacroDescriptors(hit);
    const computed = collectMacroDescriptorsUncached(engineRoot);
    computedMacroDescriptorsCache.set(engineRoot, computed);
    return cloneMacroDescriptors(computed);
}

function collectMacroDescriptorsUncached(engineRoot: string): IMacroDescriptor[] {
    const ts = getTypeScript();
    const macroPath = path.join(engineRoot, ENGINE_MACRO_SOURCE_PATH);
    const source = readUtf8File(macroPath);
    const sourceFile = ts.createSourceFile(macroPath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const macroDefaults = collectMacroDefaultValues(sourceFile);
    const macroInterface = sourceFile.statements.find((statement): statement is import('typescript').InterfaceDeclaration => {
        return ts.isInterfaceDeclaration(statement) && statement.name.text === 'Macro';
    });

    if (!macroInterface) {
        return [];
    }

    const descriptors: IMacroDescriptor[] = [];
    for (const member of macroInterface.members) {
        if (!ts.isPropertySignature(member) || !member.name) {
            continue;
        }

        const key = getPropertyNameText(member.name);
        if (!key || !macroDefaults.has(key)) {
            continue;
        }

        const docs = extractJSDocTexts(member);
        if (!docs.defaultTag) {
            continue;
        }

        descriptors.push({
            key,
            descriptions: { en: docs.en, zh: docs.zh },
            default: macroDefaults.get(key)!,
        });
    }

    return descriptors;
}

function collectMacroDefaultValues(sourceFile: import('typescript').SourceFile): Map<string, Primitive> {
    const ts = getTypeScript();
    const defaults = new Map<string, Primitive>();

    for (const statement of sourceFile.statements) {
        if (!ts.isVariableStatement(statement)) {
            continue;
        }

        for (const declaration of statement.declarationList.declarations) {
            if (!ts.isIdentifier(declaration.name) || declaration.name.text !== 'macro') {
                continue;
            }

            if (!declaration.initializer || !ts.isObjectLiteralExpression(declaration.initializer)) {
                continue;
            }

            for (const property of declaration.initializer.properties) {
                if (!ts.isPropertyAssignment(property) || !property.name) {
                    continue;
                }

                const key = getPropertyNameText(property.name);
                const value = evaluatePrimitiveExpression(property.initializer);
                if (!key || value === undefined) {
                    continue;
                }

                defaults.set(key, value);
            }
        }
    }

    return defaults;
}

function getPropertyNameText(name: import('typescript').PropertyName): string | undefined {
    const ts = getTypeScript();
    if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
        return name.text;
    }

    return undefined;
}

function evaluatePrimitiveExpression(expression: import('typescript').Expression): Primitive | undefined {
    const ts = getTypeScript();
    if (ts.isParenthesizedExpression(expression)) {
        return evaluatePrimitiveExpression(expression.expression);
    }

    if (expression.kind === ts.SyntaxKind.TrueKeyword) {
        return true;
    }

    if (expression.kind === ts.SyntaxKind.FalseKeyword) {
        return false;
    }

    if (ts.isStringLiteral(expression) || ts.isNoSubstitutionTemplateLiteral(expression)) {
        return expression.text;
    }

    if (ts.isNumericLiteral(expression)) {
        return Number(expression.text);
    }

    if (ts.isPrefixUnaryExpression(expression)) {
        const operand = evaluatePrimitiveExpression(expression.operand);
        if (typeof operand !== 'number') {
            return undefined;
        }

        if (expression.operator === ts.SyntaxKind.MinusToken) {
            return -operand;
        }

        if (expression.operator === ts.SyntaxKind.PlusToken) {
            return operand;
        }
    }

    return undefined;
}

function extractJSDocTexts(node: import('typescript').Node): {
    zh?: string;
    en?: string;
    defaultTag?: string;
} {
    const ts = getTypeScript();
    const result: {
        zh?: string;
        en?: string;
        defaultTag?: string;
    } = {};

    for (const tag of ts.getJSDocTags(node)) {
        const name = tag.tagName.text;
        const comment = normalizeDocText(flattenTagComment(tag.comment));
        if (!comment) {
            continue;
        }

        if (name === 'zh') {
            result.zh = comment;
        } else if (name === 'en') {
            result.en = comment;
        } else if (name === 'default') {
            result.defaultTag = comment;
        }
    }

    return result;
}

function flattenTagComment(comment: import('typescript').JSDocTag['comment']): string | undefined {
    if (!comment) {
        return undefined;
    }

    if (typeof comment === 'string') {
        return comment;
    }

    if (Array.isArray(comment)) {
        return comment.map((part) => typeof part === 'string' ? part : part.text).join('');
    }

    return undefined;
}

function normalizeDocText(text: string | undefined): string | undefined {
    if (!text) {
        return undefined;
    }

    return text.replace(/\r\n/g, '\n').trim();
}

function readUtf8File(filePath: string): string {
    return readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
}

function normalizeFlagValue(value: unknown): FlagValue {
    if (typeof value === 'number') {
        return value;
    }

    return Boolean(value);
}

function normalizePrimitiveValue(value: unknown): Primitive {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        return value;
    }

    return Boolean(value);
}

function inferPrimitiveSchemaType(value: Primitive): ICocosConfigurationPropertySchema['type'] {
    if (typeof value === 'number') {
        return 'number';
    }

    if (typeof value === 'boolean') {
        return 'boolean';
    }

    return 'string';
}

function normalizeFallbackConfig(
    fallbackConfig: Pick<IEngineConfig, 'includeModules' | 'flags' | 'macroConfig'>
): IEngineDynamicConfigDefaults {
    return {
        includeModules: [...(fallbackConfig.includeModules ?? [])],
        flags: Object.fromEntries(
            Object.entries(fallbackConfig.flags ?? {}).map(([key, value]) => [key, value])
        ),
        macroConfig: Object.fromEntries(
            Object.entries(fallbackConfig.macroConfig ?? {}).map(([key, value]) => [key, normalizePrimitiveValue(value)])
        ),
    };
}

function createFallbackMetadata(defaults: IEngineDynamicConfigDefaults): IEngineDynamicMetadataSchemas {
    const flagProperties = Object.fromEntries(
        Object.entries(defaults.flags).map(([key, value]) => [key, {
            type: typeof value === 'number' ? 'number' : 'boolean',
            default: value,
            title: key,
        } satisfies ICocosConfigurationPropertySchema])
    );

    const macroProperties = Object.fromEntries(
        Object.entries(defaults.macroConfig).map(([key, value]) => [key, {
            type: inferPrimitiveSchemaType(value),
            default: value,
            title: key,
        } satisfies ICocosConfigurationPropertySchema])
    );

    return {
        includeModules: buildIncludeModulesSchema(defaults.includeModules),
        flagProperties,
        flagsObject: buildFlagsObjectSchema(flagProperties),
        macroProperties,
    };
}

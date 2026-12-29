import type { IEngineConfig, IEngineGraphicsConfig, IEngineGraphicsPipeline } from './@types/config';
import { isPerfSwitchEnabled, PERF_SWITCH_DEFINITIONS } from '../base/perf-switches';

export const CUSTOM_PIPELINE_MODULE: IEngineGraphicsPipeline = 'custom-pipeline';
export const LEGACY_PIPELINE_MODULE: IEngineGraphicsPipeline = 'legacy-pipeline';
export const CUSTOM_PIPELINE_POST_PROCESS_MODULE = 'custom-pipeline-post-process';
export const CUSTOM_PIPELINE_NAME_KEY = 'CUSTOM_PIPELINE_NAME';
export const DEFAULT_CUSTOM_PIPELINE_NAME = 'Builtin';
export const PREVIEW_CUSTOM_PIPELINE_NAME_ENV = 'COCOS_PREVIEW_CUSTOM_PIPELINE_NAME';
const LEGACY_DEFERRED_CUSTOM_PIPELINE_NAME = 'Deferred';

const warnedPreviewPipelineOverrides = new Set<string>();

export function hasOwnConfigKey(object: object | undefined, key: string): boolean {
    return !!object && Object.prototype.hasOwnProperty.call(object, key);
}

let loggedCustomPipelineNameOverride = false;

export function ensureCustomPipelineMacroConfig(
    macroConfig: IEngineConfig['macroConfig']
): NonNullable<IEngineConfig['macroConfig']> {
    const resolved: Record<string, string | number | boolean> = {
        ...(macroConfig ?? {}),
        [CUSTOM_PIPELINE_NAME_KEY]: macroConfig?.[CUSTOM_PIPELINE_NAME_KEY] ?? DEFAULT_CUSTOM_PIPELINE_NAME,
    };
    const pipelineNameOverride = process.env.COCOS_SCENE_CUSTOM_PIPELINE_NAME;
    if (pipelineNameOverride) {
        resolved[CUSTOM_PIPELINE_NAME_KEY] = pipelineNameOverride;
        if (!loggedCustomPipelineNameOverride) {
            loggedCustomPipelineNameOverride = true;
            console.log(`[engine-config] COCOS_SCENE_CUSTOM_PIPELINE_NAME override applied: CUSTOM_PIPELINE_NAME=${pipelineNameOverride} (project value=${String(macroConfig?.[CUSTOM_PIPELINE_NAME_KEY])})`);
        }
    }
    return resolved;
}

export function deriveGraphicsConfigFromModules(includeModules: string[] = []): IEngineGraphicsConfig {
    const hasCustomPipeline = includeModules.includes(CUSTOM_PIPELINE_MODULE);
    const hasLegacyPipeline = includeModules.includes(LEGACY_PIPELINE_MODULE);
    const pipeline = hasLegacyPipeline && !hasCustomPipeline
        ? LEGACY_PIPELINE_MODULE
        : CUSTOM_PIPELINE_MODULE;

    return {
        pipeline,
        [CUSTOM_PIPELINE_POST_PROCESS_MODULE]: includeModules.includes(CUSTOM_PIPELINE_POST_PROCESS_MODULE),
    };
}

export function deriveGraphicsConfigFromCustomPipeline(
    customPipeline: boolean | undefined,
    includeModules: string[] = []
): IEngineGraphicsConfig {
    return {
        ...deriveGraphicsConfigFromModules(includeModules),
        pipeline: customPipeline === false ? LEGACY_PIPELINE_MODULE : CUSTOM_PIPELINE_MODULE,
    };
}

export function mergeGraphicsConfigWithModules(
    includeModules: string[] = [],
    graphics: IEngineGraphicsConfig = {}
): IEngineGraphicsConfig {
    return {
        ...deriveGraphicsConfigFromModules(includeModules),
        ...graphics,
    };
}

export function normalizeIncludeModulesWithGraphics(
    includeModules: string[] = [],
    graphics: IEngineGraphicsConfig = {}
): string[] {
    const pipeline = graphics.pipeline ?? deriveGraphicsConfigFromModules(includeModules).pipeline;
    const useCustomPipeline = pipeline !== LEGACY_PIPELINE_MODULE;
    const modules = includeModules.filter((module) => {
        return module !== CUSTOM_PIPELINE_MODULE
            && module !== LEGACY_PIPELINE_MODULE
            && module !== CUSTOM_PIPELINE_POST_PROCESS_MODULE;
    });

    modules.push(useCustomPipeline ? CUSTOM_PIPELINE_MODULE : LEGACY_PIPELINE_MODULE);

    if (useCustomPipeline && graphics[CUSTOM_PIPELINE_POST_PROCESS_MODULE]) {
        modules.push(CUSTOM_PIPELINE_POST_PROCESS_MODULE);
    }

    return Array.from(new Set(modules));
}

/**
 * 修正浏览器游戏预览与场景编辑器 settings 中的自定义管线配置。
 * 不修改 Engine._config 与磁盘工程配置，调用方传入的对象需为本次请求独立对象。
 */
export function applyPreviewPipelineOverride(
    target: {
        rendering?: { customPipeline?: boolean; effectSettingsPath?: string };
        engine?: { macros?: object };
    } | undefined,
): void {
    if (!target || !target.rendering || !target.engine) {
        return;
    }
    const rendering = target.rendering;
    const engine = target.engine;
    const macros: Record<string, unknown> = { ...(engine.macros ?? {}) };
    engine.macros = macros;

    const explicitName = (process.env[PREVIEW_CUSTOM_PIPELINE_NAME_ENV] ?? '').trim();
    const guardEnabled = isPerfSwitchEnabled('previewCustomPipelineFallback');
    const prevName = macros[CUSTOM_PIPELINE_NAME_KEY];

    let nextName: string | undefined;
    let reason: string | undefined;
    if (explicitName) {
        nextName = explicitName;
        reason = `explicit override via ${PREVIEW_CUSTOM_PIPELINE_NAME_ENV}`;
    } else if (guardEnabled && rendering.customPipeline && prevName === LEGACY_DEFERRED_CUSTOM_PIPELINE_NAME) {
        nextName = DEFAULT_CUSTOM_PIPELINE_NAME;
        reason = `fallback for "${LEGACY_DEFERRED_CUSTOM_PIPELINE_NAME}" (engine 4.0 has no built-in custom-pipeline builder named "${LEGACY_DEFERRED_CUSTOM_PIPELINE_NAME}"; legacy 3.x pipeline scripts calling removed APIs like ppl.addRasterPass throw every frame before endSetup and leave WebPipeline black at totalFrames=0)`;
    }

    if (!nextName || !reason) {
        return;
    }

    if (prevName !== nextName || rendering.customPipeline !== true) {
        const warnKey = `${String(prevName)}->${nextName}`;
        if (!warnedPreviewPipelineOverrides.has(warnKey)) {
            warnedPreviewPipelineOverrides.add(warnKey);
            console.warn(
                `[engine] Preview custom pipeline changed from "${String(prevName)}" to "${nextName}" (${reason}). ` +
                `Set ${PERF_SWITCH_DEFINITIONS.previewCustomPipelineFallback.key}=0 to disable fallback, or ${PREVIEW_CUSTOM_PIPELINE_NAME_ENV} to choose a custom pipeline name.`,
            );
        }
        macros[CUSTOM_PIPELINE_NAME_KEY] = nextName;
        rendering.customPipeline = true;
    }
}

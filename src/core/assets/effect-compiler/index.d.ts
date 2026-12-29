import { EffectAsset } from 'cc';

export interface IChunkInfo {
    name: string | undefined;
    content: string | undefined;
}
export const options: {
    throwOnError: boolean;
    throwOnWarning: boolean;
    noSource: boolean;
    skipParserTest: boolean;
    chunkSearchFn: (names: string[]) => IChunkInfo;
    getAlternativeChunkPaths: (path: string) => string[];
};
export function addChunk(name: string, content: string): void;

export interface IEditorInfo {
    hide: boolean;
    inspector: string;
}
export interface IEffectInfo {
    name: string;
    editor: IEditorInfo;
    techniques: EffectAsset.ITechniqueInfo[];
    shaders: EffectAsset.IShaderInfo[];
    dependencies: string[];
}

export interface IBuildEffectSyncHooks {
    prepareSync?: () => void;
    runSyncInTurn?: <T>(task: () => T) => Promise<T>;
}

export function buildEffect(name: string, content: string): IEffectInfo;
export function buildEffectWithLinkPool(name: string, content: string, syncHooks?: IBuildEffectSyncHooks): Promise<IEffectInfo>;

export interface IEffectStripOptions {
    glsl1: boolean;
    glsl3: boolean;
    glsl4: boolean;
}

export function stripEditorSupport(effect: IEffectInfo, options: IEffectStripOptions): IEffectInfo;

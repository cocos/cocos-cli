import { ImportConfiguration } from '../../assets/@types/config-export';
import { BuildConfiguration } from '../../builder/@types/config-export';
import { IEngineConfig } from '../../engine/@types/config';
import type { EngineSdkConfiguration } from '../../engine/selection';
import { ScriptProjectConfig } from '../../scripting/@types/config-export';

export interface SceneConfiguration {
    [key: string]: any;
}

// 用于 schema 校验规则导出
export interface COCOS_CONFIG {
    $schema?: string;
    version: string;
    builder: BuildConfiguration;
    import: ImportConfiguration;
    engine: IEngineConfig;
    /** Optional Engine SDK path and exact version for this project. */
    engineSdk?: EngineSdkConfiguration;
    /** Scene and prefab source format under assets/. */
    sceneFormat?: 'text' | 'json';
    tscene?: {
        /**
         * Maximum ID chain length for unpacked prefab overrides (integer 2..16, default 8).
         * @TJS-type integer
         * @minimum 2
         * @maximum 16
         * @default 8
         */
        maxUnpackedFoldChainLength?: number;
    };
    scene?: SceneConfiguration;
    script: ScriptProjectConfig;
}

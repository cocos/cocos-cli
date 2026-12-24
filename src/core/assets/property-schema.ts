import type { AssetPropertySchemaMap } from './@types/public';
import { createPropertySchema } from '../configuration/script/metadata';
import i18n from '../base/i18n';
import { translateMixedDisplayText } from '../engine/i18n';

function translateSchemaText(value: string | undefined): string | undefined {
    return value ? translateMixedDisplayText(i18n, value) : undefined;
}

export function createAssetPropertySchemaMap(
    config: AssetPropertySchemaMap | undefined
): AssetPropertySchemaMap {
    const result: AssetPropertySchemaMap = {};
    if (!config) {
        return result;
    }

    for (const [key, schema] of Object.entries(config)) {
        result[key] = createPropertySchema(schema, translateSchemaText);
    }

    return result;
}

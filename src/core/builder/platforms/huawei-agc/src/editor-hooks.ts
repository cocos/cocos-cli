import { createPreStageHook } from '../../native-common/editor-hooks';

export const preStageHook = createPreStageHook('huawei-agc');

// Initial Build and standalone stages resolve the same current preferences.
export const preBuildHook = preStageHook;

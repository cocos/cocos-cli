import { createPreStageHook } from '../../native-common/editor-hooks';

export const preStageHook = createPreStageHook('google-play');

// Initial Build and standalone stages resolve the same current preferences.
export const preBuildHook = preStageHook;

import { basename, extname } from 'path';
import i18n from '../base/i18n';
import { translateMixedDisplayText } from '../engine/i18n';
import type { ICreateMenuInfo } from './@types/protected/asset-handler';

// A handler's label supports references. A file name is always literal, even
// when an extension or a built-in menu uses the exact same string as a key.
const fileLabel = Symbol('fileLabel');
type MenuEntry = ICreateMenuInfo & { [fileLabel]?: true };

export function userTemplateMenu(template: string): MenuEntry {
    const name = basename(template, extname(template));
    return { label: name, name, fullFileName: name, template, [fileLabel]: true };
}

export function translateCreateMenuInfo(info: MenuEntry): ICreateMenuInfo {
    const { [fileLabel]: literal, ...result } = info;
    if (!literal && typeof info.label === 'string') {
        result.label = translateMixedDisplayText(i18n, info.label);
    }
    if (info.submenu) result.submenu = info.submenu.map(translateCreateMenuInfo);
    return result;
}

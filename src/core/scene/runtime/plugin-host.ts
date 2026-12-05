import type { HostCapabilities, HostModules } from './editor-types-contract';
import { requirePackModule } from '../../packs';
let capabilities: HostCapabilities | undefined;
const identity = Object.freeze({});

/**
 * scene 不依赖的包里的模块。第一次读到时才按包名加载，
 * 这样没装对应的包也能建出宿主能力表，只有读到这一项时才报错。
 */
const optionalModules = {
    'core/builder/index': () => requirePackModule('builder-common', 'core/builder/index'),
    'core/builder/platforms/web-common/utils': () => requirePackModule('builder-web-common', 'core/builder/platforms/web-common/utils'),
    'lib/simulator/simulator': () => requirePackModule('simulator', 'lib/simulator/simulator'),
} satisfies { [K in keyof HostModules]?: () => HostModules[K] };

function withOptionalModules(modules: Omit<HostModules, keyof typeof optionalModules>): HostModules {
    for (const [name, load] of Object.entries(optionalModules)) {
        let loaded: unknown;
        Object.defineProperty(modules, name, { enumerable: true, get: () => loaded ??= load() });
    }
    return modules as HostModules;
}

/** The CLI owns implementation loading; private packages receive shared objects only. */
export function createSceneEditorHostCapabilities(): HostCapabilities {
    return capabilities ??= {
        apiVersion: 1,
        cliVersion: require('../../../../package.json').version,
        identity,
        browserHostPath: '/scripting/browser-runtime/host.js',
        modules: withOptionalModules({
            'commands/base': require('../../../commands/base'),
            'core/assets/index': require('../../assets/index'),
            'core/base/editor-shim': require('../../base/editor-shim'),
            'core/base/i18n': require('../../base/i18n'),
            'core/base/utils/uuid': require('../../base/utils/uuid'),
            'core/builder/@types/protected': require('../../builder/@types/protected'),
            'core/builder/share/common-options-validator': require('../../builder/share/common-options-validator'),
            'core/configuration/index': require('../../configuration/index'),
            'core/configuration/script/interface': require('../../configuration/script/interface'),
            'core/extension-roots': require('../../extension-roots'),
            'core/launcher': require('../../launcher'),
            'core/project/index': require('../../project/index'),
            'core/scene/common/index': require('../common/index'),
            'core/scene/common/preview': require('../common/preview'),
            'core/scene/common/reflection-probe': require('../common/reflection-probe'),
            'core/scene/index': require('../index'),
            'core/scene/main-process/index': require('../main-process/index'),
            'core/scene/main-process/rpc': require('../main-process/rpc'),
            'core/scene/runtime/resources/scene-routes': require('./resources/scene-routes'),
            'core/scene/runtime/resources/scripting-routes': require('../../preview/scripting-routes'),
            'core/scene/runtime/resources/settings': require('../../preview/settings'),
            'core/scripting/index': require('../../scripting/index'),
            'global': require('../../../global'),
            'server/index': require('../../../server/index'),
            'server/interfaces': require('../../../server/interfaces'),
            'server/middleware/index': require('../../../server/middleware/index'),
            'server/socket': require('../../../server/socket'),
        }),
        portable: {
            'scene/session/client': require('../session/client'),
            'scene/session/methods': require('../session/methods'),
            'scene/session/protocol': require('../session/protocol'),
        },
    };
}

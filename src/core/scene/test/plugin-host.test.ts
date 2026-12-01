const mockLoaded: string[] = [];
function mockModule(name: string) {
    mockLoaded.push(name);
    return { __esModule: true, name };
}

// 宿主能力表本身只是把模块对象交出去，这里不需要真的加载它们
jest.mock('../../../commands/base', () => mockModule('commands/base'));
jest.mock('../../assets/index', () => mockModule('core/assets/index'));
jest.mock('../../base/editor-shim', () => mockModule('core/base/editor-shim'));
jest.mock('../../base/i18n', () => mockModule('core/base/i18n'));
jest.mock('../../base/utils/uuid', () => mockModule('core/base/utils/uuid'));
jest.mock('../../builder/@types/protected', () => mockModule('core/builder/@types/protected'));
jest.mock('../../builder/index', () => mockModule('core/builder/index'));
jest.mock('../../builder/platforms/web-common/utils', () => mockModule('core/builder/platforms/web-common/utils'));
jest.mock('../../builder/share/common-options-validator', () => mockModule('core/builder/share/common-options-validator'));
jest.mock('../../configuration/index', () => mockModule('core/configuration/index'));
jest.mock('../../configuration/script/interface', () => mockModule('core/configuration/script/interface'));
jest.mock('../../extension-roots', () => mockModule('core/extension-roots'));
jest.mock('../../launcher', () => mockModule('core/launcher'));
jest.mock('../../project/index', () => mockModule('core/project/index'));
jest.mock('../common/index', () => mockModule('core/scene/common/index'));
jest.mock('../common/preview', () => mockModule('core/scene/common/preview'));
jest.mock('../common/reflection-probe', () => mockModule('core/scene/common/reflection-probe'));
jest.mock('../index', () => mockModule('core/scene/index'));
jest.mock('../main-process/index', () => mockModule('core/scene/main-process/index'));
jest.mock('../main-process/rpc', () => mockModule('core/scene/main-process/rpc'));
jest.mock('../runtime/resources/scene-routes', () => mockModule('core/scene/runtime/resources/scene-routes'));
jest.mock('../runtime/resources/scripting-routes', () => mockModule('core/scene/runtime/resources/scripting-routes'));
jest.mock('../runtime/resources/settings', () => mockModule('core/scene/runtime/resources/settings'));
jest.mock('../../scripting/index', () => mockModule('core/scripting/index'));
jest.mock('../../../global', () => mockModule('global'));
jest.mock('../../../lib/simulator/simulator', () => mockModule('lib/simulator/simulator'));
jest.mock('../../../server/index', () => mockModule('server/index'));
jest.mock('../../../server/interfaces', () => mockModule('server/interfaces'));
jest.mock('../../../server/middleware/index', () => mockModule('server/middleware/index'));
jest.mock('../../../server/socket', () => mockModule('server/socket'));
jest.mock('../session/client', () => mockModule('scene/session/client'));
jest.mock('../session/methods', () => mockModule('scene/session/methods'));
jest.mock('../session/protocol', () => mockModule('scene/session/protocol'));

// 构建执行层和模拟器不在 scene 的依赖里，场景和预览不装它们也要能启动
const OPTIONAL = ['core/builder/index', 'core/builder/platforms/web-common/utils', 'lib/simulator/simulator'] as const;

describe('scene editor host capabilities', () => {
    // 放在这里加载，上面的记录数组才已经建好
    const { createSceneEditorHostCapabilities } = require('../runtime/plugin-host') as typeof import('../runtime/plugin-host');
    const capabilities = createSceneEditorHostCapabilities();
    const modules = capabilities.modules as unknown as Record<string, { name: string }>;

    it('publishes every host module under its own name', () => {
        const names = Object.keys(modules);
        expect(names).toHaveLength(30);
        // 只列出名字，不能把其它包的模块加载进来
        expect(mockLoaded.filter(name => (OPTIONAL as readonly string[]).includes(name))).toEqual([]);
        for (const name of names) {
            expect(modules[name].name).toBe(name);
        }
        for (const [name, module] of Object.entries(capabilities.portable)) {
            expect((module as unknown as { name: string }).name).toBe(name);
        }
    });

    it('loads modules of packs that scene does not depend on at first use, once', () => {
        for (const name of OPTIONAL) {
            expect(modules[name]).toBe(modules[name]);
            expect(mockLoaded.filter(item => item === name)).toHaveLength(1);
        }
    });

    it('returns the same capabilities to every caller', () => {
        expect(createSceneEditorHostCapabilities()).toBe(capabilities);
        expect(capabilities.apiVersion).toBe(1);
        expect(capabilities.cliVersion).toBe(require('../../../../package.json').version);
    });
});

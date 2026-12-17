const mockSetWebTransport = jest.fn();
const mockAttach = jest.fn();
const mockDispose = jest.fn();
const mockRegister = jest.fn();
const mockRequest = jest.fn();

jest.mock('../process-rpc', () => ({
    ProcessRPC: jest.fn().mockImplementation(() => ({
        setWebTransport: mockSetWebTransport,
        attach: mockAttach,
        dispose: mockDispose,
        register: mockRegister,
        request: mockRequest,
    })),
}));

jest.mock('../scene-process/service/core/decorator', () => ({
    Service: {},
}));

import { Rpc, RpcProxy } from '../scene-process/rpc';
import local, { initLocalI18n, reloadLocalI18n } from '../scene-process/i18n';
import { translateEngineKey } from '../../engine/i18n';

it('uses host interpolation and replaces removed terms when reloading the Web RPC bundle', async () => {
    await Rpc.startup({ serverURL: 'http://localhost' });
    try {
        const data = {
            zh: { ENGINE: { pose: '姿态 {index}', obsolete: '旧词条', nested: '$t(ENGINE.pose, {"lng":"en","index":2}) / $t(ENGINE.pose)' } },
            en: { ENGINE: { pose: 'Pose {index}' } },
        };
        mockRequest.mockResolvedValueOnce({ lang: 'zh', data });
        await initLocalI18n();
        expect(translateEngineKey(local, 'pose', { index: 0 })).toBe('姿态 0');
        expect(translateEngineKey(local, 'nested', { index: 0 })).toBe('Pose 2 / 姿态 0');
        expect(translateEngineKey(local, 'obsolete')).toBe('旧词条');
        mockRequest.mockResolvedValueOnce({ lang: 'en', data: { zh: {}, en: { ENGINE: { pose: 'Pose {index}' } } } });
        await reloadLocalI18n();
        expect(translateEngineKey(local, 'pose', { index: 1 })).toBe('Pose 1');
        expect(translateEngineKey(local, 'obsolete', undefined, ['zh'])).toBeUndefined();
        expect(translateEngineKey(local, 'nested')).toBeUndefined();
    } finally {
        Rpc.dispose();
    }
});

describe('RpcProxy Web transport state', () => {
    beforeEach(() => {
        mockSetWebTransport.mockReset();
        mockAttach.mockReset();
        mockDispose.mockReset();
        mockRegister.mockReset();
    });

    it('exposes a server URL only when it initialized Web RPC', async () => {
        const proxy = new RpcProxy();

        await proxy.startup({ serverURL: 'http://localhost:7456' });

        expect(proxy.getWebServerUrl()).toBe('http://localhost:7456');
        expect(mockSetWebTransport).toHaveBeenCalledWith('http://localhost:7456');

        proxy.dispose();
        expect(proxy.getWebServerUrl()).toBeUndefined();
    });

    it('does not treat an IPC Scene worker as Web RPC', async () => {
        const proxy = new RpcProxy();

        await proxy.startup();

        expect(proxy.getWebServerUrl()).toBeUndefined();
        expect(mockAttach).toHaveBeenCalledWith(process);
    });
});

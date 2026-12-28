import {
    ICloseOptions,
    ICreateOptions,
    IOpenOptions,
    IPublicEditorService,
    IReloadOptions,
    ISaveOptions,
    ISceneInfo,
    INodeInfo,
} from '../../common';
import { Rpc } from '../rpc';
import { DumpConverter, IDumpConvertOptions } from './dump-converter';

export interface IEditorProxy extends Omit<IPublicEditorService, 'open' | 'queryCurrent'> {
    open(params: IOpenOptions): Promise<ISceneInfo | INodeInfo>;
    queryCurrent(): Promise<ISceneInfo | INodeInfo | null>;
}

function convertEditorResult(dump: any, options?: IDumpConvertOptions): ISceneInfo | INodeInfo {
    if ('isScene' in dump && dump.isScene) {
        return DumpConverter.toScene(dump, options);
    }
    return DumpConverter.toNode(dump, options);
}

export const EditorProxy: IEditorProxy = {
    async open(params: IOpenOptions) {
        const start = process.env.COLDSTART_SCENE_TIMING === '1' ? performance.now() : undefined;
        const result: any = await Rpc.getInstance().request('Editor', 'open', [params]);
        const returned = start !== undefined ? performance.now() : 0;
        const converted = convertEditorResult(result);
        if (start !== undefined) console.log('[scene-rpc] proxy', 'open', start, returned, performance.now());
        return converted;
    },
    close(params: ICloseOptions) {
        return Rpc.getInstance().request('Editor', 'close', [params]);
    },
    save(params: ISaveOptions) {
        return Rpc.getInstance().request('Editor', 'save', [params]);
    },
    reload(params: IReloadOptions) {
        return Rpc.getInstance().request('Editor', 'reload', [params]);
    },
    create(params: ICreateOptions) {
        return Rpc.getInstance().request('Editor', 'create', [params]);
    },
    async queryCurrent() {
        const start = process.env.COLDSTART_SCENE_TIMING === '1' ? performance.now() : undefined;
        const result: any = await Rpc.getInstance().request('Editor', 'queryCurrent');
        const returned = start !== undefined ? performance.now() : 0;
        if (!result) return null;
        const converted = convertEditorResult(result);
        if (start !== undefined) console.log('[scene-rpc] proxy', 'queryCurrent', start, returned, performance.now());
        return converted;
    },
    querySceneSerializedData() {
        return Rpc.getInstance().request('Editor', 'querySceneSerializedData');
    },
    hasOpen() {
        return Rpc.getInstance().request('Editor', 'hasOpen');
    }
};

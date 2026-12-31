import { IPublicAssetService } from '../../common';
import { Rpc } from '../rpc';

export const AssetProxy: IPublicAssetService = {
    assetAdded(uuid: string): Promise<void> {
        return Rpc.getInstance().request('Asset', 'assetAdded', [uuid]);
    },
    assetChanged(uuid: string): Promise<void> {
        return Rpc.getInstance().request('Asset', 'assetChanged', [uuid]);
    },
    assetDeleted(uuid: string): Promise<void> {
        return Rpc.getInstance().request('Asset', 'assetDeleted', [uuid]);
    },
};

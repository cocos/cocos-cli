import type { IAsset } from '../@types/protected';

/** A virtual asset's synthetic extension belongs to the importer, not the project format. */
export function assetOwner(asset: IAsset): IAsset {
    for (;;) {
        const parent = asset._parent ?? asset.parent;
        if (!parent) return asset;
        asset = parent;
    }
}

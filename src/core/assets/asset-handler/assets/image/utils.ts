import { Asset, VirtualAsset } from '@cocos/asset-db';
import { IAsset, ThumbnailInfo } from '../../../@types/protected';
import { ImageAsset } from 'cc';
import { existsSync, readFile } from 'fs-extra';
import { join } from 'path';
import Sharp from 'sharp';
import { isPerfSwitchEnabled } from '../../../../base/perf-switches';
import type { ConvertedTga } from './image-mics';
import {
    ImageAssetUserData,
    ImageImportType,
    SpriteFrameAssetUserData,
    SpriteFrameBaseAssetUserData,
    Texture2DAssetUserData,
    TextureCubeAssetUserData,
} from '../../../@types/userDatas';
import { getDependUUIDList } from '../../utils';
import { correctTransparentPixels } from './alpha-correction';
import { importCache } from '../../../distributed/import-cas';
import { consumePreparedPng } from '../../../distributed/png-stage';
import { makeDefaultSpriteFrameBaseAssetUserData, makeDefaultTextureBaseAssetUserData } from '../texture-base';
import { tryInvertGreenChannelWasm } from './wasm-image-byte-ops';

const enum Color {
    Red = 0,
    Green,
    Blue,
    Alpha = 3,
}
const RGBAChannels: Sharp.Channels = 4;

export function makeDefaultTextureCubeAssetUserData(): TextureCubeAssetUserData {
    const userData = makeDefaultTextureBaseAssetUserData() as TextureCubeAssetUserData;
    userData.isRGBE = false;
    userData.mipfilter = 'linear';
    return userData;
}

export function makeDefaultTexture2DAssetUserData(): Texture2DAssetUserData {
    return makeDefaultTextureBaseAssetUserData();
}

export function makeDefaultTexture2DAssetUserDataFromImagePath(path: string): Texture2DAssetUserData {
    return Object.assign(makeDefaultTextureBaseAssetUserData(), {
        isUuid: false,
        imageUuidOrDatabaseUri: path,
    });
}

export function makeDefaultTexture2DAssetUserDataFromImageUuid(uuid: string, extName?: string): Texture2DAssetUserData {
    const defaultUserData = makeDefaultTextureBaseAssetUserData();
    if (extName && ['.exr', '.hdr', '.znt'].includes(extName)) {
        defaultUserData.mipfilter = 'none';
        defaultUserData.minfilter = 'nearest';
        defaultUserData.magfilter = 'nearest';
    }
    return Object.assign(defaultUserData, {
        isUuid: true,
        imageUuidOrDatabaseUri: uuid,
    });
}

export function makeDefaultSpriteFrameAssetUserData(): SpriteFrameBaseAssetUserData {
    return makeDefaultSpriteFrameBaseAssetUserData();
}

export function makeDefaultSpriteFrameAssetUserDataFromImageUuid(uuid: string, atlas: string): SpriteFrameAssetUserData {
    return Object.assign(makeDefaultSpriteFrameBaseAssetUserData(), {
        isUuid: true,
        imageUuidOrDatabaseUri: uuid,
        atlasUuid: atlas,
    });
}

export async function saveImageAsset(
    asset: Asset | VirtualAsset,
    imageDataBufferOrimagePath: Buffer,
    extName: string,
    displayName: string,
) {
    // Save the image data into library.
    if (typeof imageDataBufferOrimagePath === 'string') {
        await asset.copyToLibrary(extName, imageDataBufferOrimagePath);
    } else {
        await asset.saveToLibrary(extName, imageDataBufferOrimagePath);
    }
    // Create the image asset.
    const image = new ImageAsset();
    image.name = displayName;
    image._setRawAsset(extName);

    const serializeJSON = EditorExtends.serialize(image);
    await asset.saveToLibrary('.json', serializeJSON);

    const depends = getDependUUIDList(serializeJSON);
    asset.setData('depends', depends);
}

export const defaultIconConfig: ThumbnailInfo = {
    type: 'icon',
    value: 'image',
};

/** 返回一个资源是否可以被消除阴影 */
export function isCapableToFixAlphaTransparencyArtifacts(asset: Asset | VirtualAsset, type: ImageImportType, extName: string): boolean {
    const disableTypes: ImageImportType[] = ['normal map', 'texture cube', 'sprite-frame', 'texture'];
    if (disableTypes.includes(type)) {
        return false;
    }
    const formatName = extName.toLocaleLowerCase().replace('.', '');
    const userData = asset.userData as ImageAssetUserData;
    const bannedFormatList = ['hdr', 'exr'];
    return !bannedFormatList.includes(formatName) && !userData.isRGBE;
}

export async function handleImageUserData(
    asset: Asset | VirtualAsset, imageDataBufferOrimagePath: Buffer | string, rawExtName: string,
    tick?: (stage: string) => void, tga?: ConvertedTga,
) {
    if (typeof imageDataBufferOrimagePath === 'string') {
        imageDataBufferOrimagePath = await readFile(imageDataBufferOrimagePath);
        tick?.('image-read');
    }
    const userData = asset.userData as ImageAssetUserData;
    const sharpResult = Sharp(imageDataBufferOrimagePath);
    const metaData = await sharpResult.metadata();
    tick?.('image-metadata');
    userData.hasAlpha = metaData.hasAlpha;
    userData.type ||= 'texture';
    // Do flip if needed.
    const flipVertical = !!userData.flipVertical;
    if (flipVertical) {
        imageDataBufferOrimagePath = await sharpResult.flip().toBuffer();
        tick?.('image-flip');
    }

    if (userData.fixAlphaTransparencyArtifacts && metaData.hasAlpha) {
        userData.fixAlphaTransparencyArtifacts = true;
        const staged = !flipVertical && rawExtName === '.png'
            ? consumePreparedPng(asset, imageDataBufferOrimagePath) : undefined;
        // Only cache this pure step. The caller still resolves the UUID and
        // applies green-channel inversion, slicing and texture options below.
        const cache = !staged && process.env.COCOS_PERF_CAS_ALPHA === '1' && !flipVertical
            && rawExtName === '.png' && !tga && metaData.format === 'png' && metaData.depth === 'uchar'
            && metaData.channels === 4 && (metaData.pages ?? 1) === 1
            ? importCache('alpha', [imageDataBufferOrimagePath], ['contour-bleed-v1', Sharp.versions], 1)
            : undefined;
        const restored = cache?.read()?.[0];
        if (staged || restored) {
            imageDataBufferOrimagePath = staged ?? restored!;
            tick?.(staged ? 'image-alpha-staged' : 'image-alpha-restored');
        } else {
            // A vertical flip re-encodes the input; neither its metadata nor the original pixels are reusable.
            const reuse = !flipVertical && rawExtName === '.png' && isPerfSwitchEnabled('imageDecodeReuse');
            let imgObject = reuse ? sharpResult : await Sharp(imageDataBufferOrimagePath);
            const meta = reuse ? metaData : await imgObject.metadata();
            tick?.(reuse ? 'image-alpha-metadata-reuse' : 'image-alpha-metadata');
            // 强制 pipeline 使用 sRGB，避免线性转换 + sRGB 转换导致 16 bit 的图片在转换成 8 bit 的时候出现颜色偏差
            if (meta.depth === 'ushort') {
                imgObject = imgObject.pipelineColourspace('srgb').toColourspace('srgb');
            }
            const pixels = reuse && tga?.data === imageDataBufferOrimagePath && meta.depth === 'uchar'
                && meta.channels === RGBAChannels && tga.rgba?.length === meta.width! * meta.height! * RGBAChannels
                ? tga.rgba : undefined;
            const img = pixels ?? await imgObject.raw().toBuffer();
            tick?.(pixels ? 'image-alpha-decode-reuse' : 'image-alpha-decode');

            // Sharp expands a grayscale PNG with alpha to four raw channels.
            const corrected = await correctTransparentPixels(img, metaData.width!, metaData.height!, tick);
            if (corrected) imageDataBufferOrimagePath = corrected;
            cache?.publish([imageDataBufferOrimagePath]);
        }
    }

    // flip green channel
    if (userData.flipGreenChannel) {
        const sharpResult = await Sharp(imageDataBufferOrimagePath);
        const { width, height } = await sharpResult.metadata();
        const buffer = await sharpResult.raw().toBuffer();
        tick?.('image-green-decode');
        const channels = (buffer.length / width! / height!) as Sharp.Channels;
        if (!tryInvertGreenChannelWasm(buffer, channels)) {
            const startIndex = Color.Green;
            for (let index = startIndex; index < buffer.length; index = channels! + index) {
                buffer[index] = 255 - buffer[index];
            }
        }
        tick?.('image-green-invert');
        const opts = { raw: { width: width!, height: height!, channels: channels! } };
        imageDataBufferOrimagePath = await Sharp(buffer, opts).toFormat('png').toBuffer();
        tick?.('image-green-encode');
    }
    return imageDataBufferOrimagePath;
}

export async function importWithType(asset: Asset | VirtualAsset, type: ImageImportType, displayName: string, extName: string) {
    const userData = asset.userData;
    // A previous import may have redirected to a texture that this type no longer creates.
    delete userData.redirect;
    switch (type) {
        case 'texture':
            {
                const texture2DSubAsset = await asset.createSubAsset('texture', 'texture', {
                    displayName,
                });
                userData.redirect = texture2DSubAsset.uuid;
                texture2DSubAsset.assignUserData(makeDefaultTexture2DAssetUserDataFromImageUuid(asset.uuid, extName));
                texture2DSubAsset.userData.imageUuidOrDatabaseUri = asset.uuid;
                texture2DSubAsset.userData.visible = false;
            }
            break;
        case 'normal map':
            {
                const normal2DSubAsset = await asset.createSubAsset('normalMap', 'texture', {
                    displayName,
                });
                normal2DSubAsset.assignUserData(makeDefaultTexture2DAssetUserDataFromImageUuid(asset.uuid));
            }
            break;
        case 'texture cube':
            {
                const textureCubeSubAsset = await asset.createSubAsset('textureCube', 'erp-texture-cube', {
                    displayName,
                });
                textureCubeSubAsset.assignUserData(makeDefaultTextureCubeAssetUserData());
                (textureCubeSubAsset.userData as TextureCubeAssetUserData).imageDatabaseUri = asset.uuid;
                (textureCubeSubAsset.userData as TextureCubeAssetUserData).isRGBE = !!userData.isRGBE;
            }
            break;
        case 'sprite-frame':
            {
                // const sprite2DSubAsset = await asset.createSubAsset(asset.basename, 'texture');
                const texture2DSubAssetWithSprite = await asset.createSubAsset('texture', 'texture', {
                    displayName,
                });
                texture2DSubAssetWithSprite.userData.wrapModeS = texture2DSubAssetWithSprite.userData.wrapModeS || 'clamp-to-edge';
                texture2DSubAssetWithSprite.userData.wrapModeT = texture2DSubAssetWithSprite.userData.wrapModeT || 'clamp-to-edge';
                userData.redirect = texture2DSubAssetWithSprite.uuid;
                texture2DSubAssetWithSprite.userData.imageUuidOrDatabaseUri = asset.uuid;
                texture2DSubAssetWithSprite.userData.isUuid = true;
                texture2DSubAssetWithSprite.userData.visible = false;
                const textureSpriteFrameSubAsset = await asset.createSubAsset('spriteFrame', 'sprite-frame', {
                    displayName,
                });
                textureSpriteFrameSubAsset.assignUserData(
                    makeDefaultSpriteFrameAssetUserDataFromImageUuid(texture2DSubAssetWithSprite.uuid, ''),
                );
                textureSpriteFrameSubAsset.userData.imageUuidOrDatabaseUri = texture2DSubAssetWithSprite.uuid;
            }
            break;
    }
}

export async function converImage() { }

export async function openImageAsset(asset: Asset) {
    // TODO: 实现打开图片资产

    return false;
}

'use strict';

import sharp, { Sharp } from 'sharp';
import { isPerfSwitchEnabled } from '../../../../base/perf-switches';
import { runCubemapFacesInWorkers } from './cubemap-face-pool';

const {
    srgbToLinear,
    linearToSRGB,
    nearestPowerOfTwo,
    transformToCubeFaces,
} = require('./equirect-cubemap-pixels');

interface IData {
    height: number;
    width: number;
    data: Uint8Array;
}

export { srgbToLinear, linearToSRGB, nearestPowerOfTwo };

export enum InterpolationType {
    BILINEAR = 'bilinear',
    NEAREST = 'nearest',
}
export interface TransformOptions {
    interpolation?: InterpolationType;
    isRGBE?: boolean;
    flipTheta?: boolean;
}

const DEFAULT_OPTIONS = {
    flipTheta: false,
    interpolation: InterpolationType.BILINEAR,
    isRGBE: false,
};

export async function equirectToCubemapFaces(image: Sharp, faceSize: number, options?: TransformOptions,
    sourceMeta?: sharp.Metadata, tick?: (stage: string) => void): Promise<IData[]> {
    const meta = sourceMeta ?? await image.metadata();
    const imageData = await image.raw().toBuffer();
    tick?.('projection-decode');
    let imageData4 = null;

    if (meta.channels === 3) {
        const pixelCount = (meta.width || 0) * (meta.height || 0);
        imageData4 = new Uint8Array(pixelCount * 4);
        for (let i = 0; i < pixelCount; ++i) {
            imageData4[i * 4 + 0] = imageData[i * 3 + 0];
            imageData4[i * 4 + 1] = imageData[i * 3 + 1];
            imageData4[i * 4 + 2] = imageData[i * 3 + 2];
            imageData4[i * 4 + 3] = 255;
        }
    }

    const inPixels = {
        width: meta.width || 0,
        height: meta.height || 0,
        data: imageData4 ? new Uint8Array(imageData4.buffer) : new Uint8Array(imageData.buffer),
    };

    if (!options) {
        options = DEFAULT_OPTIONS;
    }
    const usePowLut = isPerfSwitchEnabled('cubemapPowLut');

    if (isPerfSwitchEnabled('cubemapFaceWorkers')) {
        return runCubemapFacesInWorkers(inPixels, faceSize, options as Record<string, unknown>, usePowLut);
    }

    const faces: IData[] = [];
    for (let i = 0; i < 6; ++i) {
        faces.push({
            width: faceSize,
            height: faceSize,
            data: new Uint8Array(faceSize * faceSize * 4),
        });
    }

    transformToCubeFaces(inPixels, faces, options, usePowLut);
    return faces;
}

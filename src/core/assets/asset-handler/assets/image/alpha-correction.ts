import Sharp from 'sharp';
import { applyContourBleed } from '../utils/algorithm/bleeding';
import { tryHasPurelyTransparentPixelWasm } from './wasm-image-byte-ops';

const RGBAChannels = 4;

/** Pure pixel calculation shared by the importer and the optional staging process. */
export async function correctTransparentPixels(
    img: Buffer, width: number, height: number, tick?: (stage: string) => void,
): Promise<Buffer | undefined> {
    let hasPurelyTransparentPixel = tryHasPurelyTransparentPixelWasm(img);
    if (hasPurelyTransparentPixel === null) {
        hasPurelyTransparentPixel = false;
        for (let index = 0; index < img.length; index += RGBAChannels) {
            const alpha = img[index + 3];
            if (alpha === 0) {
                hasPurelyTransparentPixel = true;
                break;
            }
        }
    }
    tick?.('image-alpha-scan');
    if (hasPurelyTransparentPixel) {
        const newBuffer = Buffer.from(img as Uint8Array);
        //   offset
        //   . . .
        //   . o .
        //   . . .
        const sampleXOffsets = [-1, 0, 1, -1, 1, -1, 0, 1];
        const sampleYOffsets = [-1, -1, -1, 0, 0, 1, 1, 1];
        const bufIdxOffsets: number[] = [];
        const ditch = width * RGBAChannels;
        for (let j = 0; j < sampleXOffsets.length; j++) {
            bufIdxOffsets[j] = sampleXOffsets[j] * RGBAChannels + sampleYOffsets[j] * ditch;
        }
        applyContourBleed(
            newBuffer,
            img,
            width,
            { x: 0, y: 0, width, height, xMax: width, yMax: height },
            sampleXOffsets,
            sampleYOffsets,
            bufIdxOffsets,
        );
        tick?.('image-alpha-bleed');
        const output = await Sharp(newBuffer, {
            raw: {
                channels: RGBAChannels,
                height,
                width,
            },
        })
            .toFormat('png')
            .toBuffer();
        tick?.('image-alpha-encode');
        return output;
    }
    return undefined;
}

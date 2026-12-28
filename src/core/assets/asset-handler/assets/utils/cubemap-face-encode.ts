import { importCache } from '../../../distributed/import-cas';
import sharp, { FormatEnum } from 'sharp';

export interface CubemapFacePngBuffers {
    right: Buffer;
    left: Buffer;
    top: Buffer;
    bottom: Buffer;
    front: Buffer;
    back: Buffer;
}

/**
 * 并行编码等距柱状展开投影得到的 6 个原始面为 PNG。
 * 每路 sharp 管线相互独立，输入像素与格式参数与原串行路径完全相同，输出 Buffer 逐字节一致，
 * 返回对象按原键序 right/left/top/bottom/front/back 组装。
 */
export async function encodeEquirectFacesParallel(
    faceArray: ReadonlyArray<{ data: Uint8Array }>,
    faceSize: number,
    format: keyof FormatEnum | undefined,
): Promise<CubemapFacePngBuffers> {
    if (faceArray.length !== 6) {
        throw new Error('Failed to resolve equirectangular projection image.');
    }
    const encoded = await Promise.all(
        faceArray.map((face) =>
            sharp(Buffer.from(face.data), { raw: { width: faceSize, height: faceSize, channels: 4 } })
                .toFormat(format || 'png')
                .toBuffer(),
        ),
    );
    return {
        right: encoded[0],
        left: encoded[1],
        top: encoded[2],
        bottom: encoded[3],
        front: encoded[4],
        back: encoded[5],
    };
}

export interface PreparedBakedFace {
    width: number;
    faceImageData: Buffer;
}

// Cache only encoded PNG bytes. UUID binding, swap space and publication stay in the caller.
async function cachedFaces(prefix: string, mode: string, encode: () => Promise<PreparedBakedFace[]>): Promise<PreparedBakedFace[]> {
    if (!process.env.COCOS_PERF_CAS_DIR) return encode();
    const inputs = Array.from({ length: 6 }, (_, i) => prefix + '_' + i + '.png');
    const lookup = () => importCache('png', inputs, [mode, sharp.versions], 6);
    const cache = lookup();
    const hit = cache?.read();
    if (hit) return hit.map(faceImageData => ({ width: faceImageData.readUInt32BE(16), faceImageData }));
    const result = await encode();
    if (cache && lookup()?.id === cache.id) cache.publish(result.map(face => face.faceImageData));
    return result;
}

/**
 * 预先并行计算卷积图 6 个面的宽度与 PNG 数据；调用方随后按原 faces 顺序串行执行
 * saveMipmaps / mipmapLayout / swapSpace / createSubAsset 等副作用以保持插入顺序不变。
 */
export async function prepareBakedFacesParallel(outWithoutExtname: string, faces: readonly string[]): Promise<PreparedBakedFace[]> {
    return cachedFaces(outWithoutExtname, 'parallel-' + faces.length, () => Promise.all(
        faces.map(async (_face, i) => {
            const fileName = `${outWithoutExtname}_${i}.png`;
            const imageFace = sharp(fileName);
            const imageFaceMetadata = await imageFace.metadata();
            const width = imageFaceMetadata.width!;
            const faceImageData = await imageFace.toFormat(sharp.format.png).toBuffer();
            return { width, faceImageData };
        }),
    ));
}

/**
 * Keep no more than two encodes live per cubemap. The 16 MiB budget applies to
 * in-flight input views, not to Sharp's native allocations or retained outputs.
 * Settle the sibling before rejecting so temporary files remain valid.
 */
async function encodeFaces<T>(bytesPerFace: number, encode: (i: number) => Promise<T>): Promise<T[]> {
    const width = bytesPerFace <= 8 * 1024 * 1024 ? 2 : 1;
    const result: T[] = [];
    for (let start = 0; start < 6; start += width) {
        const batch = await Promise.allSettled(Array.from({ length: width }, (_, i) => encode(start + i)));
        for (const face of batch) {
            if (face.status === 'rejected') throw face.reason;
            result.push(face.value);
        }
    }
    return result;
}

/** The producer has completed all writes. Preserve subarray offsets when borrowing its pixels. */
export async function encodeProjectedFacesBounded(
    faces: readonly { data: Uint8Array }[], size: number, format: keyof FormatEnum | undefined,
): Promise<CubemapFacePngBuffers> {
    if (faces.length !== 6) throw new Error('Failed to resolve equirectangular projection image.');
    const [right, left, top, bottom, front, back] = await encodeFaces(size * size * 4, async (i) => {
        const { buffer, byteOffset, byteLength } = faces[i].data;
        return sharp(Buffer.from(buffer, byteOffset, byteLength), { raw: { width: size, height: size, channels: 4 } })
            .toFormat(format || 'png').toBuffer();
    });
    return { right, left, top, bottom, front, back };
}

/** CMFT produces six PNG atlases. Use the encoded dimensions without a separate metadata call. */
export async function prepareBakedFacesBounded(prefix: string): Promise<PreparedBakedFace[]> {
    // Unknown dimensions for existing project mipmaps: admit just one native pipeline.
    return cachedFaces(prefix, 'bounded', () => encodeFaces(Infinity, async (i) => {
        const { data, info } = await sharp(`${prefix}_${i}.png`).toFormat(sharp.format.png).toBuffer({ resolveWithObject: true });
        return { width: info.width, faceImageData: data };
    }));
}

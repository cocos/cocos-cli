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

/**
 * 预先并行计算卷积图 6 个面的宽度与 PNG 数据；调用方随后按原 faces 顺序串行执行
 * saveMipmaps / mipmapLayout / swapSpace / createSubAsset 等副作用以保持插入顺序不变。
 */
export async function prepareBakedFacesParallel(outWithoutExtname: string, faces: readonly string[]): Promise<PreparedBakedFace[]> {
    return Promise.all(
        faces.map(async (_face, i) => {
            const fileName = `${outWithoutExtname}_${i}.png`;
            const imageFace = sharp(fileName);
            const imageFaceMetadata = await imageFace.metadata();
            const width = imageFaceMetadata.width!;
            const faceImageData = await imageFace.toFormat(sharp.format.png).toBuffer();
            return { width, faceImageData };
        }),
    );
}

import { readFileSync, statSync } from 'node:fs';
import sharp from 'sharp';
import { pngDigest, type PreparedPng } from './png-stage';
import { correctTransparentPixels } from '../asset-handler/assets/image/alpha-correction';

const maxBytes = 8 * 1024 * 1024;
const maxPixels = 4 * 1024 * 1024;

// Whitelist only ordinary RGBA8 PNGs. Other formats stay in the original importer.
export async function preparePng(input: Buffer): Promise<PreparedPng | undefined> {
    if (input.length > maxBytes || input.length < 33 || input.readUInt32BE(0) !== 0x89504e47
        || input[24] !== 8 || input[25] !== 6) return;
    const image = sharp(input, { limitInputPixels: maxPixels });
    const meta = await image.metadata();
    if (meta.format !== 'png' || meta.channels !== 4 || !meta.hasAlpha || meta.depth !== 'uchar'
        || !meta.width || !meta.height || (meta.pages ?? 1) !== 1) return;
    const pixels = await image.raw().toBuffer();
    if (pixels.length !== meta.width * meta.height * 4) return;
    const output = await correctTransparentPixels(pixels, meta.width, meta.height);
    return { digest: pngDigest(input), output };
}

async function prepare(files: string[], width: number) {
    const start = Date.now();
    let count = 0;
    let bytes = 0;
    let failed = 0;
    for (let i = 0; i < files.length && process.connected; i += width) {
        const batch = files.slice(i, i + width);
        const results: [string, PreparedPng][] = [];
        let cursor = 0;
        const next = async () => {
            while (cursor < batch.length && process.connected) {
                const file = batch[cursor++];
                try {
                    const stat = statSync(file);
                    if (!stat.isFile() || stat.size > maxBytes) continue;
                    const meta = JSON.parse(readFileSync(file + '.meta', 'utf8'));
                    if (meta?.importer !== 'image' || !meta.userData?.fixAlphaTransparencyArtifacts
                        || meta.userData.flipVertical) continue;
                    const result = await preparePng(readFileSync(file));
                    if (!result) continue;
                    const cost = result.output?.length || 0;
                    if (bytes + cost > 32 * 1024 * 1024) continue;
                    bytes += cost;
                    count++;
                    results.push([file, result]);
                } catch {
                    // Speculation must never replace normal importer errors.
                    failed++;
                }
            }
        };
        await Promise.all([next(), next()]);
        if (process.connected && results.length) {
            await new Promise<void>((resolve, reject) => process.send!(results, (err: Error | null) => err ? reject(err) : resolve()));
        }
    }
    console.log('[png-stage] ' + JSON.stringify({ count, bytes, failed, elapsed: Date.now() - start, width }));
}

if (require.main === module && process.send) {
    sharp.concurrency(1);
    process.once('message', ({ files, width }: { files: string[]; width: number }) => {
        prepare(files, width).catch(error => console.warn('[png-stage] cancelled', error))
            .finally(() => { if (process.connected) process.disconnect(); });
    });
}

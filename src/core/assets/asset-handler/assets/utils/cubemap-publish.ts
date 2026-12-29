import { copyFileSync, existsSync, mkdtempSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

export function imageSourceStamp(file: string): string {
    const s = statSync(file, { bigint: true });
    return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join('/');
}

/**
 * Stage raw CMFT files on the destination volume. Only expose them after
 * all subassets succeed. Never rename or remove a project-owned directory.
 */
export async function publishCubemap(
    source: string, stamp: string, prefix: string, destination: string, createFaces: () => Promise<void>,
): Promise<void> {
    const checkSource = () => {
        if (imageSourceStamp(source) !== stamp) throw new Error('Cubemap source changed during import');
    };
    checkSource();
    const staging = mkdtempSync(join(dirname(destination), '.cube-'));
    let published = false;
    try {
        const names = Array.from({ length: 6 }, (_, i) => `mipmap_${i}.png`);
        for (const [i, name] of names.entries()) copyFileSync(`${prefix}_${i}.png`, join(staging, name));
        await createFaces();
        checkSource();
        if (!existsSync(destination)) {
            renameSync(staging, destination);
            published = true;
            return;
        }
        // Keep existing sidecars. Install missing files last so a failed repair
        // cannot make an incomplete set pass the six-file presence check.
        const missing = names.filter(name => !existsSync(join(destination, name)));
        if (!missing.length) throw new Error('Cubemap destination was filled during import');
        for (const name of [...names.filter(name => !missing.includes(name)), ...missing]) {
            renameSync(join(staging, name), join(destination, name));
        }
    } finally {
        if (!published) rmSync(staging, { recursive: true, force: true });
    }
}

'use strict';

import { dirname } from 'path';
import { promises as fsPromises } from 'fs';
import { copy, ensureDir, existsSync, move, outputFile, readFile, remove, stat } from 'fs-extra';
import { IAssetDeleteOptions, IAssetFileSystemProvider, IAssetRenameOptions, IAssetWriteFileOptions } from './provider';

export const ASSET_FS_WRITE_FASTPATH_DEFAULT = true;
const ASSET_FS_WRITE_FASTPATH_KEY = 'COCOS_PERF_ASSET_FS_WRITE_FASTPATH';
export const ASSET_RESET_FAST_DELETE_DEFAULT = false;
const ASSET_RESET_FAST_DELETE_KEY = 'COCOS_PERF_ASSET_RESET_FAST_DELETE';
const FALSY_VALUES = ['0', 'false', 'off', 'no'];
const rmFileOrDir = (fsPromises as unknown as {
    rm: (target: string, options: { force: boolean; recursive: boolean; maxRetries: number; retryDelay: number }) => Promise<void>;
}).rm;

export function isAssetFsWriteFastpathEnabled(): boolean {
    const raw = process.env[ASSET_FS_WRITE_FASTPATH_KEY];
    if (raw === undefined || raw === '') {
        return ASSET_FS_WRITE_FASTPATH_DEFAULT;
    }
    return !FALSY_VALUES.includes(raw.trim().toLowerCase());
}

export function isAssetResetFastDeleteEnabled(): boolean {
    const raw = process.env[ASSET_RESET_FAST_DELETE_KEY];
    if (raw === undefined || raw === '') {
        return ASSET_RESET_FAST_DELETE_DEFAULT;
    }
    return !FALSY_VALUES.includes(raw.trim().toLowerCase());
}

export class LocalAssetFileSystemProvider implements IAssetFileSystemProvider {
    exists(path: string) {
        return existsSync(path);
    }

    async stat(path: string) {
        return await stat(path);
    }

    async readFile(path: string, encoding?: BufferEncoding) {
        if (encoding) {
            return await readFile(path, encoding);
        }
        return await readFile(path);
    }

    async writeFile(path: string, content: Buffer | string | Uint8Array, _options?: IAssetWriteFileOptions) {
        if (isAssetFsWriteFastpathEnabled()) {
            try {
                await fsPromises.writeFile(path, content as any);
                return;
            } catch (err) {
                const code = err && (err as NodeJS.ErrnoException).code;
                if (code !== 'ENOENT') {
                    throw err;
                }
                // 首次写入新目录时 ENOENT 是预期路径：在下方创建缺失父目录并重试，非预期错误已在上面抛出
            }
            await fsPromises.mkdir(dirname(path), { recursive: true });
            await fsPromises.writeFile(path, content as any);
            return;
        }
        await ensureDir(dirname(path));
        await outputFile(path, content as any);
    }

    async createDirectory(path: string) {
        await ensureDir(path);
    }

    async delete(path: string, _options?: IAssetDeleteOptions) {
        if (isAssetResetFastDeleteEnabled()) {
            // 原生 fs.promises.rm(force:true) 对不存在路径直接成功，且避免 fs-extra 老 rimraf 的 JS 层包装开销
            await rmFileOrDir(path, { force: true, recursive: true, maxRetries: 3, retryDelay: 100 });
            return;
        }
        await remove(path);
    }

    async rename(oldPath: string, newPath: string, options?: IAssetRenameOptions) {
        await move(oldPath, newPath, { overwrite: !!options?.overwrite });
    }

    async copy(sourcePath: string, destinationPath: string, options?: IAssetRenameOptions) {
        if (options?.overwrite === undefined) {
            await copy(sourcePath, destinationPath);
            return;
        }

        await copy(sourcePath, destinationPath, { overwrite: options.overwrite });
    }
}

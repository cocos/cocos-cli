/**
 * 预览服务在工程里留的记录：<工程>/temp/.cocos-cli-backend/preview-server.json。
 *
 * 另一个进程（stop-preview-server、再次执行 start-preview-server）靠它找到正在运行的预览服务。
 * 不用 owner.json：那个文件谁最后启动谁写，同一个工程再起一个 MCP 服务就会把它盖掉。
 * 记录只是线索，是否还在运行以控制端口的回答为准，进程异常退出留下的旧记录不会被当成在运行。
 */
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { canonicalProject, queryProjectBackend, ProjectBackendError, type ProjectBackendDescriptor } from '../project-backend/ownership';

async function instanceFile(project: string): Promise<string> {
    return join(await canonicalProject(project), 'temp', '.cocos-cli-backend', 'preview-server.json');
}

/** 记下这个进程的预览服务。里面有控制端口的令牌，所以只给本用户读 */
export async function recordPreviewServer(descriptor: ProjectBackendDescriptor): Promise<void> {
    const file = await instanceFile(descriptor.project);
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
        await writeFile(temporary, JSON.stringify(descriptor), { mode: 0o600 });
        await rename(temporary, file);
    } finally {
        await unlink(temporary).catch(() => undefined);
    }
}

/** 删掉这个进程留的记录。记录已经换成别的进程的就不动 */
export async function forgetPreviewServer(descriptor: ProjectBackendDescriptor): Promise<void> {
    const file = await instanceFile(descriptor.project);
    try {
        if (JSON.parse(await readFile(file, 'utf8'))?.ownerId === descriptor.ownerId) await unlink(file);
    } catch (error: any) {
        if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    }
}

/** 这个工程正在运行的预览服务，没有就是 null */
export async function findPreviewServer(project: string): Promise<ProjectBackendDescriptor | null> {
    let stored: ProjectBackendDescriptor;
    try {
        stored = JSON.parse(await readFile(await instanceFile(project), 'utf8'));
    } catch (error: any) {
        if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
        throw error;
    }
    if (typeof stored?.project !== 'string') return null;
    try {
        return await queryProjectBackend(stored);
    } catch (error) {
        // 记录里的端口现在是别的进程在用
        if (error instanceof ProjectBackendError && error.code === 'OWNER_CHANGED') return null;
        throw error;
    }
}

import { currentProjectOwnership, releaseProjectOwnership, type ProjectBackendLease } from './ownership';
import { isPackInstalled, loadPack, packNames, resolvePackOrder } from '../packs';

/**
 * 导入工程要启动的包，连同它们依赖的包。
 * HTTP 服务在这些包之后启动，其余的包在 HTTP 服务之后启动；关闭时顺序相反。
 */
export const IMPORT_PACKS = ['asset-pipeline'];

export async function publishMcpEndpoint(mcpUrl: string): Promise<void> {
    const lease = await currentProjectOwnership();
    if (lease) await lease.publish({ mcpUrl, state: 'ready' });
}

/** Cleanup for hosts using the lower-level Project/Assets/Scripting/Scene SDK modules. */
export async function shutdownProjectResources(lease: ProjectBackendLease): Promise<void> {
    const errors: unknown[] = [];
    const attempt = async (action: () => Promise<unknown>) => { try { await action(); } catch (error) { errors.push(error); } };
    // 宿主是直接调各个模块启动的，这里不知道启动过哪些包，所以本机有的每个包都关一遍。不在本机的包不可能启动过，不要为了关它去下载
    const stopPacks = async (names: string[]) => {
        for (const name of [...names].reverse().filter(isPackInstalled)) await attempt(async () => (await loadPack(name))?.stop?.());
    };
    const importPacks = resolvePackOrder(IMPORT_PACKS);
    await attempt(() => lease.publish({ state: 'stopping' }));
    await stopPacks(packNames().filter(name => !importPacks.includes(name)));
    await attempt(async () => { const server = await import('../../lib/server/server'); await server.stop(); const { stopServer } = await import('../../server'); await stopServer(); });
    await stopPacks(importPacks);
    await attempt(async () => { const { default: project } = await import('../project'); if (project.path) await project.close(); });
    if (errors.length) { await lease.publish({ state: 'failed' }).catch(() => undefined); throw new AggregateError(errors, 'Project cleanup failed; ownership retained'); }
    await releaseProjectOwnership(lease);
}

// Spawned by Project.ensureProjectBackend. No editor/private-package dependency.
import { markInUse } from '../../entry/components';
import { currentProjectOwnership } from './ownership';
import { importPackModule } from '../packs';

async function main() {
    // 这个进程会在拉起它的命令退出之后继续跑。清理旧版本时要看到它还在用这份 CLI。
    markInUse();
    const project = process.argv[2];
    if (!project) throw new Error('Project path is required');
    const options = JSON.parse(process.argv[3] ?? '{}');
    if (options.language) {
        const { default: i18n } = await import('../base/i18n');
        await i18n.setLanguage(options.language);
    }
    const { startServer } = await importPackModule<typeof import('../../mcp/start-server')>('mcp', 'mcp/start-server');
    const backend = await startServer(project, options.port, { sceneSessionOrigins: options.allowedOrigins });
    let closing = false;
    const close = async () => {
        if (closing) return;
        closing = true;
        try { await backend.close(); process.exit(0); }
        catch (error) { console.error(error); throw error; }
    };
    process.once('SIGINT', () => { void close().catch(() => undefined); });
    process.once('SIGTERM', () => { void close().catch(() => undefined); });
    (await currentProjectOwnership())?.onShutdown(close);
    // A project may have multiple backends; report this instance directly to its caller.
    if (process.send) {
        process.send({ type: 'project-backend-ready', backend: (await currentProjectOwnership())?.descriptor }, () => undefined);
    }
}
void main().catch(async error => {
    console.error(error);
    // Failed cleanup may leave writers alive. Keep this instance discoverable for diagnosis.
    if ((await currentProjectOwnership())?.descriptor.state === 'failed') return;
    process.exit(1);
});

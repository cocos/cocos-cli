// Spawned by Project.ensureProjectBackend. No editor/private-package dependency.
import { startupFailure } from '../../entry/startup-error';
import { currentProjectOwnership } from './ownership';
import { importPackModule } from '../packs';

async function main() {
    const project = process.argv[2];
    if (!project) throw new Error('Project path is required');
    const options = JSON.parse(process.argv[3] ?? '{}');
    if (options.language) {
        const { default: i18n } = await import('../base/i18n');
        await i18n.setLanguage(options.language);
    }
    const { startServer } = await importPackModule<typeof import('../../mcp/start-server')>('mcp', 'mcp/start-server');
    const backend = await startServer(project, options.port, {
        sceneSessionOrigins: options.allowedOrigins,
        sceneWorker: options.sceneWorker,
        sceneIdleMs: options.sceneIdleMs,
    });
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
    if (process.connected && process.send) {
        // Wait for delivery before exiting. The host may have disconnected on timeout.
        await new Promise<void>(resolve => {
            process.send!({ type: 'project-backend-error', error: startupFailure(error) }, () => resolve());
        });
    }
    console.error(error);
    // Failed cleanup may leave writers alive. Keep this instance discoverable for diagnosis.
    if ((await currentProjectOwnership())?.descriptor.state === 'failed') return;
    process.exit(1);
});

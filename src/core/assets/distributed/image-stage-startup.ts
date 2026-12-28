import { fork, type ChildProcess } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveStandaloneScriptPath } from '../../base/standalone-script-path';
import { disposeHdrBake, prepareHdrBake, type HdrBake } from './hdr-early-bake';
import type { PreparedPng } from './png-stage';
import { markStartup } from './startup-trace';

// Only paths from this scan are eligible. One owner per DB instance and startup.
// The caller waits for disposal even on a failed startup, before rebinding the DB.
const active = new WeakMap<object, ImageStartupStage>();

export function getImageStage(db: object): ImageStartupStage | undefined {
    return active.get(db);
}

export class ImageStartupStage {
    private readonly images = new Map<string, PreparedPng>();
    private hdr?: { source: string; result: Promise<HdrBake | undefined> };
    private child?: ChildProcess;
    private closed = false;
    private started = false;
    private exited?: Promise<void>;

    constructor(private readonly db: object) {}

    start(files: string[], staticDir: string, hdr: boolean, png: boolean): void {
        if (this.closed || this.started) return;
        this.started = true;
        active.set(this.db, this);
        if (hdr) {
            const source = files.find(path => path.endsWith('.hdr'));
            if (source) {
                markStartup('stage-hdr-start');
                const result = readFile(source + '.meta', 'utf8').then(text => {
                    const meta = JSON.parse(text);
                    if (this.closed || meta?.importer !== 'image') return;
                    return prepareHdrBake({ source, meta }, staticDir);
                }).catch(() => undefined);
                this.hdr = { source, result };
            }
        }
        if (!png) return;
        const candidates = files.filter(file => file.endsWith('.png')).slice(0, 2048);
        if (!candidates.length) return;
        const requested = Number(process.env.COCOS_PERF_PNG_BATCH);
        const width = [8, 16, 32].includes(requested) ? requested : 16;
        try {
            const child = fork(resolveStandaloneScriptPath(join(__dirname, 'png-stage-entry.js')), [], {
                execArgv: [], serialization: 'advanced', stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
            });
            this.child = child;
            markStartup('stage-png-start', candidates.length, width);
            child.on('error', error => console.warn('[png-stage] using ordinary imports', error));
            child.on('message', (rows: [string, PreparedPng][]) => {
                if (this.closed) return;
                for (const [file, data] of rows) this.images.set(file, data);
                markStartup('stage-png-batch', rows.length);
            });
            this.exited = new Promise<void>(resolve => {
                child.once('close', () => {
                    this.child = undefined;
                    resolve();
                });
            });
            child.send({ files: candidates, width });
        } catch (error) {
            console.warn('[png-stage] using ordinary imports', error);
        }
    }

    hasPng(file: string): boolean {
        return this.images.has(file);
    }

    takePng(file: string): PreparedPng | undefined {
        const result = this.images.get(file);
        this.images.delete(file);
        return result;
    }

    takeHdr(file: string): Promise<HdrBake | undefined> | undefined {
        if (!this.hdr || this.hdr.source !== file) return;
        const { result } = this.hdr;
        this.hdr = undefined;
        return result;
    }

    async dispose(): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        if (active.get(this.db) === this) active.delete(this.db);
        this.images.clear();
        const child = this.child;
        if (child) {
            child.kill();
            const timeout = setTimeout(() => child.kill('SIGKILL'), 2000);
            try { await this.exited; } finally { clearTimeout(timeout); }
        }
        const pending = this.hdr;
        this.hdr = undefined;
        const bake = await pending?.result;
        if (bake) disposeHdrBake(bake);
    }
}

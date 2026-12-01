import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ProjectBackendLease } from '../../project-backend/ownership';
import { stopProjectBackend } from '../../project-backend/client';
import { findPreviewServer, forgetPreviewServer, recordPreviewServer } from '../instance';

describe('preview server record', () => {
    let project: string;
    let record: string;
    const leases: ProjectBackendLease[] = [];
    const acquire = async () => {
        const lease = await ProjectBackendLease.acquire(project);
        leases.push(lease);
        return lease;
    };

    beforeEach(() => {
        project = realpathSync(mkdtempSync(join(tmpdir(), 'preview-server-')));
        record = join(project, 'temp', '.cocos-cli-backend', 'preview-server.json');
    });
    afterEach(async () => {
        for (const lease of leases.splice(0)) await lease.release();
        rmSync(project, { recursive: true, force: true });
    });

    it('finds nothing in a project without a record or with a damaged one', async () => {
        expect(await findPreviewServer(project)).toBeNull();
        mkdirSync(join(project, 'temp', '.cocos-cli-backend'), { recursive: true });
        writeFileSync(record, '{ not json');
        expect(await findPreviewServer(project)).toBeNull();
        writeFileSync(record, 'null');
        expect(await findPreviewServer(project)).toBeNull();
    });

    it('finds the running server with its page address, and nothing once that process is gone', async () => {
        const lease = await acquire();
        await lease.publish({ previewUrl: 'http://localhost:7456' });
        await recordPreviewServer(lease.descriptor);
        if (process.platform !== 'win32') expect(statSync(record).mode & 0o777).toBe(0o600);

        const found = await findPreviewServer(project);
        expect(found).toMatchObject({ ownerId: lease.descriptor.ownerId, pid: process.pid, previewUrl: 'http://localhost:7456' });

        // 进程没来得及删记录就没了：记录还在，但不算在运行
        await lease.release();
        expect(JSON.parse(readFileSync(record, 'utf8')).ownerId).toBe(lease.descriptor.ownerId);
        expect(await findPreviewServer(project)).toBeNull();
    });

    it('is not confused by another backend of the same project', async () => {
        const preview = await acquire();
        await recordPreviewServer(preview.descriptor);
        // 同一个工程再起一个后端（比如 MCP 服务）会改写 owner.json，预览服务的记录不受影响
        const other = await acquire();
        expect((await findPreviewServer(project))?.ownerId).toBe(preview.descriptor.ownerId);

        // 别的进程不能删掉这份记录
        await forgetPreviewServer(other.descriptor);
        expect((await findPreviewServer(project))?.ownerId).toBe(preview.descriptor.ownerId);
        await forgetPreviewServer(preview.descriptor);
        expect(await findPreviewServer(project)).toBeNull();
        await forgetPreviewServer(preview.descriptor);
    });

    it('is stopped through the record by another process', async () => {
        const lease = await acquire();
        let stopped = false;
        lease.onShutdown(async () => {
            stopped = true;
            await forgetPreviewServer(lease.descriptor);
            await lease.release();
        });
        await recordPreviewServer(lease.descriptor);

        await stopProjectBackend((await findPreviewServer(project))!);
        expect(stopped).toBe(true);
        expect(await findPreviewServer(project)).toBeNull();
    });
});

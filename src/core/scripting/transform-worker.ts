import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ModLo, ModLoOptions } from '@cocos/creator-programming-mod-lo/lib/mod-lo';
import { isBareSpecifier } from '@cocos/creator-programming-common/lib/specifier';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import Utils from '../base/utils';

export interface ModLoWorkerInitConfig {
    modLoOptions: Omit<ModLoOptions, 'logger' | '_compressUUID'>;
    exportsConditions: string[];
    loadMappings: Record<string, string>;
    modLoExternals: string[];
}

export interface PrecompiledModuleItem {
    source: { code: string; map?: unknown };
    moduleSpecifiers: string[];
    type: string;
}

export interface TransformWorkerBatchJob {
    id: number;
    configKey: string;
    urls: string[];
    uuidEntries: Array<[string, string]>;
    assetPrefixes: string[];
    memoryModules: Array<[string, string]>;
    resolveMetaUuid?: boolean;
}

export interface TransformWorkerBatchReply {
    id: number;
    configKey: string;
    items: Array<[string, PrecompiledModuleItem]>;
    failed: string[];
}

interface ModLoInternalState {
    _uuidMap: Map<string, string>;
    _assetPrefixes: string[];
    _memoryModules: Record<string, { source: string }>;
}

export function createLocalUnresolvedResolver(): (specifier: string) => string | undefined {
    let nSpecifier = 0;
    return (specifier: string) => {
        if (isBareSpecifier(specifier)) {
            return undefined;
        }
        const rewritten = `__unresolved_${nSpecifier}`;
        ++nSpecifier;
        return rewritten;
    };
}

export function createTransformRunner(config: ModLoWorkerInitConfig): (job: Omit<TransformWorkerBatchJob, 'id' | 'configKey'>) => Omit<TransformWorkerBatchReply, 'id' | 'configKey'> {
    const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };
    const modLo = new ModLo({
        ...config.modLoOptions,
        logger: silentLogger,
        _compressUUID: (uuid: string) => Utils.UUID.compressUUID(uuid, false),
    } as ModLoOptions);
    modLo.setExtraExportsConditions(config.exportsConditions);
    modLo.setLoadMappings(config.loadMappings);
    modLo.setExternals(config.modLoExternals);
    const internal = modLo as unknown as ModLoInternalState;

    return (job) => {
        if (!job.resolveMetaUuid) {
            internal._uuidMap = new Map(job.uuidEntries);
        }
        internal._assetPrefixes = job.assetPrefixes.slice();
        for (const key of Object.keys(internal._memoryModules)) {
            delete internal._memoryModules[key];
        }
        for (const [href, source] of job.memoryModules) {
            modLo.addMemoryModule(href, source);
        }

        const items: Array<[string, PrecompiledModuleItem]> = [];
        const failed: string[] = [];
        for (const urlHref of job.urls) {
            try {
                if (job.resolveMetaUuid) {
                    const urlObj = new URL(urlHref);
                    if (urlObj.protocol !== 'file:') {
                        continue;
                    }
                    const localPath = fileURLToPath(urlObj);
                    if ((!localPath.endsWith('.ts') || localPath.endsWith('.d.ts')) && !localPath.endsWith('.js')) {
                        continue;
                    }
                    const meta = JSON.parse(fs.readFileSync(localPath + '.meta', 'utf8'));
                    if ((meta.importer !== 'typescript' && meta.importer !== 'javascript') || meta.userData?.isPlugin || !meta.uuid) {
                        continue;
                    }
                    internal._uuidMap = new Map([[urlHref, meta.uuid]]);
                }
                const mod = modLo.load(new URL(urlHref)) as unknown as {
                    type: string;
                    systemjs: (resolver: (specifier: string) => string | undefined) => {
                        source: { code: string; map?: unknown };
                        moduleSpecifiers: string[];
                    };
                };
                const out = mod.systemjs(createLocalUnresolvedResolver());
                items.push([urlHref, {
                    source: out.source,
                    moduleSpecifiers: out.moduleSpecifiers,
                    type: mod.type,
                }]);
            } catch {
                failed.push(urlHref);
            }
        }
        return { items, failed };
    };
}

const port = parentPort;
if (!isMainThread && port) {
    const configs = (workerData as { configs: Record<string, ModLoWorkerInitConfig> }).configs;
    const runners = new Map<string, ReturnType<typeof createTransformRunner>>();
    port.on('message', (job: TransformWorkerBatchJob) => {
        try {
            let runner = runners.get(job.configKey);
            if (!runner) {
                runner = createTransformRunner(configs[job.configKey]);
                runners.set(job.configKey, runner);
            }
            const result = runner(job);
            port.postMessage({ id: job.id, configKey: job.configKey, ...result } as TransformWorkerBatchReply);
        } catch (error) {
            port.postMessage({
                id: job.id,
                configKey: job.configKey,
                items: [],
                failed: job.urls,
            } as TransformWorkerBatchReply);
        }
    });
}

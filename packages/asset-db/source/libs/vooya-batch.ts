'use strict';

import * as fs from 'fs';
import * as path from 'path';
const { createRequire } = require('module') as { createRequire: (filename: string) => NodeRequire };

export const VOOYA_META_FS_DEFAULT = false;
const VOOYA_META_FS_KEY = 'COCOS_PERF_VOOYA_META_FS';
const VOOYA_FALSY = ['0', 'false', 'off', 'no'];
const VOOYA_NODE_BASENAME = 'vooya-fs.win32-x64-msvc.node';

interface VooyaNativeBinding {
    readFile(p: string, options?: { encoding?: string } | string): Promise<string | Buffer>;
    glob(pattern: string, options?: Record<string, unknown>, nodeCompatible?: boolean): Promise<string[]>;
}

let cachedNative: VooyaNativeBinding | null = null;
let loadAttempted = false;
let loadFailed = false;

export function isVooyaMetaFsEnabled(): boolean {
    const raw = process.env[VOOYA_META_FS_KEY];
    if (raw === undefined || raw === '') {
        return VOOYA_META_FS_DEFAULT;
    }
    return !VOOYA_FALSY.includes(raw.trim().toLowerCase());
}

function normalizeVooyaErrorCode(err: unknown): void {
    const e = err as NodeJS.ErrnoException | null;
    if (!e || typeof e.message !== 'string' || e.code !== 'GenericFailure') {
        return;
    }
    const msg = e.message;
    const prefixes: Array<[string, string]> = [
        ['ENOENT:', 'ENOENT'],
        ['ENOTDIR:', 'ENOTDIR'],
        ['EACCES:', 'EACCES'],
        ['EPERM:', 'EPERM'],
    ];
    for (const [prefix, code] of prefixes) {
        if (msg.startsWith(prefix) || msg.indexOf(' ' + prefix) >= 0) {
            try {
                Object.defineProperty(e, 'code', { value: code, configurable: true, enumerable: true, writable: true });
            } catch (defineErr) {
                console.warn(`[vooya-meta-fs] failed to normalize error code to ${code}:`, (defineErr as Error)?.message || String(defineErr));
            }
            return;
        }
    }
}

export function getVooyaNative(): VooyaNativeBinding | null {
    if (cachedNative) {
        return cachedNative;
    }
    if (loadAttempted || loadFailed) {
        return null;
    }
    loadAttempted = true;
    if (process.platform !== 'win32' || process.arch !== 'x64') {
        console.error(`[vooya-meta-fs] vendored vooya native binding only supports win32-x64 (current ${process.platform}-${process.arch}); falling back to Node fs`);
        loadFailed = true;
        return null;
    }

    const candidates: string[] = [];
    const dRoot = (globalThis as unknown as { __COCOS_DIST_ROOT__?: string }).__COCOS_DIST_ROOT__;
    if (typeof dRoot === 'string' && dRoot.length > 0) {
        candidates.push(path.join(dRoot, 'native', VOOYA_NODE_BASENAME));
    }
    candidates.push(path.join(__dirname, '..', 'native', VOOYA_NODE_BASENAME));
    candidates.push(path.join(process.cwd(), 'static', 'native', VOOYA_NODE_BASENAME));
    candidates.push(path.resolve(__dirname, '..', '..', '..', '..', 'static', 'native', VOOYA_NODE_BASENAME));

    const nodeRequire = createRequire(__filename);
    const triedErrors: string[] = [];
    const seen = new Set<string>();
    for (const cand of candidates) {
        const key = path.resolve(cand).toLowerCase();
        if (seen.has(key)) {
            continue;
        }
        seen.add(key);
        if (!fs.existsSync(cand)) {
            continue;
        }
        try {
            const mod = nodeRequire(cand) as VooyaNativeBinding;
            if (mod && typeof mod.readFile === 'function' && typeof mod.glob === 'function') {
                cachedNative = mod;
                console.log(`[vooya-meta-fs] native binding loaded: ${cand}`);
                return cachedNative;
            }
            triedErrors.push(`${cand}: module missing readFile/glob exports`);
        } catch (err) {
            triedErrors.push(`${cand}: ${(err as Error)?.message || String(err)}`);
            console.error(`[vooya-meta-fs] candidate load failed for ${cand}:`, (err as Error)?.message || String(err));
        }
    }
    loadFailed = true;
    console.error(`[vooya-meta-fs] failed to load vendored native binding from all candidates, fallback to Node fs: ${triedErrors.join(' | ')}`);
    return null;
}

export function canUseVooyaNative(): boolean {
    return isVooyaMetaFsEnabled() && getVooyaNative() !== null;
}

export async function readVooyaMetaUtf8WithFallback(p: string): Promise<string> {
    const n = getVooyaNative();
    if (!n) {
        return await fs.promises.readFile(p, 'utf8');
    }
    try {
        const r = await n.readFile(p, { encoding: 'utf8' });
        return typeof r === 'string' ? r : (r as Buffer).toString('utf8');
    } catch (err) {
        normalizeVooyaErrorCode(err);
        throw err;
    }
}

export async function listMetaFilesFastGlob(target: string): Promise<string[]> {
    const fg = require('fast-glob') as (pattern: string, opts: Record<string, unknown>) => Promise<string[]>;
    return await fg('**/*.meta', {
        cwd: target,
        absolute: true,
        dot: false,
        ignore: ['**/node_modules/**'],
    });
}

export async function listMetaFilesVooya(target: string): Promise<string[]> {
    const n = getVooyaNative();
    if (!n) {
        return await listMetaFilesFastGlob(target);
    }
    const cwdPosix = target.replace(/\\/g, '/').replace(/\/+$/, '');
    const rawList = await n.glob('**/*.meta', { cwd: cwdPosix, concurrency: 8 }, true);
    const out: string[] = [];
    for (const item of rawList) {
        let rel = String(item).replace(/\\/g, '/');
        if (rel.toLowerCase().startsWith(cwdPosix.toLowerCase() + '/')) {
            rel = rel.slice(cwdPosix.length + 1);
        }
        rel = rel.replace(/^\/+/, '');
        const segs = rel.split('/');
        let skip = false;
        for (const s of segs) {
            if (s.startsWith('.') || s === 'node_modules') {
                skip = true;
                break;
            }
        }
        if (!skip) {
            out.push(cwdPosix + '/' + rel);
        }
    }
    return out;
}

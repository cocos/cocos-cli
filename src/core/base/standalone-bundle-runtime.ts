import path from 'node:path';
import Module, { createRequire } from 'node:module';
import { STANDALONE_PACK_THUNKS } from './standalone-pack-modules-impl';
import { STANDALONE_DYN_THUNKS } from './standalone-dyn-modules-impl';

const reqCache = new Map<string, NodeRequire>();
const dynMisses: Record<string, number> = {};

function getBundleDistRoot(): string {
    const injected = (globalThis as { __COCOS_DIST_ROOT__?: string }).__COCOS_DIST_ROOT__;
    return injected || path.resolve(__dirname, '..', '..');
}

function normKey(p: string): string {
    return path.resolve(p).replace(/\\/g, '/').toLowerCase();
}

/** 统一把候选路径换算为相对逻辑 dist 根的 posix 小写键，保证 bundle 产物拷到任意目录都能命中同一 thunk 表。 */
function toThunkKey(p: string): string {
    if (!p) return '';
    const distRoot = path.resolve(getBundleDistRoot());
    const abs = path.isAbsolute(p) ? path.resolve(p) : path.resolve(distRoot, p);
    const rel = path.relative(distRoot, abs).replace(/\\/g, '/');
    if (!rel || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) {
        return normKey(p);
    }
    return rel.toLowerCase();
}

function getReq(fromFile: string): NodeRequire {
    let req = reqCache.get(fromFile);
    if (!req) {
        req = createRequire(fromFile);
        reqCache.set(fromFile, req);
    }
    return req;
}

export function lookupStandalonePackModule<T>(pack: string, modulePath: string): { found: boolean; value?: T } {
    const baseKey = `${pack}:${modulePath}`;
    const cleanRel = modulePath.replace(/\.js$/, '');
    const fn = STANDALONE_PACK_THUNKS[baseKey] ?? STANDALONE_PACK_THUNKS[`${pack}:${cleanRel}`];
    if (fn) {
        return { found: true, value: fn() as T };
    }
    // API / 动态模块可能经变量 modulePath 调用 requirePackModule，统一回查按相对 dist 路径索引的惰性 thunk 表（兼容目录型 modulePath 指向 index.js）
    const segments = cleanRel.split('/');
    const candidates = [
        path.resolve(getBundleDistRoot(), ...segments) + '.js',
        path.resolve(getBundleDistRoot(), ...segments, 'index.js'),
    ];
    for (const cand of candidates) {
        const pathFn = STANDALONE_DYN_THUNKS[toThunkKey(cand)];
        if (pathFn) {
            return { found: true, value: pathFn() as T };
        }
    }
    return { found: false };
}

/** 纯词法拼出 .js / index.js 候选路径查内联 thunk 表，供磁盘无对应 dist/*.js 的纯 bundle 模式命中。 */
function lookupLexicalThunk(fromFile: string, spec: string): (() => unknown) | undefined {
    let base: string;
    if (path.isAbsolute(spec)) {
        base = path.resolve(spec);
    } else if (spec.startsWith('.')) {
        base = path.resolve(path.dirname(fromFile), spec);
    } else {
        return undefined;
    }
    const noExt = base.replace(/\.(?:c?js|mjs|json)$/i, '');
    const candidates = [
        base,
        `${noExt}.js`,
        `${base}.js`,
        `${noExt}.cjs`,
        `${noExt}.mjs`,
        path.join(noExt, 'index.js'),
        path.join(base, 'index.js'),
    ];
    for (const candidate of candidates) {
        const hit = STANDALONE_DYN_THUNKS[toThunkKey(candidate)];
        if (hit) {
            return hit;
        }
    }
    return undefined;
}

/**
 * bundle 内非字面量 require(expr) 的统一入口：优先命中打包进 bundle 的同一 module.exports 实例，
 * 避免经目录路径回退加载原始 dist/*.js 形成第二份模块单例。
 * 引擎 SDK（packages/engine）与兄弟工作区 WASM crate 等外置路径不在注册表中，走正常 Node require 加载；
 * 未命中且目标落在 node_modules 或本 CLI 的 dist 代码目录时计入 dynMisses 供诊断与测试核查（不静默吞错，原异常照常抛出）。
 */
export function dynRequireFromBundle(fromFile: string, spec: string): unknown {
    const req = getReq(fromFile);
    if (typeof spec !== 'string') {
        return req(spec);
    }
    const bare = spec.startsWith('node:') ? spec.slice(5) : spec;
    if (Module.builtinModules.includes(bare)) {
        return req(spec);
    }
    // 纯 bundle 产物中逐模块 dist/*.js 已不落盘：先按词法路径查 bundle 内 thunk 表，避免 req.resolve 因磁盘无该文件而提前抛 MODULE_NOT_FOUND。
    const lexicalHit = lookupLexicalThunk(fromFile, spec);
    if (lexicalHit) {
        return lexicalHit();
    }
    const resolved = req.resolve(spec);
    if (resolved.endsWith('.node')) {
        return req(spec);
    }
    const hit = STANDALONE_DYN_THUNKS[toThunkKey(resolved)];
    if (hit) {
        return hit();
    }
    const distRoot = getBundleDistRoot().replace(/\\/g, '/').toLowerCase().replace(/\/$/, '');
    const normRes = resolved.replace(/\\/g, '/').toLowerCase();
    const isCliUnbundledDist = normRes.startsWith(distRoot + '/') && !normRes.includes('/standalone/');
    if (normRes.includes('/node_modules/') || isCliUnbundledDist) {
        const key = `${spec} <- ${fromFile} => ${resolved}`;
        dynMisses[key] = (dynMisses[key] ?? 0) + 1;
    }
    return req(spec);
}

export function getStandaloneDynMisses(): Readonly<Record<string, number>> {
    return dynMisses;
}

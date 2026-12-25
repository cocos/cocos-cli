import path from 'node:path';
import Module, { createRequire } from 'node:module';
import { STANDALONE_PACK_THUNKS } from './standalone-pack-modules-impl';
import { STANDALONE_DYN_THUNKS } from './standalone-dyn-modules-impl';

const reqCache = new Map<string, NodeRequire>();
const dynMisses: Record<string, number> = {};

function normKey(p: string): string {
    return path.resolve(p).replace(/\\/g, '/').toLowerCase();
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
    // API / 动态模块可能经变量 modulePath 调用 requirePackModule，统一回查按绝对 dist 路径索引的惰性 thunk 表
    const cliDistDir = path.resolve(__dirname, '..', '..');
    const distCandidate = path.resolve(cliDistDir, ...cleanRel.split('/')) + '.js';
    const pathFn = STANDALONE_DYN_THUNKS[normKey(distCandidate)];
    if (pathFn) {
        return { found: true, value: pathFn() as T };
    }
    return { found: false };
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
    const resolved = req.resolve(spec);
    if (resolved.endsWith('.node')) {
        return req(spec);
    }
    const hit = STANDALONE_DYN_THUNKS[normKey(resolved)];
    if (hit) {
        return hit();
    }
    const normRes = resolved.replace(/\\/g, '/').toLowerCase();
    const cliDistPrefix = path.resolve(__dirname, '..', '..').replace(/\\/g, '/').toLowerCase() + '/';
    const isCliUnbundledDist = normRes.startsWith(cliDistPrefix) && !normRes.includes('/standalone/');
    if (normRes.includes('/node_modules/') || isCliUnbundledDist) {
        const key = `${spec} <- ${fromFile} => ${resolved}`;
        dynMisses[key] = (dynMisses[key] ?? 0) + 1;
    }
    return req(spec);
}

export function getStandaloneDynMisses(): Readonly<Record<string, number>> {
    return dynMisses;
}

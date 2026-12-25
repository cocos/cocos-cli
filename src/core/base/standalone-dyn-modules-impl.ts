/**
 * 动态 require 目标惰性 thunk 表的源码占位实现（供 tsc 编译与非 bundle 构建使用，恒为空表）。
 * bundle 构建时由 workflow/build-bundle-compile.cjs 的 esbuild 插件重定向到虚拟模块实现，
 * 按相对 dist 的 posix 小写路径索引，主 ESM 合并构建内联 thunk 表；Group B CJS helper 经共享的 dist/standalone/dyn-registry.cjs 惰性代理查表。
 */
export const STANDALONE_DYN_THUNKS: Record<string, () => unknown> = {};

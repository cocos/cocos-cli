/**
 * 动态 require 目标惰性 thunk 表的源码占位实现（供 tsc 编译与非 bundle 构建使用，恒为空表）。
 * bundle 构建时由 workflow/build-standalone-bundle.cjs 的 esbuild 插件重定向到虚拟模块实现，
 * 按规范化小写绝对路径索引，通过 ESM 静态 import 引入保证在使用前已完成表对象初始化。
 */
export const STANDALONE_DYN_THUNKS: Record<string, () => unknown> = {};
